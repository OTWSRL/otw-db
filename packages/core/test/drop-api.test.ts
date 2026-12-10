import { createHash } from 'node:crypto'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import {
  ConnectionError,
  createDbAdmin,
  openDriver,
  QueryError,
  type AuditEvent,
  type DbAdmin,
  type DbAdminOptions,
  type Driver,
  type DropDone,
  type DropFacts,
  type DropOptions,
  type DropPlan,
  type Importer,
} from '../src/index.ts'

/** This file's own database on each server: the connections' URLs name it. */
const DATABASE = 'otw_db_drop_api'
/** What every database this file makes starts with, so that each is dropped after its test. */
const MADE = 'otw_dr_'
/** A login that may read and change rows in this file's databases, as a site's own login may: DELETE, no DROP. */
const DELETER = { user: 'otw_dr_deleter', password: 'deleter-pw' }
/** A login that may drop `otw_dr_a…` and sees nothing of `otw_dr_b…`, keys included. */
const BLIND = { user: 'otw_dr_blind', password: 'blind-pw' }
/** A login with DROP on one table alone, granted in its test. */
const TABLER = { user: 'otw_dr_tabler', password: 'tabler-pw' }
const LOGINS = [DELETER, BLIND, TABLER]

type Key = 'mysqlUrl' | 'mariadbUrl'
type Login = typeof DELETER

/** The server's URL at this file's database (or at another, or none), as root or as `login`. */
function urlOf(key: Key, login?: Login, database = DATABASE): string {
  const url = new URL(inject(key))
  url.pathname = `/${database}`
  if (login) Object.assign(url, { username: login.user, password: login.password })
  return url.href
}

function call(path: string, { who = 'ana', body }: { who?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = { host: 'example.com', 'x-db-admin': '1' }
  if (who) headers.authorization = `Bearer ${who}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`http://example.com/db/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

const sha256 = (statement: string) =>
  createHash('sha256')
    .update(JSON.stringify([statement]))
    .digest('hex')
const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``

/** A driver of another kind: it has nothing to drop with. */
const NO_DROPS = { kind: 'postgres', close: async () => {} } as unknown as Driver

const admins: DbAdmin[] = []

afterEach(async () => {
  await Promise.all(admins.splice(0).map((admin) => admin.close()))
})

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('the drop API, on %s', (product, key) => {
  let root: mysql.Connection

  /** A tool over this server, closed after the test; `audit` is everything it logged. */
  function tool(options: Partial<DbAdminOptions> = {}) {
    const audit: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'main', url: urlOf(key), access: 'write' },
        { name: 'viewer', url: urlOf(key), access: 'read' },
        { name: 'nowhere', url: urlOf(key, undefined, ''), access: 'write' },
        { name: 'pinned', url: urlOf(key), access: 'write', databases: 'one' },
        { name: 'deleter', url: urlOf(key, DELETER), access: 'write' },
        { name: 'blind', url: urlOf(key, BLIND), access: 'write' },
        { name: 'tabler', url: urlOf(key, TABLER), access: 'write' },
        { name: 'other', url: 'postgres://nowhere.example/', access: 'write' },
      ],
      authorize: (request) => {
        const who = request.headers.get('authorization')?.replace('Bearer ', '')
        if (!who) return null
        // Bo may only read, wherever the connection lets others write.
        return who === 'bo' ? { id: who, access: () => 'read' } : { id: who }
      },
      driver: (connection) => (connection.name === 'other' ? NO_DROPS : openDriver(connection)),
      audit: (event) => void audit.push(event),
      ui: false,
      ...options,
    })
    admins.push(admin)
    return { admin, audit }
  }

  /**
   * A tool's `driver` that counts the connections its drops open, and what it asks of the
   * server; `change` is handed each drop's connection as it opens.
   */
  function counting(change: (importer: Importer) => void = () => {}) {
    const opens = { importers: 0, queries: [] as string[] }
    const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
      if (connection.name === 'other') return NO_DROPS
      const real = openDriver(connection)
      const open = real.importer!.bind(real)
      real.importer = async (options) => {
        opens.importers += 1
        const importer = await open(options)
        change(importer)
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

  async function optionsOf(admin: DbAdmin, database: string, connection = 'main') {
    const response = await admin.fetch(
      call(`/drop-options?connection=${connection}&database=${encodeURIComponent(database)}`),
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as DropOptions
  }

  async function factsOf(admin: DbAdmin, database: string, name?: string, connection = 'main') {
    const named = name === undefined ? '' : `&name=${encodeURIComponent(name)}`
    const response = await admin.fetch(
      call(
        `/drop-options?connection=${connection}&database=${encodeURIComponent(database)}${named}&facts=1`,
      ),
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as DropFacts
  }

  const asking = (drop: unknown, more: Record<string, unknown> = {}, connection = 'main') =>
    call('/drop', { body: { connection, drop, ...more } })

  async function planned(admin: DbAdmin, drop: unknown, connection = 'main') {
    const response = await admin.fetch(asking(drop, { dryRun: true }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as DropPlan
  }

  /** A dry run, then the run of what it showed, its name typed to confirm. */
  async function dropped(admin: DbAdmin, drop: Record<string, unknown>, connection = 'main') {
    const { plan } = await planned(admin, drop, connection)
    const confirm = drop.name ?? drop.database
    const response = await admin.fetch(asking(drop, { plan, confirm }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as DropDone
  }

  /** A refusal's status, code and message; a 200's status alone, as what was answered isn't one. */
  async function refusal(response: Response) {
    const { error } = (await response.json()) as { error?: { code: string; message: string } }
    return { status: response.status, code: error?.code, message: error?.message }
  }

  /** Statements as root, one at a time. */
  const sql = async (...statements: string[]) => {
    for (const statement of statements) await root.query(statement)
  }

  /** Every database this file made on the server. */
  async function ours(): Promise<string[]> {
    const [rows] = await root.query({
      sql: 'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE LEFT(SCHEMA_NAME, 7) = ?',
      values: [MADE],
      rowsAsArray: true,
    })
    return (rows as [string][]).map(([name]) => name)
  }

  /** The tables and views of a database, by name, as the server lists them exactly. */
  async function itemsIn(database: string): Promise<string[]> {
    const [rows] = await root.query({
      sql: 'SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      values: [database],
      rowsAsArray: true,
    })
    return (rows as [string, string][]).filter(([s]) => s === database).map(([, name]) => name)
  }

  /** Another session of root's own, for a test that holds what a drop then waits for. */
  const another = () => mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })

  /** How many statements the server is running now that start with `start`. */
  async function running(start: string): Promise<number> {
    const [[[count]]] = (await root.query({
      sql: 'SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE LEFT(INFO, CHAR_LENGTH(?)) = ?',
      values: [start, start],
      rowsAsArray: true,
    })) as unknown as [[[number]]]
    return Number(count)
  }

  async function rowsIn(table: string): Promise<number> {
    const [[[count]]] = (await root.query({
      sql: `SELECT COUNT(*) FROM ${table}`,
      rowsAsArray: true,
    })) as unknown as [[[number]]]
    return Number(count)
  }

  /** A database of this file's, with a table `t` of three rows. */
  async function shop(name: string) {
    await sql(
      `CREATE DATABASE ${quote(name)}`,
      `CREATE TABLE ${quote(name)}.t (id INT PRIMARY KEY, note VARCHAR(20)) ENGINE=InnoDB`,
      `INSERT INTO ${quote(name)}.t VALUES (1, 'a'), (2, 'b'), (3, 'c')`,
    )
  }

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })
    // A test's databases may refer to each other: they go in any order.
    await sql('SET SESSION foreign_key_checks = 0')
    await sql(`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`)
    for (const name of await ours()) await sql(`DROP DATABASE ${quote(name)}`)
    for (const login of LOGINS) {
      await sql(
        `DROP USER IF EXISTS '${login.user}'@'%'`,
        `CREATE USER '${login.user}'@'%' IDENTIFIED BY '${login.password}'`,
        `GRANT SELECT ON ${DATABASE}.* TO '${login.user}'@'%'`,
      )
    }
    await sql(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON \`otw\\_dr\\_%\`.* TO '${DELETER.user}'@'%'`,
      `GRANT SELECT, DROP ON \`otw\\_dr\\_a%\`.* TO '${BLIND.user}'@'%'`,
      `GRANT SELECT ON \`otw\\_dr\\_%\`.* TO '${TABLER.user}'@'%'`,
    )
  })

  afterEach(async () => {
    for (const name of await ours()) await sql(`DROP DATABASE ${quote(name)}`)
  })

  afterAll(async () => {
    await sql(`DROP DATABASE IF EXISTS ${DATABASE}`)
    for (const login of LOGINS) await sql(`DROP USER IF EXISTS '${login.user}'@'%'`)
    await root.end()
  })

  describe('who may use it', () => {
    it('says a MySQL connection can drop, and another kind can’t', async () => {
      const { admin } = tool()
      const { connections } = (await (await admin.fetch(call('/connections'))).json()) as {
        connections: { name: string; capabilities: { drop?: boolean } }[]
      }
      expect(connections.map((c) => [c.name, c.capabilities.drop])).toEqual([
        ['main', true],
        ['viewer', true],
        ['nowhere', true],
        ['pinned', true],
        ['deleter', true],
        ['blind', true],
        ['tabler', true],
        ['other', false],
      ])
    })

    it('refuses read viewers and the signed-out, and asks the server nothing for them', async () => {
      const name = `${MADE}refused`
      await shop(name)
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const drop = { kind: 'table', database: name, name: 't' }
      const each = (connection: string, who: string | null) => [
        call(`/drop-options?connection=${connection}&database=${name}`, { who }),
        call(`/drop-options?connection=${connection}&database=${name}&name=t&facts=1`, { who }),
        call('/drop', { who, body: { connection, drop, dryRun: true } }),
        call('/drop', { who, body: { connection, drop, plan: 'x'.repeat(64), confirm: 't' } }),
      ]
      for (const request of [...each('viewer', 'ana'), ...each('main', 'bo')]) {
        expect(await refusal(await admin.fetch(request))).toEqual({
          status: 403,
          code: 'read-only',
          message: expect.stringMatching(
            /^Dropping needs write access, and connection "(viewer|main)" is read-only\.$/,
          ),
        })
      }
      for (const request of each('main', null)) {
        expect((await admin.fetch(request)).status).toBe(401)
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
      expect(await itemsIn(name)).toEqual(['t'])
    })

    it('refuses a connection that has nothing to drop with', async () => {
      const { admin } = tool()
      for (const request of [
        call(`/drop-options?connection=other&database=x`),
        asking({ kind: 'database', database: `${MADE}x` }, { dryRun: true }, 'other'),
      ]) {
        expect(await refusal(await admin.fetch(request))).toEqual({
          status: 400,
          code: 'no-drop',
          message: 'Connection "other" can’t drop here: dropping is for MySQL and MariaDB.',
        })
      }
    })
  })

  describe('what the menus offer', () => {
    it('is each table and view of a database, and the database, as the grants allow', async () => {
      const name = `${MADE}menu`
      await shop(name)
      await sql(`CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`)
      const { admin } = tool()
      expect(await optionsOf(admin, name)).toEqual({
        database: name,
        drop: { allowed: true },
        items: [
          { name: 't', kind: 'table', drop: { allowed: true }, empty: { allowed: true } },
          { name: 'v', kind: 'view', drop: { allowed: true } },
        ],
      })
      // A login that may change rows and drop nothing empties, and drops nothing.
      expect(await optionsOf(admin, name, 'deleter')).toEqual({
        database: name,
        drop: { allowed: false, why: `This login has no DROP on \`${name}\`.` },
        items: [
          {
            name: 't',
            kind: 'table',
            drop: { allowed: false, why: `This login has no DROP on \`${name}\`.\`t\`.` },
            empty: { allowed: true },
          },
          {
            name: 'v',
            kind: 'view',
            drop: { allowed: false, why: `This login has no DROP on \`${name}\`.\`v\`.` },
          },
        ],
      })
    })

    it('offers one table, and not its database, to a login with DROP on that table alone', async () => {
      const name = `${MADE}table_grant`
      await shop(name)
      await sql(`CREATE TABLE ${quote(name)}.u (id INT)`)
      await sql(`GRANT SELECT (id), DROP ON ${quote(name)}.u TO '${TABLER.user}'@'%'`)
      try {
        const { admin } = tool()
        const options = await optionsOf(admin, name, 'tabler')
        expect(options.drop.allowed).toBe(false)
        expect(options.items.map((item) => [item.name, item.drop.allowed, item.empty])).toEqual([
          [
            't',
            false,
            { allowed: false, why: `This login has no DROP or DELETE on \`${name}\`.\`t\`.` },
          ],
          ['u', true, { allowed: true }],
        ])
        expect(
          (await dropped(admin, { kind: 'table', database: name, name: 'u' }, 'tabler')).outcome
            .state,
        ).toBe('ran')
        expect(await itemsIn(name)).toEqual(['t'])
      } finally {
        await sql(`REVOKE ALL PRIVILEGES ON ${quote(name)}.u FROM '${TABLER.user}'@'%'`).catch(
          () => {},
        )
      }
    })

    it('never offers the database the connection’s URL names, nor any on a pinned connection', async () => {
      const { admin } = tool()
      const own = await optionsOf(admin, DATABASE)
      expect(own.drop).toEqual({
        allowed: false,
        why: `\`${DATABASE}\` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.`,
      })
      const name = `${MADE}pinned_menu`
      await shop(name)
      expect(
        await refusal(await admin.fetch(call(`/drop-options?connection=pinned&database=${name}`))),
      ).toEqual({
        status: 400,
        code: 'one-database',
        message: 'Connection "pinned" opens its own database only: it drops nothing in another.',
      })
      expect((await optionsOf(admin, DATABASE, 'pinned')).drop).toEqual({
        allowed: false,
        why: 'Connection "pinned" opens its own database only: it drops no database.',
      })
    })

    it('greys a database whose name differs from the connection’s own in case alone, saying so', async () => {
      const [[[folds]]] = (await root.query({
        sql: 'SELECT @@lower_case_table_names',
        rowsAsArray: true,
      })) as unknown as [[[number]]]
      // This file's servers tell names apart by case, as Linux's do.
      expect(Number(folds)).toBe(0)
      const other = DATABASE.toUpperCase()
      await sql(`CREATE DATABASE ${quote(other)}`)
      try {
        const { admin } = tool()
        const why = `\`${other}\` differs from \`${DATABASE}\`, the database connection "main" opens, in case alone: the tool never drops it, so that it can’t be taken for that one.`
        expect((await optionsOf(admin, other)).drop).toEqual({ allowed: false, why })
        expect((await factsOf(admin, other)).drop).toEqual({ allowed: false, why })
        expect(
          await refusal(
            await admin.fetch(asking({ kind: 'database', database: other }, { dryRun: true })),
          ),
        ).toEqual({ status: 400, code: 'refused', message: why })
      } finally {
        await sql(`DROP DATABASE IF EXISTS ${quote(other)}`)
      }
    })

    it('greys a database whose name differs from the connection’s own in case alone, where only upper case shows it', async () => {
      // JavaScript lowercases a word's last `Σ` to `ς`, not `σ`; `ı` and `ſ` are lowercase letters
      // of their own whose upper case is `I` and `S`.
      const pairs = [
        [`${MADE}caseΣ`, `${MADE}caseσ`],
        [`${MADE}caseσ`, `${MADE}caseΣ`],
        [`${MADE}caseI`, `${MADE}caseı`],
        [`${MADE}caseS`, `${MADE}caseſ`],
      ] as const
      for (const name of new Set(pairs.flat())) await sql(`CREATE DATABASE ${quote(name)}`)
      for (const [own, other] of pairs) {
        const admin = createDbAdmin({
          basePath: '/db',
          connections: [
            { name: 'main', url: urlOf(key, undefined, encodeURIComponent(own)), access: 'write' },
          ],
          authorize: () => ({ id: 'ana' }),
          audit: false,
          ui: false,
        })
        admins.push(admin)
        const why = `\`${other}\` differs from \`${own}\`, the database connection "main" opens, in case alone: the tool never drops it, so that it can’t be taken for that one.`
        expect((await optionsOf(admin, other)).drop, other).toEqual({ allowed: false, why })
        expect(
          await refusal(
            await admin.fetch(asking({ kind: 'database', database: other }, { dryRun: true })),
          ),
        ).toEqual({ status: 400, code: 'refused', message: why })
        expect((await optionsOf(admin, own)).drop).toEqual({
          allowed: false,
          why: `\`${own}\` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.`,
        })
      }
    })

    it('offers a database whose name differs from the connection’s own by an accent: it is another', async () => {
      // MariaDB's list compares names ignoring accents as well as case: they are told apart here
      // byte by byte.
      const others = [DATABASE.replace('drop', 'dröp'), DATABASE.replace('drop', 'dróp')]
      for (const other of others) await sql(`CREATE DATABASE ${quote(other)}`)
      try {
        const { admin } = tool()
        for (const other of others) {
          expect((await optionsOf(admin, other)).drop).toEqual({ allowed: true })
          expect((await factsOf(admin, other)).drop).toEqual({ allowed: true })
          expect((await planned(admin, { kind: 'database', database: other })).statement).toBe(
            `DROP DATABASE ${quote(other)}`,
          )
        }
      } finally {
        for (const other of others) await sql(`DROP DATABASE IF EXISTS ${quote(other)}`)
      }
    })

    it('greys everything, and says why, where the grants can’t be read', async () => {
      const name = `${MADE}unreadable`
      await shop(name)
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        const real = openDriver(connection)
        const query = real.query.bind(real)
        real.query = (statement, more) =>
          statement === 'SHOW GRANTS'
            ? Promise.reject(
                new QueryError('SHOW GRANTS is not allowed here', '42000', { errno: 1142 }),
              )
            : query(statement, more)
        return real
      }
      const { admin } = tool({ driver })
      const why = 'The login’s grants couldn’t be read: SHOW GRANTS is not allowed here'
      expect(await optionsOf(admin, name)).toEqual({
        database: name,
        drop: { allowed: false, why },
        items: [
          {
            name: 't',
            kind: 'table',
            drop: { allowed: false, why },
            empty: { allowed: false, why },
          },
        ],
      })
    })
  })

  describe('what the dialog shows', () => {
    it('is a table’s rows, size, triggers, the views that read it, and its CREATE TABLE', async () => {
      const name = `${MADE}facts`
      await shop(name)
      await sql(
        `CREATE TRIGGER ${quote(name)}.gone AFTER DELETE ON ${quote(name)}.t FOR EACH ROW SET @x = 1`,
        `CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`,
      )
      const { admin } = tool()
      const facts = await factsOf(admin, name, 't')
      expect(facts).toEqual({
        kind: 'table',
        product,
        database: name,
        name: 't',
        drop: { allowed: true },
        truncate: { allowed: true },
        delete: { allowed: true },
        rows: { count: 3, exact: true },
        bytes: expect.any(Number),
        engine: 'InnoDB',
        transactional: true,
        triggers: [{ name: 'gone', event: 'DELETE' }],
        views: [{ database: name, name: 'v' }],
        viewsByName: product === 'MariaDB',
        create: expect.stringMatching(/^CREATE TABLE `t` \(/),
      })
      const view = await factsOf(admin, name, 'v')
      expect(view).toEqual({
        kind: 'view',
        product,
        database: name,
        name: 'v',
        drop: { allowed: true },
        views: [],
        viewsByName: product === 'MariaDB',
        create: expect.stringMatching(/^CREATE .*VIEW (`[^`]+`\.)?`v` AS select/),
      })
    })

    it('is about the rows past 100,000, the server’s guess', async () => {
      const name = `${MADE}many`
      const at = quote(name)
      await sql(
        `CREATE DATABASE ${at}`,
        `CREATE TABLE ${at}.d (i INT)`,
        `INSERT INTO ${at}.d VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)`,
        `CREATE TABLE ${at}.big (id INT PRIMARY KEY)`,
        `INSERT INTO ${at}.big SELECT a.i * 10000 + b.i * 1000 + c.i * 100 + e.i * 10 + f.i FROM ${at}.d a, ${at}.d b, ${at}.d c, ${at}.d e, ${at}.d f`,
        `INSERT INTO ${at}.big VALUES (100000), (100001)`,
        `ANALYZE TABLE ${at}.big`,
      )
      const { admin } = tool()
      const facts = await factsOf(admin, name, 'big')
      expect(facts.rows).toEqual({ count: expect.any(Number), exact: false })
      expect(facts.rows!.count).toBeGreaterThan(50_000)
    })

    it('says the keys of other tables that refer to a table stop its drop and its Truncate, not its Delete', async () => {
      const name = `${MADE}keys`
      await shop(name)
      await sql(
        `CREATE TABLE ${quote(name)}.child (id INT PRIMARY KEY, t INT, CONSTRAINT to_t FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id)) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(name)}.self (id INT PRIMARY KEY, up INT, FOREIGN KEY (up) REFERENCES ${quote(name)}.self (id)) ENGINE=InnoDB`,
      )
      const { admin } = tool()
      const facts = await factsOf(admin, name, 't')
      expect(facts.drop).toEqual({
        allowed: false,
        why: `\`${name}\`.\`child\` refers to it (to_t). The server refuses the drop while that key stands.`,
      })
      expect(facts.truncate).toEqual({
        allowed: false,
        why: `\`${name}\`.\`child\` refers to it (to_t). The server refuses TRUNCATE while that key stands: Delete every row can empty it.`,
      })
      expect(facts.delete).toEqual({ allowed: true })
      // A key to itself stops nothing.
      const self = await factsOf(admin, name, 'self')
      expect([self.drop, self.truncate]).toEqual([{ allowed: true }, { allowed: true }])
    })

    it('is a database’s tables, views, routines, events, triggers, rows and size, and the keys into it from another', async () => {
      const name = `${MADE}a_whole`
      const other = `${MADE}b_whole`
      await shop(name)
      await sql(
        `CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`,
        `CREATE PROCEDURE ${quote(name)}.p () SELECT 1`,
        `CREATE EVENT ${quote(name)}.e ON SCHEDULE EVERY 1 DAY DISABLE DO SELECT 1`,
        `CREATE TRIGGER ${quote(name)}.tr BEFORE INSERT ON ${quote(name)}.t FOR EACH ROW SET @x = 1`,
        `CREATE DATABASE ${quote(other)}`,
        `CREATE TABLE ${quote(other)}.c (id INT PRIMARY KEY, t INT, CONSTRAINT into_a FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id)) ENGINE=InnoDB`,
      )
      const { admin } = tool()
      expect(await factsOf(admin, name)).toEqual({
        kind: 'database',
        product,
        database: name,
        drop: {
          allowed: false,
          why: `\`${other}\`.\`c\` refers to \`${name}\`.\`t\` (into_a). The server refuses the drop while that key stands.`,
        },
        rows: { count: expect.any(Number), exact: false },
        bytes: expect.any(Number),
        counts: { tables: 1, views: 1, routines: 1, events: 1, triggers: 1 },
      })
      // A login that sees nothing of the other database sees no key: the server decides.
      expect((await factsOf(admin, name, undefined, 'blind')).drop).toEqual({ allowed: true })
    })
  })

  describe('a drop', () => {
    it('shows its statement and plan, then runs exactly that, logged before it is sent and after', async () => {
      const name = `${MADE}run`
      await shop(name)
      const seen: AuditEvent[][] = []
      const audit: AuditEvent[] = []
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = (statement, options) => {
          // The session's setting is no statement of the drop.
          if (!statement.startsWith('SET SESSION')) seen.push([...audit])
          return run(statement, options)
        }
      })
      const { admin } = tool({ driver, audit: (event) => void audit.push(event) })
      const drop = { kind: 'table', database: name, name: 't' }
      const statement = `DROP TABLE \`${name}\`.\`t\``
      // The plan is the statement's, and the table's as the server has it: a hash of both.
      expect(await planned(admin, drop)).toEqual({
        statement,
        plan: expect.stringMatching(/^[0-9a-f]{64}$/),
        notes: [],
      })
      expect(await dropped(admin, drop)).toEqual({ outcome: { statement, state: 'ran' } })
      expect(await itemsIn(name)).toEqual([])
      const start = {
        viewer: 'ana',
        connection: 'main',
        action: 'drop',
        statement: `${statement};\n`,
        drop: { step: 'start', kind: 'table' },
      }
      expect(seen).toEqual([[expect.objectContaining(start)]])
      expect(audit).toEqual([
        expect.objectContaining(start),
        expect.objectContaining({
          action: 'drop',
          statement: `${statement}; -- ran\n`,
          drop: { step: 'end', kind: 'table', outcome: 'ran' },
        }),
      ])
    })

    it('drops a view, a database and a table whose name holds a backtick, each as the server lists it', async () => {
      const name = `${MADE}kinds`
      await shop(name)
      await sql(
        `CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`,
        `CREATE TABLE ${quote(name)}.\`we\`\`ird;\` (id INT)`,
      )
      const { admin } = tool()
      expect((await dropped(admin, { kind: 'view', database: name, name: 'v' })).outcome).toEqual({
        statement: `DROP VIEW \`${name}\`.\`v\``,
        state: 'ran',
      })
      expect(
        (await dropped(admin, { kind: 'table', database: name, name: 'we`ird;' })).outcome,
      ).toEqual({
        statement: `DROP TABLE \`${name}\`.\`we\`\`ird;\``,
        state: 'ran',
      })
      expect(await itemsIn(name)).toEqual(['t'])
      expect((await dropped(admin, { kind: 'database', database: name })).outcome).toEqual({
        statement: `DROP DATABASE \`${name}\``,
        state: 'ran',
      })
      expect(await ours()).toEqual([])
    })

    it('says what goes with a table, and which views break, at the Review', async () => {
      const name = `${MADE}notes`
      await shop(name)
      await sql(
        `CREATE TRIGGER ${quote(name)}.tr BEFORE INSERT ON ${quote(name)}.t FOR EACH ROW SET @x = 1`,
        `CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`,
      )
      const { admin } = tool()
      const { notes } = await planned(admin, { kind: 'table', database: name, name: 't' })
      expect(notes).toEqual([
        { message: 'Its trigger goes with it: `tr`.' },
        {
          message:
            product === 'MariaDB'
              ? `\`${name}\`.\`v\` names it, and may read it: such a view stays, and every read of it fails (1356) once it has gone.`
              : `\`${name}\`.\`v\` reads it: such a view stays, and every read of it fails (1356) once it has gone.`,
        },
      ])
      await dropped(admin, { kind: 'table', database: name, name: 't' })
      // As said: the view stays, and is broken.
      expect(await itemsIn(name)).toEqual(['v'])
      await expect(root.query(`SELECT * FROM ${quote(name)}.v`)).rejects.toMatchObject({
        errno: 1356,
      })
    })
  })

  describe('emptying a table', () => {
    it('truncates or deletes every row, as asked', async () => {
      const name = `${MADE}empty`
      await shop(name)
      await sql(
        `CREATE TABLE ${quote(name)}.u (id INT AUTO_INCREMENT PRIMARY KEY)`,
        `INSERT INTO ${quote(name)}.u VALUES (), (), ()`,
      )
      const { admin } = tool()
      expect(
        (await dropped(admin, { kind: 'empty', database: name, name: 't', how: 'truncate' }))
          .outcome,
      ).toEqual({
        statement: `TRUNCATE TABLE \`${name}\`.\`t\``,
        state: 'ran',
      })
      expect(await rowsIn(`${quote(name)}.t`)).toBe(0)
      expect(
        (await dropped(admin, { kind: 'empty', database: name, name: 'u', how: 'delete' })).outcome,
      ).toEqual({
        statement: `DELETE FROM \`${name}\`.\`u\``,
        state: 'ran',
      })
      expect(await rowsIn(`${quote(name)}.u`)).toBe(0)
      expect(await itemsIn(name)).toEqual(['t', 'u'])
    })

    it('empties as a login with DELETE alone, and its Truncate is the server’s to refuse, read back', async () => {
      const name = `${MADE}deleter`
      await shop(name)
      const { admin } = tool()
      const facts = await factsOf(admin, name, 't', 'deleter')
      expect([facts.truncate, facts.delete]).toEqual([
        { allowed: false, why: `This login has no DROP on \`${name}\`.\`t\`: Truncate needs it.` },
        { allowed: true },
      ])
      // Sent anyway, the server refuses it, and nothing changed.
      const truncated = await dropped(
        admin,
        { kind: 'empty', database: name, name: 't', how: 'truncate' },
        'deleter',
      )
      expect(truncated).toEqual({
        outcome: expect.objectContaining({
          state: 'refused',
          error: expect.objectContaining({ errno: 1142 }),
        }),
        left: { there: true, rows: { count: 3, exact: true } },
      })
      expect(
        (
          await dropped(
            admin,
            { kind: 'empty', database: name, name: 't', how: 'delete' },
            'deleter',
          )
        ).outcome.state,
      ).toBe('ran')
      expect(await rowsIn(`${quote(name)}.t`)).toBe(0)
    })

    it('says at the Review what a DELETE does to the rows that refer to it, and which triggers fire', async () => {
      const name = `${MADE}cascade`
      await shop(name)
      await sql(
        `CREATE TABLE ${quote(name)}.goes (id INT PRIMARY KEY, t INT, CONSTRAINT k_cascade FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(name)}.nulls (id INT PRIMARY KEY, t INT, CONSTRAINT k_null FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id) ON DELETE SET NULL) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(name)}.holds (id INT PRIMARY KEY, t INT, CONSTRAINT k_restrict FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id) ON DELETE RESTRICT) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(name)}.idle (id INT PRIMARY KEY, t INT, CONSTRAINT k_idle FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id)) ENGINE=InnoDB`,
        `INSERT INTO ${quote(name)}.holds VALUES (1, 1)`,
        `CREATE TRIGGER ${quote(name)}.gone AFTER DELETE ON ${quote(name)}.t FOR EACH ROW SET @x = 1`,
      )
      const { admin } = tool()
      const from = (table: string, constraint: string) =>
        `\`${name}\`.\`${table}\` refers to it (${constraint})`
      expect(
        (await planned(admin, { kind: 'empty', database: name, name: 't', how: 'delete' })).notes,
      ).toEqual([
        { message: 'Its DELETE trigger `gone` fires for each row.' },
        {
          message: `${from('goes', 'k_cascade')} with ON DELETE CASCADE: its rows that refer to a row go too.`,
        },
        {
          refusal: true,
          message: `${from('holds', 'k_restrict')} and has rows: the server refuses the DELETE, all of it, if any of its rows refers to a row.`,
        },
        {
          message: `${from('nulls', 'k_null')} with ON DELETE SET NULL: its rows that refer to a row keep nothing there, NULL.`,
        },
      ])
      // As said: the row that refers to one holds the DELETE back, all of it.
      const done = await dropped(admin, { kind: 'empty', database: name, name: 't', how: 'delete' })
      expect(done.outcome).toMatchObject({ state: 'refused', error: { errno: 1451 } })
      expect(done.left).toEqual({ there: true, rows: { count: 3, exact: true } })
      expect(await rowsIn(`${quote(name)}.t`)).toBe(3)
    })

    it('keeps what a DELETE removed where the server’s sessions start with autocommit off', async () => {
      const name = `${MADE}autocommit`
      await shop(name)
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        let first = true
        importer.run = async (statement, options) => {
          if (first) {
            first = false
            await run('SET SESSION autocommit = 0', options)
          }
          return run(statement, options)
        }
      })
      const { admin } = tool({ driver })
      expect(
        (await dropped(admin, { kind: 'empty', database: name, name: 't', how: 'delete' })).outcome
          .state,
      ).toBe('ran')
      expect(await rowsIn(`${quote(name)}.t`)).toBe(0)
    })
  })

  describe('what is refused before anything is sent', () => {
    it('is the server’s own databases, whatever goes', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      for (const drop of [
        { kind: 'database', database: 'mysql' },
        { kind: 'table', database: 'mysql', name: 'user' },
        { kind: 'empty', database: 'MySQL', name: 'db', how: 'delete' },
        { kind: 'view', database: 'sys', name: 'version' },
        { kind: 'database', database: 'information_schema' },
        { kind: 'database', database: 'Performance_Schema' },
      ]) {
        const response = await admin.fetch(asking(drop, { dryRun: true }))
        expect(await refusal(response)).toEqual({
          status: 400,
          code: 'refused',
          message: `\`${drop.database}\` is one of the server’s own databases: the tool drops nothing in it.`,
        })
      }
      expect(opens.importers).toBe(0)
    })

    it('is the database the connection’s URL names, in any case', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      // This server tells names apart by case: another case of it is another database, refused
      // so that it can't be taken for the connection's own.
      const upper = DATABASE.toUpperCase()
      for (const [name, message] of [
        [
          DATABASE,
          `\`${DATABASE}\` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.`,
        ],
        [
          upper,
          `\`${upper}\` differs from \`${DATABASE}\`, the database connection "main" opens, in case alone: the tool never drops it, so that it can’t be taken for that one.`,
        ],
      ]) {
        expect(
          await refusal(
            await admin.fetch(asking({ kind: 'database', database: name }, { dryRun: true })),
          ),
        ).toEqual({ status: 400, code: 'refused', message })
      }
      // A run too, with its plan and its name typed.
      const statement = `DROP DATABASE \`${DATABASE}\``
      const run = asking(
        { kind: 'database', database: DATABASE },
        { plan: sha256(statement), confirm: DATABASE },
      )
      expect((await refusal(await admin.fetch(run))).code).toBe('refused')
      expect(opens.importers).toBe(0)
      const [[there]] = (
        await root.query({
          sql: `SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${DATABASE}'`,
          rowsAsArray: true,
        })
      )[0] as [[number]]
      expect(Number(there)).toBe(1)
    })

    it('is any database on a pinned connection, and any table outside its own', async () => {
      const name = `${MADE}pin`
      await shop(name)
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      expect(
        await refusal(
          await admin.fetch(
            asking({ kind: 'database', database: name }, { dryRun: true }, 'pinned'),
          ),
        ),
      ).toEqual({
        status: 400,
        code: 'one-database',
        message: 'Connection "pinned" opens its own database only: it drops no database.',
      })
      expect(
        await refusal(
          await admin.fetch(
            asking({ kind: 'table', database: name, name: 't' }, { dryRun: true }, 'pinned'),
          ),
        ),
      ).toEqual({
        status: 400,
        code: 'one-database',
        message: 'Connection "pinned" opens its own database only: it drops nothing in another.',
      })
      expect(opens.queries).toEqual([])
      // Its own database's tables are its own.
      await sql(`CREATE TABLE ${DATABASE}.own (id INT)`)
      expect(
        (await dropped(admin, { kind: 'table', database: DATABASE, name: 'own' }, 'pinned')).outcome
          .state,
      ).toBe('ran')
      expect(await itemsIn(name)).toEqual(['t'])
    })

    it('is a name the server doesn’t list, or lists as something else', async () => {
      const name = `${MADE}unknown`
      await shop(name)
      await sql(`CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`)
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const cases: [object, string][] = [
        [
          { kind: 'database', database: `${MADE}nothing` },
          `The server lists no database \`${MADE}nothing\`.`,
        ],
        [
          { kind: 'table', database: name, name: 'nothing' },
          `The server lists no table or view \`nothing\` in \`${name}\`.`,
        ],
        [{ kind: 'table', database: name, name: 'v' }, `\`${name}\`.\`v\` is a view, not a table.`],
        [{ kind: 'view', database: name, name: 't' }, `\`${name}\`.\`t\` is a table, not a view.`],
        [
          { kind: 'empty', database: name, name: 'v', how: 'delete' },
          `\`${name}\`.\`v\` is a view, not a table.`,
        ],
      ]
      for (const [drop, message] of cases) {
        expect(await refusal(await admin.fetch(asking(drop, { dryRun: true })))).toEqual({
          status: 400,
          code: 'refused',
          message,
        })
      }
      // Compared exactly where the server compares names so: `T` is not `t`.
      const exact = await admin.fetch(
        asking({ kind: 'table', database: name, name: 'T' }, { dryRun: true }),
      )
      expect(await refusal(exact)).toEqual({
        status: 400,
        code: 'refused',
        message: `The server lists no table or view \`T\` in \`${name}\`.`,
      })
      expect(opens.importers).toBe(0)
    })

    it('is a table or a database another’s foreign key refers to, and a Truncate of such a table', async () => {
      const name = `${MADE}a_fk`
      const other = `${MADE}b_fk`
      await shop(name)
      await sql(
        `CREATE TABLE ${quote(name)}.child (id INT PRIMARY KEY, t INT, CONSTRAINT to_t FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id)) ENGINE=InnoDB`,
        `CREATE DATABASE ${quote(other)}`,
        `CREATE TABLE ${quote(other)}.c (id INT PRIMARY KEY, t INT, CONSTRAINT into_a FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id)) ENGINE=InnoDB`,
      )
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const both = `\`${name}\`.\`child\` refers to it (to_t). \`${other}\`.\`c\` refers to it (into_a).`
      expect(
        await refusal(
          await admin.fetch(asking({ kind: 'table', database: name, name: 't' }, { dryRun: true })),
        ),
      ).toEqual({
        status: 400,
        code: 'refused',
        message: `${both} The server refuses the drop while those keys stand.`,
      })
      expect(
        await refusal(
          await admin.fetch(
            asking({ kind: 'empty', database: name, name: 't', how: 'truncate' }, { dryRun: true }),
          ),
        ),
      ).toEqual({
        status: 400,
        code: 'refused',
        message: `${both} The server refuses TRUNCATE while those keys stand: Delete every row can empty it.`,
      })
      expect(
        await refusal(
          await admin.fetch(asking({ kind: 'database', database: name }, { dryRun: true })),
        ),
      ).toEqual({
        status: 400,
        code: 'refused',
        message: `\`${other}\`.\`c\` refers to \`${name}\`.\`t\` (into_a). The server refuses the drop while that key stands.`,
      })
      // The key inside the database stops nothing: the server drops both tables.
      await sql(`DROP TABLE ${quote(other)}.c`)
      expect((await dropped(admin, { kind: 'database', database: name })).outcome.state).toBe('ran')
      expect(opens.importers).toBe(1)
    })

    it('is a run whose statement isn’t the one shown (409), or whose name typed isn’t the name', async () => {
      const name = `${MADE}plan`
      await shop(name)
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const drop = { kind: 'table', database: name, name: 't' }
      const { plan } = await planned(admin, drop)
      expect(
        await refusal(
          await admin.fetch(
            asking({ ...drop, kind: 'empty', how: 'delete' }, { plan, confirm: 't' }),
          ),
        ),
      ).toEqual({
        status: 409,
        code: 'plan-changed',
        message: 'What goes has changed since the Review: review it again.',
      })
      for (const confirm of [undefined, '', 'T', ` t`, name]) {
        expect(
          await refusal(
            await admin.fetch(
              asking(drop, { plan, ...(confirm === undefined ? {} : { confirm }) }),
            ),
          ),
        ).toEqual({
          status: 400,
          code: 'bad-request',
          message: 'To run, send the name typed to confirm, exactly: "t".',
        })
      }
      expect(opens.importers).toBe(0)
      expect(await itemsIn(name)).toEqual(['t'])
    })

    it('is a run whose table was swapped, whose view changed, or whose database holds more, since the Review (409)', async () => {
      const name = `${MADE}swap`
      const at = quote(name)
      await shop(name)
      await sql(`CREATE TABLE ${at}.scratch (id INT)`, `INSERT INTO ${at}.scratch VALUES (1)`)
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const changed = {
        status: 409,
        code: 'plan-changed',
        message: 'What goes has changed since the Review: review it again.',
      }
      // The dialog showed `scratch`, of one row; then another table took its name.
      const table = { kind: 'table', database: name, name: 'scratch' }
      const { plan } = await planned(admin, table)
      await sql(`RENAME TABLE ${at}.scratch TO ${at}.scratch_old, ${at}.t TO ${at}.scratch`)
      expect(await refusal(await admin.fetch(asking(table, { plan, confirm: 'scratch' })))).toEqual(
        changed,
      )
      const view = { kind: 'view', database: name, name: 'v' }
      await sql(`CREATE VIEW ${at}.v AS SELECT 1 AS id`)
      const { plan: viewPlan } = await planned(admin, view)
      await sql(`CREATE OR REPLACE VIEW ${at}.v AS SELECT 2 AS id`)
      expect(
        await refusal(await admin.fetch(asking(view, { plan: viewPlan, confirm: 'v' }))),
      ).toEqual(changed)
      // A table made in the database after its Review would go unseen.
      const whole = { kind: 'database', database: name }
      const { plan: wholePlan } = await planned(admin, whole)
      await sql(`CREATE TABLE ${at}.late (id INT)`)
      expect(
        await refusal(await admin.fetch(asking(whole, { plan: wholePlan, confirm: name }))),
      ).toEqual(changed)
      expect(opens.importers).toBe(0)
      expect(await itemsIn(name)).toEqual(['late', 'scratch', 'scratch_old', 'v'])
      expect(await rowsIn(`${at}.scratch`)).toBe(3)
      // Nothing changed since: it runs.
      expect((await dropped(admin, whole)).outcome.state).toBe('ran')
    })

    it('is a request of another shape', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const name = `${MADE}shape`
      for (const [drop, more, message] of [
        [undefined, { dryRun: true }, '"drop" is what goes: { kind, database, … }.'],
        [
          { kind: 'user', database: name },
          { dryRun: true },
          '"drop.kind" is what goes: table, view, database or empty.',
        ],
        [{ kind: 'database' }, { dryRun: true }, '"drop.database" is a database’s name.'],
        [
          { kind: 'database', database: 'a\0b' },
          { dryRun: true },
          '"drop.database" is a database’s name.',
        ],
        [
          { kind: 'database', database: 'x'.repeat(65) },
          { dryRun: true },
          '"drop.database" is a database’s name.',
        ],
        [
          { kind: 'table', database: name },
          { dryRun: true },
          '"drop.name" is a table’s or a view’s name.',
        ],
        [
          { kind: 'database', database: name, name: 't' },
          { dryRun: true },
          'A database takes no "name".',
        ],
        [
          { kind: 'empty', database: name, name: 't' },
          { dryRun: true },
          '"drop.how" is truncate or delete.',
        ],
        [
          { kind: 'table', database: name, name: 't', how: 'delete' },
          { dryRun: true },
          'Only "empty" takes "how".',
        ],
        [
          { kind: 'table', database: name, name: 't' },
          { dryRun: 'yes' },
          '"dryRun" is true or false.',
        ],
        [{ kind: 'table', database: name, name: 't' }, {}, 'To run, send the dry run’s "plan".'],
      ] as [unknown, Record<string, unknown>, string][]) {
        expect(await refusal(await admin.fetch(asking(drop, more)))).toEqual({
          status: 400,
          code: 'bad-request',
          message,
        })
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
    })
  })

  describe('after a statement that didn’t run, or may not have', () => {
    it('reads the database back and lists what is left: MariaDB drops part of it before it refuses', async () => {
      const name = `${MADE}a_part`
      const other = `${MADE}b_part`
      await shop(name)
      await sql(
        `CREATE TABLE ${quote(name)}.other (id INT PRIMARY KEY) ENGINE=InnoDB`,
        `CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.other`,
        `CREATE DATABASE ${quote(other)}`,
        `CREATE TABLE ${quote(other)}.c (id INT PRIMARY KEY, t INT, FOREIGN KEY (t) REFERENCES ${quote(name)}.t (id)) ENGINE=InnoDB`,
      )
      // This login doesn't see the key, so the tool sends it, and the server refuses.
      const { admin } = tool()
      const done = await dropped(admin, { kind: 'database', database: name }, 'blind')
      expect(done.outcome).toMatchObject({
        state: 'refused',
        error: { errno: product === 'MariaDB' ? 1451 : 3730 },
      })
      expect(done.left).toEqual(
        product === 'MariaDB'
          ? { there: true, items: [{ name: 't', kind: 'table' }], total: 1 }
          : {
              there: true,
              items: [
                { name: 'other', kind: 'table' },
                { name: 't', kind: 'table' },
                { name: 'v', kind: 'view' },
              ],
              total: 3,
            },
      )
      expect(await itemsIn(name)).toEqual(done.left!.items!.map((item) => item.name))
    })

    it('says a statement under a lost connection is in doubt, and reads back whether it is there', async () => {
      const name = `${MADE}doubt`
      await shop(name)
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        // The session's setting first, then the statement, under a connection that went.
        importer.run = (statement, options) =>
          statement.startsWith('SET SESSION')
            ? run(statement, options)
            : Promise.reject(
                new ConnectionError('The import’s connection was lost: read ECONNRESET'),
              )
      })
      const { admin, audit } = tool({ driver })
      expect(await dropped(admin, { kind: 'table', database: name, name: 't' })).toEqual({
        outcome: {
          statement: `DROP TABLE \`${name}\`.\`t\``,
          state: 'in-doubt',
          error: {
            errno: 2013,
            code: 'HY000',
            message: 'The import’s connection was lost: read ECONNRESET',
          },
        },
        left: { there: true },
      })
      expect(audit.map((event) => event.drop)).toEqual([
        { step: 'start', kind: 'table' },
        { step: 'end', kind: 'table', outcome: 'in-doubt' },
      ])
    })

    it('says InnoDB rolls back a DELETE stopped at the time limit, and reads its rows back', async () => {
      const name = `${MADE}stopped`
      await shop(name)
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = async (statement, options) =>
          statement.startsWith('DELETE')
            ? { error: { errno: 1317, code: '70100', message: 'Query execution was interrupted' } }
            : run(statement, options)
      })
      const { admin } = tool({ driver })
      expect(
        await dropped(admin, { kind: 'empty', database: name, name: 't', how: 'delete' }),
      ).toEqual({
        outcome: expect.objectContaining({ state: 'in-doubt' }),
        left: { there: true, rows: { count: 3, exact: true } },
        notes: [
          {
            message:
              'It was stopped at its time limit. InnoDB undoes what a stopped DELETE did, which takes time too: rows come back as it does.',
          },
        ],
      })
    })

    it('says what couldn’t be read back, and why', async () => {
      const name = `${MADE}unread`
      await shop(name)
      let sent = false
      const { driver: reading } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = async (statement, options) => {
          if (statement.startsWith('SET SESSION')) return run(statement, options)
          sent = true
          return { error: { errno: 1205, code: 'HY000', message: 'Lock wait timeout exceeded' } }
        }
      })
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        const real = reading(connection)
        if (real === NO_DROPS) return real
        const query = real.query.bind(real)
        real.query = (statement, more) =>
          sent
            ? Promise.reject(new ConnectionError('Could not connect to MySQL: read ECONNRESET'))
            : query(statement, more)
        return real
      }
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { admin } = tool({ driver })
        expect(await dropped(admin, { kind: 'table', database: name, name: 't' })).toEqual({
          outcome: expect.objectContaining({ state: 'refused' }),
          left: { there: null },
          notes: [
            {
              message:
                'Another session holds the table, for example a long transaction or a backup: the server waited 10 seconds for it, then refused, so nothing was dropped. Try again later.',
            },
            {
              message:
                'What is there now couldn’t be read back: Could not connect to MySQL: read ECONNRESET',
            },
          ],
        })
      } finally {
        errors.mockRestore()
      }
    })
  })

  describe('how many at once', () => {
    it('runs two at once on a connection, with 50 asked at once', async () => {
      const name = `${MADE}many_at_once`
      await sql(`CREATE DATABASE ${quote(name)}`)
      const tables = Array.from({ length: 50 }, (_, i) => `t${i}`)
      for (const table of tables) await sql(`CREATE TABLE ${quote(name)}.${table} (id INT)`)
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const plans: string[] = []
      for (const table of tables)
        plans.push((await planned(admin, { kind: 'table', database: name, name: table })).plan)
      const answers = await Promise.all(
        tables.map((table, i) =>
          admin.fetch(
            asking(
              { kind: 'table', database: name, name: table },
              { plan: plans[i], confirm: table },
            ),
          ),
        ),
      )
      expect(answers.filter((response) => response.status === 200)).toHaveLength(2)
      expect(opens.importers).toBe(2)
      for (const response of answers.filter((r) => r.status !== 200)) {
        expect(await refusal(response)).toEqual({
          status: 409,
          code: 'drop-limit',
          message:
            'Connection "main" has 2 drops running, the most it takes at once. Try again in a moment.',
        })
      }
      expect(await itemsIn(name)).toHaveLength(48)
      // Each gave its place back.
      expect(
        (await dropped(admin, { kind: 'table', database: name, name: (await itemsIn(name))[0]! }))
          .outcome.state,
      ).toBe('ran')
    })

    it('answers a Review while two runs hold the places, and still refuses a third run', async () => {
      const name = `${MADE}cap`
      await sql(`CREATE DATABASE ${quote(name)}`)
      for (const table of ['a', 'b', 'c']) {
        await sql(
          `CREATE TABLE ${quote(name)}.${table} (id INT PRIMARY KEY) ENGINE=InnoDB`,
          `INSERT INTO ${quote(name)}.${table} VALUES (1), (2), (3)`,
        )
      }
      const { admin } = tool()
      const empty = (table: string) => ({
        kind: 'empty',
        database: name,
        name: table,
        how: 'delete',
      })
      const plans = [
        (await planned(admin, empty('a'))).plan,
        (await planned(admin, empty('b'))).plan,
      ]
      const holder = await another()
      const runs: Promise<Response>[] = []
      try {
        // Two DELETEs wait on a row each, and hold the connection's two places meanwhile.
        await holder.query('START TRANSACTION')
        await holder.query(`SELECT * FROM ${quote(name)}.a WHERE id = 2 FOR UPDATE`)
        await holder.query(`SELECT * FROM ${quote(name)}.b WHERE id = 2 FOR UPDATE`)
        for (const [i, table] of ['a', 'b'].entries()) {
          runs.push(admin.fetch(asking(empty(table), { plan: plans[i], confirm: table })))
        }
        await vi.waitFor(async () => expect(await running(`DELETE FROM \`${name}\`.`)).toBe(2), {
          timeout: 10_000,
          interval: 50,
        })
        const review = await admin.fetch(
          asking({ kind: 'table', database: name, name: 'c' }, { dryRun: true }),
        )
        expect(review.status, await review.clone().text()).toBe(200)
        const { plan } = (await review.json()) as DropPlan
        const third = await admin.fetch(
          asking({ kind: 'table', database: name, name: 'c' }, { plan, confirm: 'c' }),
        )
        expect((await refusal(third)).code).toBe('drop-limit')
      } finally {
        await holder.query('ROLLBACK')
        await holder.end()
      }
      const done = await Promise.all(runs)
      expect(done.map((response) => response.status)).toEqual([200, 200])
      expect(await itemsIn(name)).toEqual(['a', 'b', 'c'])
    })
  })

  describe('what the Review and Done say', () => {
    it('names every table a DELETE’s cascade reaches, across databases, and a key further down that refuses it', async () => {
      const a = `${MADE}a_casc`
      const b = `${MADE}b_casc`
      const rows = async () => {
        await sql(
          `INSERT INTO ${quote(a)}.ga VALUES (1), (2)`,
          `INSERT INTO ${quote(a)}.gb VALUES (10, 1), (11, 2)`,
          `INSERT INTO ${quote(b)}.gc VALUES (100, 10), (101, 11), (102, NULL)`,
          `INSERT INTO ${quote(b)}.gn VALUES (1000, 100)`,
        )
      }
      await sql(
        `CREATE DATABASE ${quote(a)}`,
        `CREATE DATABASE ${quote(b)}`,
        `CREATE TABLE ${quote(a)}.ga (id INT PRIMARY KEY) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(a)}.gb (id INT PRIMARY KEY, a INT, CONSTRAINT gb_k FOREIGN KEY (a) REFERENCES ${quote(a)}.ga (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(b)}.gc (id INT PRIMARY KEY, b INT, CONSTRAINT gc_k FOREIGN KEY (b) REFERENCES ${quote(a)}.gb (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(b)}.gn (id INT PRIMARY KEY, c INT, CONSTRAINT gn_k FOREIGN KEY (c) REFERENCES ${quote(b)}.gc (id) ON DELETE SET NULL) ENGINE=InnoDB`,
      )
      await rows()
      const { admin } = tool()
      const drop = { kind: 'empty', database: a, name: 'ga', how: 'delete' }
      const gb = `\`${a}\`.\`gb\``
      const gc = `\`${b}\`.\`gc\``
      const gn = `\`${b}\`.\`gn\``
      const byGb = `Rows of ${gb} go as ${gb} refers to it (gb_k) with ON DELETE CASCADE.`
      const byGc = `Rows of ${gc} go as ${gc} refers to ${gb} (gc_k), and ${gb} refers to it (gb_k), each with ON DELETE CASCADE.`
      expect((await planned(admin, drop)).notes).toEqual([
        {
          message: `${gb} refers to it (gb_k) with ON DELETE CASCADE: its rows that refer to a row go too.`,
        },
        {
          message: `${gc} refers to ${gb} (gc_k) with ON DELETE CASCADE: its rows that refer to a row that goes go too. ${byGb}`,
        },
        {
          message: `${gn} refers to ${gc} (gn_k) with ON DELETE SET NULL: its rows that refer to a row that goes keep nothing there, NULL. ${byGc}`,
        },
      ])
      // As said: the rows of the other database's table that referred to one that went are gone.
      expect((await dropped(admin, drop)).outcome.state).toBe('ran')
      const [left] = await root.query({
        sql: `SELECT (SELECT GROUP_CONCAT(id) FROM ${quote(b)}.gc), (SELECT COUNT(*) FROM ${quote(b)}.gn WHERE c IS NULL)`,
        rowsAsArray: true,
      })
      expect((left as unknown[][])[0]!.map(String)).toEqual(['102', '1'])

      // A key further down that holds its rows: the server refuses, all of it, as the Review says.
      await sql(
        `DELETE FROM ${quote(b)}.gn`,
        `DELETE FROM ${quote(b)}.gc`,
        `ALTER TABLE ${quote(b)}.gc DROP FOREIGN KEY gc_k`,
        `ALTER TABLE ${quote(b)}.gc ADD CONSTRAINT gc_r FOREIGN KEY (b) REFERENCES ${quote(a)}.gb (id) ON DELETE RESTRICT`,
      )
      await rows()
      expect((await planned(admin, drop)).notes).toEqual([
        {
          message: `${gb} refers to it (gb_k) with ON DELETE CASCADE: its rows that refer to a row go too.`,
        },
        {
          refusal: true,
          message: `${gc} refers to ${gb} (gc_r) and has rows: the server refuses the DELETE, all of it, if any of its rows refers to a row that goes. ${byGb}`,
        },
      ])
      const done = await dropped(admin, drop)
      expect(done.outcome).toMatchObject({ state: 'refused', error: { errno: 1451 } })
      expect(done.left).toEqual({ there: true, rows: { count: 2, exact: true } })
    })

    it('says the server may refuse a cascade 15 keys deep, and a key of a table to itself', async () => {
      const name = `${MADE}deep`
      const at = quote(name)
      await sql(
        `CREATE DATABASE ${at}`,
        `CREATE TABLE ${at}.t0 (id INT PRIMARY KEY) ENGINE=InnoDB`,
        `INSERT INTO ${at}.t0 VALUES (1)`,
      )
      for (let i = 1; i <= 15; i++) {
        await sql(
          `CREATE TABLE ${at}.t${i} (id INT PRIMARY KEY, up INT, CONSTRAINT k${i} FOREIGN KEY (up) REFERENCES ${at}.t${i - 1} (id) ON DELETE CASCADE) ENGINE=InnoDB`,
          `INSERT INTO ${at}.t${i} VALUES (1, 1)`,
        )
      }
      await sql(
        `CREATE TABLE ${at}.s (id INT PRIMARY KEY, up INT, CONSTRAINT s_self FOREIGN KEY (up) REFERENCES ${at}.s (id)) ENGINE=InnoDB`,
        `INSERT INTO ${at}.s VALUES (1, NULL), (2, 1), (3, 2)`,
        `CREATE TABLE ${at}.c (id INT PRIMARY KEY, up INT, CONSTRAINT c_self FOREIGN KEY (up) REFERENCES ${at}.c (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `INSERT INTO ${at}.c VALUES (1, NULL), (2, 1)`,
        // Two tables whose keys refer to each other, round a circle.
        `CREATE TABLE ${at}.x (id INT PRIMARY KEY, y INT) ENGINE=InnoDB`,
        `CREATE TABLE ${at}.y (id INT PRIMARY KEY, x INT, CONSTRAINT y_x FOREIGN KEY (x) REFERENCES ${at}.x (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `ALTER TABLE ${at}.x ADD CONSTRAINT x_y FOREIGN KEY (y) REFERENCES ${at}.y (id) ON DELETE CASCADE`,
      )
      const { admin } = tool()
      const t = (i: number) => `\`${name}\`.\`t${i}\``
      const chain = Array.from({ length: 15 }, (_, j) => 15 - j)
        .map((i) => `${t(i)} refers to ${i === 1 ? 'it' : t(i - 1)} (k${i})`)
        .join(', ')
        .replace(/, (\S+ refers to it \(k1\))$/, ', and $1')
      const deep = (
        await planned(admin, { kind: 'empty', database: name, name: 't0', how: 'delete' })
      ).notes
      expect(deep).toHaveLength(16)
      expect(deep.at(-1)).toEqual({
        message: `${t(15)} is 15 keys away by ON DELETE CASCADE: ${chain}. Where rows refer that far, the cascade goes past InnoDB’s 15 levels and the server refuses the DELETE, all of it.`,
      })
      // As said: it goes too far, and the server refuses.
      const done = await dropped(admin, {
        kind: 'empty',
        database: name,
        name: 't0',
        how: 'delete',
      })
      expect(done.outcome.state).toBe('refused')
      expect(await rowsIn(`${at}.t0`)).toBe(1)

      const self = { kind: 'empty', database: name, name: 's', how: 'delete' }
      const order = `\`${name}\`.\`s\` refers to itself (s_self) and has rows: InnoDB checks that key row by row, so the server may refuse the DELETE (1451) where a row goes before one that refers to it.`
      expect((await planned(admin, self)).notes).toEqual([{ refusal: true, message: order }])
      // A login that may only DELETE has no other way.
      expect((await planned(admin, self, 'deleter')).notes).toEqual([
        {
          refusal: true,
          message: `${order} Delete is the only choice for this login, as Truncate needs DROP; where the server refuses, nothing is deleted.`,
        },
      ])
      const refused = await dropped(admin, self, 'deleter')
      expect(refused.outcome).toMatchObject({ state: 'refused', error: { errno: 1451 } })
      expect(await rowsIn(`${at}.s`)).toBe(3)
      expect(
        (await planned(admin, { kind: 'empty', database: name, name: 'c', how: 'delete' })).notes,
      ).toEqual([
        {
          message: `\`${name}\`.\`c\` refers to itself (c_self) with ON DELETE CASCADE: where its rows refer to each other 15 deep or more, the cascade goes past InnoDB’s 15 levels and the server refuses the DELETE, all of it.`,
        },
      ])
      const y = `\`${name}\`.\`y\``
      const { opens, driver } = counting()
      const { admin: counted } = tool({ driver })
      expect(
        (await planned(counted, { kind: 'empty', database: name, name: 'x', how: 'delete' })).notes,
      ).toEqual([
        {
          message: `${y} refers to it (y_x) with ON DELETE CASCADE: its rows that refer to a row go too.`,
        },
        {
          message: `It refers to ${y} (x_y), and ${y} refers to it (y_x), each with ON DELETE CASCADE, round a circle: where rows refer round it 15 deep or more, the cascade goes past InnoDB’s 15 levels and the server refuses the DELETE, all of it.`,
        },
      ])
      // Each table's keys are read once, however they go round: x's, then y's.
      expect(
        opens.queries.filter((query) => query.includes('REFERENTIAL_CONSTRAINTS')),
      ).toHaveLength(2)
    }, 60_000)

    it('says a DELETE on MyISAM keeps what it deleted before a stop, where InnoDB gives every row back', async () => {
      const name = `${MADE}engine`
      const at = quote(name)
      await sql(`CREATE DATABASE ${at}`)
      const values = Array.from({ length: 400 }, (_, i) => `(${i + 1})`).join(', ')
      for (const [table, engine] of [
        ['my', 'MyISAM'],
        ['inno', 'InnoDB'],
      ]) {
        await sql(
          `CREATE TABLE ${at}.${table} (id INT PRIMARY KEY) ENGINE=${engine}`,
          `INSERT INTO ${at}.${table} VALUES ${values}`,
          // Row 200 holds the DELETE until the time limit stops it, past half of the rows.
          `CREATE TRIGGER ${at}.${table}_slow BEFORE DELETE ON ${at}.${table} FOR EACH ROW IF OLD.id = 200 THEN DO SLEEP(30); END IF`,
        )
      }
      const { admin } = tool({ imports: { statementTimeoutMs: 1_500 } })
      const [my, inno] = [await factsOf(admin, name, 'my'), await factsOf(admin, name, 'inno')]
      expect([my.engine, my.transactional, inno.engine, inno.transactional]).toEqual([
        'MyISAM',
        false,
        'InnoDB',
        true,
      ])
      const myisam = `\`${name}\`.\`my\` is stored by MyISAM, which can’t undo part of a statement`
      const drop = { kind: 'empty', database: name, name: 'my', how: 'delete' }
      expect((await planned(admin, drop)).notes).toEqual([
        { message: 'Its DELETE trigger `my_slow` fires for each row.' },
        {
          message: `${myisam}: if the DELETE stops at its time limit or on an error, the rows it deleted before then stay deleted.`,
        },
      ])
      const done = await dropped(admin, drop)
      const left = await rowsIn(`${at}.my`)
      expect(left).toBeLessThan(400)
      expect(done).toEqual({
        outcome: expect.objectContaining({
          state: 'in-doubt',
          error: expect.objectContaining({ errno: 1317 }),
        }),
        left: { there: true, rows: { count: left, exact: true } },
        notes: [
          {
            message: `It was stopped at its time limit. ${myisam}: the rows it deleted before then stay deleted, and it has ${left} rows now.`,
          },
        ],
      })
      expect(
        await dropped(admin, { kind: 'empty', database: name, name: 'inno', how: 'delete' }),
      ).toEqual({
        outcome: expect.objectContaining({ state: 'in-doubt' }),
        left: { there: true, rows: { count: 400, exact: true } },
        notes: [
          {
            message:
              'It was stopped at its time limit. InnoDB undoes what a stopped DELETE did, which takes time too: rows come back as it does.',
          },
        ],
      })
    }, 30_000)

    it('gives up within a short lock wait where another session holds the table, and a read of it waits no longer', async () => {
      const name = `${MADE}locked`
      await shop(name)
      await sql(`CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`)
      const sent: string[] = []
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = (statement, options) => {
          sent.push(statement)
          // A test waits less than the tool's ten seconds.
          return run(statement.replace(/lock_wait_timeout = 10$/, 'lock_wait_timeout = 2'), options)
        }
      })
      const statementTimeoutMs = 20_000
      const { admin } = tool({ driver, imports: { statementTimeoutMs } })
      const holds = (what: string) =>
        `Another session holds ${what}, for example a long transaction or a backup: the server waited 10 seconds for it, then refused, so nothing was`
      const holder = await another()
      try {
        // As a backup's transaction does: it has read the table, and holds it until it ends.
        await holder.query('START TRANSACTION')
        await holder.query(`SELECT * FROM ${quote(name)}.v`)
        const truncate = `TRUNCATE TABLE \`${name}\`.\`t\``
        const emptying = dropped(admin, {
          kind: 'empty',
          database: name,
          name: 't',
          how: 'truncate',
        })
        await vi.waitFor(async () => expect(await running(truncate)).toBe(1), {
          timeout: 10_000,
          interval: 50,
        })
        const reader = await another()
        const started = performance.now()
        await reader.query(`SELECT COUNT(*) FROM ${quote(name)}.t`)
        const waited = performance.now() - started
        await reader.end()
        expect(await emptying).toEqual({
          outcome: {
            statement: truncate,
            state: 'refused',
            error: expect.objectContaining({ errno: 1205 }),
          },
          left: { there: true, rows: { count: 3, exact: true } },
          notes: [{ message: `${holds('the table')} emptied. Try again later.` }],
        })
        // Not the statement's limit: the run waited the lock wait alone, and so did the read.
        expect(waited).toBeLessThan(statementTimeoutMs / 2)
        for (const [drop, what] of [
          [{ kind: 'table', database: name, name: 't' }, 'the table'],
          [{ kind: 'view', database: name, name: 'v' }, 'the view'],
          [{ kind: 'database', database: name }, 'something in the database'],
        ] as const) {
          const done = await dropped(admin, drop)
          expect(done.outcome).toMatchObject({ state: 'refused', error: { errno: 1205 } })
          expect(done.notes).toEqual([{ message: `${holds(what)} dropped. Try again later.` }])
        }
      } finally {
        await holder.query('ROLLBACK')
        await holder.end()
      }
      expect(await itemsIn(name)).toEqual(['t', 'v'])
      // Each of the four set the wait in its own session first; a DELETE keeps its own.
      expect(sent.filter((statement) => statement.startsWith('SET SESSION'))).toEqual(
        Array(4).fill('SET SESSION lock_wait_timeout = 10'),
      )
      await dropped(admin, { kind: 'empty', database: name, name: 't', how: 'delete' })
      expect(sent.at(-2)).toBe('SET SESSION autocommit = 1')
    }, 120_000)

    it.runIf(product === 'MySQL')(
      'notes that MySQL may refuse to drop a view root defined, to a login without SYSTEM_USER',
      async () => {
        const name = `${MADE}a_definer`
        await shop(name)
        await sql(`CREATE VIEW ${quote(name)}.v AS SELECT id FROM ${quote(name)}.t`)
        const { admin } = tool()
        const drop = { kind: 'view', database: name, name: 'v' }
        expect((await planned(admin, drop, 'blind')).notes).toEqual([
          {
            message: `\`${name}\`.\`v\` was defined by root@%, and this login doesn’t hold SYSTEM_USER: if root@% does, as root does, MySQL refuses the drop (1227).`,
          },
        ])
        // As said: it is refused, and nothing greyed it.
        expect((await factsOf(admin, name, 'v', 'blind')).drop).toEqual({ allowed: true })
        expect((await dropped(admin, drop, 'blind')).outcome).toMatchObject({
          state: 'refused',
          error: { errno: 1227 },
        })
        // Root holds it: no such note, and the view goes.
        expect((await planned(admin, drop)).notes).toEqual([])
        expect((await dropped(admin, drop)).outcome.state).toBe('ran')
      },
    )

    it.runIf(product === 'MariaDB')(
      'greys Truncate of a system-versioned table, and says Delete leaves its rows in its history',
      async () => {
        const name = `${MADE}versioned`
        await sql(
          `CREATE DATABASE ${quote(name)}`,
          `CREATE TABLE ${quote(name)}.sv (id INT) WITH SYSTEM VERSIONING`,
          `INSERT INTO ${quote(name)}.sv VALUES (1), (2)`,
        )
        const { admin } = tool()
        const why = `\`${name}\`.\`sv\` is system-versioned: the server refuses TRUNCATE TABLE on it (4137).`
        const facts = await factsOf(admin, name, 'sv')
        expect([facts.drop, facts.truncate, facts.delete]).toEqual([
          { allowed: true },
          { allowed: false, why },
          { allowed: true },
        ])
        const truncate = { kind: 'empty', database: name, name: 'sv', how: 'truncate' }
        expect(await refusal(await admin.fetch(asking(truncate, { dryRun: true })))).toEqual({
          status: 400,
          code: 'refused',
          message: why,
        })
        const drop = { kind: 'empty', database: name, name: 'sv', how: 'delete' }
        expect((await planned(admin, drop)).notes).toEqual([
          {
            message: `\`${name}\`.\`sv\` is system-versioned: the rows a DELETE removes stay in its history, which SELECT … FOR SYSTEM_TIME ALL still reads. The tool doesn’t remove history.`,
          },
        ])
        expect((await dropped(admin, drop)).outcome.state).toBe('ran')
        expect(await rowsIn(`${quote(name)}.sv`)).toBe(0)
        expect(await rowsIn(`${quote(name)}.sv FOR SYSTEM_TIME ALL`)).toBe(2)
      },
    )

    it('refreshes MySQL’s cached count of a table’s rows after an Empty that ran, where the login may', async () => {
      const name = `${MADE}a_counted`
      const at = quote(name)
      await shop(name)
      for (const table of ['u', 'w']) {
        await sql(
          `CREATE TABLE ${at}.${table} (id INT PRIMARY KEY) ENGINE=InnoDB`,
          `INSERT INTO ${at}.${table} VALUES (1), (2), (3)`,
        )
      }
      await sql(`ANALYZE TABLE ${at}.t, ${at}.u, ${at}.w`)
      let failing = false
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        if (connection.name === 'other') return NO_DROPS
        const real = openDriver(connection)
        const query = real.query.bind(real)
        real.query = (statement, more) =>
          failing && statement.startsWith('ANALYZE')
            ? Promise.reject(new QueryError('Lock wait timeout exceeded', 'HY000', { errno: 1205 }))
            : query(statement, more)
        return real
      }
      const { admin, audit } = tool({ driver })
      const estimates = async () => {
        const response = await admin.fetch(call('/tables?connection=main'))
        const { tables } = (await response.json()) as {
          tables: { schema: string; name: string; estimatedRows: number | null }[]
        }
        return tables
          .filter((table) => table.schema === name)
          .map((table) => [table.name, table.estimatedRows])
      }
      expect(await estimates()).toEqual([
        ['t', 3],
        ['u', 3],
        ['w', 3],
      ])
      const truncated = await dropped(admin, {
        kind: 'empty',
        database: name,
        name: 't',
        how: 'truncate',
      })
      const deleted = await dropped(admin, {
        kind: 'empty',
        database: name,
        name: 'u',
        how: 'delete',
      })
      expect([truncated, deleted]).toEqual([
        { outcome: expect.objectContaining({ state: 'ran' }) },
        { outcome: expect.objectContaining({ state: 'ran' }) },
      ])
      const analyze = (table: string) => `ANALYZE NO_WRITE_TO_BINLOG TABLE \`${name}\`.\`${table}\``
      const analyzed = audit.filter((event) => event.drop?.analyze)
      if (product === 'MySQL') {
        expect(await estimates()).toEqual([
          ['t', 0],
          ['u', 0],
          ['w', 3],
        ])
        expect(analyzed.map((event) => [event.statement, event.drop])).toEqual([
          [`${analyze('t')};\n`, { step: 'start', kind: 'empty', how: 'truncate', analyze: true }],
          [
            `${analyze('t')}; -- ran\n`,
            { step: 'end', kind: 'empty', how: 'truncate', analyze: true, outcome: 'ran' },
          ],
          [`${analyze('u')};\n`, { step: 'start', kind: 'empty', how: 'delete', analyze: true }],
          [
            `${analyze('u')}; -- ran\n`,
            { step: 'end', kind: 'empty', how: 'delete', analyze: true, outcome: 'ran' },
          ],
        ])
      } else {
        expect(analyzed).toEqual([])
      }
      // Where it fails, the Empty still ran, and Done says what the sidebar may show.
      failing = true
      const unrefreshed = await dropped(admin, {
        kind: 'empty',
        database: name,
        name: 'w',
        how: 'truncate',
      })
      expect(unrefreshed).toEqual(
        product === 'MySQL'
          ? {
              outcome: expect.objectContaining({ state: 'ran' }),
              notes: [
                {
                  message:
                    'MySQL’s cached count of its rows couldn’t be refreshed (ERROR 1205 (HY000): Lock wait timeout exceeded), so the sidebar may show the old number for a while: a day, by default.',
                },
              ],
            }
          : { outcome: expect.objectContaining({ state: 'ran' }) },
      )
      // A login without INSERT on it may not refresh it: Done says so, and nothing more is sent.
      await sql(`INSERT INTO ${at}.w VALUES (1)`)
      const before = audit.length
      const blind = await dropped(
        admin,
        { kind: 'empty', database: name, name: 'w', how: 'truncate' },
        'blind',
      )
      expect(blind).toEqual(
        product === 'MySQL'
          ? {
              outcome: expect.objectContaining({ state: 'ran' }),
              notes: [
                {
                  message:
                    'The sidebar’s count of its rows is MySQL’s cached estimate, and may show the old number for a while, a day by default: this login may not refresh it, as ANALYZE TABLE needs SELECT and INSERT on the table.',
                },
              ],
            }
          : { outcome: expect.objectContaining({ state: 'ran' }) },
      )
      expect(audit.slice(before).map((event) => event.drop?.step)).toEqual(['start', 'end'])
    })

    /** The server's guess at each table's rows, as the sidebar lists them, in `databases`. */
    async function estimatesIn(admin: DbAdmin, ...databases: string[]) {
      const response = await admin.fetch(call('/tables?connection=main'))
      const { tables } = (await response.json()) as {
        tables: { schema: string; name: string; estimatedRows: number | null }[]
      }
      return tables
        .filter((table) => databases.includes(table.schema))
        .map((table) => [`${table.schema}.${table.name}`, table.estimatedRows])
    }

    /** The tables each ANALYZE of the audit refreshed, in the order sent: `db.table`. */
    const analyzedIn = (audit: AuditEvent[]) =>
      audit
        .filter((event) => event.drop?.analyze && event.drop.step === 'start')
        .map((event) => /TABLE `(.+)`\.`(.+)`;/.exec(event.statement)!.slice(1).join('.'))

    it('refreshes MySQL’s cached count of every table a DELETE’s cascade reached, across databases, and of no other', async () => {
      const name = `${MADE}a_cascade`
      const other = `${MADE}a_cascade_b`
      const at = quote(name)
      await sql(
        `CREATE DATABASE ${at}`,
        `CREATE DATABASE ${quote(other)}`,
        `CREATE TABLE ${at}.vc_parent (id INT PRIMARY KEY) ENGINE=InnoDB`,
        `CREATE TABLE ${at}.vc_child (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES ${at}.vc_parent (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `CREATE TABLE ${quote(other)}.vc_grand (id INT PRIMARY KEY, c INT, FOREIGN KEY (c) REFERENCES ${at}.vc_child (id) ON DELETE CASCADE) ENGINE=InnoDB`,
        `CREATE TABLE ${at}.vc_nulled (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES ${at}.vc_parent (id) ON DELETE SET NULL) ENGINE=InnoDB`,
        `INSERT INTO ${at}.vc_parent VALUES (1), (2), (3)`,
        `INSERT INTO ${at}.vc_child VALUES (1, 1), (2, 2), (3, 3)`,
        `INSERT INTO ${quote(other)}.vc_grand VALUES (1, 1), (2, 2), (3, 3)`,
        `INSERT INTO ${at}.vc_nulled VALUES (1, 1), (2, 2), (3, 3)`,
        `ANALYZE TABLE ${at}.vc_parent, ${at}.vc_child, ${quote(other)}.vc_grand, ${at}.vc_nulled`,
      )
      const { admin, audit } = tool()
      expect(await estimatesIn(admin, name, other)).toEqual([
        [`${name}.vc_child`, 3],
        [`${name}.vc_nulled`, 3],
        [`${name}.vc_parent`, 3],
        [`${other}.vc_grand`, 3],
      ])
      const done = await dropped(admin, {
        kind: 'empty',
        database: name,
        name: 'vc_parent',
        how: 'delete',
      })
      expect(done).toEqual({ outcome: expect.objectContaining({ state: 'ran' }) })
      expect([await rowsIn(`${at}.vc_child`), await rowsIn(`${quote(other)}.vc_grand`)]).toEqual([
        0, 0,
      ])
      if (product === 'MySQL') {
        // The rows SET NULL kept are still there: its count needs nothing.
        expect(await estimatesIn(admin, name, other)).toEqual([
          [`${name}.vc_child`, 0],
          [`${name}.vc_nulled`, 3],
          [`${name}.vc_parent`, 0],
          [`${other}.vc_grand`, 0],
        ])
        expect(analyzedIn(audit)).toEqual([
          `${name}.vc_parent`,
          `${name}.vc_child`,
          `${other}.vc_grand`,
        ])
        expect(audit.filter((event) => event.drop?.analyze).map((event) => event.drop)).toEqual(
          Array.from({ length: 3 }, () => [
            { step: 'start', kind: 'empty', how: 'delete', analyze: true },
            { step: 'end', kind: 'empty', how: 'delete', analyze: true, outcome: 'ran' },
          ]).flat(),
        )
      } else {
        expect(analyzedIn(audit)).toEqual([])
      }
    })

    it('names the tables of a cascade whose counts it doesn’t refresh: past 20, where the login may not, and after an ANALYZE that failed', async () => {
      const name = `${MADE}a_reach`
      const at = quote(name)
      const children = Array.from({ length: 22 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`)
      await sql(
        `CREATE DATABASE ${at}`,
        `CREATE TABLE ${at}.p (id INT PRIMARY KEY) ENGINE=InnoDB`,
        `INSERT INTO ${at}.p VALUES (1)`,
        ...children.flatMap((child) => [
          `CREATE TABLE ${at}.${child} (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES ${at}.p (id) ON DELETE CASCADE) ENGINE=InnoDB`,
          `INSERT INTO ${at}.${child} VALUES (1, 1)`,
        ]),
      )
      let failing: string | null = null
      let keysFail = false
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        if (connection.name === 'other') return NO_DROPS
        const real = openDriver(connection)
        const query = real.query.bind(real)
        real.query = (statement, more) =>
          failing !== null && statement.startsWith('ANALYZE') && statement.endsWith(failing)
            ? Promise.reject(new QueryError('Lock wait timeout exceeded', 'HY000', { errno: 1205 }))
            : keysFail && statement.includes('REFERENTIAL_CONSTRAINTS')
              ? Promise.reject(
                  new QueryError('Query execution was interrupted', '70100', { errno: 1317 }),
                )
              : query(statement, more)
        return real
      }
      const { admin, audit } = tool({ driver })
      const estimate =
        'is MySQL’s cached estimate, and may show the old number for a while, a day by default'
      const refill = () =>
        sql(
          `INSERT INTO ${at}.p VALUES (1)`,
          ...children.map((child) => `INSERT INTO ${at}.${child} VALUES (1, 1)`),
        )
      const empty = { kind: 'empty', database: name, name: 'p', how: 'delete' }

      // As root: the first 20 the cascade reached, by their names, and no more.
      const many = await dropped(admin, empty)
      expect(children.map((child) => [child, 0])).toEqual(
        await Promise.all(children.map(async (child) => [child, await rowsIn(`${at}.${child}`)])),
      )
      if (product === 'MySQL') {
        expect(analyzedIn(audit)).toEqual([
          `${name}.p`,
          ...children.slice(0, 20).map((c) => `${name}.${c}`),
        ])
        expect(many).toEqual({
          outcome: expect.objectContaining({ state: 'ran' }),
          notes: [
            {
              message: `The sidebar’s count of the rows of \`${name}\`.\`c21\` and \`${name}\`.\`c22\`, where its cascade deleted rows, ${estimate}: the tool refreshes it for 20 tables of a cascade, and no more.`,
            },
          ],
        })
      } else {
        expect(many).toEqual({ outcome: expect.objectContaining({ state: 'ran' }) })
      }

      // A login that may ANALYZE the table and some of those the cascade reached, not the rest.
      await refill()
      const each = children.slice(0, 3)
      await sql(
        `GRANT INSERT, DELETE ON ${at}.p TO '${TABLER.user}'@'%'`,
        `GRANT INSERT ON ${at}.c02 TO '${TABLER.user}'@'%'`,
      )
      try {
        audit.length = 0
        const some = await dropped(admin, empty, 'tabler')
        if (product === 'MySQL') {
          expect(analyzedIn(audit)).toEqual([`${name}.p`, `${name}.c02`])
          const others = children.filter((child) => child !== 'c02')
          expect(some).toEqual({
            outcome: expect.objectContaining({ state: 'ran' }),
            notes: [
              {
                message: `The sidebar’s count of the rows of ${others
                  .slice(0, 3)
                  .map((child) => `\`${name}\`.\`${child}\``)
                  .join(
                    ', ',
                  )} and ${others.length - 3} more tables, where its cascade deleted rows, ${estimate}: this login may not refresh it, as ANALYZE TABLE needs SELECT and INSERT on each table.`,
              },
            ],
          })
        } else {
          expect(some).toEqual({ outcome: expect.objectContaining({ state: 'ran' }) })
        }
      } finally {
        await sql(`REVOKE INSERT, DELETE ON ${at}.p FROM '${TABLER.user}'@'%'`)
        await sql(`REVOKE INSERT ON ${at}.c02 FROM '${TABLER.user}'@'%'`)
      }

      // One that fails: the Empty still ran, and the rest aren't sent.
      await refill()
      audit.length = 0
      failing = `\`${each[1]}\``
      const failed = await dropped(admin, empty)
      expect(failed.outcome.state).toBe('ran')
      if (product === 'MySQL') {
        expect(analyzedIn(audit)).toEqual([`${name}.p`, `${name}.c01`, `${name}.c02`])
        expect(failed.notes).toEqual([
          {
            message: `MySQL’s cached count of the rows of \`${name}\`.\`c02\`, where its cascade deleted rows, couldn’t be refreshed (ERROR 1205 (HY000): Lock wait timeout exceeded), so the sidebar may show the old number for a while: a day, by default.`,
          },
          {
            message: `The sidebar’s count of the rows of \`${name}\`.\`c03\`, \`${name}\`.\`c04\`, \`${name}\`.\`c05\` and 17 more tables, where its cascade deleted rows, ${estimate}: once an ANALYZE TABLE failed, the tool sent no more.`,
          },
        ])
      } else {
        expect(failed.notes).toBeUndefined()
      }

      // Keys that can't be read once the DELETE ran: it still ran, and Done says the counts of
      // the tables its cascade reached may be old.
      await refill()
      audit.length = 0
      failing = null
      const { plan } = await planned(admin, empty)
      keysFail = true
      const response = await admin.fetch(asking(empty, { plan, confirm: 'p' }))
      expect(response.status, await response.clone().text()).toBe(200)
      const unread = (await response.json()) as DropDone
      expect(unread.outcome.state).toBe('ran')
      expect(await rowsIn(`${at}.c01`)).toBe(0)
      if (product === 'MySQL') {
        expect(analyzedIn(audit)).toEqual([`${name}.p`])
        expect(unread.notes).toEqual([
          {
            message:
              'The tables its cascade deleted rows from couldn’t be read (Query execution was interrupted), so the sidebar may show their old counts of rows for a while: a day, by default.',
          },
        ])
      } else {
        expect(unread.notes).toBeUndefined()
      }
    }, 60_000)
  })
})

describe.each([
  ['MySQL', 'DROP_LC_MYSQL_URL', 'mysql:8.4' as const],
  ['MariaDB', 'DROP_LC_MARIADB_URL', 'mariadb:11.4' as const],
])('the drop API on %s with lower_case_table_names = 1', (_product, env, image) => {
  let stop = () => {}
  let url = ''
  let root: mysql.Connection

  beforeAll(async () => {
    const { scratchServer } = await import('./scratch.ts')
    const scratch = await scratchServer({ env, image, args: ['--lower-case-table-names=1'] })
    stop = scratch.stop
    url = scratch.url
    root = await mysql.createConnection({ uri: url.replace(/^mariadb:/, 'mysql:') })
    await root.query('DROP DATABASE IF EXISTS otw_dr_lc')
    await root.query('DROP DATABASE IF EXISTS otw_dr_lc_own')
    await root.query('CREATE DATABASE Otw_Dr_Lc_Own')
  }, 300_000)

  afterAll(async () => {
    await root?.query('DROP DATABASE IF EXISTS otw_dr_lc').catch(() => {})
    await root?.query('DROP DATABASE IF EXISTS otw_dr_lc_own').catch(() => {})
    await root?.end()
    stop()
  })

  it('finds a name in any case, sends it as the server lists it, and never drops its own in another case', async () => {
    await root.query('CREATE DATABASE Otw_Dr_Lc')
    await root.query('CREATE TABLE Otw_Dr_Lc.Mixed (id INT)')
    const at = new URL(url)
    at.pathname = '/Otw_Dr_Lc_Own'
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: at.href, access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    admins.push(admin)
    const ask = async (drop: Record<string, unknown>, more: Record<string, unknown>) => {
      const response = await admin.fetch(
        call('/drop', { body: { connection: 'main', drop, ...more } }),
      )
      return {
        status: response.status,
        body: (await response.json()) as DropPlan & DropDone & { error?: { message: string } },
      }
    }
    const drop = { kind: 'table', database: 'OTW_DR_LC', name: 'MIXED' }
    const dry = await ask(drop, { dryRun: true })
    expect(dry).toEqual({
      status: 200,
      body: expect.objectContaining({ statement: 'DROP TABLE `otw_dr_lc`.`mixed`' }),
    })
    expect((await ask(drop, { plan: dry.body.plan, confirm: 'MIXED' })).body.outcome.state).toBe(
      'ran',
    )
    const own = await ask({ kind: 'database', database: 'OTW_DR_LC_OWN' }, { dryRun: true })
    expect(own.status).toBe(400)
    expect(own.body.error!.message).toBe(
      '`OTW_DR_LC_OWN` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.',
    )
    const whole = await ask({ kind: 'database', database: 'Otw_Dr_Lc' }, { dryRun: true })
    expect(whole.body.statement).toBe('DROP DATABASE `otw_dr_lc`')
  })

  it('offers a database whose name differs from its own by an accent, in any case: it is another', async () => {
    const others = ['otw_dr_lc_öwn', 'otw_dr_lc_ówn']
    await root.query('CREATE DATABASE `otw_dr_lc_öwn`')
    await root.query('CREATE DATABASE `OTW_DR_LC_ÓWN`')
    try {
      const at = new URL(url)
      at.pathname = '/Otw_Dr_Lc_Own'
      const admin = createDbAdmin({
        basePath: '/db',
        connections: [{ name: 'main', url: at.href, access: 'write' }],
        authorize: () => ({ id: 'ana' }),
        audit: false,
        ui: false,
      })
      admins.push(admin)
      for (const other of others) {
        const menu = await admin.fetch(
          call(`/drop-options?connection=main&database=${encodeURIComponent(other)}`),
        )
        expect(menu.status, await menu.clone().text()).toBe(200)
        expect(((await menu.json()) as DropOptions).drop).toEqual({ allowed: true })
        const dry = await admin.fetch(
          call('/drop', {
            body: { connection: 'main', drop: { kind: 'database', database: other }, dryRun: true },
          }),
        )
        expect(dry.status, await dry.clone().text()).toBe(200)
        expect(((await dry.json()) as DropPlan).statement).toBe(`DROP DATABASE \`${other}\``)
      }
    } finally {
      for (const other of others) await root.query(`DROP DATABASE IF EXISTS \`${other}\``)
    }
  })

  it('says a database that differs from its own in case alone is another, where JavaScript folds the URL’s name as the server doesn’t', async () => {
    // The server keeps the URL's `Σ` as `σ`; JavaScript lowercases a word's last `Σ` to `ς`, which
    // names another database here.
    await root.query('CREATE DATABASE `otw_dr_lcΣ`')
    await root.query('CREATE DATABASE `otw_dr_lcς`')
    try {
      const at = new URL(url)
      at.pathname = `/${encodeURIComponent('otw_dr_lcΣ')}`
      const admin = createDbAdmin({
        basePath: '/db',
        connections: [{ name: 'main', url: at.href, access: 'write' }],
        authorize: () => ({ id: 'ana' }),
        audit: false,
        ui: false,
      })
      admins.push(admin)
      const menuOf = async (database: string) => {
        const menu = await admin.fetch(
          call(`/drop-options?connection=main&database=${encodeURIComponent(database)}`),
        )
        expect(menu.status, await menu.clone().text()).toBe(200)
        return ((await menu.json()) as DropOptions).drop
      }
      const why =
        '`otw_dr_lcς` differs from `otw_dr_lcΣ`, the database connection "main" opens, in case alone: the tool never drops it, so that it can’t be taken for that one.'
      expect(await menuOf('otw_dr_lcς')).toEqual({ allowed: false, why })
      const dry = await admin.fetch(
        call('/drop', {
          body: {
            connection: 'main',
            drop: { kind: 'database', database: 'otw_dr_lcς' },
            dryRun: true,
          },
        }),
      )
      expect({ status: dry.status, body: await dry.json() }).toEqual({
        status: 400,
        body: { error: { code: 'refused', message: why } },
      })
      expect(await menuOf('otw_dr_lcσ')).toEqual({
        allowed: false,
        why: '`otw_dr_lcσ` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.',
      })
    } finally {
      await root.query('DROP DATABASE IF EXISTS `otw_dr_lcσ`')
      await root.query('DROP DATABASE IF EXISTS `otw_dr_lcς`')
    }
  })

  it('never drops its own database as the server names it, where JavaScript folds the URL’s name otherwise', async () => {
    // The server keeps `Σ` as `σ`, where JavaScript writes `ς` at a word's end, and `İ` as `i`,
    // where JavaScript writes `i` and a dot above it.
    for (const named of ['otw_dr_lcΣ', 'otw_dr_lcİx']) {
      await root.query(`CREATE DATABASE \`${named}\``)
      try {
        const [rows] = await root.query({
          sql: "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'otw\\_dr\\_lc%'",
          rowsAsArray: true,
        })
        const listed = (rows as [string][])
          .map(([name]) => name)
          .filter((name) => name !== 'otw_dr_lc' && name !== 'otw_dr_lc_own')
        expect(listed).toHaveLength(1)
        const [own] = listed as [string]
        expect(own).not.toBe(named)
        expect(own.toLowerCase()).not.toBe(named.toLowerCase())
        const at = new URL(url)
        at.pathname = `/${encodeURIComponent(named)}`
        const admin = createDbAdmin({
          basePath: '/db',
          connections: [{ name: 'main', url: at.href, access: 'write' }],
          authorize: () => ({ id: 'ana' }),
          audit: false,
          ui: false,
        })
        admins.push(admin)
        const why = `\`${own}\` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.`
        const menu = await admin.fetch(
          call(`/drop-options?connection=main&database=${encodeURIComponent(own)}`),
        )
        expect(menu.status, await menu.clone().text()).toBe(200)
        expect(((await menu.json()) as DropOptions).drop).toEqual({ allowed: false, why })
        const facts = await admin.fetch(
          call(`/drop-options?connection=main&database=${encodeURIComponent(own)}&facts=1`),
        )
        expect(((await facts.json()) as DropFacts).drop).toEqual({ allowed: false, why })
        const dry = await admin.fetch(
          call('/drop', {
            body: { connection: 'main', drop: { kind: 'database', database: own }, dryRun: true },
          }),
        )
        expect({ status: dry.status, body: await dry.json() }).toEqual({
          status: 400,
          body: { error: { code: 'refused', message: why } },
        })
        // The URL's name in another case is that database too, whatever JavaScript makes of it.
        const upper = named.toUpperCase()
        const again = await admin.fetch(
          call('/drop', {
            body: { connection: 'main', drop: { kind: 'database', database: upper }, dryRun: true },
          }),
        )
        expect({ status: again.status, body: await again.json() }).toEqual({
          status: 400,
          body: {
            error: {
              code: 'refused',
              message: `\`${upper}\` is the database connection "main" opens: without it no connection of it opens, so the tool never drops it.`,
            },
          },
        })
      } finally {
        await root.query(`DROP DATABASE IF EXISTS \`${named}\``)
      }
    }
  })
})

describe('the drop API on MySQL 8.0.23', () => {
  let stop = () => {}
  let url = ''
  let root: mysql.Connection
  const NAME = 'otw_dr_flush'

  beforeAll(async () => {
    const { scratchServer } = await import('./scratch.ts')
    const scratch = await scratchServer({
      env: 'DROP_MYSQL_8023_URL',
      image: 'mysql:8.0.23',
      args: [],
    })
    stop = scratch.stop
    url = scratch.url
    root = await mysql.createConnection({ uri: url })
    await root.query(`DROP DATABASE IF EXISTS ${NAME}`)
  }, 300_000)

  afterAll(async () => {
    await root?.query(`DROP DATABASE IF EXISTS ${NAME}`).catch(() => {})
    await root?.end()
    stop()
  })

  it('sends no ANALYZE TABLE after an Empty, as it would hold every new read of the table, and says the count may be old', async () => {
    await root.query(`CREATE DATABASE ${NAME}`)
    await root.query(`CREATE TABLE ${NAME}.p (id INT PRIMARY KEY) ENGINE=InnoDB`)
    await root.query(
      `CREATE TABLE ${NAME}.c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES ${NAME}.p (id) ON DELETE CASCADE) ENGINE=InnoDB`,
    )
    const ids = Array.from({ length: 16 }, (_, i) => i + 1)
    await root.query(`INSERT INTO ${NAME}.p VALUES ${ids.map((id) => `(${id})`).join(', ')}`)
    await root.query(`INSERT INTO ${NAME}.c VALUES ${ids.map((id) => `(${id}, ${id})`).join(', ')}`)
    const at = new URL(url)
    at.pathname = `/${NAME}`
    const audit: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: at.href, access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: (event) => void audit.push(event),
      ui: false,
    })
    admins.push(admin)
    const ask = async (body: Record<string, unknown>) => {
      const response = await admin.fetch(call('/drop', { body: { connection: 'main', ...body } }))
      expect(response.status, await response.clone().text()).toBe(200)
      return (await response.json()) as DropPlan & DropDone
    }
    const reading = await mysql.createConnection({ uri: url })
    const counting = await mysql.createConnection({ uri: url })
    const running = async (sql: string) => {
      const [rows] = await root.query({
        sql: 'SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO = ?',
        values: [sql],
        rowsAsArray: true,
      })
      return Number((rows as [number][])[0]![0])
    }
    const stateOf = async (id: number) => {
      const [rows] = await root.query({
        sql: 'SELECT STATE FROM information_schema.PROCESSLIST WHERE ID = ?',
        values: [id],
        rowsAsArray: true,
      })
      return (rows as [string | null][])[0]?.[0] ?? null
    }
    // A slow report reads the table, row by row, as a page or a backup does: until this test
    // stops it, however long the rest takes on this machine.
    const long = `SELECT SLEEP(5) FROM ${NAME}.p`
    const reported = reading.query(long).catch(() => {})
    let count: Promise<number> | undefined
    try {
      await vi.waitFor(async () => expect(await running(long)).toBe(1), { timeout: 30_000 })
      const drop = { kind: 'empty', database: NAME, name: 'p', how: 'delete' }
      const { plan } = await ask({ drop, dryRun: true })
      const done = await ask({ drop, plan, confirm: 'p' })
      // A new read of the table runs while the report still reads. After an ANALYZE TABLE, it
      // would wait for the report to end, as every new statement on the table would.
      count = counting
        .query({ sql: `SELECT COUNT(*) FROM ${NAME}.p`, rowsAsArray: true })
        .then(([rows]) => Number((rows as [number][])[0]![0]))
      let counted: number | undefined
      while (counted === undefined) {
        expect(
          await stateOf(counting.threadId),
          'a read of the table waited for the slow one',
        ).not.toBe('Waiting for table flush')
        counted = await Promise.race([
          count,
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 50)),
        ])
      }
      expect(counted).toBe(0)
      expect(await running(long), 'the slow read ended before the read of the table did').toBe(1)
      expect(audit.filter((event) => event.drop?.analyze)).toEqual([])
      expect(done).toEqual({
        outcome: expect.objectContaining({ state: 'ran' }),
        notes: [
          {
            message:
              'The sidebar’s count of its rows, and of those of `otw_dr_flush`.`c`, where its cascade deleted rows too, is MySQL’s cached estimate, and may show the old number for a while, a day by default: before MySQL 8.0.24, ANALYZE TABLE, which would refresh it, makes every new read of a table wait for the reads already running, so the tool doesn’t send it.',
          },
        ],
      })
    } finally {
      // The report stops; a read that waited for it, if one did, then returns too.
      await root.query(`KILL QUERY ${reading.threadId}`)
      await Promise.all([reported, count?.catch(() => {})])
      await reading.end()
      await counting.end()
    }
  }, 120_000)
})
