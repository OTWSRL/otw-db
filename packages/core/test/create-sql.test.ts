import { describe, expect, it } from 'vitest'
import { DbAdminError } from '../src/errors.ts'
import { databaseMake, planDatabase, type DatabaseFacts } from '../src/create/mysql-sql.ts'

/*
 * The statements the New dialog's Database form becomes, written on the server from its fields:
 * a name in backticks, and a collation and its character set as the server's own rows spell
 * them. Nothing the browser sends is written in as it came but the name, quoted.
 */

const FACTS: DatabaseFacts = {
  collations: new Map([
    ['utf8mb4_0900_ai_ci', 'utf8mb4'],
    ['utf8mb4_bin', 'utf8mb4'],
    ['latin1_swedish_ci', 'latin1'],
  ]),
  schemata: ['blog', 'Shop'],
  grants: ['GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION'],
  partialRevokes: false,
  lowerCaseTableNames: 0,
  activeRoles: false,
}

const make = (name: unknown, collation: unknown = 'utf8mb4_0900_ai_ci') =>
  databaseMake({ kind: 'database', name, collation })

/** What databaseMake refuses `name` with: a 400, and its message. */
function refusal(name: unknown): string {
  try {
    make(name)
  } catch (error) {
    expect(error).toBeInstanceOf(DbAdminError)
    expect((error as DbAdminError).status).toBe(400)
    return (error as Error).message
  }
  throw new Error(`${JSON.stringify(name)} was taken`)
}

describe('a new database’s statement', () => {
  it('is CREATE DATABASE with the name in backticks, its character set and collation', () => {
    expect(planDatabase(make('shop2'), FACTS).statements).toEqual([
      'CREATE DATABASE `shop2` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci',
    ])
    expect(planDatabase(make('old', 'latin1_swedish_ci'), FACTS).statements).toEqual([
      'CREATE DATABASE `old` CHARACTER SET latin1 COLLATE latin1_swedish_ci',
    ])
  })

  it('quotes any name as a name: backticks doubled, and quotes, backslashes and SQL left as they are', () => {
    const cases: [string, string][] = [
      ['we`ird', '`we``ird`'],
      ['``', '``````'],
      ["it's", "`it's`"],
      ['back\\slash', '`back\\slash`'],
      ['dq"x', '`dq"x`'],
      ['50%_off', '`50%_off`'],
      ['a b', '`a b`'],
      ['x`; DROP DATABASE y; --', '`x``; DROP DATABASE y; --`'],
      ['/* c */', '`/* c */`'],
      ['日本語', '`日本語`'],
      ['café', '`café`'],
      ['two  spaces', '`two  spaces`'],
      ['x'.repeat(64), `\`${'x'.repeat(64)}\``],
    ]
    for (const [name, quoted] of cases) {
      expect(planDatabase(make(name), FACTS).statements, name).toEqual([
        `CREATE DATABASE ${quoted} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
      ])
    }
  })

  it('is never IF NOT EXISTS or OR REPLACE: a name that is taken is the server’s to refuse', () => {
    const [statement] = planDatabase(make('blog'), FACTS).statements
    expect(statement).not.toMatch(/IF NOT EXISTS|OR REPLACE/i)
  })

  it('takes the collation’s spelling and character set from the server’s rows, never the request’s', () => {
    expect(planDatabase(make('shop2', 'UTF8MB4_BIN'), FACTS).statements).toEqual([
      'CREATE DATABASE `shop2` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
    ])
    for (const collation of ['utf8mb4_klingon_ci', 'utf8mb4_bin; DROP DATABASE blog', '', 'bin']) {
      expect(() => planDatabase(make('shop2', collation), FACTS), collation).toThrow(
        expect.objectContaining({ status: 400, code: 'bad-request' }),
      )
    }
    expect(() => planDatabase(make('shop2', 'utf8mb4_klingon_ci'), FACTS)).toThrow(
      'The server has no collation "utf8mb4_klingon_ci".',
    )
  })
})

describe('a new database’s name', () => {
  it('is refused when empty, longer than 64 characters, or starting or ending in a space', () => {
    expect(refusal('')).toBe('A database’s name can’t be empty.')
    expect(refusal('x'.repeat(65))).toBe('A database’s name is 64 characters at most.')
    // Any of Unicode's spaces: a no-break space looks like any other.
    for (const name of [
      'shop ',
      ' shop',
      'shop\u00a0',
      '\u00a0shop',
      '\u2002shop',
      'shop\u3000',
      '\u202fshop',
    ]) {
      expect(refusal(name), JSON.stringify(name)).toBe(
        'A database’s name can’t start or end with a space.',
      )
    }
    expect(refusal(42)).toBe('"make.name" is the database’s name.')
    expect(refusal(null)).toBe('"make.name" is the database’s name.')
  })

  it('is refused with NUL, control, bidirectional or zero-width characters, or beyond the BMP', () => {
    const unseen = [
      '\0',
      '\u0001',
      '\t',
      '\n',
      '\u007f',
      '\u0085',
      '\u061c',
      '\u200e',
      '\u200f',
      '\u202a',
      '\u202e',
      '\u2066',
      '\u2069',
      '\u200b',
      '\u200c',
      '\u200d',
      '\u2060',
      '\ufeff',
      // Shown as nothing, or as part of the letter before: a soft hyphen, variation selectors,
      // the deprecated format characters, a combining grapheme joiner, Hangul fillers, Mongolian
      // selectors, the invisible operators, interlinear annotations.
      '\u00ad',
      '\ufe00',
      '\ufe0f',
      '\u206a',
      '\u206f',
      '\u034f',
      '\u115f',
      '\u3164',
      '\u180b',
      '\u180e',
      '\u2061',
      '\u2064',
      '\ufff9',
      '\u0600',
    ]
    for (const char of unseen) {
      expect(refusal(`sh${char}op`), JSON.stringify(char)).toBe(
        'A database’s name can’t hold control, formatting or invisible characters (bidirectional marks, zero-width spaces, soft hyphens): they can’t be told apart, or read.',
      )
    }
    expect(refusal('shop😀')).toBe(
      'A database’s name can’t hold a character beyond the Basic Multilingual Plane (an emoji, say): MySQL keeps names in utf8mb3.',
    )
    // Half of such a character, which JSON can carry.
    expect(refusal('shop\ud83d')).toBe(
      'A database’s name can’t hold a character beyond the Basic Multilingual Plane (an emoji, say): MySQL keeps names in utf8mb3.',
    )
  })

  it('is refused when it is one of the server’s own, whatever its case', () => {
    for (const name of [
      'mysql',
      'MySQL',
      'sys',
      'SYS',
      'information_schema',
      'Information_Schema',
      'performance_schema',
      'PERFORMANCE_SCHEMA',
    ]) {
      expect(refusal(name), name).toBe(
        `"${name}" is one of the server’s own databases: the tool makes none of those.`,
      )
    }
  })

  it('is refused when MariaDB would read it as a file’s name', () => {
    expect(refusal('#mysql50#shop')).toBe(
      'A name that starts with #mysql50# is a file’s name to MariaDB, not a database’s.',
    )
    expect(refusal('#MYSQL50#shop')).toMatch(/^A name that starts with #mysql50#/)
  })

  it('is taken as it is otherwise: a space inside it, any letter, any punctuation', () => {
    for (const name of [
      'a b',
      'Ünïcödé',
      'e\u0301',
      'a.b',
      'a/b',
      'a\\b',
      'mysql2',
      'sys_',
      'x'.repeat(64),
    ]) {
      expect(make(name).name, name).toBe(name)
    }
  })
})

describe('what the Review says of a new database', () => {
  it('says nothing where the grants allow it and the server lists no such name', () => {
    expect(planDatabase(make('shop2'), FACTS).notes).toEqual([])
  })

  it('says the server is likely to refuse a name it lists already, ignoring case where it does', () => {
    expect(planDatabase(make('blog'), FACTS).notes).toEqual([
      { message: 'The server lists a database named "blog" already.', refusal: true },
    ])
    // Compared as the server compares names: exactly, unless lower_case_table_names says not.
    expect(planDatabase(make('shop'), FACTS).notes).toEqual([])
    const anyCase = { ...FACTS, lowerCaseTableNames: 2 }
    expect(planDatabase(make('SHOP'), anyCase).notes).toContainEqual({
      message: 'The server lists a database named "Shop" already.',
      refusal: true,
    })
  })

  it('says names are kept in lower case where the server keeps them so', () => {
    const lower = { ...FACTS, lowerCaseTableNames: 1 }
    expect(planDatabase(make('NewShop'), lower).notes).toEqual([
      {
        message:
          'This server keeps databases’ names in lower case: it lists this one as "newshop".',
      },
    ])
    expect(planDatabase(make('newshop'), lower).notes).toEqual([])
    // Compared ignoring case, but kept as made.
    expect(planDatabase(make('NewShop'), { ...FACTS, lowerCaseTableNames: 2 }).notes).toEqual([])
  })

  it('says the server is likely to refuse where the login’s grants don’t allow it', () => {
    const cpanel = {
      ...FACTS,
      grants: [
        'GRANT USAGE ON *.* TO `user`@`%`',
        'GRANT ALL PRIVILEGES ON `user\\_%`.* TO `user`@`%`',
      ],
    }
    expect(planDatabase(make('user_shop'), cpanel).notes).toEqual([])
    expect(planDatabase(make('shop'), cpanel).notes).toEqual([
      {
        message: 'By its grants, the login may not create a database named "shop".',
        refusal: true,
      },
    ])
    // With partial_revokes on, `user\_%` names one database, backslash and all.
    expect(planDatabase(make('user_shop'), { ...cpanel, partialRevokes: true }).notes).toEqual([
      {
        message: 'By its grants, the login may not create a database named "user_shop".',
        refusal: true,
      },
    ])
  })

  it('says it can’t tell where the grants couldn’t be read', () => {
    expect(planDatabase(make('shop2'), { ...FACTS, grants: null }).notes).toEqual([
      { message: 'The login’s grants couldn’t be read: whether the server takes it isn’t known.' },
    ])
  })
})
