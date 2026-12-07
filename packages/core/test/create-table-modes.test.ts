import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  createDbAdmin,
  openDriver,
  type AuditEvent,
  type CreateDone,
  type CreatePlan,
  type DbAdmin,
  type Driver,
} from '../src/index.ts'
import { scratchServer, type Scratch } from './scratch.ts'

/*
 * New tables on servers whose own sql_mode isn't strict, as is common on hosting: there a
 * server makes a VARCHAR too long a TEXT, unsaid, where a strict one refuses it. The tool
 * refuses what it can foresee before anything is sent, and runs the statement in a strict
 * session, so that the server refuses the rest rather than make it otherwise. And the settings
 * that change what a server makes of a table, which the shared test servers mustn't have while
 * other files run on them: MariaDB's ORACLE mode, MySQL's sql_require_primary_key.
 */

const DATABASE = 'otw_cm_main'
const LATIN1 = 'otw_cm_latin1'
/** The server's own mode: none of the strict ones. */
const LOOSE = 'NO_ENGINE_SUBSTITUTION'

type Column = Record<string, unknown>

const column = (name: string, type: string, more: Column = {}): Column => ({
  name,
  type,
  nullable: false,
  default: { kind: 'none' },
  ...more,
})
const ID = column('id', 'BIGINT', { unsigned: true, autoIncrement: true })

describe.each([
  ['MySQL', 'mysql:8.4', 'TEST_MYSQL_LOOSE_URL'],
  ['MariaDB', 'mariadb:11.4', 'TEST_MARIADB_LOOSE_URL'],
] as const)('making a table on a %s whose sql_mode isn’t strict', (product, image, env) => {
  let scratch: Scratch | undefined
  let root: mysql.Connection
  const admins: DbAdmin[] = []

  beforeAll(async () => {
    scratch = await scratchServer({ env, image, args: [`--sql-mode=${LOOSE}`] })
    root = await mysql.createConnection({ uri: scratch.url.replace(/^mariadb:/, 'mysql:') })
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await root.query(`CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4`)
    await root.query(`DROP DATABASE IF EXISTS ${LATIN1}`)
    await root.query(`CREATE DATABASE ${LATIN1} CHARACTER SET latin1`)
  }, 330_000)

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    for (const database of [DATABASE, LATIN1]) {
      const [made] = await root.query({
        sql: 'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
        values: [database],
        rowsAsArray: true,
      })
      for (const [name] of made as [string][]) await root.query(`DROP TABLE ${database}.${name}`)
    }
  })

  afterAll(async () => {
    try {
      if (root) {
        for (const database of [DATABASE, LATIN1]) {
          await root.query(`DROP DATABASE IF EXISTS ${database}`)
        }
        await root.end()
      }
    } finally {
      scratch?.stop()
    }
  })

  /** The tool over the scratch server, as root, its URL naming no database. */
  function tool(driver?: (connection: Parameters<typeof openDriver>[0]) => Driver) {
    const audit: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'server', url: scratch!.url, access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: (event) => void audit.push(event),
      ui: false,
      ...(driver ? { driver } : {}),
    })
    admins.push(admin)
    return { admin, audit }
  }

  const asking = (make: unknown, more: Record<string, unknown>) =>
    new Request('http://example.com/db/api/create', {
      method: 'POST',
      headers: { host: 'example.com', 'x-db-admin': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ connection: 'server', make, ...more }),
    })

  const table = (name: string, columns: Column[], more: Record<string, unknown> = {}) => ({
    kind: 'table',
    database: DATABASE,
    name,
    columns,
    primaryKey: ['id'],
    ...more,
  })

  async function planned(admin: DbAdmin, make: unknown) {
    const response = await admin.fetch(asking(make, { dryRun: true }))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreatePlan
  }

  async function made(admin: DbAdmin, make: unknown) {
    const { plan } = await planned(admin, make)
    const response = await admin.fetch(asking(make, { plan }))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as CreateDone
  }

  async function refused(admin: DbAdmin, make: unknown): Promise<string> {
    const response = await admin.fetch(asking(make, { dryRun: true }))
    expect(response.status).toBe(400)
    return ((await response.json()) as { error: { message: string } }).error.message
  }

  async function rows(sql: string, values: unknown[] = []) {
    const [found] = await root.query({ sql, values, rowsAsArray: true })
    return found as (string | number | null)[][]
  }

  const columnTypes = (name: string, database = DATABASE) =>
    rows(
      'SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [database, name],
    )

  it('refuses a VARCHAR too long for its database’s character set at the dry run, and a row too long is the server’s to refuse: never made a TEXT', async () => {
    expect(await rows('SELECT @@GLOBAL.sql_mode')).toEqual([[LOOSE]])
    const { admin } = tool()
    expect(
      await refused(admin, table('ct_long', [ID, column('v', 'VARCHAR', { length: 20000 })])),
    ).toBe(
      `Column "v": in utf8mb4, the character set of "${DATABASE}", a VARCHAR holds 16383 characters at most: 4 bytes each, and a row holds 65535.`,
    )
    // Four columns that each fit, and not together in a row of 65,535 bytes.
    const four = (length: number) =>
      ['a', 'b', 'c', 'd'].map((name) => column(name, 'VARCHAR', { length, nullable: true }))
    for (const [database, length] of [
      [DATABASE, 5000],
      [LATIN1, 20000],
    ] as const) {
      const done = await made(admin, table('ct_row', four(length), { database, primaryKey: [] }))
      expect(done.outcomes, database).toEqual([
        expect.objectContaining({
          state: 'refused',
          error: expect.objectContaining({ errno: 1118 }),
        }),
      ])
      expect(await columnTypes('ct_row', database), database).toEqual([])
    }
  })

  it('runs the statement in a strict session: what the tool didn’t foresee is refused, not made otherwise, and nothing else of the run changes', async () => {
    // A server that says nothing of the database's character set: the tool foresees no limit.
    const blind = (connection: Parameters<typeof openDriver>[0]): Driver => {
      const real = openDriver(connection)
      const query = real.query.bind(real)
      real.query = async (sql, more) => {
        const answer = await query(sql, more)
        return sql.includes('CHARACTER_SETS') ? { ...answer, rows: [] } : answer
      }
      return real
    }
    const { admin, audit } = tool(blind)
    const make = table('ct_blind', [ID, column('v', 'VARCHAR', { length: 20000, nullable: true })])
    const plan = await planned(admin, make)
    expect(plan.notes).toEqual([])
    const done = await made(admin, make)
    expect(done.outcomes).toEqual([
      {
        statement: plan.statements[0],
        state: 'refused',
        error: expect.objectContaining({ errno: 1074 }),
      },
    ])
    expect(await columnTypes('ct_blind')).toEqual([])
    // The audit holds the statement alone, as shown: the session's mode is no statement of it.
    expect(audit.map((event) => event.statement)).toEqual([
      `${plan.statements[0]};\n`,
      `${plan.statements[0]}; -- refused\n`,
    ])
    // What the strict session takes, it makes as asked.
    const fits = await made(
      admin,
      table('ct_fits', [ID, column('v', 'VARCHAR', { length: 16000, nullable: true })]),
    )
    expect(fits).toMatchObject({ outcomes: [{ state: 'ran' }], table: 'ct_fits' })
    expect(await columnTypes('ct_fits')).toEqual([
      ['id', product === 'MariaDB' ? 'bigint(20) unsigned' : 'bigint unsigned'],
      ['v', 'varchar(16000)'],
    ])
  })

  if (product === 'MariaDB') {
    it('says at the Review that MariaDB makes a DATE a DATETIME where the server’s sql_mode has ORACLE, as it then does', async () => {
      await root.query("SET GLOBAL sql_mode = 'ORACLE'")
      try {
        const { admin } = tool()
        const make = table('ct_oracle', [ID, column('due', 'DATE')])
        expect((await planned(admin, make)).notes).toEqual([
          {
            message:
              'The server’s sql_mode has ORACLE, under which MariaDB makes a DATE column a DATETIME.',
          },
        ])
        expect((await made(admin, make)).outcomes[0]).toMatchObject({ state: 'ran' })
        expect(await columnTypes('ct_oracle')).toEqual([
          ['id', 'bigint(20) unsigned'],
          ['due', 'datetime'],
        ])
      } finally {
        await root.query(`SET GLOBAL sql_mode = '${LOOSE}'`)
      }
    })
  }

  if (product === 'MySQL') {
    it('refuses a table without a primary key at the dry run where sql_require_primary_key is on', async () => {
      await root.query('SET GLOBAL sql_require_primary_key = ON')
      try {
        const { admin } = tool()
        expect(
          await refused(
            admin,
            table('ct_keyless', [{ ...ID, index: 'unique' }], { primaryKey: [] }),
          ),
        ).toBe(
          'This server’s sql_require_primary_key is on: it refuses a table without a primary key.',
        )
        expect((await made(admin, table('ct_keyed', [ID]))).outcomes[0]).toMatchObject({
          state: 'ran',
        })
      } finally {
        await root.query('SET GLOBAL sql_require_primary_key = OFF')
      }
    })

    it('says at the Review that the server adds a primary key of its own where sql_generate_invisible_primary_key is on, and refuses what it would refuse', async () => {
      await root.query('SET GLOBAL sql_generate_invisible_primary_key = ON')
      await root.query('SET GLOBAL sql_require_primary_key = ON')
      try {
        const { admin } = tool()
        const keyless = table('ct_gipk', [column('a', 'INT')], { primaryKey: [] })
        expect((await planned(admin, keyless)).notes).toEqual([
          {
            message:
              'This server’s sql_generate_invisible_primary_key is on: it gives a table without a primary key one of its own, first, an invisible `my_row_id` BIGINT UNSIGNED AUTO_INCREMENT.',
          },
        ])
        expect((await made(admin, keyless)).outcomes[0]).toMatchObject({ state: 'ran' })
        expect(
          await rows(
            'SELECT COLUMN_NAME, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
            [DATABASE, 'ct_gipk'],
          ),
        ).toEqual([
          ['my_row_id', 'PRI', 'auto_increment INVISIBLE'],
          ['a', '', ''],
        ])
        expect(
          await refused(
            admin,
            table('ct_named', [column('a', 'INT'), column('MY_ROW_ID', 'INT')], {
              primaryKey: [],
            }),
          ),
        ).toMatch(/^Column "MY_ROW_ID": this server’s sql_generate_invisible_primary_key is on/)
        expect(
          await refused(
            admin,
            table('ct_counted', [{ ...ID, index: 'unique' }], { primaryKey: [] }),
          ),
        ).toMatch(/^Column "id": this server’s sql_generate_invisible_primary_key is on/)
      } finally {
        await root.query('SET GLOBAL sql_require_primary_key = OFF')
        await root.query('SET GLOBAL sql_generate_invisible_primary_key = OFF')
      }
    })
  }
})
