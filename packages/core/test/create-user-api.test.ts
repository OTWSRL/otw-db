import { createHash, randomBytes } from 'node:crypto'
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
import { nativeHash } from '../src/create/mysql-sql.ts'
import { scratchServer, type Scratch } from './scratch.ts'

/*
 * New users through the create API, on real servers: what is sent, what is shown and logged,
 * and what the new login can then do. The password is in no statement shown, no line logged, and
 * no answer; a refusal of its statement is told in the tool's own words.
 */

/** The databases and logins each test makes start so, and are dropped after it. */
const MADE = 'otw_cu_'
/** What this file sets up once: its connection's database, and logins that stay. */
const FIXED = 'otw_cf_'
const DATABASE = `${FIXED}main`
/** May make logins, and only read this file's database: it can pass nothing on. */
const MAKER = { user: `${FIXED}maker`, password: 'maker-pw' }
/** A login there before: the form's run must leave it as it was. */
const OLD = { user: `${FIXED}old`, password: 'old-pw' }
/** `_` is any one character in a grant's pattern, and `\_` an underscore: each read as a name. */
const PATTERNED = [`${FIXED}a_b`, `${FIXED}axb`, `${FIXED}a\\_b`, `${FIXED}a\\zb`]
/** A password with every character a string's quoting cares about, and one beyond ASCII. */
const AWKWARD = `pw'it''s\\x\\\\"%_\`é;--`

type Key = 'mysqlUrl' | 'mariadbUrl'
type Login = { user: string; password: string }

const sha256 = (statements: string[]) =>
  createHash('sha256').update(JSON.stringify(statements)).digest('hex')

/** The server's URL at `database` (or at none), as root or as `login`. */
function urlAt(base: string, login?: Login, database = ''): string {
  const url = new URL(base)
  url.pathname = `/${database}`
  if (login) {
    url.username = encodeURIComponent(login.user)
    url.password = encodeURIComponent(login.password)
  }
  return url.href
}

function call(
  path: string,
  body?: unknown,
  { who = 'ana', signal }: { who?: string; signal?: AbortSignal } = {},
) {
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
    ...(signal ? { signal } : {}),
  })
}

async function refusal(response: Response) {
  const { error } = (await response.json()) as { error: { code: string; message: string } }
  return { status: response.status, code: error.code, message: error.message }
}

/** Every 8-character piece of `secret`: none may show anywhere a password must not be. */
const windows = (secret: string) =>
  Array.from({ length: secret.length - 7 }, (_, i) => secret.slice(i, i + 8))

/**
 * A password as the form makes one, 24 characters of letters, digits and `-_.~`, one of each kind,
 * and this run's own: no earlier run's log holds a piece of it.
 */
function generated(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~'
  const random = [...randomBytes(20)].map((byte) => alphabet[byte % 64]).join('')
  return `Aa1-${random}`
}

/**
 * The create API over one server: a tool, its requests, and the server's own view of what was
 * made, read as root.
 */
function server(product: string, base: () => string) {
  const admins: DbAdmin[] = []
  let root: mysql.Connection

  const tool = (options: Partial<DbAdminOptions> = {}) => {
    const audit: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'main', url: urlAt(base(), undefined, DATABASE), access: 'write' },
        { name: 'nowhere', url: urlAt(base()), access: 'write', tag: 'production' },
        { name: 'viewer', url: urlAt(base(), undefined, DATABASE), access: 'read' },
        {
          name: 'pinned',
          url: urlAt(base(), undefined, DATABASE),
          access: 'write',
          databases: 'one',
        },
        { name: 'maker', url: urlAt(base(), MAKER, DATABASE), access: 'write' },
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
  const counting = (change: (importer: Importer) => void | Promise<void> = () => {}) => {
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

  const user = (name: string, fields: Record<string, unknown> = {}) => ({
    kind: 'user',
    name,
    host: '%',
    database: false,
    grants: [],
    ...fields,
  })

  const asking = (make: unknown, more: Record<string, unknown> = {}, connection = 'main') =>
    call('/create', { connection, make, ...more })

  async function planned(admin: DbAdmin, make: unknown, connection = 'main') {
    const response = await admin.fetch(asking(make, { dryRun: true }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreatePlan
  }

  async function made(admin: DbAdmin, make: unknown, password: string, connection = 'main') {
    const { plan } = await planned(admin, make, connection)
    const response = await admin.fetch(asking(make, { plan, password }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateDone
  }

  async function lists(admin: DbAdmin, connection = 'main') {
    const response = await admin.fetch(call(`/create-options?connection=${connection}&lists=1`))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateOptions
  }

  /** The logins named so, as the server keeps them: their names' bytes in hex, and their hosts. */
  async function logins(name: string): Promise<[string, string][]> {
    const [rows] = await root.query({
      sql: 'SELECT HEX(User), Host FROM mysql.user WHERE User = ? ORDER BY Host',
      values: [name],
      rowsAsArray: true,
    })
    return rows as [string, string][]
  }

  /** What signing in as `name` with `password` gives: the account the server took it for. */
  async function signIn(name: string, password: string, database?: string): Promise<string> {
    const url = new URL(base())
    const connection = await mysql.createConnection({
      host: url.hostname,
      port: Number(url.port),
      user: name,
      password,
      ...(database ? { database } : {}),
    })
    try {
      const [[[account]]] = (await connection.query({
        sql: 'SELECT CURRENT_USER()',
        rowsAsArray: true,
      })) as unknown as [[[string]]]
      return account
    } finally {
      await connection.end()
    }
  }

  /** The databases `name` sees with `password`, of those this file named `prefix…`. */
  async function seenBy(name: string, password: string, prefix = FIXED): Promise<string[]> {
    const url = new URL(base())
    const connection = await mysql.createConnection({
      host: url.hostname,
      port: Number(url.port),
      user: name,
      password,
    })
    try {
      const [rows] = await connection.query({ sql: 'SHOW DATABASES', rowsAsArray: true })
      return (rows as [string][])
        .map(([n]) => n)
        .filter((n) => n.startsWith(prefix))
        .sort()
    } finally {
      await connection.end()
    }
  }

  const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``

  async function setUp() {
    root = await mysql.createConnection({ uri: base().replace(/^mariadb:/, 'mysql:') })
    for (const name of [DATABASE, ...PATTERNED]) {
      await root.query(`DROP DATABASE IF EXISTS ${quote(name)}`)
      await root.query(`CREATE DATABASE ${quote(name)}`)
    }
    for (const login of [MAKER, OLD]) {
      await root.query(`DROP USER IF EXISTS '${login.user}'@'%'`)
      await root.query(`CREATE USER '${login.user}'@'%' IDENTIFIED BY '${login.password}'`)
      await root.query(`GRANT SELECT ON ${DATABASE}.* TO '${login.user}'@'%'`)
    }
    await root.query(`GRANT CREATE USER ON *.* TO '${MAKER.user}'@'%'`)
  }

  async function cleanUp() {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    const [users] = await root.query({
      sql: 'SELECT User, Host FROM mysql.user WHERE LEFT(User, 7) = ?',
      values: [MADE],
      rowsAsArray: true,
    })
    for (const [name, host] of users as [string, string][]) {
      await root.query('DROP USER ?@?', [name, host])
    }
    const [databases] = await root.query({
      sql: 'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE LEFT(SCHEMA_NAME, 7) = ?',
      values: [MADE],
      rowsAsArray: true,
    })
    for (const [name] of databases as [string][]) await root.query(`DROP DATABASE ${quote(name)}`)
  }

  async function tearDown() {
    for (const name of [DATABASE, ...PATTERNED]) {
      await root.query(`DROP DATABASE IF EXISTS ${quote(name)}`)
    }
    for (const login of [MAKER, OLD]) await root.query(`DROP USER IF EXISTS '${login.user}'@'%'`)
    await root.end()
  }

  return {
    product,
    tool,
    counting,
    user,
    asking,
    planned,
    made,
    lists,
    logins,
    signIn,
    seenBy,
    root: () => root,
    setUp,
    cleanUp,
    tearDown,
  }
}

const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex').toUpperCase()

describe.each([
  ['MySQL', 'mysqlUrl' as Key],
  ['MariaDB', 'mariadbUrl' as Key],
])('making a user with the create API, on %s', (product, key) => {
  const s = server(product, () => inject(key))
  const created =
    product === 'MariaDB' ? 'IDENTIFIED BY PASSWORD <password>' : 'IDENTIFIED BY <password>'

  beforeAll(() => s.setUp())
  afterEach(() => s.cleanUp())
  afterAll(() => s.tearDown())

  describe('who may', () => {
    it('refuses read viewers, and a connection pinned to its own database, before asking anything', async () => {
      const { opens, driver } = s.counting()
      const { admin, audit } = s.tool({ driver })
      const make = s.user(`${MADE}refused`)
      expect(await refusal(await admin.fetch(s.asking(make, { dryRun: true }, 'viewer')))).toEqual({
        status: 403,
        code: 'read-only',
        message: 'Creating needs write access, and connection "viewer" is read-only.',
      })
      expect(await refusal(await admin.fetch(s.asking(make, { dryRun: true }, 'pinned')))).toEqual({
        status: 400,
        code: 'one-database',
        message: 'Connection "pinned" opens its own database only: it makes no login.',
      })
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
    })
  })

  describe('what the dialog is offered', () => {
    it('lists the databases with what the login may pass on, the privileges, and where it connects from', async () => {
      const { admin } = s.tool()
      const { lists, may } = await s.lists(admin)
      expect(may.user).toBe(true)
      const every = lists!.privileges.map((p) => p.name)
      expect(every.slice(0, 4)).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      expect(every).toHaveLength(product === 'MariaDB' ? 20 : 18)
      expect(lists!.databases).toContainEqual({
        name: DATABASE,
        privileges: every,
        grantable: every,
        characterSet: { name: 'utf8mb4', bytes: 4 },
      })
      expect(lists!.databases.map((d) => d.name)).not.toContain('mysql')
      expect(lists!.most).toEqual({ user: product === 'MariaDB' ? 128 : 32, host: 255 })
      expect(lists!.login.user).toBe('root')
      expect(lists!.login.host).toMatch(/^[\w.:-]+$/)
      expect(typeof lists!.skipNameResolve).toBe('boolean')
      // The maker may read there, and pass nothing on.
      const maker = await s.lists(admin, 'maker')
      expect(maker.may.user).toBe(true)
      expect(maker.lists!.databases).toContainEqual({
        name: DATABASE,
        privileges: ['SELECT'],
        grantable: [],
        characterSet: { name: 'utf8mb4', bytes: 4 },
      })
    })

    it('says the most the login may do and pass on in a database not made yet, whatever its name', async () => {
      // Granted on databases the server lists, with the grant option on one, and on nothing
      // else: no new database's GRANT is its to give. And one granted everything on a pattern of
      // names, as cPanel grants it: a new database of such a name is.
      const limited = { user: `${MADE}limited`, password: 'limited-pw' }
      const patterned = { user: `${MADE}patterned`, password: 'patterned-pw' }
      const named = (name: string) => `\`${name.replaceAll('_', '\\_')}\``
      for (const login of [limited, patterned]) {
        await s.root().query(`CREATE USER '${login.user}'@'%' IDENTIFIED BY '${login.password}'`)
        await s.root().query(`GRANT CREATE USER ON *.* TO '${login.user}'@'%'`)
      }
      await s
        .root()
        .query(
          `GRANT SELECT, INSERT ON ${named(DATABASE)}.* TO '${limited.user}'@'%' WITH GRANT OPTION`,
        )
      await s.root().query(`GRANT ALL ON ${named(PATTERNED[1]!)}.* TO '${limited.user}'@'%'`)
      await s
        .root()
        .query(`GRANT ALL ON \`otw\\_cu\\_%\`.* TO '${patterned.user}'@'%' WITH GRANT OPTION`)
      const { admin } = s.tool({
        connections: [
          { name: 'main', url: urlAt(inject(key), undefined, DATABASE), access: 'write' },
          { name: 'limited', url: urlAt(inject(key), limited, DATABASE), access: 'write' },
          { name: 'patterned', url: urlAt(inject(key), patterned), access: 'write' },
        ],
      })
      const every = (await s.lists(admin)).lists!.privileges.map((p) => p.name)
      expect((await s.lists(admin)).lists!.unlisted).toEqual({
        privileges: every,
        grantable: every,
      })
      const few = await s.lists(admin, 'limited')
      expect(few.may).toEqual({ database: false, user: true, table: true })
      expect(few.lists!.databases).toContainEqual({
        name: DATABASE,
        privileges: ['SELECT', 'INSERT'],
        grantable: ['SELECT', 'INSERT'],
        characterSet: { name: 'utf8mb4', bytes: 4 },
      })
      expect(few.lists!.unlisted).toEqual({ privileges: [], grantable: [] })
      const cpanel = await s.lists(admin, 'patterned')
      expect(cpanel.may.database).toBe(true)
      expect(cpanel.lists!.unlisted).toEqual({ privileges: every, grantable: every })
    })
  })

  describe('a dry run', () => {
    it('answers the statements with `<password>` in them, and makes nothing', async () => {
      const { opens, driver } = s.counting()
      const { admin, audit } = s.tool({ driver })
      const name = `${MADE}dry`
      const make = s.user(name, {
        database: true,
        grants: [{ database: DATABASE, privileges: ['SELECT'] }],
      })
      const answer = await s.planned(admin, make)
      const account = `\`${name}\`@\`%\``
      expect(answer.statements).toEqual([
        `CREATE USER ${account} ${created}`,
        `CREATE DATABASE \`${name}\``,
        ...(product === 'MariaDB'
          ? ["SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER')"]
          : []),
        `GRANT ALL PRIVILEGES ON \`otw\\_cu\\_dry\`.* TO ${account}`,
        `GRANT SELECT ON \`otw\\_cf\\_main\`.* TO ${account}`,
      ])
      expect(answer.plan).toBe(sha256(answer.statements))
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
      expect(await s.logins(name)).toEqual([])
    })

    it('refuses a password: it goes with the run alone', async () => {
      const { opens, driver } = s.counting()
      const { admin } = s.tool({ driver })
      const response = await admin.fetch(
        s.asking(s.user(`${MADE}dry`), { dryRun: true, password: 'secret-pw' }),
      )
      expect(await refusal(response)).toEqual({
        status: 400,
        code: 'bad-request',
        message: 'A dry run takes no "password": it goes with the run alone, which shows none.',
      })
      expect(opens).toEqual({ importers: 0, queries: [] })
    })
  })

  describe('a request the tool won’t run', () => {
    it('is refused before the server is asked, for what the fields alone show', async () => {
      const { opens, driver } = s.counting()
      const { admin, audit } = s.tool({ driver })
      const plan = 'a'.repeat(64)
      const refusals: [unknown, Record<string, unknown>, string][] = [
        [s.user(''), { dryRun: true }, 'A user’s name can’t be empty.'],
        [s.user(`${MADE}‮`), { dryRun: true }, expect.stringMatching(/can’t hold control/)],
        [s.user('mysql.sys'), { dryRun: true }, expect.stringMatching(/server’s own logins/)],
        [s.user(`${MADE}h`, { host: '' }), { dryRun: true }, 'A host can’t be empty.'],
        [
          s.user(`${MADE}h`, { host: "a'b" }),
          { dryRun: true },
          expect.stringMatching(/^A host is a name/),
        ],
        [
          s.user(`${MADE}g`, { grants: [{ database: 'mysql', privileges: ['SELECT'] }] }),
          { dryRun: true },
          '"mysql" is one of the server’s own databases: the tool grants nothing on those.',
        ],
        [
          s.user(`${MADE}g`, {
            grants: Array.from({ length: 17 }, (_, i) => ({
              database: `d${i}`,
              privileges: ['SELECT'],
            })),
          }),
          { dryRun: true },
          'A user takes 16 databases’ grants at most.',
        ],
        [s.user(`${MADE}p`), { plan }, '"password" is the new user’s password, as text.'],
        [s.user(`${MADE}p`), { plan, password: '' }, 'The password can’t be empty.'],
        [
          s.user(`${MADE}p`),
          { plan, password: 'x'.repeat(129) },
          'The password is 128 characters at most.',
        ],
        [
          s.user(`${MADE}p`),
          { plan, password: 'a\nb' },
          'The password can’t hold control characters.',
        ],
      ]
      for (const [make, more, message] of refusals) {
        expect(
          await refusal(await admin.fetch(s.asking(make, more))),
          JSON.stringify(make),
        ).toEqual({
          status: 400,
          code: 'bad-request',
          message,
        })
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
    })

    it('is refused once the server is asked, before anything is sent: its limits, its databases, its privileges, the tool’s own name', async () => {
      const { opens, driver } = s.counting()
      const { admin, audit } = s.tool({ driver })
      const refusals: [unknown, string][] = [
        [
          s.user(`${MADE}g`, { grants: [{ database: `${MADE}nowhere`, privileges: ['SELECT'] }] }),
          `The server lists no database "${MADE}nowhere" to grant on.`,
        ],
        [
          s.user(`${MADE}g`, { grants: [{ database: DATABASE, privileges: ['FILE'] }] }),
          'This server grants no "FILE" on a database here.',
        ],
        [
          s.user(`${MADE}g`, { grants: [{ database: DATABASE, privileges: ['constructor'] }] }),
          'This server grants no "constructor" on a database here.',
        ],
        [
          s.user('root', { host: '10.9.8.7' }),
          '"root" is the name this connection signs in with: a login of that name at another host would take the tool’s own connections from there, and lock it out.',
        ],
      ]
      if (product === 'MySQL') {
        refusals.push([
          s.user(`${MADE}${'x'.repeat(26)}`),
          'A user’s name is 32 characters at most on MySQL.',
        ])
        refusals.push([
          s.user(`${MADE}g`, { grants: [{ database: DATABASE, privileges: ['DELETE HISTORY'] }] }),
          'This server grants no "DELETE HISTORY" on a database here.',
        ])
      }
      for (const [make, message] of refusals) {
        for (const more of [{ dryRun: true }, { plan: 'a'.repeat(64), password: 'pw' }]) {
          const response = await admin.fetch(s.asking(make, more))
          expect(await refusal(response), message).toEqual({
            status: 400,
            code: 'bad-request',
            message,
          })
        }
      }
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
    })

    it('is a plan one character off: nothing runs, nothing is logged', async () => {
      const { opens, driver } = s.counting()
      const { admin, audit } = s.tool({ driver })
      const name = `${MADE}plan`
      const make = s.user(name)
      const { plan } = await s.planned(admin, make)
      const off = plan.slice(0, -1) + (plan.endsWith('0') ? '1' : '0')
      expect(
        await refusal(await admin.fetch(s.asking(make, { plan: off, password: 'pw-1' }))),
      ).toEqual({
        status: 409,
        code: 'plan-changed',
        message: 'The statements are not the ones shown: review them again.',
      })
      // Another host is another statement, under the plan of the first.
      const other = await admin.fetch(
        s.asking({ ...make, host: 'localhost' }, { plan, password: 'pw-1' }),
      )
      expect((await refusal(other)).code).toBe('plan-changed')
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
      expect(await s.logins(name)).toEqual([])
    })
  })

  describe('a run', () => {
    it('makes the login at the host the tool comes from, as the form does by default, and it signs in', async () => {
      const { admin, audit } = s.tool()
      const { lists } = await s.lists(admin)
      const name = `${MADE}default`
      const password = generated()
      const make = s.user(name, { host: lists!.login.host })
      const done = await s.made(admin, make, password)
      const shown = `CREATE USER \`${name}\`@\`${lists!.login.host}\` ${created}`
      expect(done).toEqual({ outcomes: [{ statement: shown, state: 'ran' }] })
      expect(await s.signIn(name, password)).toBe(`${name}@${lists!.login.host}`)
      // Logged as it was shown, before and after.
      expect(audit.map((e) => e.statement)).toEqual([`${shown};\n`, `${shown}; -- ran\n`])
    })

    it('keeps names byte for byte, and the password whatever its quotes and backslashes', async () => {
      const { admin } = s.tool()
      const names = [
        `${MADE}it's`,
        `${MADE}we\`ird`,
        `${MADE}back\\slash`,
        `${MADE}日本語`,
        `${MADE}a@b`,
        `${MADE}50%_x`,
      ]
      for (const name of names) {
        const done = await s.made(admin, s.user(name), AWKWARD)
        expect(
          done.outcomes.map((o) => o.state),
          name,
        ).toEqual(['ran'])
        expect(await s.logins(name), name).toEqual([[hex(name), '%']])
        expect(await s.signIn(name, AWKWARD), name).toBe(`${name}@%`)
      }
    })

    it('quotes the password as the connection’s session reads strings, NO_BACKSLASH_ESCAPES or not', async () => {
      const { driver } = s.counting(async (importer) => {
        await importer.run(
          "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')",
          {
            timeoutMs: 10_000,
          },
        )
      })
      const { admin } = s.tool({ driver })
      const name = `${MADE}nobackslash`
      expect((await s.made(admin, s.user(name), AWKWARD)).outcomes.map((o) => o.state)).toEqual([
        'ran',
      ])
      expect(await s.signIn(name, AWKWARD)).toBe(`${name}@%`)
    })

    it('makes the database of its name, which it may use and no other, and grants each row', async () => {
      const { admin } = s.tool()
      const name = `${MADE}shop_1`
      const password = generated()
      const make = s.user(name, {
        database: true,
        grants: [{ database: DATABASE, privileges: ['SELECT', 'INSERT'] }],
      })
      const done = await s.made(admin, make, password, 'nowhere')
      expect(done.outcomes.every((o) => o.state === 'ran')).toBe(true)
      expect(done.database).toBe(name)
      expect(await s.seenBy(name, password, 'otw_c')).toEqual([DATABASE, name].sort())
      // `shop_1` is granted as that name: `shopX1` is not its.
      await s.root().query(`CREATE DATABASE ${MADE}shopX1`)
      expect(await s.seenBy(name, password, MADE)).toEqual([name])
      await s.signIn(name, password, name)
    })

    it('grants `a_b` and not `axb`, `a\\_b` and not `a\\zb`: each database’s name as it is', async () => {
      const { admin } = s.tool()
      const name = `${MADE}patterns`
      const password = generated()
      const make = s.user(name, {
        grants: [
          { database: PATTERNED[0], privileges: ['SELECT'] },
          { database: PATTERNED[2], privileges: ['SELECT'] },
        ],
      })
      const done = await s.made(admin, make, password)
      expect(done.outcomes.every((o) => o.state === 'ran')).toBe(true)
      expect(await s.seenBy(name, password)).toEqual([PATTERNED[0], PATTERNED[2]].sort())
    })

    it('shows a CREATE USER the server refuses, with 1064, if it is run as it is shown', async () => {
      const { admin } = s.tool()
      const [shown] = (await s.planned(admin, s.user(`${MADE}pasted`))).statements
      await expect(s.root().query(shown!)).rejects.toMatchObject({ errno: 1064 })
      expect(await s.logins(`${MADE}pasted`)).toEqual([])
    })

    it('reports a GRANT the server refuses, after the login it made, and logs it', async () => {
      const { admin, audit } = s.tool()
      const name = `${MADE}half`
      const make = s.user(name, { grants: [{ database: DATABASE, privileges: ['SELECT'] }] })
      const plan = await s.planned(admin, make, 'maker')
      expect(plan.notes).toContainEqual({
        message: `By its grants, the login may not pass on SELECT on "${DATABASE}".`,
        refusal: true,
      })
      const response = await admin.fetch(
        s.asking(make, { plan: plan.plan, password: 'half-pw-1' }, 'maker'),
      )
      const done = (await response.json()) as CreateDone
      const states = product === 'MariaDB' ? ['ran', 'ran', 'refused'] : ['ran', 'refused']
      expect(done.outcomes.map((o) => o.state)).toEqual(states)
      expect(done.outcomes.at(-1)!.error).toMatchObject({ errno: expect.any(Number) })
      expect(done.outcomes.at(-1)!.error!.message).toContain(MAKER.user)
      expect(await s.signIn(name, 'half-pw-1')).toBe(`${name}@%`)
      expect(audit.at(-1)).toMatchObject({
        connection: 'maker',
        action: 'create',
        error: expect.stringMatching(/^ERROR \d+ \(42000\): /),
        create: { step: 'end', make: 'user', outcomes: states },
      })
    })

    it('leaves a login that is there as it was: refused, in the tool’s own words, and nothing after', async () => {
      const grantsOf = async () =>
        (await s.root().query({ sql: `SHOW GRANTS FOR '${OLD.user}'@'%'`, rowsAsArray: true }))[0]
      const before = await grantsOf()
      const { admin, audit } = s.tool()
      const make = s.user(OLD.user, {
        grants: [{ database: PATTERNED[1], privileges: ['SELECT'] }],
      })
      const done = await s.made(admin, make, 'new-pw-1')
      expect(done.outcomes[0]).toEqual({
        statement: `CREATE USER \`${OLD.user}\`@\`%\` ${created}`,
        state: 'refused',
        error: {
          errno: 1396,
          code: 'HY000',
          message: 'The server has a login of this name at this host already, or won’t make it.',
        },
      })
      expect(done.outcomes.slice(1).map((o) => o.state)).toEqual(
        product === 'MariaDB' ? ['not-run', 'not-run'] : ['not-run'],
      )
      expect(await s.signIn(OLD.user, OLD.password)).toBe(`${OLD.user}@%`)
      await expect(s.signIn(OLD.user, 'new-pw-1')).rejects.toMatchObject({ errno: 1045 })
      expect(await grantsOf()).toEqual(before)
      expect(audit.at(-1)!.error).toBe(
        'ERROR 1396 (HY000): The server has a login of this name at this host already, or won’t make it.',
      )
    })

    it('makes no login of a GRANT’s own, even where the session’s sql_mode is empty', async () => {
      // Under sql_mode '', MariaDB's GRANT makes a login it doesn't find, with no password: here
      // the one made is dropped behind the run's back before its GRANT.
      const name = `${MADE}vanished`
      const { driver } = s.counting(async (importer) => {
        await importer.run("SET SESSION sql_mode = ''", { timeoutMs: 10_000 })
        const run = importer.run.bind(importer)
        importer.run = async (sql, options) => {
          const result = await run(sql, options)
          if (sql.startsWith('CREATE USER')) await s.root().query(`DROP USER '${name}'@'%'`)
          return result
        }
      })
      const { admin } = s.tool({ driver })
      const make = s.user(name, { grants: [{ database: DATABASE, privileges: ['SELECT'] }] })
      const done = await s.made(admin, make, 'gone-pw-1')
      expect(done.outcomes.map((o) => o.state)).toEqual(
        product === 'MariaDB' ? ['ran', 'ran', 'refused'] : ['ran', 'refused'],
      )
      expect(await s.logins(name)).toEqual([])
    })

    it('leaves no 8 characters of a 100-character password anywhere when its statement is refused with 1064', async () => {
      const password = `${'Zq8-'.repeat(12)}'\\${'Xw3.'.repeat(12)}"%_`.slice(0, 100)
      expect(password).toHaveLength(100)
      const pieces = [...windows(password), ...windows(nativeHash(password))]
      const printed: string[] = []
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          printed.push(
            args
              .map((a) =>
                a instanceof Error
                  ? `${a.message} ${a.stack} ${JSON.stringify(a)}`
                  : JSON.stringify(a),
              )
              .join(' '),
          )
        }),
      )
      try {
        // The statement sent is spoilt just before the password: the server quotes from there.
        const { driver } = s.counting((importer) => {
          const run = importer.run.bind(importer)
          importer.run = (sql, options) =>
            run(sql.replace(' IDENTIFIED BY ', ' IDENTIFIED BYE '), options)
        })
        const { admin, audit } = s.tool({ driver })
        const name = `${MADE}spoilt`
        const { plan } = await s.planned(admin, s.user(name))
        const response = await admin.fetch(s.asking(s.user(name), { plan, password }))
        const text = await response.text()
        const done = JSON.parse(text) as CreateDone
        expect(done.outcomes[0]).toMatchObject({
          state: 'refused',
          error: { errno: 1064, code: '42000', message: 'The server refused it (error 1064).' },
        })
        const everywhere = [text, JSON.stringify(audit), ...printed].join('\n')
        expect(pieces.filter((piece) => everywhere.includes(piece))).toEqual([])
        expect(everywhere).toContain('<password>')
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    })

    it('tells a password statement with no answer in its own words, never the error’s', async () => {
      const password = 'never-shown-pw-123'
      const { driver } = s.counting((importer) => {
        importer.run = (sql) =>
          Promise.reject(new ConnectionError(`The import’s connection was lost: near ${sql}`))
      })
      const { admin, audit } = s.tool({ driver })
      const name = `${MADE}lost`
      const done = await s.made(admin, s.user(name), password)
      expect(done.outcomes).toEqual([
        {
          statement: `CREATE USER \`${name}\`@\`%\` ${created}`,
          state: 'in-doubt',
          error: {
            errno: 2013,
            code: 'HY000',
            message: 'No answer came: whether it ran isn’t known.',
          },
        },
      ])
      expect(JSON.stringify(audit)).not.toContain('never-shown')
    })

    it('reports a statement never sent, its connection gone before it, as not run: in doubt is for one sent', async () => {
      // The run's connection is killed once CREATE USER has answered, and seen to be gone
      // before the next statement would go: that one is never sent.
      const { driver } = s.counting((importer) => {
        let lost!: () => void
        const gone = new Promise<void>((resolve) => (lost = resolve))
        importer.onLost(() => lost())
        const run = importer.run.bind(importer)
        importer.run = async (sql, options) => {
          const result = await run(sql, options)
          if (sql.startsWith('CREATE USER')) {
            await s.root().query(`KILL CONNECTION ${importer.target.thread}`)
            await gone
          }
          return result
        }
      })
      const { admin, audit } = s.tool({ driver })
      const name = `${MADE}unsent`
      const make = s.user(name, { grants: [{ database: DATABASE, privileges: ['SELECT'] }] })
      const done = await s.made(admin, make, 'unsent-pw-1')
      const states = product === 'MariaDB' ? ['ran', 'not-run', 'not-run'] : ['ran', 'not-run']
      expect(done.outcomes.map((o) => o.state)).toEqual(states)
      expect(done.outcomes.slice(1).every((o) => o.error === undefined)).toBe(true)
      // As the server has it: the login, and nothing granted.
      const [grants] = await s
        .root()
        .query({ sql: `SHOW GRANTS FOR '${name}'@'%'`, rowsAsArray: true })
      expect((grants as [string][]).map(([g]) => g)).toEqual([
        expect.stringMatching(new RegExp(`^GRANT USAGE ON \\*\\.\\* TO \`${name}\`@\`%\``)),
      ])
      // The log says why the rest wasn't sent.
      expect(audit.at(-1)).toMatchObject({
        create: { step: 'end', make: 'user', outcomes: states },
        error:
          'Not sent: The import’s connection was lost: Connection lost: The server closed the connection.',
      })
    })

    it('finishes and logs a run whose request went away', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      let reached!: () => void
      const running = new Promise<void>((resolve) => (reached = resolve))
      const { driver } = s.counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = async (sql, options) => {
          reached()
          await held
          return run(sql, options)
        }
      })
      const { admin, audit } = s.tool({ driver })
      const name = `${MADE}gone`
      const make = s.user(name)
      const { plan } = await s.planned(admin, make)
      const abort = new AbortController()
      const answer = admin.fetch(
        call(
          '/create',
          { connection: 'main', make, plan, password: 'gone-pw-1' },
          { signal: abort.signal },
        ),
      )
      await running
      abort.abort()
      release()
      expect((await answer).status).toBe(200)
      expect(await s.signIn(name, 'gone-pw-1')).toBe(`${name}@%`)
      expect(audit.map((e) => e.create?.outcomes)).toEqual([undefined, ['ran']])
    })
  })
})

describe('making a user on a MySQL with partial_revokes on', () => {
  let scratch: Scratch | undefined
  const s = server('MySQL', () => scratch!.url)

  beforeAll(async () => {
    scratch = await scratchServer({
      env: 'TEST_MYSQL_PARTIAL_REVOKES_URL',
      image: 'mysql:8.4',
      args: ['--partial-revokes=ON'],
    })
    await s.setUp()
  }, 330_000)
  afterEach(() => s.cleanUp())
  afterAll(async () => {
    try {
      if (scratch) await s.tearDown()
    } finally {
      scratch?.stop()
    }
  })

  it('grants each database’s name as a name, `a_b` and not `axb`, `a\\_b` and not `a\\zb`, and the Review warns', async () => {
    const [[on]] = (
      await s.root().query({ sql: 'SELECT @@GLOBAL.partial_revokes', rowsAsArray: true })
    )[0] as [[number]]
    expect(on).toBe(1)
    const { admin } = s.tool()
    const name = `${MADE}literal`
    const password = generated()
    const make = s.user(name, {
      grants: [
        { database: PATTERNED[0], privileges: ['SELECT'] },
        { database: PATTERNED[2], privileges: ['SELECT'] },
      ],
    })
    const plan = await s.planned(admin, make)
    expect(plan.statements.slice(1)).toEqual([
      `GRANT SELECT ON \`${PATTERNED[0]}\`.* TO \`${name}\`@\`%\``,
      `GRANT SELECT ON \`${PATTERNED[2]}\`.* TO \`${name}\`@\`%\``,
    ])
    expect(plan.notes).toContainEqual({
      message: `partial_revokes is on, so each database’s name is granted as it is. Should it be turned off, the \`_\` and \`%\` in ${PATTERNED[0]}, ${PATTERNED[2]} become wildcards, and these grants cover other databases too (shop_eu would cover shopXeu).`,
    })
    const done = await s.made(admin, make, password)
    expect(done.outcomes.every((o) => o.state === 'ran')).toBe(true)
    expect(await s.seenBy(name, password)).toEqual([PATTERNED[0], PATTERNED[2]].sort())
  })
})

describe('making a user on a MariaDB with its binary log on', () => {
  let scratch: Scratch | undefined
  const s = server('MariaDB', () => scratch!.url)

  beforeAll(async () => {
    scratch = await scratchServer({
      env: 'TEST_MARIADB_BINLOG_URL',
      image: 'mariadb:11.4',
      args: ['--log-bin=otw-db-binlog', '--server-id=1'],
    })
    await s.setUp()
  }, 330_000)
  afterEach(() => s.cleanUp())
  afterAll(async () => {
    try {
      if (scratch) await s.tearDown()
    } finally {
      scratch?.stop()
    }
  })

  /** Everything the binary log holds, as the server shows its events. */
  async function binlog(): Promise<string> {
    const [files] = await s.root().query({ sql: 'SHOW BINARY LOGS', rowsAsArray: true })
    const events: string[] = []
    for (const [file] of files as [string][]) {
      const [rows] = await s
        .root()
        .query({ sql: `SHOW BINLOG EVENTS IN '${file}'`, rowsAsArray: true })
      events.push(...(rows as unknown[][]).map((row) => String(row.at(-1))))
    }
    return events.join('\n')
  }

  it('keeps no plain text of the password in the binary log: it was sent the hash', async () => {
    const [[on]] = (await s.root().query({ sql: 'SELECT @@log_bin', rowsAsArray: true }))[0] as [
      [number],
    ]
    expect(on).toBe(1)
    const { admin } = s.tool()
    const name = `${MADE}binlog`
    const password = `${generated()}'\\x`
    const done = await s.made(admin, s.user(name, { database: true }), password)
    expect(done.outcomes.every((o) => o.state === 'ran')).toBe(true)
    expect(await s.signIn(name, password)).toBe(`${name}@%`)
    const log = await binlog()
    expect(log).toContain(`CREATE USER \`${name}\``)
    expect(log).toContain(nativeHash(password))
    expect(windows(password).filter((piece) => log.includes(piece))).toEqual([])
  })

  it('sends the text where a password check is on, which refuses a hash, and the Review says the logs keep it', async () => {
    await s.root().query("INSTALL SONAME 'simple_password_check'")
    try {
      const { admin } = s.tool()
      const name = `${MADE}checked`
      const password = generated()
      const plan = await s.planned(admin, s.user(name))
      expect(plan.statements).toEqual([`CREATE USER \`${name}\`@\`%\` IDENTIFIED BY <password>`])
      expect(plan.notes).toContainEqual({
        message:
          'This MariaDB checks passwords (simple_password_check), and a check refuses a hash: the password goes as text, and the server’s logs keep it (its binary log, general log and process list).',
      })
      // As it says: a hash is refused there, and the text is in the log.
      await expect(
        s
          .root()
          .query(
            `CREATE USER '${MADE}hashed'@'%' IDENTIFIED BY PASSWORD '${nativeHash(password)}'`,
          ),
      ).rejects.toMatchObject({ errno: 1290 })
      const done = await s.made(admin, s.user(name), password)
      expect(done.outcomes.map((o) => o.state)).toEqual(['ran'])
      expect(await s.signIn(name, password)).toBe(`${name}@%`)
      expect(await binlog()).toContain(password)
      // A password the check refuses is refused in the tool's own words.
      const weak = await s.made(admin, s.user(`${MADE}weak`), 'weak')
      expect(weak.outcomes[0]!.error).toEqual({
        errno: 1819,
        code: 'HY000',
        message: 'The password doesn’t meet the server’s password policy.',
      })
    } finally {
      await s.root().query("UNINSTALL SONAME 'simple_password_check'")
    }
  })
})
