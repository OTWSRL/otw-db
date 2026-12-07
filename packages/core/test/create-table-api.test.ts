import { createHash } from 'node:crypto'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import {
  ConnectionError,
  createDbAdmin,
  openDriver,
  type AuditEvent,
  type CreateDone,
  type CreateOptions,
  type CreatePlan,
  type DbAdmin,
  type DbAdminOptions,
  type Driver,
  type Importer,
} from '../src/index.ts'
import { columnTypesOf } from '../src/create/mysql-words.ts'

/*
 * New tables through the create API, on real servers: the table made reads back from the
 * server's own catalog with the columns, types, defaults, keys and AUTO_INCREMENT asked for;
 * what the tool refuses is refused before anything is sent; a connection pinned to its own
 * database makes tables there alone.
 */

/** What this file sets up once: the connection's database, another beside it, and logins. */
const FIXED = 'otw_ct_'
const DATABASE = `${FIXED}main`
const OTHER = `${FIXED}other`
/** ALL on this file's database by its name, and nothing else: it makes tables there. */
const APP = { user: `${FIXED}app`, password: 'app-pw' }
/** May read and add rows in this file's database, and nothing else. */
const CLERK = { user: `${FIXED}clerk`, password: 'clerk-pw' }
/** The tables each test makes start so, and are dropped after it. */
const MADE = 'ct_'

type Key = 'mysqlUrl' | 'mariadbUrl'
type Login = { user: string; password: string }

const sha256 = (statements: string[]) =>
  createHash('sha256').update(JSON.stringify(statements)).digest('hex')

function urlAt(base: string, login?: Login, database = ''): string {
  const url = new URL(base)
  url.pathname = `/${database}`
  if (login) {
    url.username = encodeURIComponent(login.user)
    url.password = encodeURIComponent(login.password)
  }
  return url.href
}

function call(path: string, body?: unknown, who = 'ana') {
  const headers: Record<string, string> = {
    host: 'example.com',
    'x-db-admin': '1',
    authorization: `Bearer ${who}`,
  }
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`http://example.com/db/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function refusal(response: Response) {
  const { error } = (await response.json()) as { error: { code: string; message: string } }
  return { status: response.status, code: error.code, message: error.message }
}

const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``

type Column = Record<string, unknown>

/** A column as the form sends one: NOT NULL, no default, unless `more` says otherwise. */
const column = (name: string, type: string, more: Column = {}): Column => ({
  name,
  type,
  nullable: false,
  default: { kind: 'none' },
  ...more,
})
const value = (text: string) => ({ default: { kind: 'value', value: text } })
/** The form's first row. */
const ID = column('id', 'BIGINT', { unsigned: true, autoIncrement: true })

describe.each([
  ['MySQL', 'mysqlUrl' as Key],
  ['MariaDB', 'mariadbUrl' as Key],
])('making a table with the create API, on %s', (product, key) => {
  const admins: DbAdmin[] = []
  let root: mysql.Connection
  const mariadb = product === 'MariaDB'

  function tool(options: Partial<DbAdminOptions> = {}) {
    const audit: AuditEvent[] = []
    const base = inject(key)
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'main', url: urlAt(base, undefined, DATABASE), access: 'write' },
        { name: 'nowhere', url: urlAt(base), access: 'write', tag: 'production' },
        { name: 'viewer', url: urlAt(base, undefined, DATABASE), access: 'read' },
        {
          name: 'pinned',
          url: urlAt(base, undefined, DATABASE),
          access: 'write',
          databases: 'one',
        },
        { name: 'app', url: urlAt(base, APP, DATABASE), access: 'write' },
        // The app's login pinned to a database where it may create nothing.
        { name: 'app-other', url: urlAt(base, APP, OTHER), access: 'write', databases: 'one' },
        { name: 'clerk', url: urlAt(base, CLERK, DATABASE), access: 'write' },
      ],
      authorize: (request) => {
        const who = request.headers.get('authorization')?.replace('Bearer ', '')
        return who ? { id: who } : null
      },
      audit: (event) => void audit.push(event),
      ui: false,
      ...options,
    })
    admins.push(admin)
    return { admin, audit }
  }

  /** A tool's `driver` that counts what is asked, and hands each create's connection to `change`. */
  function counting(change: (importer: Importer) => void | Promise<void> = () => {}) {
    const opens = { importers: 0, queries: [] as string[] }
    const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
      const real = openDriver(connection)
      const open = real.importer!.bind(real)
      real.importer = async (options) => {
        opens.importers += 1
        const importer = await open(options)
        await change(importer)
        return importer
      }
      const query = real.query.bind(real)
      real.query = (sql, more) => {
        opens.queries.push(sql)
        return query(sql, more)
      }
      return real
    }
    return { opens, driver }
  }

  const table = (name: string, columns: Column[], more: Record<string, unknown> = {}) => ({
    kind: 'table',
    database: DATABASE,
    name,
    columns,
    primaryKey: ['id'],
    ...more,
  })

  const asking = (make: unknown, more: Record<string, unknown> = {}, connection = 'main') =>
    call('/create', { connection, make, ...more })

  async function planned(admin: DbAdmin, make: unknown, connection = 'main') {
    const response = await admin.fetch(asking(make, { dryRun: true }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreatePlan
  }

  async function made(admin: DbAdmin, make: unknown, connection = 'main') {
    const { plan } = await planned(admin, make, connection)
    const response = await admin.fetch(asking(make, { plan }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateDone
  }

  async function optionsOf(admin: DbAdmin, connection: string, lists = false) {
    const response = await admin.fetch(
      call(`/create-options?connection=${connection}${lists ? '&lists=1' : ''}`),
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateOptions
  }

  async function rows(sql: string, values: unknown[] = []) {
    const [found] = await root.query({ sql, values, rowsAsArray: true })
    return found as (string | number | null)[][]
  }

  /** The table's columns as the server's catalog has them: name, type, NULL, default, extra. */
  const columnsOf = (name: string, database = DATABASE) =>
    rows(
      'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [database, name],
    )

  /** The table's indexes: each column in each, whether it is unique, and any prefix. */
  const indexesOf = (name: string, database = DATABASE) =>
    rows(
      "SELECT IF(INDEX_NAME = 'PRIMARY', 'PRIMARY', 'own'), NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, COLUMN_NAME, SEQ_IN_INDEX",
      [database, name],
    )

  /** The tables named so in a database, exactly. */
  const tablesNamed = async (name: string, database = DATABASE) =>
    (
      await rows(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [database, name],
      )
    ).filter(([found]) => found === name)

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })
    for (const name of [DATABASE, OTHER]) {
      await root.query(`DROP DATABASE IF EXISTS ${name}`)
      await root.query(`CREATE DATABASE ${name}`)
    }
    for (const login of [APP, CLERK]) {
      await root.query(`DROP USER IF EXISTS '${login.user}'@'%'`)
      await root.query(`CREATE USER '${login.user}'@'%' IDENTIFIED BY '${login.password}'`)
    }
    await root.query(`GRANT ALL PRIVILEGES ON \`otw\\_ct\\_main\`.* TO '${APP.user}'@'%'`)
    await root.query(`GRANT SELECT ON \`otw\\_ct\\_other\`.* TO '${APP.user}'@'%'`)
    await root.query(`GRANT SELECT, INSERT ON \`otw\\_ct\\_main\`.* TO '${CLERK.user}'@'%'`)
  })

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    for (const database of [DATABASE, OTHER]) {
      const made = await rows(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
        [database],
      )
      for (const [name] of made)
        await root.query(`DROP TABLE ${quote(database)}.${quote(String(name))}`)
    }
  })

  afterAll(async () => {
    for (const name of [DATABASE, OTHER]) await root.query(`DROP DATABASE IF EXISTS ${name}`)
    for (const login of [APP, CLERK]) await root.query(`DROP USER IF EXISTS '${login.user}'@'%'`)
    await root.end()
  })

  describe('who may', () => {
    it('refuses a read viewer before asking anything, and logs nothing', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const make = table(`${MADE}viewer`, [ID])
      for (const request of [
        call('/create-options?connection=viewer&lists=1'),
        asking(make, { dryRun: true }, 'viewer'),
        asking(make, { plan: 'a'.repeat(64) }, 'viewer'),
      ]) {
        expect(await refusal(await admin.fetch(request))).toEqual({
          status: 403,
          code: 'read-only',
          message: 'Creating needs write access, and connection "viewer" is read-only.',
        })
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
    })
  })

  describe('what the dialog is offered', () => {
    it('is a table where the login may CREATE in a database, with the server’s types', async () => {
      const { admin } = tool()
      expect((await optionsOf(admin, 'main')).may).toEqual({
        database: true,
        user: true,
        table: true,
      })
      // ALL on its own database, which is there: tables there, and no database of its own.
      expect((await optionsOf(admin, 'app')).may).toEqual({
        database: false,
        user: false,
        table: true,
      })
      expect((await optionsOf(admin, 'clerk')).may).toEqual({
        database: false,
        user: false,
        table: false,
      })
      const { lists } = await optionsOf(admin, 'app', true)
      expect(lists!.types).toEqual(columnTypesOf(product, lists!.version))
      expect(lists!.types.map((t) => t.name)).toEqual(
        expect.arrayContaining(mariadb ? ['INT', 'JSON', 'UUID'] : ['INT', 'JSON']),
      )
      if (!mariadb) expect(lists!.types.map((t) => t.name)).not.toContain('UUID')
      // What it may do in each database it sees: CREATE in its own alone.
      const where = Object.fromEntries(
        lists!.databases.map((d) => [d.name, d.privileges.includes('CREATE')]),
      )
      expect(where).toEqual({ [DATABASE]: true, [OTHER]: false })
      // And each one's character set, which a VARCHAR's length is held to in the form.
      expect(lists!.databases.map((d) => d.characterSet)).toEqual([
        { name: 'utf8mb4', bytes: 4 },
        { name: 'utf8mb4', bytes: 4 },
      ])
    })

    it('is a table in its own database alone on a connection pinned there, by its grants there', async () => {
      const { admin } = tool()
      expect((await optionsOf(admin, 'pinned')).may).toEqual({
        database: false,
        user: false,
        table: true,
      })
      const pinned = await optionsOf(admin, 'pinned', true)
      expect(pinned.may).toEqual({ database: false, user: false, table: true })
      expect(pinned.lists!.databases.map((d) => d.name)).toEqual([DATABASE])
      // The login may CREATE in another database, and not in its own: nothing to make there.
      expect((await optionsOf(admin, 'app-other')).may).toEqual({
        database: false,
        user: false,
        table: false,
      })
      expect((await optionsOf(admin, 'app-other', true)).may.table).toBe(false)
    })
  })

  describe('a dry run', () => {
    it('answers the statement and its plan, and makes nothing', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}dry`
      const answer = await planned(
        admin,
        table(name, [ID, column('title', 'VARCHAR', { length: 80 })]),
      )
      expect(answer).toEqual({
        statements: [
          `CREATE TABLE \`${DATABASE}\`.\`${name}\` (\n  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,\n  \`title\` VARCHAR(80) NOT NULL,\n  PRIMARY KEY (\`id\`)\n)`,
        ],
        plan: sha256(answer.statements),
        notes: [],
      })
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
      expect(await tablesNamed(name)).toEqual([])
    })

    it('says the server is likely to refuse a name the database has, or a database the grants don’t cover', async () => {
      const { admin } = tool()
      const name = `${MADE}taken`
      await root.query(`CREATE TABLE ${DATABASE}.${name} (a INT)`)
      expect((await planned(admin, table(name, [ID]))).notes).toEqual([
        { message: `"${DATABASE}" has a table or view named "${name}" already.`, refusal: true },
      ])
      const done = await made(admin, table(name, [ID]))
      expect(done.outcomes).toEqual([
        expect.objectContaining({
          state: 'refused',
          error: expect.objectContaining({ errno: 1050 }),
        }),
      ])
      expect(done).not.toHaveProperty('table')
      const elsewhere = table(`${MADE}elsewhere`, [ID], { database: OTHER })
      expect((await planned(admin, elsewhere, 'app')).notes).toEqual([
        {
          message: `By its grants, the login may not create a table in "${OTHER}".`,
          refusal: true,
        },
      ])
      const refused = await made(admin, elsewhere, 'app')
      expect(refused.outcomes[0]).toMatchObject({ state: 'refused', error: { errno: 1142 } })
      expect(await tablesNamed(`${MADE}elsewhere`, OTHER)).toEqual([])
    })
  })

  describe('a request the tool won’t run', () => {
    it('is refused before anything is asked of the server, and nothing is logged', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}refused`
      const cases: [unknown, string][] = [
        [table(name, [], { primaryKey: [] }), 'A table has one column at least.'],
        [
          table(
            name,
            Array.from({ length: 101 }, (_, i) => column(`c${i}`, 'INT')),
            { primaryKey: [] },
          ),
          'A table made here has 100 columns at most.',
        ],
        [
          table(name, [ID, column('ID2', 'INT'), column('id2', 'INT')]),
          'Two columns are named "id2": a name once, whatever its case.',
        ],
        [
          table(name, [{ ...ID, nullable: true }]),
          'Column "id" is in the primary key, which takes no NULL: make it NOT NULL.',
        ],
        [
          table(name, [{ ...ID, ...value('1') }]),
          'Column "id": AUTO_INCREMENT takes no default: it is given the next number.',
        ],
        [
          table(name, [column('a', 'INT'), ID], { primaryKey: ['a', 'id'] }),
          'Column "id" is AUTO_INCREMENT, so it comes first in a key: first in the primary key, or with an index of its own.',
        ],
        [
          table(name, [ID, column('n', 'INT', { autoIncrement: true, index: 'unique' })]),
          'A table has one AUTO_INCREMENT column at most.',
        ],
        [
          table(name, [ID, column('t', 'TEXT', { index: 'index' })]),
          'Column "t": TEXT takes no index here: MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.',
        ],
        [
          table(name, [ID, column('v', 'VARCHAR', { length: 769, index: 'unique' })]),
          'Column "v": a VARCHAR over 768 characters takes no index here: MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.',
        ],
        [
          table(name, [ID, column('e', 'ENUM', { values: ['a', 'b'], ...value('c') })]),
          'Column "e": its default is none of its values.',
        ],
        [
          table(name, [ID, column('n', 'INT', value('ten'))]),
          'Column "n": its default isn’t a whole number from -2147483648 to 2147483647.',
        ],
        [
          table(name, [ID, column('d', 'DATE', { default: { kind: 'now' } })]),
          'Column "d": now is a default for DATETIME and TIMESTAMP alone.',
        ],
        [
          table(name, [ID], { database: 'mysql' }),
          '"mysql" is one of the server’s own databases: the tool makes no table there.',
        ],
        [table('', [ID]), 'A table’s name can’t be empty.'],
        [table(name, [ID, column('x', 'BIT')]), 'Column "x": the tool knows no type "BIT".'],
        [
          table(name, [
            column('id', 'INT'),
            column('n', 'INT', { nullable: true, autoIncrement: true, index: 'index' }),
          ]),
          'Column "n": AUTO_INCREMENT takes no NULL, which the server takes away unsaid: make it NOT NULL.',
        ],
        [
          table(name, [ID, column('v', 'VARCHAR', { length: 9, ...value('x\ud800y') })]),
          'Column "v": its default isn’t text: it holds half a character.',
        ],
        [
          table(name, [ID, column('e', 'ENUM', { values: ['a\udc00'] })]),
          'Column "e": a value of ENUM isn’t text: it holds half a character.',
        ],
        [
          table(name, [ID, column('j', 'JSON', { nullable: true, ...value('1e400') })]),
          'Column "j": its default holds a number beyond a double’s range, which the server’s JSON refuses.',
        ],
        [
          table(name, [ID, column('j', 'JSON', { nullable: true, ...value('"\\ud800"') })]),
          'Column "j": its default holds half a character, escaped, which the server’s JSON refuses.',
        ],
      ]
      for (const [make, message] of cases) {
        expect(await refusal(await admin.fetch(asking(make, { dryRun: true }))), message).toEqual({
          status: 400,
          code: 'bad-request',
          message,
        })
      }
      expect(
        await refusal(
          await admin.fetch(asking(table(name, [ID]), { dryRun: true, password: 'x' })),
        ),
      ).toEqual({
        status: 400,
        code: 'bad-request',
        message: 'A table takes no "password".',
      })
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
    })

    it('is refused once the server is asked, before anything is sent: a type it lacks, a database it doesn’t list', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}asked`
      const lacking = table(name, [ID, column('u', mariadb ? 'INT' : 'UUID')])
      if (!mariadb) {
        expect(await refusal(await admin.fetch(asking(lacking, { dryRun: true })))).toEqual({
          status: 400,
          code: 'bad-request',
          message: 'Column "u": this server has no type UUID.',
        })
      }
      expect(
        await refusal(
          await admin.fetch(
            asking(table(name, [ID], { database: `${FIXED}nowhere` }), { dryRun: true }),
          ),
        ),
      ).toEqual({
        status: 400,
        code: 'bad-request',
        message: `The server lists no database "${FIXED}nowhere" to make a table in.`,
      })
      const deep = (depth: number) => '['.repeat(depth) + ']'.repeat(depth)
      const most = mariadb ? 31 : 100
      expect(
        await refusal(
          await admin.fetch(
            asking(
              table(name, [ID, column('j', 'JSON', { nullable: true, ...value(deep(most + 1)) })]),
              {
                dryRun: true,
              },
            ),
          ),
        ),
      ).toEqual({
        status: 400,
        code: 'bad-request',
        message: `Column "j": its default is nested ${most + 1} deep, and ${product}’s JSON is ${most} deep at most.`,
      })
      expect(
        await refusal(
          await admin.fetch(
            asking(table(name, [ID, column('v', 'VARCHAR', { length: 16384 })]), { dryRun: true }),
          ),
        ),
      ).toEqual({
        status: 400,
        code: 'bad-request',
        message: `Column "v": in utf8mb4, the character set of "${DATABASE}", a VARCHAR holds 16383 characters at most: 4 bytes each, and a row holds 65535.`,
      })
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
    })

    it('is a table outside its own database on a pinned connection, asked of nothing', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      for (const database of [OTHER, `${DATABASE}x`]) {
        const response = await admin.fetch(
          asking(table(`${MADE}pin`, [ID], { database }), { dryRun: true }, 'pinned'),
        )
        expect(await refusal(response)).toEqual({
          status: 400,
          code: 'one-database',
          message: 'Connection "pinned" opens its own database only: it makes no table in another.',
        })
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
      // Its own name in another case is another database where the server compares names as written.
      const cased = await admin.fetch(
        asking(
          table(`${MADE}pin`, [ID], { database: DATABASE.toUpperCase() }),
          { dryRun: true },
          'pinned',
        ),
      )
      expect((await refusal(cased)).code).toBe('one-database')
      expect(opens.importers).toBe(0)
      // There, it makes one.
      const done = await made(admin, table(`${MADE}pin`, [ID]), 'pinned')
      expect(done).toMatchObject({ database: DATABASE, table: `${MADE}pin` })
    })

    it('is a plan one character off: nothing runs, nothing is logged', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const make = table(`${MADE}plan`, [ID])
      const { plan } = await planned(admin, make)
      const off = plan.slice(0, -1) + (plan.endsWith('0') ? '1' : '0')
      expect(await refusal(await admin.fetch(asking(make, { plan: off })))).toEqual({
        status: 409,
        code: 'plan-changed',
        message: 'The statements are not the ones shown: review them again.',
      })
      // Another column is another statement, under the plan of the first.
      const other = table(`${MADE}plan`, [ID, column('b', 'INT')])
      expect((await refusal(await admin.fetch(asking(other, { plan })))).code).toBe('plan-changed')
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
      expect(await tablesNamed(`${MADE}plan`)).toEqual([])
    })
  })

  describe('a run', () => {
    it('makes the table with each type, default and key asked for, as the server’s catalog reads it back', async () => {
      const { admin } = tool()
      const name = `${MADE}every`
      const columns = [
        ID,
        column('tiny', 'TINYINT', { unsigned: true, ...value('255') }),
        column('small', 'SMALLINT', { nullable: true, default: { kind: 'null' } }),
        column('medium', 'MEDIUMINT', value('-8388608')),
        column('n', 'INT', { index: 'index' }),
        column('price', 'DECIMAL', { length: 8, scale: 2, ...value('12.50') }),
        column('ratio', 'DOUBLE', value('0.25')),
        column('f', 'FLOAT', { nullable: true }),
        column('day', 'DATE', value('2024-02-29')),
        column('at', 'TIME', { length: 2, ...value('10:00:00.5') }),
        column('made', 'DATETIME', { length: 3, default: { kind: 'now' }, onUpdateNow: true }),
        column('stamp', 'TIMESTAMP', { nullable: true, default: { kind: 'now' } }),
        column('yr', 'YEAR', value('2024')),
        column('code', 'CHAR', { length: 8, index: 'unique', ...value("it's") }),
        column('title', 'VARCHAR', { length: 768, index: 'index', ...value('a\\b') }),
        column('body', 'TEXT', value('hello')),
        column('state', 'ENUM', { values: ['new', 'old'], ...value('old') }),
        column('tags', 'SET', { values: ['x', 'y'], ...value('x,y') }),
        column('hash', 'BINARY', { length: 4, nullable: true }),
        column('blob', 'BLOB', { nullable: true, ...value('b') }),
        column('doc', 'JSON', { nullable: true, ...value('{"a": 1}') }),
      ]
      const done = await made(admin, table(name, columns))
      expect(done).toEqual({
        outcomes: [{ statement: expect.stringMatching(/^CREATE TABLE /), state: 'ran' }],
        database: DATABASE,
        table: name,
      })
      const int = (type: string, width: number) => (mariadb ? `${type}(${width})` : type)
      const now = (n = '') =>
        mariadb ? `current_timestamp(${n})` : n ? `CURRENT_TIMESTAMP(${n})` : 'CURRENT_TIMESTAMP'
      // MariaDB quotes a text default in the catalog; MySQL shows an expression's with its introducer.
      const text = (t: string) =>
        mariadb ? `'${t.replaceAll("'", "''").replaceAll('\\', '\\\\')}'` : t
      const expression = (t: string) => (mariadb ? `'${t}'` : `_utf8mb4\\'${t}\\'`)
      expect(await columnsOf(name)).toEqual([
        ['id', `${int('bigint', 20)} unsigned`, 'NO', null, 'auto_increment'],
        ['tiny', `${int('tinyint', 3)} unsigned`, 'NO', '255', ''],
        ['small', int('smallint', 6), 'YES', mariadb ? 'NULL' : null, ''],
        ['medium', int('mediumint', 9), 'NO', '-8388608', ''],
        ['n', int('int', 11), 'NO', null, ''],
        ['price', 'decimal(8,2)', 'NO', '12.50', ''],
        ['ratio', 'double', 'NO', '0.25', ''],
        ['f', 'float', 'YES', mariadb ? 'NULL' : null, ''],
        ['day', 'date', 'NO', text('2024-02-29'), ''],
        ['at', 'time(2)', 'NO', text('10:00:00.50'), ''],
        [
          'made',
          'datetime(3)',
          'NO',
          now('3'),
          mariadb
            ? 'on update current_timestamp(3)'
            : 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
        ],
        ['stamp', 'timestamp', 'YES', now(), mariadb ? '' : 'DEFAULT_GENERATED'],
        ['yr', mariadb ? 'year(4)' : 'year', 'NO', '2024', ''],
        ['code', 'char(8)', 'NO', text("it's"), ''],
        ['title', 'varchar(768)', 'NO', text('a\\b'), ''],
        ['body', 'text', 'NO', expression('hello'), mariadb ? '' : 'DEFAULT_GENERATED'],
        ['state', "enum('new','old')", 'NO', text('old'), ''],
        ['tags', "set('x','y')", 'NO', text('x,y'), ''],
        ['hash', 'binary(4)', 'YES', mariadb ? 'NULL' : null, ''],
        ['blob', 'blob', 'YES', expression('b'), mariadb ? '' : 'DEFAULT_GENERATED'],
        [
          'doc',
          mariadb ? 'longtext' : 'json',
          'YES',
          expression('{"a": 1}'),
          mariadb ? '' : 'DEFAULT_GENERATED',
        ],
      ])
      // Whole: no prefix, no hash.
      expect(await indexesOf(name)).toEqual([
        ['PRIMARY', 0, 1, 'id', null],
        ['own', 0, 1, 'code', null],
        ['own', 1, 1, 'n', null],
        ['own', 1, 1, 'title', null],
      ])
      // The defaults are what a row given none gets, and AUTO_INCREMENT numbers it.
      await root.query(`INSERT INTO ${DATABASE}.${name} (n) VALUES (7)`)
      const read = ['id', 'tiny', 'medium', 'price', 'ratio', 'day', 'yr', 'code', 'title', 'body']
      const more = ['state', 'tags', '`blob`', "JSON_EXTRACT(doc, '$.a')"]
      const asText = [...read, ...more].map((c) => `CAST(${c} AS CHAR)`).join(', ')
      expect(await rows(`SELECT ${asText} FROM ${DATABASE}.${name}`)).toEqual([
        [
          '1',
          '255',
          '-8388608',
          '12.50',
          '0.25',
          '2024-02-29',
          '2024',
          "it's",
          'a\\b',
          'hello',
          'old',
          'x,y',
          'b',
          '1',
        ],
      ])
    })

    it('makes a primary key of several columns, the AUTO_INCREMENT second in it with an index of its own', async () => {
      const { admin } = tool()
      const name = `${MADE}keys`
      const done = await made(
        admin,
        table(
          name,
          [
            column('shop', 'INT'),
            column('n', 'INT', { unsigned: true, autoIncrement: true, index: 'index' }),
          ],
          {
            primaryKey: ['shop', 'n'],
          },
        ),
      )
      expect(done.outcomes[0]!.state).toBe('ran')
      expect(await indexesOf(name)).toEqual([
        ['PRIMARY', 0, 2, 'n', null],
        ['PRIMARY', 0, 1, 'shop', null],
        ['own', 1, 1, 'n', null],
      ])
    })

    it('keeps names byte for byte, and quotes as the run’s own session reads strings, NO_BACKSLASH_ESCAPES or not', async () => {
      for (const noBackslashEscapes of [false, true]) {
        const { driver } = counting(async (importer) => {
          if (!noBackslashEscapes) return
          await importer.run(
            "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')",
            { timeoutMs: 10_000 },
          )
        })
        const { admin } = tool({ driver })
        const name = `${MADE}it's \`we\\ird\` ${noBackslashEscapes ? 'nbe' : 'usual'}`
        const odd = `c'ol\`\\ ${noBackslashEscapes}`
        const done = await made(
          admin,
          table(name, [ID, column(odd, 'VARCHAR', { length: 20, ...value("a\\'b\\\\") })]),
        )
        expect(done, name).toMatchObject({ database: DATABASE, table: name })
        expect(await tablesNamed(name)).toEqual([[name]])
        await root.query(`INSERT INTO ${DATABASE}.${quote(name)} () VALUES ()`)
        expect(await rows(`SELECT ${quote(odd)} FROM ${DATABASE}.${quote(name)}`)).toEqual([
          ["a\\'b\\\\"],
        ])
      }
    })

    it('opens nothing it can’t read back as the server lists it, and says why where the read failed', async () => {
      /** After the run, the server's list of tables answers `after` in its place. */
      const reading = (after: (sql: string) => Promise<never> | 'none' | null) => {
        let sent = false
        const { driver: counted } = counting((importer) => {
          const run = importer.run.bind(importer)
          importer.run = async (sql, options) => {
            const result = await run(sql, options)
            sent = true
            return result
          }
        })
        return (connection: Parameters<typeof openDriver>[0]): Driver => {
          const real = counted(connection)
          const query = real.query.bind(real)
          real.query = async (sql, more) => {
            const instead = sent && sql.includes('information_schema.TABLES') ? after(sql) : null
            if (instead === 'none') return { ...(await query(sql, more)), rows: [] }
            return instead ?? query(sql, more)
          }
          return real
        }
      }
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        // Not listed: made, as its outcome says, and nothing to open.
        const listedNot = tool({ driver: reading(() => 'none') }).admin
        const unlisted = await made(listedNot, table(`${MADE}unlisted`, [ID]))
        expect(unlisted).toEqual({
          outcomes: [expect.objectContaining({ state: 'ran' })],
        })
        const failing = tool({
          driver: reading(() =>
            Promise.reject(new ConnectionError('Could not connect to MySQL: read ECONNRESET')),
          ),
        }).admin
        const failed = await made(failing, table(`${MADE}unread`, [ID]))
        expect(failed).toEqual({
          outcomes: [expect.objectContaining({ state: 'ran' })],
          notes: [
            {
              message:
                'Its name couldn’t be read back as the server lists it: Could not connect to MySQL: read ECONNRESET',
            },
          ],
        })
        expect(await tablesNamed(`${MADE}unread`)).toEqual([[`${MADE}unread`]])
        expect(errors).toHaveBeenCalledWith(
          'otw-db: a table was made, and its name could not be read back',
          expect.any(ConnectionError),
        )
      } finally {
        errors.mockRestore()
      }
    })

    it('works on a connection whose URL names no database, tagged production', async () => {
      const { admin } = tool()
      const done = await made(admin, table(`${MADE}nowhere`, [ID]), 'nowhere')
      expect(done).toMatchObject({
        outcomes: [{ state: 'ran' }],
        database: DATABASE,
        table: `${MADE}nowhere`,
      })
    })

    it('logs the statement before it is sent, and its outcome after', async () => {
      const seen: AuditEvent[][] = []
      const audit: AuditEvent[] = []
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = (sql, options) => {
          // What the run sets in its own session first is no statement of the table's.
          if (sql.startsWith('CREATE TABLE')) seen.push([...audit])
          return run(sql, options)
        }
      })
      const { admin } = tool({ driver, audit: (event) => void audit.push(event) })
      const make = table(`${MADE}logged`, [ID])
      const { statements } = await planned(admin, make)
      await made(admin, make)
      const start = {
        viewer: 'ana',
        connection: 'main',
        action: 'create',
        statement: `${statements[0]};\n`,
        create: { step: 'start', make: 'table' },
      }
      expect(seen).toEqual([[expect.objectContaining(start)]])
      expect(audit).toEqual([
        expect.objectContaining(start),
        expect.objectContaining({
          statement: `${statements[0]}; -- ran\n`,
          create: { step: 'end', make: 'table', outcomes: ['ran'] },
        }),
      ])
    })

    it('logs each statement as it was sent, quoted for the run’s own session, the plan still the shown one’s', async () => {
      const ran: string[] = []
      const audit: AuditEvent[] = []
      // The SQL editor's session reads a backslash as an escape; the run's reads it as itself.
      const { driver } = counting(async (importer) => {
        await importer.run(
          "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')",
          { timeoutMs: 10_000 },
        )
        const run = importer.run.bind(importer)
        importer.run = (sql, options) => {
          if (sql.startsWith('CREATE TABLE')) ran.push(sql)
          return run(sql, options)
        }
      })
      const { admin } = tool({ driver, audit: (event) => void audit.push(event) })
      const name = `${MADE}sent`
      const make = table(name, [ID, column('v', 'VARCHAR', { length: 9, ...value('a\\nb') })])
      const { statements, plan } = await planned(admin, make)
      expect(statements[0]).toContain("DEFAULT 'a\\\\nb'")
      const done = await made(admin, make)
      expect(done.outcomes).toEqual([{ statement: statements[0], state: 'ran' }])
      expect(plan).toBe(sha256(statements))
      expect(ran).toHaveLength(1)
      expect(ran[0]).toContain("DEFAULT 'a\\nb'")
      expect(audit.map((event) => event.statement)).toEqual([`${ran[0]};\n`, `${ran[0]}; -- ran\n`])
      await root.query(`INSERT INTO ${DATABASE}.${quote(name)} () VALUES ()`)
      expect(await rows(`SELECT HEX(v) FROM ${DATABASE}.${quote(name)}`)).toEqual([['615C6E62']])
    })

    it('sends nothing of the table where its session won’t take STRICT_ALL_TABLES', async () => {
      const sent: string[] = []
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = async (sql, options) => {
          sent.push(sql)
          if (!sql.startsWith('SET SESSION sql_mode')) return run(sql, options)
          return {
            error: { errno: 1231, code: '42000', message: "Variable 'sql_mode' can't be set" },
          }
        }
      })
      const audit: AuditEvent[] = []
      const { admin } = tool({ driver, audit: (event) => void audit.push(event) })
      const make = table(`${MADE}loose`, [ID])
      const { plan, statements } = await planned(admin, make)
      expect(await refusal(await admin.fetch(asking(make, { plan })))).toEqual({
        status: 502,
        code: 'connection-failed',
        message:
          "The run’s connection took no STRICT_ALL_TABLES (ERROR 1231 (42000): Variable 'sql_mode' can't be set), so nothing was sent.",
      })
      expect(sent).toEqual([
        "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',STRICT_ALL_TABLES')",
      ])
      expect(audit.map((event) => [event.statement, event.create?.outcomes])).toEqual([
        [`${statements[0]};\n`, undefined],
        [`${statements[0]}; -- not-run\n`, ['not-run']],
      ])
      expect(await tablesNamed(`${MADE}loose`)).toEqual([])
    })

    it('makes the longest VARCHAR one column holds in its database’s character set, and refuses a longer one at the dry run', async () => {
      const { admin } = tool()
      const sets = [
        ['latin1', 65532],
        ['utf8mb3', 21844],
        ['utf8mb4', 16383],
      ] as const
      try {
        for (const [set, most] of sets) {
          const database = `${FIXED}${set}`
          await root.query(`DROP DATABASE IF EXISTS ${database}`)
          await root.query(`CREATE DATABASE ${database} CHARACTER SET ${set}`)
          // Alone in its row, as no other column takes bytes of it.
          const longest = (length: number) =>
            table(`${MADE}long`, [column('v', 'VARCHAR', { length })], {
              database,
              primaryKey: [],
            })
          const done = await made(admin, longest(most), 'nowhere')
          expect(done.outcomes[0], set).toMatchObject({ state: 'ran' })
          expect(await columnsOf(`${MADE}long`, database), set).toEqual([
            ['v', `varchar(${most})`, 'NO', null, ''],
          ])
          const longer = await admin.fetch(asking(longest(most + 1), { dryRun: true }, 'nowhere'))
          expect((await refusal(longer)).message, set).toBe(
            set === 'latin1'
              ? 'Column "v": VARCHAR takes a length from 1 to 65532.'
              : `Column "v": in ${set}, the character set of "${database}", a VARCHAR holds ${most} characters at most: ${set === 'utf8mb3' ? 3 : 4} bytes each, and a row holds 65535.`,
          )
        }
      } finally {
        for (const [set] of sets) await root.query(`DROP DATABASE IF EXISTS ${FIXED}${set}`)
      }
    })

    it('makes a JSON default as deep as the server’s JSON goes, and the largest double: a row takes it', async () => {
      const { admin } = tool()
      const name = `${MADE}json`
      const depth = mariadb ? 31 : 100
      const deep = '['.repeat(depth) + '1' + ']'.repeat(depth)
      for (const [i, text] of [deep, '1.7976931348623157e308', '"\\ud83d\\ude00"'].entries()) {
        const done = await made(
          admin,
          table(`${name}_${i}`, [ID, column('j', 'JSON', { nullable: true, ...value(text) })]),
        )
        expect(done.outcomes[0], text.slice(0, 12)).toMatchObject({ state: 'ran' })
        await root.query(`INSERT INTO ${DATABASE}.${quote(`${name}_${i}`)} () VALUES ()`)
      }
    })

    it('runs two at once on a connection, with 10 asked at once', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const makes = Array.from({ length: 10 }, (_, i) => table(`${MADE}many_${i}`, [ID]))
      const plans: string[] = []
      for (const make of makes) plans.push((await planned(admin, make)).plan)
      const answers = await Promise.all(
        makes.map((make, i) => admin.fetch(asking(make, { plan: plans[i] }))),
      )
      expect(answers.filter((response) => response.status === 200)).toHaveLength(2)
      expect(opens.importers).toBe(2)
      for (const response of answers.filter((r) => r.status !== 200)) {
        expect((await refusal(response)).code).toBe('create-limit')
      }
    })
  })
})
