import { createHash } from 'node:crypto'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import {
  ConnectionError,
  createDbAdmin,
  openDriver,
  QueryError,
  type AuditEvent,
  type CreateDone,
  type CreateOptions,
  type CreatePlan,
  type DbAdmin,
  type DbAdminOptions,
  type Driver,
  type Importer,
} from '../src/index.ts'
import { asListed, readSchemata } from '../src/create/mysql-facts.ts'

/** This file's own database on each server: the connections' URLs name it. */
const DATABASE = 'otw_db_create_api'
/** What every database this file makes starts with, so that each is dropped after its test. */
const MADE = 'otw_cr_'
/** A login that may create databases named like `otw_cr_p_…`, and read this file's database. */
const LIMITED = { user: 'otw_cr_limited', password: 'limited-pw' }
/** A login that may read and add rows in this file's database, and nothing else. */
const CLERK = { user: 'otw_cr_clerk', password: 'clerk-pw' }
/** A login whose CREATE comes from a role that is active by default. */
const ROLED = { user: 'otw_cr_roled', password: 'roled-pw' }
const ROLE = 'otw_cr_maker'
/** A login made with REQUIRE and limits, which MariaDB writes into its grant's line. */
const CAPPED = { user: 'otw_cr_capped', password: 'capped-pw' }
/** A login granted on one database by its name, `_` and all: a pattern, unless partial_revokes is on. */
const EXACT = { user: 'otw_cr_exact', password: 'exact-pw' }
/** CREATE on `otw_cr_rvp…`, and SELECT only on the more specific `otw_cr_rvp_x…`. */
const RVP = { user: 'otw_cr_rvp', password: 'rvp-pw' }
/** CREATE on `otw_cr_rvq…`, and SELECT only on the more specific `otw_cr_rvq_…`. */
const RVQ = { user: 'otw_cr_rvq', password: 'rvq-pw' }
/** SELECT on `otw_cr_rr_x` by name, and CREATE on `otw_cr_rr…` from a role active by default. */
const RR = { user: 'otw_cr_rr', password: 'rr-pw' }
const PATTERN_ROLE = 'otw_cr_pattern'
/** RVP's two patterns, and a role active by default that grants nothing about them. */
const RVR = { user: 'otw_cr_rvr', password: 'rvr-pw' }
const IDLE_ROLE = 'otw_cr_idle'
/** CREATE on every name (`%`), and SELECT only on names ending `_xy`, a pattern that starts with `%`. */
const VPA = { user: 'otw_cr_vpa', password: 'vpa-pw' }
/** CREATE on every name, and SELECT only on `_tw\_cr\_vpb\_xy`, which starts with `_`. */
const VPB = { user: 'otw_cr_vpb', password: 'vpb-pw' }
/** A role active by default with CREATE on `otw_cr_vpc…`, and inside it a role with SELECT on `otw_cr_vpc_x…`. */
const VPC = { user: 'otw_cr_vpc', password: 'vpc-pw' }
const OUTER_ROLE = 'otw_cr_vpc_r1'
const INNER_ROLE = 'otw_cr_vpc_r2'
/** ALL on one database by its name, escaped so that it is that name alone, which isn't made yet. */
const NAMED = { user: 'otw_cr_named', password: 'named-pw' }
const NAMED_DATABASE = `${MADE}named_new`
const LOGINS = [LIMITED, CLERK, ROLED, CAPPED, EXACT, RVP, RVQ, RR, RVR, VPA, VPB, VPC, NAMED]
const ROLES = [ROLE, PATTERN_ROLE, IDLE_ROLE, OUTER_ROLE, INNER_ROLE]

type Key = 'mysqlUrl' | 'mariadbUrl'
type Login = typeof LIMITED

/** The server's URL at this file's database (or at none), as root or as `login`. */
function urlOf(key: Key, login?: Login, database = DATABASE): string {
  const url = new URL(inject(key))
  url.pathname = `/${database}`
  if (login) Object.assign(url, { username: login.user, password: login.password })
  return url.href
}

interface Call {
  who?: string | null
  body?: unknown
  signal?: AbortSignal
}

function call(path: string, { who = 'ana', body, signal }: Call = {}) {
  const headers: Record<string, string> = { host: 'example.com', 'x-db-admin': '1' }
  if (who) headers.authorization = `Bearer ${who}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`http://example.com/db/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  })
}

const sha256 = (statements: string[]) =>
  createHash('sha256').update(JSON.stringify(statements)).digest('hex')

/** A driver of another kind: it has nothing to create with. */
const NO_CREATES = { kind: 'postgres', close: async () => {} } as unknown as Driver

const admins: DbAdmin[] = []

afterEach(async () => {
  await Promise.all(admins.splice(0).map((admin) => admin.close()))
})

describe('a name read back from the server', () => {
  it('is the listed one that is exactly it, else, where the server ignores case, the one that is it so', () => {
    expect(asListed(['blog', 'Shop'], 'Shop', false)).toBe('Shop')
    // lower_case_table_names: the server lists `shop` made as `Shop`, or the other way round.
    expect(asListed(['blog', 'shop'], 'Shop', true)).toBe('shop')
    expect(asListed(['shop', 'SHOP'], 'SHOP', true)).toBe('SHOP')
    expect(asListed(['blog'], 'shop', true)).toBeUndefined()
    // Where it compares names as written, `shop` is another database.
    expect(asListed(['shop'], 'Shop', false)).toBeUndefined()
  })
})

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('the create API, on %s', (product, key) => {
  let root: mysql.Connection
  /** The server's own collation and character set, as it says them. */
  let server: { collation: string; characterSet: string }

  /** A tool over this server, closed after the test; `audit` is everything it logged. */
  function tool(options: Partial<DbAdminOptions> = {}) {
    const audit: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'main', url: urlOf(key), access: 'write' },
        { name: 'viewer', url: urlOf(key), access: 'read' },
        { name: 'nowhere', url: urlOf(key, undefined, ''), access: 'write', tag: 'production' },
        { name: 'pinned', url: urlOf(key), access: 'write', databases: 'one' },
        { name: 'limited', url: urlOf(key, LIMITED), access: 'write' },
        { name: 'clerk', url: urlOf(key, CLERK), access: 'write' },
        { name: 'roled', url: urlOf(key, ROLED), access: 'write' },
        { name: 'capped', url: urlOf(key, CAPPED), access: 'write' },
        { name: 'exact', url: urlOf(key, EXACT), access: 'write' },
        { name: 'rvp', url: urlOf(key, RVP), access: 'write' },
        { name: 'rvq', url: urlOf(key, RVQ), access: 'write' },
        { name: 'rr', url: urlOf(key, RR), access: 'write' },
        { name: 'rvr', url: urlOf(key, RVR), access: 'write' },
        { name: 'vpa', url: urlOf(key, VPA), access: 'write' },
        { name: 'vpb', url: urlOf(key, VPB), access: 'write' },
        { name: 'vpc', url: urlOf(key, VPC), access: 'write' },
        { name: 'named', url: urlOf(key, NAMED), access: 'write' },
        { name: 'other', url: 'postgres://nowhere.example/', access: 'write' },
      ],
      authorize: (request) => {
        const who = request.headers.get('authorization')?.replace('Bearer ', '')
        if (!who) return null
        // Bo may only read, wherever the connection lets others write.
        return who === 'bo' ? { id: who, access: () => 'read' } : { id: who }
      },
      driver: (connection) => (connection.name === 'other' ? NO_CREATES : openDriver(connection)),
      audit: (event) => void audit.push(event),
      ui: false,
      ...options,
    })
    admins.push(admin)
    return { admin, audit }
  }

  /**
   * A tool's `driver` that counts the connections its creates open, and what it asks of the
   * server; `change` is handed each create's connection as it opens.
   */
  function counting(change: (importer: Importer) => void = () => {}) {
    const opens = { importers: 0, queries: [] as string[] }
    const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
      if (connection.name === 'other') return NO_CREATES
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

  const database = (name: string, collation = server.collation) => ({
    kind: 'database',
    name,
    collation,
  })

  async function optionsOf(admin: DbAdmin, connection = 'main', lists = false, who = 'ana') {
    const response = await admin.fetch(
      call(`/create-options?connection=${connection}${lists ? '&lists=1' : ''}`, { who }),
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateOptions
  }

  function asking(make: unknown, more: Record<string, unknown> = {}, connection = 'main') {
    return call('/create', { body: { connection, make, ...more } })
  }

  async function planned(admin: DbAdmin, make: unknown, connection = 'main') {
    const response = await admin.fetch(asking(make, { dryRun: true }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreatePlan
  }

  /** A dry run, then the run of what it showed. */
  async function made(admin: DbAdmin, make: unknown, connection = 'main') {
    const { plan } = await planned(admin, make, connection)
    const response = await admin.fetch(asking(make, { plan }, connection))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateDone
  }

  async function refusal(response: Response) {
    const { error } = (await response.json()) as { error: { code: string; message: string } }
    return { status: response.status, code: error.code, message: error.message }
  }

  /** The databases named so on the server, exactly, each with its collation. */
  async function listed(name: string): Promise<[string, string][]> {
    const [rows] = await root.query({
      sql: 'SELECT SCHEMA_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      values: [name],
      rowsAsArray: true,
    })
    return (rows as [string, string][]).filter(([listedName]) => listedName === name)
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

  const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``

  /** A tool's `driver` whose server answers each query as `change` rewrites or refuses it. */
  function answering(change: (sql: string) => string | Error) {
    return (connection: Parameters<typeof openDriver>[0]): Driver => {
      if (connection.name === 'other') return NO_CREATES
      const real = openDriver(connection)
      const query = real.query.bind(real)
      real.query = (sql, more) => {
        const asked = change(sql)
        return asked instanceof Error ? Promise.reject(asked) : query(asked, more)
      }
      return real
    }
  }

  const defaultRole = (role: string, login: Login) =>
    `SET DEFAULT ROLE ${role} ${product === 'MariaDB' ? 'FOR' : 'TO'} '${login.user}'@'%'`

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })
    const [[collation, characterSet]] = (
      await root.query({
        sql: 'SELECT @@collation_server, @@character_set_server',
        rowsAsArray: true,
      })
    )[0] as [[string, string]]
    server = { collation, characterSet }
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await root.query(`CREATE DATABASE ${DATABASE}`)
    for (const login of LOGINS) await root.query(`DROP USER IF EXISTS '${login.user}'@'%'`)
    for (const role of ROLES) await root.query(`DROP ROLE IF EXISTS ${role}`)
    for (const login of [LIMITED, CLERK, ROLED, EXACT, RVP, RVQ, RR, RVR, VPA, VPB, VPC, NAMED]) {
      await root.query(`CREATE USER '${login.user}'@'%' IDENTIFIED BY '${login.password}'`)
    }
    await root.query(
      `GRANT ALL PRIVILEGES ON \`${NAMED_DATABASE.replaceAll('_', '\\_')}\`.* TO '${NAMED.user}'@'%'`,
    )
    await root.query(`GRANT CREATE, SELECT ON \`otw\\_cr\\_p\\_%\`.* TO '${LIMITED.user}'@'%'`)
    for (const login of [LIMITED, CLERK, ROLED, EXACT, RVP, RVQ, RR, RVR, VPA, VPB, VPC, NAMED]) {
      await root.query(`GRANT SELECT ON ${DATABASE}.* TO '${login.user}'@'%'`)
    }
    await root.query(`GRANT INSERT ON ${DATABASE}.* TO '${CLERK.user}'@'%'`)
    await root.query(`CREATE ROLE ${ROLE}`)
    await root.query(`GRANT CREATE ON *.* TO ${ROLE}`)
    await root.query(`GRANT ${ROLE} TO '${ROLED.user}'@'%'`)
    await root.query(
      `SET DEFAULT ROLE ${ROLE} ${product === 'MariaDB' ? 'FOR' : 'TO'} '${ROLED.user}'@'%'`,
    )
    await root.query(
      `CREATE USER '${CAPPED.user}'@'%' IDENTIFIED BY '${CAPPED.password}' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 10000 MAX_USER_CONNECTIONS 20`,
    )
    await root.query(`GRANT CREATE ON *.* TO '${CAPPED.user}'@'%'`)
    await root.query(`GRANT SELECT ON ${DATABASE}.* TO '${CAPPED.user}'@'%'`)
    await root.query(`GRANT ALL PRIVILEGES ON \`${MADE}x_y\`.* TO '${EXACT.user}'@'%'`)
    for (const login of [RVP, RVR]) {
      await root.query(`GRANT CREATE ON \`otw\\_cr\\_rvp%\`.* TO '${login.user}'@'%'`)
      await root.query(`GRANT SELECT ON \`otw\\_cr\\_rvp\\_x%\`.* TO '${login.user}'@'%'`)
    }
    await root.query(`GRANT CREATE ON \`otw\\_cr\\_rvq%\`.* TO '${RVQ.user}'@'%'`)
    await root.query(`GRANT SELECT ON \`otw\\_cr\\_rvq\\_%\`.* TO '${RVQ.user}'@'%'`)
    await root.query(`GRANT SELECT ON \`otw\\_cr\\_rr\\_x\`.* TO '${RR.user}'@'%'`)
    await root.query(`CREATE ROLE ${PATTERN_ROLE}`)
    await root.query(`GRANT CREATE ON \`otw\\_cr\\_rr%\`.* TO ${PATTERN_ROLE}`)
    await root.query(`GRANT ${PATTERN_ROLE} TO '${RR.user}'@'%'`)
    await root.query(defaultRole(PATTERN_ROLE, RR))
    await root.query(`CREATE ROLE ${IDLE_ROLE}`)
    await root.query(`GRANT SELECT ON ${DATABASE}.* TO ${IDLE_ROLE}`)
    await root.query(`GRANT ${IDLE_ROLE} TO '${RVR.user}'@'%'`)
    await root.query(defaultRole(IDLE_ROLE, RVR))
    for (const login of [VPA, VPB])
      await root.query(`GRANT CREATE ON \`%\`.* TO '${login.user}'@'%'`)
    await root.query(`GRANT SELECT ON \`%\\_xy\`.* TO '${VPA.user}'@'%'`)
    await root.query(`GRANT SELECT ON \`_tw\\_cr\\_vpb\\_xy\`.* TO '${VPB.user}'@'%'`)
    await root.query(`CREATE ROLE ${OUTER_ROLE}`)
    await root.query(`CREATE ROLE ${INNER_ROLE}`)
    await root.query(`GRANT CREATE ON \`otw\\_cr\\_vpc%\`.* TO ${OUTER_ROLE}`)
    await root.query(`GRANT SELECT ON \`otw\\_cr\\_vpc\\_x%\`.* TO ${INNER_ROLE}`)
    await root.query(`GRANT ${INNER_ROLE} TO ${OUTER_ROLE}`)
    await root.query(`GRANT ${OUTER_ROLE} TO '${VPC.user}'@'%'`)
    await root.query(defaultRole(OUTER_ROLE, VPC))
  })

  afterEach(async () => {
    for (const name of await ours()) await root.query(`DROP DATABASE ${quote(name)}`)
  })

  afterAll(async () => {
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    for (const login of LOGINS) await root.query(`DROP USER IF EXISTS '${login.user}'@'%'`)
    for (const role of ROLES) await root.query(`DROP ROLE IF EXISTS ${role}`)
    await root.end()
  })

  describe('who may use it', () => {
    it('says a MySQL connection can create, whoever looks, and another kind can’t', async () => {
      const { admin } = tool()
      const { connections } = (await (await admin.fetch(call('/connections'))).json()) as {
        connections: { name: string; capabilities: { create?: boolean } }[]
      }
      expect(connections.map((c) => [c.name, c.capabilities.create])).toEqual([
        ['main', true],
        ['viewer', true],
        ['nowhere', true],
        ['pinned', true],
        ['limited', true],
        ['clerk', true],
        ['roled', true],
        ['capped', true],
        ['exact', true],
        ['rvp', true],
        ['rvq', true],
        ['rr', true],
        ['rvr', true],
        ['vpa', true],
        ['vpb', true],
        ['vpc', true],
        ['named', true],
        ['other', false],
      ])
    })

    it('refuses read viewers and the signed-out, and asks the server nothing for them', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}refused`
      const each = (connection: string, who: string | null) => [
        call(`/create-options?connection=${connection}`, { who }),
        call(`/create-options?connection=${connection}&lists=1`, { who }),
        call('/create', { who, body: { connection, make: database(name), dryRun: true } }),
        call('/create', { who, body: { connection, make: database(name), plan: 'x'.repeat(64) } }),
      ]
      for (const request of [...each('viewer', 'ana'), ...each('main', 'bo')]) {
        expect(await refusal(await admin.fetch(request))).toEqual({
          status: 403,
          code: 'read-only',
          message: expect.stringMatching(
            /^Creating needs write access, and connection "(viewer|main)" is read-only\.$/,
          ),
        })
      }
      for (const request of each('main', null)) {
        expect((await admin.fetch(request)).status).toBe(401)
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
      expect(await listed(name)).toEqual([])
    })

    it('refuses a connection that has nothing to create with', async () => {
      const { admin } = tool()
      for (const request of [
        call('/create-options?connection=other'),
        asking(database(`${MADE}x`), { dryRun: true }, 'other'),
      ]) {
        expect(await refusal(await admin.fetch(request))).toEqual({
          status: 400,
          code: 'no-create',
          message:
            'Connection "other" can’t create databases here: creating is for MySQL and MariaDB.',
        })
      }
    })
  })

  describe('what may be made', () => {
    it('is read from SHOW GRANTS and the settings that say how the server reads it, and nothing else is asked', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      expect(await optionsOf(admin)).toEqual({ may: { database: true, user: true, table: true } })
      const settings =
        'SELECT @@GLOBAL.lower_case_table_names, @@GLOBAL.partial_revokes, CURRENT_ROLE()'
      // MariaDB has no partial_revokes, and is asked again without it.
      expect(opens.queries.sort()).toEqual(
        product === 'MySQL'
          ? [settings, 'SHOW GRANTS']
          : ['SELECT @@GLOBAL.lower_case_table_names', settings, 'SHOW GRANTS'],
      )
    })

    it('is read alike for the toolbar and the dialog, with partial_revokes on or off', async () => {
      const connections = ['main', 'limited', 'clerk', 'roled', 'capped', 'exact', 'rvp', 'rvq']
      const agree = async (admin: DbAdmin) => {
        const toolbar = []
        const dialog = []
        for (const connection of connections) {
          toolbar.push([connection, (await optionsOf(admin, connection)).may])
          dialog.push([connection, (await optionsOf(admin, connection, true)).may])
        }
        expect(toolbar).toEqual(dialog)
        return new Map(toolbar as [string, object][])
      }
      // As the server is: `otw_cr_x_y` is a pattern.
      expect((await agree(tool().admin)).get('exact')).toMatchObject({ database: true })
      if (product !== 'MySQL') return
      // MySQL with partial_revokes on: the same name is that one database's, and makes no other.
      const on = answering((sql) => sql.replaceAll('@@GLOBAL.partial_revokes', '1'))
      // That name isn't a database's yet, and the login may create it by that name.
      expect((await agree(tool({ driver: on }).admin)).get('exact')).toEqual({
        database: true,
        user: false,
        table: true,
      })
    })

    it('follows each login’s grants: a pattern, rows alone, a role active by default, REQUIRE and limits', async () => {
      const { admin } = tool()
      expect((await optionsOf(admin, 'limited')).may).toEqual({
        database: true,
        user: false,
        table: true,
      })
      expect((await optionsOf(admin, 'clerk')).may).toEqual({
        database: false,
        user: false,
        table: false,
      })
      expect((await optionsOf(admin, 'roled')).may).toEqual({
        database: true,
        user: false,
        table: true,
      })
      expect((await optionsOf(admin, 'capped')).may).toEqual({
        database: true,
        user: false,
        table: true,
      })
    })

    it('is a database the login holds CREATE on by name alone, until it is made: the server lets it make that one, and no other', async () => {
      const { admin } = tool()
      const toolbar = await optionsOf(admin, 'named')
      expect(toolbar.may).toEqual({ database: true, user: false, table: true })
      const dialog = await optionsOf(admin, 'named', true)
      expect(dialog.may).toEqual(toolbar.may)
      expect(dialog.lists!.creatable).toEqual([NAMED_DATABASE])
      expect((await planned(admin, database(NAMED_DATABASE), 'named')).notes).toEqual([])
      // The login's own CREATE DATABASE.
      expect(await made(admin, database(NAMED_DATABASE), 'named')).toMatchObject({
        outcomes: [{ state: 'ran' }],
        database: NAMED_DATABASE,
      })
      expect(await listed(NAMED_DATABASE)).toHaveLength(1)
      // Made, it leaves none to make.
      expect((await optionsOf(admin, 'named')).may).toEqual({
        database: false,
        user: false,
        table: true,
      })
      const after = await optionsOf(admin, 'named', true)
      expect(after.may.database).toBe(false)
      expect(after.lists).not.toHaveProperty('creatable')
      // Another name the server refuses it, as the Review says.
      const other = `${MADE}named_other`
      expect((await planned(admin, database(other), 'named')).notes).toEqual([
        {
          message: `By its grants, the login may not create a database named "${other}".`,
          refusal: true,
        },
      ])
      expect((await made(admin, database(other), 'named')).outcomes[0]).toMatchObject({
        state: 'refused',
        error: { errno: 1044 },
      })
    })

    it('is no database and no user on a connection pinned to its own database', async () => {
      const { admin } = tool()
      expect((await optionsOf(admin, 'pinned')).may).toMatchObject({ database: false, user: false })
    })

    it('is nothing, and nothing to say why, on a pinned connection whose grants can’t be read', async () => {
      // A pinned connection makes no database whatever its grants: there is nothing to offer.
      const driver = answering((sql) =>
        sql === 'SHOW GRANTS'
          ? new QueryError('SHOW GRANTS is not allowed here', '42000', { errno: 1142 })
          : sql,
      )
      const { admin } = tool({ driver })
      expect(await optionsOf(admin, 'pinned')).toEqual({
        may: { database: false, user: false, table: false },
      })
      const { lists, ...rest } = await optionsOf(admin, 'pinned', true)
      expect(rest).toEqual({ may: { database: false, user: false, table: false } })
      expect(lists).toMatchObject({ product })
    })

    it('lists the collations of a MariaDB before 10.10, whose applicability table has no full names', async () => {
      // MariaDB added FULL_COLLATION_NAME in 10.10.1 (MDEV-27009): 10.5 and 10.6 answer 1054.
      const driver = answering((sql) =>
        sql.includes('FULL_COLLATION_NAME')
          ? new QueryError("Unknown column 'FULL_COLLATION_NAME' in 'SELECT'", '42S22', {
              errno: 1054,
            })
          : sql,
      )
      const { admin } = tool({ driver })
      const { lists, may } = await optionsOf(admin, 'main', true)
      expect(may.database).toBe(true)
      expect(lists!.collations).toContainEqual({
        name: 'latin1_swedish_ci',
        characterSet: 'latin1',
      })
      expect(lists!.collations).toContainEqual({
        name: 'utf8mb4_general_ci',
        characterSet: 'utf8mb4',
      })
      const name = `${MADE}old_mariadb`
      expect((await made(admin, database(name, 'utf8mb4_general_ci'))).outcomes).toEqual([
        {
          statement: `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`,
          state: 'ran',
        },
      ])
      expect(await listed(name)).toEqual([[name, 'utf8mb4_general_ci']])
    })

    it('is nothing where the grants can’t be read, and says why', async () => {
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        const real = openDriver(connection)
        const query = real.query.bind(real)
        real.query = (sql, more) =>
          sql === 'SHOW GRANTS'
            ? Promise.reject(
                new QueryError('SHOW GRANTS is not allowed here', '42000', { errno: 1142 }),
              )
            : query(sql, more)
        return real
      }
      const { admin } = tool({ driver })
      for (const lists of [false, true]) {
        const options = await optionsOf(admin, 'main', lists)
        expect(options.may).toEqual({ database: false, user: false, table: false })
        expect(options.unreadable).toBe(
          'The login’s grants couldn’t be read: SHOW GRANTS is not allowed here',
        )
      }
    })

    it('lists the server’s collations when the dialog opens: its own first, then its set’s, then the rest', async () => {
      const { admin } = tool()
      const { lists, may } = await optionsOf(admin, 'main', true)
      expect(may).toEqual({ database: true, user: true, table: true })
      expect(lists).toMatchObject({ product, characterSet: server.characterSet })
      expect(lists!.version).toMatch(/^\d+\.\d+\.\d+$/)
      const { collations } = lists!
      expect(collations[0]).toEqual({ name: server.collation, characterSet: server.characterSet })
      const own = collations.filter((c) => c.characterSet === server.characterSet)
      expect(collations.slice(0, own.length)).toEqual(own)
      expect(own.map((c) => c.name).slice(1)).toEqual(
        own
          .map((c) => c.name)
          .slice(1)
          .sort(),
      )
      expect(collations.map((c) => c.name)).toContain('latin1_swedish_ci')
      expect(new Set(collations.map((c) => c.name)).size).toBe(collations.length)
    })
  })

  describe('a dry run', () => {
    it('answers the statement and its plan, and changes nothing', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}dry`
      const answer = await planned(admin, database(name, 'utf8mb4_bin'))
      expect(answer).toEqual({
        statements: [`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`],
        plan: sha256(answer.statements),
        notes: [],
      })
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
      expect(await listed(name)).toEqual([])
    })

    it('says the server is likely to refuse what the login’s grants don’t cover, or a name it has', async () => {
      const { admin } = tool()
      expect((await planned(admin, database(`${MADE}p_shop`), 'limited')).notes).toEqual([])
      expect((await planned(admin, database(`${MADE}shop`), 'limited')).notes).toEqual([
        {
          message: `By its grants, the login may not create a database named "${MADE}shop".`,
          refusal: true,
        },
      ])
      expect((await planned(admin, database(DATABASE))).notes).toEqual([
        { message: `The server lists a database named "${DATABASE}" already.`, refusal: true },
      ])
    })

    it('predicts what the server does where a login’s patterns overlap, and where a role adds one', async () => {
      const { admin } = tool()
      // [connection, name, whether the server refuses it, on MySQL and on MariaDB]
      const cases: [string, string, { MySQL: boolean; MariaDB: boolean }][] = [
        // The most specific pattern that fits decides: SELECT only, no CREATE.
        ['rvp', `${MADE}rvp_xy`, { MySQL: true, MariaDB: true }],
        ['rvp', `${MADE}rvp_ab`, { MySQL: false, MariaDB: false }],
        ['rvq', `${MADE}rvq_xy`, { MySQL: true, MariaDB: true }],
        ['rvq', `${MADE}rvqz`, { MySQL: false, MariaDB: false }],
        // The role's pattern adds to the login's line by name, on both servers.
        ['rr', `${MADE}rr_x`, { MySQL: false, MariaDB: false }],
        // With a role active, MySQL takes every pattern that fits together; MariaDB the login's
        // most specific, and the role's apart.
        ['rvr', `${MADE}rvp_xy`, { MySQL: false, MariaDB: true }],
        // A pattern that starts with a wildcard ranks above a lone `%`: `%\_xy` and
        // `_tw\_cr\_vpb\_xy` decide, with SELECT only.
        ['vpa', `${MADE}vpa_xy`, { MySQL: true, MariaDB: true }],
        ['vpa', `${MADE}vpa_ab`, { MySQL: false, MariaDB: false }],
        ['vpb', `${MADE}vpb_xy`, { MySQL: true, MariaDB: true }],
        // MariaDB merges the inner role into the outer before taking the most specific line;
        // MySQL, with a role active, takes every pattern that fits together.
        ['vpc', `${MADE}vpc_xy`, { MySQL: false, MariaDB: true }],
        ['vpc', `${MADE}vpc_ab`, { MySQL: false, MariaDB: false }],
      ]
      for (const [connection, name, refuses] of cases) {
        const predicted = (await planned(admin, database(name), connection)).notes.some(
          (note) => note.refusal,
        )
        const done = await made(admin, database(name), connection)
        const refused = done.outcomes[0]!.state === 'refused'
        expect(refused, `${connection} makes ${name}: the server`).toBe(
          refuses[product as keyof typeof refuses],
        )
        expect(predicted, `${connection} makes ${name}: the prediction`).toBe(refused)
        if (refused) expect(done.outcomes[0]!.error?.errno).toBe(1044)
      }
    })

    it('asks the server for the one name, and finds it whatever its case', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const name = `${MADE}One`
      const one = `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE LOWER(SCHEMA_NAME) = LOWER(_utf8mb4 X'${Buffer.from(name).toString('hex')}')`
      expect((await made(admin, database(name))).database).toBe(name)
      // The dry run's, the run's, and the name read back.
      expect(opens.queries.filter((sql) => sql.includes('SCHEMATA'))).toEqual([one, one, one])
      const reader = openDriver({ name: 'reader', url: urlOf(key), access: 'read' })
      try {
        expect(await readSchemata(reader, 10_000, name.toUpperCase())).toEqual([name])
      } finally {
        await reader.close()
      }
    })
  })

  describe('a request the tool won’t run', () => {
    it('is refused before anything is asked of the server, and nothing is logged', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}shape`
      const refusals: [unknown, Record<string, unknown>, string][] = [
        [
          database('mysql'),
          { dryRun: true },
          '"mysql" is one of the server’s own databases: the tool makes none of those.',
        ],
        [
          database('Performance_Schema'),
          { dryRun: true },
          '"Performance_Schema" is one of the server’s own databases: the tool makes none of those.',
        ],
        [database(''), { dryRun: true }, 'A database’s name can’t be empty.'],
        [database('x'.repeat(65)), { dryRun: true }, 'A database’s name is 64 characters at most.'],
        [
          database(`${name} `),
          { dryRun: true },
          'A database’s name can’t start or end with a space.',
        ],
        [
          database(`\u00a0${name}`),
          { dryRun: true },
          'A database’s name can’t start or end with a space.',
        ],
        [
          database(`${name}\u202e`),
          { dryRun: true },
          'A database’s name can’t hold control, formatting or invisible characters (bidirectional marks, zero-width spaces, soft hyphens): they can’t be told apart, or read.',
        ],
        [
          database(`${name}\u00ad`),
          { dryRun: true },
          'A database’s name can’t hold control, formatting or invisible characters (bidirectional marks, zero-width spaces, soft hyphens): they can’t be told apart, or read.',
        ],
        [
          database(`${name}😀`),
          { dryRun: true },
          'A database’s name can’t hold a character beyond the Basic Multilingual Plane (an emoji, say): MySQL keeps names in utf8mb3.',
        ],
        [
          { kind: 'table', name },
          { dryRun: true },
          '"make.database" is the database the table goes in.',
        ],
        [
          { kind: 'constructor', name },
          { dryRun: true },
          '"make.kind" is what to make: database, user or table.',
        ],
        [null, { dryRun: true }, '"make" is what to make: { kind, … }.'],
        [database(name), { dryRun: 'yes' }, '"dryRun" is true or false.'],
        [database(name), {}, 'To run, send the dry run’s "plan".'],
        [database(name), { plan: 7 }, 'To run, send the dry run’s "plan".'],
        [database(name), { dryRun: true, password: 'secret' }, 'A database takes no "password".'],
      ]
      for (const [make, more, message] of refusals) {
        const response = await admin.fetch(asking(make, more))
        expect(await refusal(response), message).toEqual({
          status: 400,
          code: 'bad-request',
          message,
        })
      }
      expect(opens).toEqual({ importers: 0, queries: [] })
      expect(audit).toEqual([])
    })

    it('is a new database on a connection pinned to its own', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const response = await admin.fetch(asking(database(`${MADE}pin`), { dryRun: true }, 'pinned'))
      expect(await refusal(response)).toEqual({
        status: 400,
        code: 'one-database',
        message: 'Connection "pinned" opens its own database only: it makes no other.',
      })
      expect(opens).toEqual({ importers: 0, queries: [] })
    })

    it('is a collation the server doesn’t have, once the server is asked', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const response = await admin.fetch(
        asking(database(`${MADE}x`, 'utf8mb4_bin COLLATE latin1_bin'), { dryRun: true }),
      )
      expect(await refusal(response)).toEqual({
        status: 400,
        code: 'bad-request',
        message: 'The server has no collation "utf8mb4_bin COLLATE latin1_bin".',
      })
      expect(opens.importers).toBe(0)
    })

    it('is a plan one character off: nothing runs, nothing is logged', async () => {
      const { opens, driver } = counting()
      const { admin, audit } = tool({ driver })
      const name = `${MADE}plan`
      const { plan } = await planned(admin, database(name))
      const off = plan.slice(0, -1) + (plan.endsWith('0') ? '1' : '0')
      const response = await admin.fetch(asking(database(name), { plan: off }))
      expect(await refusal(response)).toEqual({
        status: 409,
        code: 'plan-changed',
        message: 'The statements are not the ones shown: review them again.',
      })
      // Another collation is another statement, under the plan of the first.
      const other = await admin.fetch(asking(database(name, 'utf8mb4_bin'), { plan }))
      expect((await refusal(other)).code).toBe('plan-changed')
      expect(opens.importers).toBe(0)
      expect(audit).toEqual([])
      expect(await listed(name)).toEqual([])
    })
  })

  describe('a run', () => {
    it('makes the database with the collation chosen, and reads its name back as the server lists it', async () => {
      const { admin } = tool()
      const names = [
        `${MADE}plain`,
        `${MADE}we\`ird`,
        `${MADE}it's`,
        `${MADE}back\\slash`,
        `${MADE}50%_off`,
        `${MADE}a b; DROP DATABASE ${DATABASE}; --`,
        `${MADE}日本語`,
        `${MADE}MixedCase`,
        `${MADE}${'x'.repeat(57)}`,
      ]
      for (const name of names) {
        const done = await made(admin, database(name, 'latin1_swedish_ci'))
        expect(done, name).toEqual({
          outcomes: [
            {
              statement: `CREATE DATABASE ${quote(name)} CHARACTER SET latin1 COLLATE latin1_swedish_ci`,
              state: 'ran',
            },
          ],
          database: name,
        })
        expect(await listed(name), name).toEqual([[name, 'latin1_swedish_ci']])
      }
      expect(await listed(DATABASE)).toHaveLength(1)
    })

    it('works on a connection whose URL names no database', async () => {
      const { admin } = tool()
      const name = `${MADE}nowhere`
      const done = await made(admin, database(name), 'nowhere')
      expect(done.outcomes.map((o) => o.state)).toEqual(['ran'])
      expect(await listed(name)).toEqual([[name, server.collation]])
    })

    it('makes databases its login’s pattern covers, and is refused the rest', async () => {
      const { admin, audit } = tool()
      expect((await made(admin, database(`${MADE}p_shop`), 'limited')).database).toBe(
        `${MADE}p_shop`,
      )
      const refused = await made(admin, database(`${MADE}shop`), 'limited')
      expect(refused).toEqual({
        outcomes: [
          {
            statement: `CREATE DATABASE \`${MADE}shop\` CHARACTER SET ${server.characterSet} COLLATE ${server.collation}`,
            state: 'refused',
            error: {
              errno: 1044,
              code: '42000',
              message: expect.stringContaining(`Access denied for user '${LIMITED.user}'@'%'`),
            },
          },
        ],
      })
      expect(await listed(`${MADE}shop`)).toEqual([])
      expect(audit.filter((e) => e.create?.step === 'end').at(-1)).toMatchObject({
        connection: 'limited',
        action: 'create',
        error: expect.stringContaining('ERROR 1044 (42000): Access denied'),
        create: { step: 'end', make: 'database', outcomes: ['refused'] },
      })
    })

    it('logs every statement before the first is sent, and each outcome after', async () => {
      const seen: AuditEvent[][] = []
      const audit: AuditEvent[] = []
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = (sql, options) => {
          seen.push([...audit])
          return run(sql, options)
        }
      })
      const { admin } = tool({ driver, audit: (event) => void audit.push(event) })
      const name = `${MADE}logged`
      const statement = `CREATE DATABASE \`${name}\` CHARACTER SET ${server.characterSet} COLLATE ${server.collation}`
      await made(admin, database(name))
      const start = {
        viewer: 'ana',
        connection: 'main',
        action: 'create',
        statement: `${statement};\n`,
        create: { step: 'start', make: 'database' },
      }
      expect(seen).toEqual([[expect.objectContaining(start)]])
      expect(audit).toEqual([
        expect.objectContaining(start),
        expect.objectContaining({
          viewer: 'ana',
          connection: 'main',
          action: 'create',
          statement: `${statement}; -- ran\n`,
          create: { step: 'end', make: 'database', outcomes: ['ran'] },
        }),
      ])
      expect(audit[1]).not.toHaveProperty('error')
    })

    it('reports a name the server has already as refused, and logs it', async () => {
      const { admin, audit } = tool()
      const done = await made(admin, database(DATABASE))
      expect(done.outcomes).toEqual([
        expect.objectContaining({
          state: 'refused',
          error: expect.objectContaining({ errno: 1007 }),
        }),
      ])
      expect(done).not.toHaveProperty('database')
      expect(audit.map((e) => e.create?.step)).toEqual(['start', 'end'])
      expect(audit[1]!.error).toMatch(/^ERROR 1007 \(HY000\): Can't create database/)
    })

    it('answers what ran when the name can’t be read back after it, and says so', async () => {
      let sent = false
      const { driver: reading } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = async (sql, options) => {
          const result = await run(sql, options)
          sent = true
          return result
        }
      })
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        const real = reading(connection)
        if (real === NO_CREATES) return real
        const query = real.query.bind(real)
        real.query = (sql, more) =>
          sent && sql.includes('SCHEMATA')
            ? Promise.reject(new ConnectionError('Could not connect to MySQL: read ECONNRESET'))
            : query(sql, more)
        return real
      }
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { admin, audit } = tool({ driver })
        const name = `${MADE}read_back`
        const done = await made(admin, database(name))
        expect(done).toEqual({
          outcomes: [
            {
              statement: `CREATE DATABASE \`${name}\` CHARACTER SET ${server.characterSet} COLLATE ${server.collation}`,
              state: 'ran',
            },
          ],
          notes: [
            {
              message:
                'Its name couldn’t be read back as the server lists it: Could not connect to MySQL: read ECONNRESET',
            },
          ],
        })
        expect(await listed(name)).toEqual([[name, server.collation]])
        expect(audit.map((e) => e.create?.outcomes)).toEqual([undefined, ['ran']])
        expect(errors).toHaveBeenCalledWith(
          'otw-db: a create ran, and its name could not be read back',
          expect.any(ConnectionError),
        )
      } finally {
        errors.mockRestore()
      }
    })

    it('finishes and logs a run whose request went away', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      let reached!: () => void
      const running = new Promise<void>((resolve) => (reached = resolve))
      const { driver } = counting((importer) => {
        const run = importer.run.bind(importer)
        importer.run = async (sql, options) => {
          reached()
          await held
          return run(sql, options)
        }
      })
      const { admin, audit } = tool({ driver })
      const name = `${MADE}gone`
      const { plan } = await planned(admin, database(name))
      const abort = new AbortController()
      const answer = admin.fetch(
        call('/create', {
          body: { connection: 'main', make: database(name), plan },
          signal: abort.signal,
        }),
      )
      await running
      abort.abort()
      release()
      expect((await answer).status).toBe(200)
      expect(await listed(name)).toEqual([[name, server.collation]])
      expect(audit.map((e) => e.create?.outcomes)).toEqual([undefined, ['ran']])
    })

    it('says a statement stopped at the time limit, or under a lost connection, is in doubt', async () => {
      const answers: (() => ReturnType<Importer['run']>)[] = [
        async () => ({
          error: { errno: 1317, code: '70100', message: 'Query execution was interrupted' },
        }),
        () =>
          Promise.reject(new ConnectionError('The import’s connection was lost: read ECONNRESET')),
      ]
      const { driver } = counting((importer) => {
        importer.run = answers.shift()!
      })
      const { admin, audit } = tool({ driver })
      const name = `${MADE}doubt`
      const first = await made(admin, database(name))
      expect(first.outcomes).toEqual([
        expect.objectContaining({
          state: 'in-doubt',
          error: { errno: 1317, code: '70100', message: 'Query execution was interrupted' },
        }),
      ])
      const second = await made(admin, database(name))
      expect(second.outcomes).toEqual([
        expect.objectContaining({
          state: 'in-doubt',
          error: {
            errno: 2013,
            code: 'HY000',
            message: 'The import’s connection was lost: read ECONNRESET',
          },
        }),
      ])
      expect(audit.filter((e) => e.create?.step === 'end').map((e) => e.create?.outcomes)).toEqual([
        ['in-doubt'],
        ['in-doubt'],
      ])
    })

    it('runs two at once on a connection, with 50 asked at once, and takes the next once they are done', async () => {
      const { opens, driver } = counting()
      const { admin } = tool({ driver })
      const names = Array.from({ length: 50 }, (_, i) => `${MADE}many_${i}`)
      const plans: string[] = []
      for (const name of names) plans.push((await planned(admin, database(name))).plan)
      const answers = await Promise.all(
        names.map((name, i) => admin.fetch(asking(database(name), { plan: plans[i] }))),
      )
      expect(answers.filter((response) => response.status === 200)).toHaveLength(2)
      expect(opens.importers).toBe(2)
      for (const response of answers.filter((r) => r.status !== 200)) {
        expect(await refusal(response)).toEqual({
          status: 409,
          code: 'create-limit',
          message:
            'Connection "main" has 2 creates running, the most it takes at once. Try again in a moment.',
        })
      }
      expect((await ours()).sort()).toHaveLength(2)
      // Each gave its place back: another runs now.
      expect((await made(admin, database(`${MADE}after`))).outcomes[0]!.state).toBe('ran')
    })

    it('gives its place back when the connection for it can’t be opened', async () => {
      let failing = 3
      const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
        const real = openDriver(connection)
        const open = real.importer!.bind(real)
        real.importer = (options) =>
          failing-- > 0
            ? Promise.reject(new ConnectionError('Could not connect to MySQL: refused'))
            : open(options)
        return real
      }
      const { admin, audit } = tool({ driver })
      const name = `${MADE}retry`
      const { plan } = await planned(admin, database(name))
      for (let i = 0; i < 3; i++) {
        const response = await admin.fetch(asking(database(name), { plan }))
        expect(await refusal(response)).toEqual({
          status: 502,
          code: 'connection-failed',
          message: 'Could not connect to MySQL: refused',
        })
      }
      // Each try was logged as one that ran nothing.
      expect(audit.filter((e) => e.create?.step === 'end').map((e) => e.create?.outcomes)).toEqual([
        ['not-run'],
        ['not-run'],
        ['not-run'],
      ])
      expect((await made(admin, database(name))).outcomes[0]!.state).toBe('ran')
    })
  })
})
