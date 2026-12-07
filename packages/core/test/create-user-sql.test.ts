import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { DbAdminError } from '../src/errors.ts'
import {
  grantName,
  nativeHash,
  passwordOf,
  planUser,
  sentStatement,
  userMake,
  type UserFacts,
} from '../src/create/mysql-sql.ts'
import { passwordError } from '../src/create/mysql-words.ts'
import { privilegesOf } from '../src/create/mysql-words.ts'
import { passwordProblem } from '../../ui/src/create/password.ts'

/*
 * The statements the New dialog's User form becomes, written on the server from its fields: the
 * login's name and host in backticks, the password as `<password>` wherever it is shown or
 * logged, and each database's name in a grant escaped as the server reads it.
 */

const ROOT = 'GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION'

const MYSQL: UserFacts = {
  product: 'MySQL',
  version: '8.4.3',
  user: 'root@172.17.0.1',
  currentUser: 'root@%',
  validation: [],
  collations: new Map([['utf8mb4_0900_ai_ci', 'utf8mb4']]),
  schemata: ['shop', 'shop_eu', '50%', 'a\\b', 'a\\_b', 'Blog'],
  grants: [ROOT],
  partialRevokes: false,
  lowerCaseTableNames: 0,
  activeRoles: false,
}
const MARIADB: UserFacts = { ...MYSQL, product: 'MariaDB', version: '11.4.4' }

interface Fields {
  name?: unknown
  host?: unknown
  database?: unknown
  grants?: unknown
}

const user = ({ name = 'app', host = '%', database = false, grants = [] }: Fields = {}) =>
  userMake({ kind: 'user', name, host, database, grants })

const plan = (fields: Fields = {}, facts: UserFacts = MYSQL) => planUser(user(fields), facts)

/** What `make` is refused with: a 400, and its message. */
function refusal(make: () => unknown): string {
  try {
    make()
  } catch (error) {
    expect(error).toBeInstanceOf(DbAdminError)
    expect((error as DbAdminError).status).toBe(400)
    return (error as Error).message
  }
  throw new Error('It was taken')
}

const ALL_MYSQL = privilegesOf('MySQL', '8.4.3').map((p) => p.name)

describe('a new user’s statements', () => {
  it('is CREATE USER alone, the name and host in backticks and `<password>` for the password', () => {
    expect(plan({ name: 'app', host: '10.0.0.5' }).statements).toEqual([
      'CREATE USER `app`@`10.0.0.5` IDENTIFIED BY <password>',
    ])
  })

  it('is CREATE USER, the database of its name, then the GRANTs, on MySQL', () => {
    const grants = [{ database: 'shop', privileges: ['SELECT'] }]
    expect(plan({ name: 'app', database: true, grants }).statements).toEqual([
      'CREATE USER `app`@`%` IDENTIFIED BY <password>',
      'CREATE DATABASE `app`',
      'GRANT ALL PRIVILEGES ON `app`.* TO `app`@`%`',
      'GRANT SELECT ON `shop`.* TO `app`@`%`',
    ])
  })

  it('sends MariaDB the hash, and adds NO_AUTO_CREATE_USER to the session before the GRANTs', () => {
    const grants = [{ database: 'shop', privileges: ['SELECT', 'INSERT'] }]
    expect(plan({ name: 'app', database: true, grants }, MARIADB).statements).toEqual([
      'CREATE USER `app`@`%` IDENTIFIED BY PASSWORD <password>',
      'CREATE DATABASE `app`',
      "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER')",
      'GRANT ALL PRIVILEGES ON `app`.* TO `app`@`%`',
      'GRANT SELECT, INSERT ON `shop`.* TO `app`@`%`',
    ])
    // With nothing granted, the session is left as it is.
    expect(plan({ name: 'app' }, MARIADB).statements).toEqual([
      'CREATE USER `app`@`%` IDENTIFIED BY PASSWORD <password>',
    ])
  })

  it('sends MariaDB the text where a password-validation plugin is active, and the Review says its logs keep it', () => {
    const facts = { ...MARIADB, validation: ['simple_password_check'] }
    const built = plan({ name: 'app' }, facts)
    expect(built.statements).toEqual(['CREATE USER `app`@`%` IDENTIFIED BY <password>'])
    expect(built.notes).toContainEqual({
      message:
        'This MariaDB checks passwords (simple_password_check), and a check refuses a hash: the password goes as text, and the server’s logs keep it (its binary log, general log and process list).',
    })
    expect(built.secret).toEqual({
      at: 0,
      head: 'CREATE USER `app`@`%` IDENTIFIED BY',
      hash: false,
    })
    expect(plan({ name: 'app' }, MARIADB).secret).toEqual({
      at: 0,
      head: 'CREATE USER `app`@`%` IDENTIFIED BY PASSWORD',
      hash: true,
    })
  })

  it('is never IF NOT EXISTS or OR REPLACE: a login or a database that is there is the server’s to refuse', () => {
    for (const facts of [MYSQL, MARIADB]) {
      const grants = [{ database: 'shop', privileges: ['SELECT'] }]
      for (const statement of plan({ database: true, grants }, facts).statements) {
        expect(statement).not.toMatch(/IF NOT EXISTS|OR REPLACE/i)
      }
    }
  })

  it('quotes any name and host as names, and never writes the password into a statement shown', () => {
    const cases: [string, string, string][] = [
      ["it's", '%', "`it's`@`%`"],
      ['we`ird', 'localhost', '`we``ird`@`localhost`'],
      ['back\\slash', '192.168.1.%', '`back\\slash`@`192.168.1.%`'],
      ['日本語', '::1', '`日本語`@`::1`'],
      ['a@b', 'db-host.example.com', '`a@b`@`db-host.example.com`'],
      [
        'x`; DROP USER root; --',
        '10.0.0.0/255.255.255.0',
        '`x``; DROP USER root; --`@`10.0.0.0/255.255.255.0`',
      ],
    ]
    for (const [name, host, account] of cases) {
      expect(plan({ name, host }).statements, name).toEqual([
        `CREATE USER ${account} IDENTIFIED BY <password>`,
      ])
    }
  })

  it('writes the privileges in the table’s order, and ALL PRIVILEGES for every one', () => {
    const grants = [
      { database: 'shop', privileges: ['DELETE', 'SELECT', 'LOCK TABLES', 'INSERT'] },
      { database: 'Blog', privileges: [...ALL_MYSQL].reverse() },
    ]
    expect(plan({ grants }).statements.slice(1)).toEqual([
      'GRANT SELECT, INSERT, DELETE, LOCK TABLES ON `shop`.* TO `app`@`%`',
      'GRANT ALL PRIVILEGES ON `Blog`.* TO `app`@`%`',
    ])
    // MariaDB's table has two more: MySQL's eighteen are not all of them there.
    const mariadb = plan({ grants: [{ database: 'shop', privileges: ALL_MYSQL }] }, MARIADB)
    expect(mariadb.statements.at(-1)).toMatch(/^GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, /)
    const every = privilegesOf('MariaDB', '11.4.4').map((p) => p.name)
    expect(
      plan({ grants: [{ database: 'shop', privileges: every }] }, MARIADB).statements.at(-1),
    ).toBe('GRANT ALL PRIVILEGES ON `shop`.* TO `app`@`%`')
  })
})

describe('a database’s name in a grant', () => {
  it('has `\\`, `_` and `%` escaped where the server reads it as a pattern', () => {
    expect(grantName('shop_eu', false)).toBe('`shop\\_eu`')
    expect(grantName('50%', false)).toBe('`50\\%`')
    expect(grantName('a\\b', false)).toBe('`a\\\\b`')
    // The backslash first: `a\_b` is a backslash and an underscore, each itself.
    expect(grantName('a\\_b', false)).toBe('`a\\\\\\_b`')
    expect(grantName('we`ird_x', false)).toBe('`we``ird\\_x`')
  })

  it('goes as it is under MySQL’s partial_revokes, where it is a name and no pattern', () => {
    expect(grantName('shop_eu', true)).toBe('`shop_eu`')
    expect(grantName('a\\_b', true)).toBe('`a\\_b`')
  })

  it('is written so in the GRANTs, and the Review warns where partial_revokes is on', () => {
    const grants = [
      { database: 'shop_eu', privileges: ['SELECT'] },
      { database: 'a\\_b', privileges: ['SELECT'] },
    ]
    expect(plan({ grants }).statements.slice(1)).toEqual([
      'GRANT SELECT ON `shop\\_eu`.* TO `app`@`%`',
      'GRANT SELECT ON `a\\\\\\_b`.* TO `app`@`%`',
    ])
    expect(plan({ grants }, MARIADB).statements.slice(2)).toEqual([
      'GRANT SELECT ON `shop\\_eu`.* TO `app`@`%`',
      'GRANT SELECT ON `a\\\\\\_b`.* TO `app`@`%`',
    ])
    const on = plan({ grants }, { ...MYSQL, partialRevokes: true })
    expect(on.statements.slice(1)).toEqual([
      'GRANT SELECT ON `shop_eu`.* TO `app`@`%`',
      'GRANT SELECT ON `a\\_b`.* TO `app`@`%`',
    ])
    const warning =
      'partial_revokes is on, so each database’s name is granted as it is. Should it be turned off, the `_` and `%` in shop_eu, a\\_b become wildcards, and these grants cover other databases too (shop_eu would cover shopXeu).'
    expect(on.notes).toContainEqual({ message: warning })
    expect(plan({ grants }).notes.map((n) => n.message)).not.toContain(warning)
    // Names with no wildcard in them need no warning.
    const plain = plan(
      { grants: [{ database: 'shop', privileges: ['SELECT'] }] },
      { ...MYSQL, partialRevokes: true },
    )
    expect(plain.notes).toEqual([])
  })
})

describe('the password', () => {
  it('goes into the statement sent as a literal for the session’s quoting, or as MariaDB’s hash', () => {
    const secret = plan({ name: 'app' }).secret
    expect(sentStatement(secret, 'a\'b\\c"d', false)).toBe(
      "CREATE USER `app`@`%` IDENTIFIED BY 'a''b\\\\c\"d'",
    )
    expect(sentStatement(secret, 'a\'b\\c"d', true)).toBe(
      "CREATE USER `app`@`%` IDENTIFIED BY 'a''b\\c\"d'",
    )
    const hashed = plan({ name: 'app' }, MARIADB).secret
    expect(sentStatement(hashed, 'test', false)).toBe(
      "CREATE USER `app`@`%` IDENTIFIED BY PASSWORD '*94BDCEBE19083CE2A1F959FD02F964C7AF4CFC29'",
    )
  })

  it('is hashed as MariaDB’s mysql_native_password does: * and SHA1(SHA1(its UTF-8)) in capitals', () => {
    expect(nativeHash('test')).toBe('*94BDCEBE19083CE2A1F959FD02F964C7AF4CFC29')
    const twice = (text: string) => {
      const once = createHash('sha1').update(Buffer.from(text, 'utf8')).digest()
      return `*${createHash('sha1').update(once).digest('hex').toUpperCase()}`
    }
    for (const text of ["a'b\\c", 'pässwörd', '日本語-パス', '😀x']) {
      expect(nativeHash(text)).toBe(twice(text))
    }
  })

  it('is taken up to 128 characters, of any kind but control characters', () => {
    expect(passwordOf('x')).toBe('x')
    expect(passwordOf('😀'.repeat(128))).toBe('😀'.repeat(128))
    expect(passwordOf('a\'b\\c"d %_`;-- é')).toBe('a\'b\\c"d %_`;-- é')
  })

  it('is refused empty, longer than 128 characters, with a control character, or not text', () => {
    const refused = (value: unknown) => refusal(() => passwordOf(value))
    expect(refused('')).toBe('The password can’t be empty.')
    expect(refused('x'.repeat(129))).toBe('The password is 128 characters at most.')
    for (const control of ['\0', '\n', '\t', '\u007f', '\u0085']) {
      expect(refused(`ab${control}cd`)).toBe('The password can’t hold control characters.')
    }
    expect(refused('ab\ud800cd')).toBe('The password isn’t text: it holds half a character.')
    expect(refused(42)).toBe('"password" is the new user’s password, as text.')
  })

  it('is refused by the User form before the Review as here, in the same words', () => {
    // The form says it at the field; the server still refuses it, whatever sent it.
    const values = ['', 'x', 'x'.repeat(128), 'x'.repeat(129), '😀'.repeat(128), 'ab\ud800cd']
    values.push(...['\0', '\n', '\t', '\u007f', '\u0085', '\u2028'].map((c) => `ab${c}cd`))
    for (const value of values) {
      let server: string | null = null
      try {
        passwordOf(value)
      } catch (error) {
        server = (error as Error).message
      }
      expect(passwordProblem(value), JSON.stringify(value)).toBe(server)
    }
  })

  it('has fixed words for each refusal of the statement that holds it, never the server’s', () => {
    expect(passwordError(1396)).toBe(
      'The server has a login of this name at this host already, or won’t make it.',
    )
    expect(passwordError(1064)).toBe('The server refused it (error 1064).')
    expect(passwordError(1819)).toBe('The password doesn’t meet the server’s password policy.')
    expect(passwordError(1290)).toBe(
      'The server runs with an option that stops this statement: read-only, or a strict password check, which refuses a hash.',
    )
  })
})

describe('a new user’s fields', () => {
  it('are refused when the name is empty, too long, or holds what can’t be seen', () => {
    expect(refusal(() => user({ name: '' }))).toBe('A user’s name can’t be empty.')
    expect(refusal(() => user({ name: 'x'.repeat(129) }))).toBe(
      'A user’s name is 128 characters at most.',
    )
    expect(refusal(() => user({ name: 'app ' }))).toBe(
      'A user’s name can’t start or end with a space.',
    )
    for (const unseen of ['\0', '\n', '‮', '​', '­']) {
      expect(refusal(() => user({ name: `a${unseen}p` }))).toMatch(
        /^A user’s name can’t hold control, formatting or invisible characters/,
      )
    }
    expect(refusal(() => user({ name: 'app😀' }))).toMatch(
      /^A user’s name can’t hold a character beyond the Basic Multilingual Plane/,
    )
    expect(refusal(() => user({ name: 7 }))).toBe('"make.name" is the user’s name.')
  })

  it('are refused for a name longer than MySQL’s 32 characters, once the server is known', () => {
    const name = 'x'.repeat(33)
    expect(refusal(() => plan({ name }))).toBe('A user’s name is 32 characters at most on MySQL.')
    expect(plan({ name }, MARIADB).statements[0]).toContain(name)
    expect(plan({ name: 'x'.repeat(32) }).statements).toHaveLength(1)
  })

  it('are refused for the server’s own names, as a user’s or as a database’s', () => {
    for (const name of ['mysql', 'SYS', 'Information_Schema', 'performance_schema']) {
      expect(refusal(() => user({ name }))).toBe(
        `"${name}" is one of the server’s own names: the tool makes no login of it.`,
      )
    }
    for (const name of ['mysql.sys', 'mysql.session', 'mariadb.sys', 'MySQL.infoschema']) {
      expect(refusal(() => user({ name }))).toBe(
        `"${name}" is named like the server’s own logins: the tool makes no such login.`,
      )
    }
    expect(refusal(() => user({ grants: [{ database: 'Mysql', privileges: ['SELECT'] }] }))).toBe(
      '"Mysql" is one of the server’s own databases: the tool grants nothing on those.',
    )
  })

  it('are refused for the name the tool’s own login has, which a narrower host would lock out', () => {
    expect(refusal(() => plan({ name: 'root', host: '10.0.0.5' }))).toBe(
      '"root" is the name this connection signs in with: a login of that name at another host would take the tool’s own connections from there, and lock it out.',
    )
    // CURRENT_USER(), the account the server matched, counts too.
    const facts = { ...MYSQL, user: 'app@10.0.0.9', currentUser: 'shared@%' }
    expect(refusal(() => plan({ name: 'shared' }, facts))).toMatch(/^"shared" is the name/)
    expect(refusal(() => plan({ name: 'app' }, facts))).toMatch(/^"app" is the name/)
    // A name with an @ in it: USER() is split at its last.
    const at = { ...MYSQL, user: 'a@b@10.0.0.9', currentUser: 'a@b@%' }
    expect(refusal(() => plan({ name: 'a@b' }, at))).toMatch(/^"a@b" is the name/)
    expect(plan({ name: 'a' }, at).statements).toHaveLength(1)
  })

  it('are refused for a host that is empty, too long, or holds more than a host’s characters', () => {
    expect(refusal(() => user({ host: '' }))).toBe('A host can’t be empty.')
    expect(refusal(() => user({ host: 'h'.repeat(256) }))).toBe('A host is 255 characters at most.')
    for (const host of ["a'b", 'a b', 'a`b', 'a\\b', 'a\0b', 'é.example', 'a;b', 'a@b']) {
      expect(
        refusal(() => user({ host })),
        host,
      ).toBe('A host is a name, an address or a pattern: letters, digits and . - _ % : / only.')
    }
    expect(user({ host: 'h'.repeat(255) }).host).toHaveLength(255)
    expect(refusal(() => user({ host: 5 }))).toBe(
      '"make.host" is where the user signs in from: a host’s name, an address or a pattern.',
    )
  })

  it('are refused with a database of the name where the name can’t be a database’s', () => {
    expect(refusal(() => user({ name: 'x'.repeat(65), database: true }))).toBe(
      'A database’s name is 64 characters at most.',
    )
    expect(refusal(() => user({ name: '#mysql50#app', database: true }))).toBe(
      'A name that starts with #mysql50# is a file’s name to MariaDB, not a database’s.',
    )
    expect(user({ name: 'x'.repeat(65) }).name).toHaveLength(65)
    expect(refusal(() => user({ database: 'yes' }))).toBe('"make.database" is true or false.')
  })

  it('are refused with more than 16 rows, a database twice, or a row of nothing', () => {
    const rows = Array.from({ length: 17 }, (_, i) => ({
      database: `d${i}`,
      privileges: ['SELECT'],
    }))
    expect(refusal(() => user({ grants: rows }))).toBe('A user takes 16 databases’ grants at most.')
    expect(user({ grants: rows.slice(0, 16) }).grants).toHaveLength(16)
    expect(
      refusal(() =>
        user({
          grants: [
            { database: 'shop', privileges: ['SELECT'] },
            { database: 'shop', privileges: ['INSERT'] },
          ],
        }),
      ),
    ).toBe('"shop" is in two rows: one row a database.')
    expect(
      refusal(() =>
        user({
          name: 'app',
          database: true,
          grants: [{ database: 'app', privileges: ['SELECT'] }],
        }),
      ),
    ).toBe('"app" is the new database of the user’s name, which has every privilege already.')
    expect(refusal(() => user({ grants: [{ database: 'shop', privileges: [] }] }))).toBe(
      'Each row grants one privilege at least.',
    )
    expect(refusal(() => user({ grants: [{ database: 'shop' }] }))).toBe(
      'Each row is { database, privileges }: a database’s name, and the privileges’ names.',
    )
    expect(refusal(() => user({ grants: 'shop' }))).toBe(
      '"make.grants" is a list of { database, privileges }.',
    )
    expect(
      refusal(() => user({ grants: [{ database: 'shop', privileges: ['SELECT', 'SELECT'] }] })),
    ).toBe('"SELECT" is in a row twice.')
  })

  it('are refused for a grant on a database the server doesn’t list', () => {
    expect(refusal(() => plan({ grants: [{ database: 'nowhere', privileges: ['SELECT'] }] }))).toBe(
      'The server lists no database "nowhere" to grant on.',
    )
    // Exactly as listed: `blog` is not `Blog`.
    expect(refusal(() => plan({ grants: [{ database: 'blog', privileges: ['SELECT'] }] }))).toBe(
      'The server lists no database "blog" to grant on.',
    )
  })

  it('are refused for a privilege not in the server’s table', () => {
    const refusedOn = (privilege: string, facts = MYSQL) =>
      refusal(() => plan({ grants: [{ database: 'shop', privileges: [privilege] }] }, facts))
    for (const privilege of [
      'GRANT OPTION',
      'PROXY',
      'FILE',
      'SUPER',
      'CREATE USER',
      'ALL PRIVILEGES',
      'BACKUP_ADMIN',
      'select',
      'constructor',
      'toString',
      '__proto__',
    ]) {
      expect(refusedOn(privilege), privilege).toBe(
        `This server grants no "${privilege}" on a database here.`,
      )
    }
    expect(refusedOn('DELETE HISTORY')).toMatch(/no "DELETE HISTORY"/)
    expect(refusedOn('SHOW CREATE ROUTINE', { ...MARIADB, version: '11.2.6' })).toMatch(
      /no "SHOW CREATE ROUTINE"/,
    )
    const grants = [{ database: 'shop', privileges: ['DELETE HISTORY', 'SHOW CREATE ROUTINE'] }]
    expect(plan({ grants }, MARIADB).statements.at(-1)).toBe(
      'GRANT DELETE HISTORY, SHOW CREATE ROUTINE ON `shop`.* TO `app`@`%`',
    )
  })
})

describe('what the Review says of a new user', () => {
  it('says nothing where the grants allow it all, on MySQL', () => {
    const grants = [{ database: 'shop', privileges: ['SELECT'] }]
    expect(plan({ database: true, grants }).notes).toEqual([])
  })

  it('says MariaDB is sent the hash', () => {
    expect(plan({}, MARIADB).notes).toEqual([
      {
        message:
          'MariaDB is sent the password’s mysql_native_password hash, not the password: its logs and replicas get the hash alone.',
      },
    ])
  })

  it('says the server is likely to refuse where the login may make no login, or not pass a privilege on', () => {
    const facts = {
      ...MYSQL,
      grants: [
        'GRANT SELECT, INSERT ON `shop`.* TO `ana`@`%` WITH GRANT OPTION',
        'GRANT SELECT ON `Blog`.* TO `ana`@`%`',
      ],
    }
    const grants = [
      { database: 'shop', privileges: ['SELECT', 'DELETE'] },
      { database: 'Blog', privileges: ['SELECT'] },
    ]
    expect(plan({ grants }, facts).notes).toEqual([
      {
        message:
          'By its grants, the login may not make logins: that takes CREATE USER, or INSERT on everything.',
        refusal: true,
      },
      { message: 'By its grants, the login may not pass on DELETE on "shop".', refusal: true },
      { message: 'By its grants, the login may not pass on SELECT on "Blog".', refusal: true },
    ])
  })

  it('says what it says of a new database for the one of the user’s name, and whether all may be passed on there', () => {
    const facts = {
      ...MYSQL,
      grants: ['GRANT CREATE USER ON *.* TO `ana`@`%`', 'GRANT CREATE ON `app%`.* TO `ana`@`%`'],
    }
    expect(plan({ name: 'app2', database: true }, facts).notes).toEqual([
      {
        message: 'By its grants, the login may not pass on every privilege on "app2".',
        refusal: true,
      },
    ])
    const taken = { ...MYSQL, schemata: ['App'], lowerCaseTableNames: 1 }
    expect(plan({ name: 'app', database: true }, taken).notes).toEqual([
      { message: 'The server lists a database named "App" already.', refusal: true },
    ])
    expect(plan({ name: 'App2', database: true }, { ...taken, schemata: [] }).notes).toEqual([
      {
        message: 'This server keeps databases’ names in lower case: it lists this one as "app2".',
      },
    ])
  })

  it('says it can’t tell where the grants couldn’t be read', () => {
    expect(plan({ database: true }, { ...MYSQL, grants: null }).notes).toEqual([
      { message: 'The login’s grants couldn’t be read: whether the server takes it isn’t known.' },
    ])
  })
})
