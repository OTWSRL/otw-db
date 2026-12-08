import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import v8 from 'node:v8'
import vm from 'node:vm'
import mysql from 'mysql2/promise'
import pg from 'pg'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest'
import {
  createDbAdmin,
  openDriver,
  type AuditEvent,
  type DbAdmin,
  type DbAdminOptions,
  type ScriptEndLine,
  type ScriptLine,
  type ScriptStatementLine,
} from '../src/index.ts'

/*
 * The SQL editor's Go on real servers: its statements on one session of their own, stopped at the
 * first that fails, what they leave open committed at the end or rolled back at a stop, and the
 * connection closed after.
 */

/** This file's own database on MySQL and MariaDB, and its own schema on PostgreSQL. */
const DATABASE = 'otw_db_script'
const SCHEMA = 'otw_script'

interface Server {
  name: string
  key: 'mysqlUrl' | 'mariadbUrl' | 'postgresUrl'
  mysql: boolean
  /** The test table, as the server names it from the connection's own database. */
  t: string
  begin: string
  sleep(seconds: number): string
  /** A variable of the session set, and read back. */
  setVariable: string
  getVariable: string
  /** Changes where unqualified names are found, and reads a table found there. */
  use: [string, string]
  temporary: string
  /** The session's own id on the server. */
  backend: string
}

const SERVERS: Server[] = [
  ...(['MySQL', 'MariaDB'] as const).map((name): Server => ({
    name,
    key: name === 'MySQL' ? 'mysqlUrl' : 'mariadbUrl',
    mysql: true,
    t: 't',
    begin: 'START TRANSACTION',
    sleep: (seconds) => `SELECT SLEEP(${seconds})`,
    setVariable: 'SET @x := 5',
    getVariable: 'SELECT @x',
    use: [`USE ${DATABASE}_other`, 'SELECT COUNT(*) FROM u'],
    temporary: 'CREATE TEMPORARY TABLE tmp_a (a INT)',
    backend: 'SELECT CONNECTION_ID()',
  })),
  {
    name: 'PostgreSQL',
    key: 'postgresUrl',
    mysql: false,
    t: `${SCHEMA}.t`,
    begin: 'BEGIN',
    sleep: (seconds) => `SELECT pg_sleep(${seconds})`,
    setVariable: "SET otw.x = '5'",
    getVariable: "SELECT current_setting('otw.x', true)",
    use: [`SET search_path = ${SCHEMA}_other`, 'SELECT count(*) FROM u'],
    temporary: 'CREATE TEMPORARY TABLE tmp_a (a int)',
    backend: 'SELECT pg_backend_pid()',
  },
]

/** The server's URL at this file's database (MySQL), or as it is (PostgreSQL). */
function urlOf(server: Server, query = ''): string {
  const url = new URL(inject(server.key))
  if (server.mysql) url.pathname = `/${DATABASE}`
  url.search = query
  return url.href
}

/** A root session of the test's own, for what the tool's sessions should or shouldn't see. */
interface Root {
  value(sql: string, values?: unknown[]): Promise<unknown>
  run(sql: string): Promise<void>
  end(): Promise<void>
}

async function rootOf(server: Server): Promise<Root> {
  if (server.mysql) {
    const connection = await mysql.createConnection({
      uri: inject(server.key).replace(/^mariadb:/, 'mysql:'),
    })
    return {
      async value(sql, values) {
        const [rows] = (await connection.query({ sql, values, rowsAsArray: true })) as unknown as [
          unknown[][],
        ]
        return rows[0]?.[0]
      },
      run: async (sql) => void (await connection.query(sql)),
      end: () => connection.end(),
    }
  }
  const client = new pg.Client({ connectionString: inject(server.key) })
  await client.connect()
  return {
    async value(sql, values) {
      const result = await client.query({ text: sql, values, rowMode: 'array' })
      return result.rows[0]?.[0]
    },
    run: async (sql) => void (await client.query(sql)),
    end: () => client.end(),
  }
}

function call(
  path: string,
  body: unknown,
  { who = 'ana', signal }: { who?: string; signal?: AbortSignal } = {},
) {
  return new Request(`http://example.com/db/api${path}`, {
    method: 'POST',
    headers: {
      host: 'example.com',
      authorization: `Bearer ${who}`,
      'x-db-admin': '1',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
}

/**
 * A Go's request: its connection and database in the address, as the server takes them before
 * it reads the statements, and the rest as the body.
 */
function goCall(
  body: Record<string, unknown>,
  options: { who?: string; signal?: AbortSignal } = {},
): Request {
  const { connection, database, ...rest } = body
  const params = new URLSearchParams({
    ...(connection === undefined ? {} : { connection: String(connection) }),
    ...(database === undefined ? {} : { database: String(database) }),
  })
  return call(`/script?${params}`, rest, options)
}

interface Started {
  /** The lines so far, as they arrive. */
  lines: ScriptLine[]
  /** The answer's status, and its refusal where it refused, once the run is over. */
  done: Promise<{ status: number; error?: { code: string; message: string } }>
  /** Stops reading, as a browser that goes. */
  leave(): void
}

/** Sends a Go, reading its lines as they come. */
function start(
  admin: DbAdmin,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  who = 'ana',
): Started {
  const lines: ScriptLine[] = []
  let reader: ReadableStreamDefaultReader<string> | undefined
  const done = (async () => {
    const response = await admin.fetch(goCall(body, { who, ...(signal ? { signal } : {}) }))
    if (!response.ok) {
      const { error } = (await response.json()) as { error: { code: string; message: string } }
      return { status: response.status, error }
    }
    reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let kept = ''
    for (;;) {
      const { done: over, value } = await reader.read().catch(() => ({ done: true, value: '' }))
      kept += value ?? ''
      for (let end = kept.indexOf('\n'); end !== -1; end = kept.indexOf('\n')) {
        const line = kept.slice(0, end).trim()
        kept = kept.slice(end + 1)
        if (line) lines.push(JSON.parse(line) as ScriptLine)
      }
      if (over) break
    }
    return { status: response.status }
  })()
  return { lines, done, leave: () => void reader?.cancel().catch(() => {}) }
}

/** A Go, to its end. */
async function go(admin: DbAdmin, statements: string[], extra: Record<string, unknown> = {}) {
  const started = start(admin, { connection: 'w', statements, scriptId: id(), ...extra })
  const { status, error } = await started.done
  const lines = started.lines
  return {
    status,
    error,
    lines,
    statements: lines.filter((l): l is ScriptStatementLine => l.type === 'statement'),
    end: lines.find((l): l is ScriptEndLine => l.type === 'end'),
  }
}

let ids = 0
const id = () => `s${process.pid}x${(ids += 1)}`

/**
 * Collects what nothing holds any more, as Node does in its own time while a Go runs: the request
 * a Go's answer began with among it, once the handler has answered.
 */
async function collectGarbage(): Promise<void> {
  v8.setFlagsFromString('--expose_gc')
  const gc = vm.runInNewContext('gc') as () => void
  for (let round = 0; round < 5; round += 1) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe.each(SERVERS)('a Go on $name', (server) => {
  let root: Root
  const admins: DbAdmin[] = []
  let events: AuditEvent[] = []

  function tool(limits: DbAdminOptions['limits'] = {}, query = '') {
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'w', url: urlOf(server, query), access: 'write' },
        { name: 'r', url: urlOf(server, query), access: 'read' },
      ],
      authorize: (request) => ({ id: request.headers.get('authorization')!.slice(7) }),
      audit: (event) => void events.push(event),
      ui: false,
      limits: { timeoutMs: 10_000, ...limits },
    })
    admins.push(admin)
    return admin
  }

  const rows = async () =>
    Number(await root.value(`SELECT COUNT(*) FROM ${server.mysql ? `${DATABASE}.t` : server.t}`))

  beforeAll(async () => {
    root = await rootOf(server)
    if (server.mysql) {
      for (const database of [DATABASE, `${DATABASE}_other`]) {
        await root.run(`DROP DATABASE IF EXISTS ${database}`)
        await root.run(`CREATE DATABASE ${database}`)
      }
      await root.run(`CREATE TABLE ${DATABASE}.t (id INT PRIMARY KEY, v INT)`)
      await root.run(`CREATE TABLE ${DATABASE}.n (i INT)`)
      await root.run(`INSERT INTO ${DATABASE}.n VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10)`)
      await root.run(`CREATE TABLE ${DATABASE}_other.u (a INT)`)
      await root.run(`INSERT INTO ${DATABASE}_other.u VALUES (1), (2)`)
    } else {
      for (const schema of [SCHEMA, `${SCHEMA}_other`]) {
        await root.run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
        await root.run(`CREATE SCHEMA ${schema}`)
      }
      await root.run(`CREATE TABLE ${SCHEMA}.t (id int PRIMARY KEY, v int)`)
      await root.run(`CREATE TABLE ${SCHEMA}.n (i int)`)
      await root.run(`INSERT INTO ${SCHEMA}.n SELECT generate_series(1, 10)`)
      await root.run(`CREATE TABLE ${SCHEMA}_other.u (a int)`)
      await root.run(`INSERT INTO ${SCHEMA}_other.u VALUES (1), (2)`)
    }
  })

  beforeEach(async () => {
    events = []
    await root.run(`DELETE FROM ${server.mysql ? `${DATABASE}.t` : server.t}`)
  })

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
  })

  afterAll(async () => {
    if (server.mysql) {
      await root.run(`DROP DATABASE IF EXISTS ${DATABASE}`)
      await root.run(`DROP DATABASE IF EXISTS ${DATABASE}_other`)
    } else {
      await root.run(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
      await root.run(`DROP SCHEMA IF EXISTS ${SCHEMA}_other CASCADE`)
    }
    await root.end()
  })

  const n = server.mysql ? 'n' : `${SCHEMA}.n`
  const values = (line: ScriptStatementLine | undefined) => line?.result?.rows

  it('runs its statements on one session: what one selects, sets or makes reaches those after it', async () => {
    const admin = tool()
    const run = await go(admin, [
      ...server.use,
      server.setVariable,
      server.getVariable,
      server.temporary,
      'INSERT INTO tmp_a VALUES (1)',
      'SELECT COUNT(*) FROM tmp_a',
    ])
    expect(run.status).toBe(200)
    expect(run.statements.map((l) => l.error)).toEqual(Array(7).fill(undefined))
    expect(values(run.statements[1])).toEqual([['2']])
    expect(values(run.statements[3])).toEqual([['5']])
    expect(values(run.statements[6])).toEqual([['1']])
    expect(run.end).toMatchObject({ type: 'end', ran: 7, why: 'done', transaction: 'none' })
    expect(run.end).not.toHaveProperty('stoppedAt')
  })

  it('commits a transaction its statements left open after the last one, and says so', async () => {
    const admin = tool()
    const run = await go(admin, [server.begin, `INSERT INTO ${server.t} VALUES (1, 1)`])
    expect(run.end).toMatchObject({ ran: 2, why: 'done', transaction: 'committed' })
    expect(await rows()).toBe(1)
  })

  it.runIf(server.mysql)('commits one that SET autocommit = 0 left open', async () => {
    const admin = tool()
    const run = await go(admin, ['SET autocommit = 0', `INSERT INTO ${server.t} VALUES (2, 2)`])
    expect(run.end).toMatchObject({ ran: 2, why: 'done', transaction: 'committed' })
    expect(await rows()).toBe(1)
  })

  it('stops at the first statement that fails, and rolls back the transaction open there', async () => {
    const admin = tool()
    const run = await go(admin, [
      server.begin,
      `INSERT INTO ${server.t} VALUES (3, 3)`,
      'SELECT * FROM nowhere',
      `INSERT INTO ${server.t} VALUES (4, 4)`,
    ])
    expect(run.statements.map((l) => l.index)).toEqual([1, 2, 3])
    expect(run.statements[2]!.error).toMatchObject({ code: 'query-failed' })
    expect(run.end).toMatchObject({
      ran: 3,
      stoppedAt: 3,
      why: 'failed',
      transaction: 'rolled-back',
      by: 'run',
      since: 1,
    })
    expect(await rows()).toBe(0)
  })

  it.runIf(server.mysql)(
    'says the server rolled back the transaction it ended at a deadlock, and which statements are not kept',
    async () => {
      await root.run(`INSERT INTO ${DATABASE}.t VALUES (1, 0), (2, 0)`)
      const other = await rootOf(server)
      try {
        await other.run('START TRANSACTION')
        // More work than the Go's, so that the server picks the Go's transaction to roll back.
        for (let i = 100; i < 140; i += 1)
          await other.run(`INSERT INTO ${DATABASE}.t VALUES (${i}, 0)`)
        await other.run(`UPDATE ${DATABASE}.t SET v = 9 WHERE id = 1`)
        const admin = tool()
        const scriptId = id()
        const started = start(admin, {
          connection: 'w',
          scriptId,
          statements: [
            'START TRANSACTION',
            'INSERT INTO t VALUES (500, 5)',
            'UPDATE t SET v = 5 WHERE id = 2',
            'UPDATE t SET v = 5 WHERE id = 1',
            'SELECT 1',
          ],
        })
        // The Go holds row 2 and waits for row 1: the other asking for row 2 closes the circle.
        await vi.waitFor(
          async () =>
            expect(
              Number(
                await root.value(
                  "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO = 'UPDATE t SET v = 5 WHERE id = 1'",
                ),
              ),
            ).toBe(1),
          { timeout: 10_000 },
        )
        await other.run(`UPDATE ${DATABASE}.t SET v = 9 WHERE id = 2`)
        await other.run('ROLLBACK')
        await started.done
        const statements = started.lines.filter(
          (l): l is ScriptStatementLine => l.type === 'statement',
        )
        expect(statements[3]!.error).toMatchObject({ errno: 1213 })
        expect(started.lines.at(-1)).toMatchObject({
          type: 'end',
          ran: 4,
          stoppedAt: 4,
          why: 'failed',
          transaction: 'rolled-back',
          by: 'server',
          since: 1,
        })
        expect(Number(await root.value(`SELECT COUNT(*) FROM ${DATABASE}.t WHERE id = 500`))).toBe(
          0,
        )
        // Nothing was sent to end it: the audit says the server did.
        const own = events.filter((e) => e.run === scriptId)
        expect(own.some((e) => /^ROLLBACK/.test(e.statement))).toBe(false)
        expect(own.at(-1)).toMatchObject({
          statement:
            '-- the server rolled back the transaction begun at statement 1, at statement 4',
        })
        expect(own.at(-1)).not.toHaveProperty('error')
      } finally {
        await other.end()
      }
    },
  )

  it.runIf(!server.mysql)(
    'says the server rolled back a transaction whose COMMIT at the end it refused, and why',
    async () => {
      await root.run(`DROP TABLE IF EXISTS ${SCHEMA}.c, ${SCHEMA}.p`)
      await root.run(`CREATE TABLE ${SCHEMA}.p (id int PRIMARY KEY)`)
      await root.run(
        `CREATE TABLE ${SCHEMA}.c (pid int REFERENCES ${SCHEMA}.p DEFERRABLE INITIALLY DEFERRED)`,
      )
      const admin = tool()
      const scriptId = id()
      const run = await go(admin, ['BEGIN', `INSERT INTO ${SCHEMA}.c VALUES (99)`, 'SELECT 1'], {
        scriptId,
      })
      expect(run.end).toMatchObject({
        ran: 3,
        why: 'done',
        transaction: 'rolled-back',
        by: 'server',
        since: 1,
        error: expect.stringMatching(/violates foreign key constraint/),
      })
      expect(Number(await root.value(`SELECT count(*) FROM ${SCHEMA}.c`))).toBe(0)
      const own = events.filter((e) => e.run === scriptId).slice(-2)
      expect(own).toMatchObject([
        {
          statement: 'COMMIT -- left open by the run',
          error: expect.stringMatching(/violates foreign key constraint/),
        },
        {
          statement:
            '-- the server rolled back the transaction begun at statement 1, refusing its COMMIT',
        },
      ])
      expect(own[1]).not.toHaveProperty('error')
    },
  )

  it('says only that it is not known what was kept when the connection goes in a transaction, and sends nothing for it', async () => {
    const admin = tool()
    const scriptId = id()
    const run = await go(
      admin,
      [
        server.begin,
        `INSERT INTO ${server.t} VALUES (14, 14)`,
        server.mysql ? 'KILL CONNECTION_ID()' : 'SELECT pg_terminate_backend(pg_backend_pid())',
        'SELECT 1',
      ],
      { scriptId },
    )
    expect(run.statements.map((l) => l.index)).toEqual([1, 2, 3])
    expect(run.end).toMatchObject({ ran: 3, stoppedAt: 3, why: 'failed', transaction: 'unknown' })
    expect(run.end).not.toHaveProperty('by')
    const own = events.filter((e) => e.run === scriptId)
    expect(own.some((e) => /^(?:ROLLBACK|COMMIT)/.test(e.statement))).toBe(false)
    expect(own.at(-1)).toMatchObject({
      statement:
        '-- stopped at statement 3: the connection went, and whether the transaction begun at statement 1 was kept is not known',
    })
    expect(own.at(-1)).not.toHaveProperty('error')
    expect(await rows()).toBe(0)
  })

  it.runIf(server.mysql)(
    'says no transaction was open when a statement that won’t stop costs the connection outside one',
    async () => {
      // A login that may have one connection: the KILL QUERY's own is refused.
      await root.run("DROP USER IF EXISTS 'otw_one'@'%'")
      await root.run(
        "CREATE USER 'otw_one'@'%' IDENTIFIED BY 'otw-one' WITH MAX_USER_CONNECTIONS 1",
      )
      await root.run(`GRANT ALL ON ${DATABASE}.* TO 'otw_one'@'%'`)
      try {
        const url = new URL(urlOf(server))
        url.username = 'otw_one'
        url.password = 'otw-one'
        const admin = createDbAdmin({
          basePath: '/db',
          connections: [{ name: 'w', url: url.href, access: 'write' }],
          authorize: () => ({ id: 'ana' }),
          audit: (event) => void events.push(event),
          ui: false,
          limits: { timeoutMs: 1_000 },
        })
        admins.push(admin)
        // Its thread on the server sleeps on after the connection was closed under it.
        const gone = () =>
          vi.waitFor(
            async () =>
              expect(
                Number(
                  await root.value(
                    "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'otw_one'",
                  ),
                ),
              ).toBe(0),
            { timeout: 15_000 },
          )
        const alone = await go(admin, ['SELECT SLEEP(4)', 'SELECT 1'])
        expect(alone.statements[0]!.error).toMatchObject({
          code: 'connection-failed',
          message:
            'The statement did not stop when it was asked to, so the connection was closed under it. Whether it finished is not known.',
        })
        expect(alone.end).toMatchObject({ stoppedAt: 1, why: 'failed', transaction: 'none' })
        await gone()
        const open = await go(admin, [
          'START TRANSACTION',
          'INSERT INTO t VALUES (15, 15)',
          'SELECT SLEEP(4)',
        ])
        expect(open.end).toMatchObject({ stoppedAt: 3, why: 'failed', transaction: 'unknown' })
        expect(events.some((e) => /^(?:ROLLBACK|COMMIT)/.test(e.statement))).toBe(false)
        await gone()
      } finally {
        await root.run("DROP USER IF EXISTS 'otw_one'@'%'")
      }
    },
  )

  it.runIf(server.mysql)(
    'hears whether a transaction is open where a SELECT’s rows end: one it began is where the rollback starts',
    async () => {
      const admin = tool()
      const run = await go(admin, [
        'SET autocommit = 0',
        'SELECT * FROM t',
        'INSERT INTO t VALUES (16, 16)',
        'SELECT * FROM nowhere',
      ])
      expect(run.end).toMatchObject({
        stoppedAt: 4,
        transaction: 'rolled-back',
        by: 'run',
        since: 2,
      })
      expect(await rows()).toBe(0)
    },
  )

  it('leaves the statements after one that fails unrun: 2 of 4 failed, 3 and 4 never sent', async () => {
    const admin = tool()
    const run = await go(admin, [
      `INSERT INTO ${server.t} VALUES (5, 5)`,
      'SELECT * FROM nowhere',
      `INSERT INTO ${server.t} VALUES (6, 6)`,
      `INSERT INTO ${server.t} VALUES (7, 7)`,
    ])
    expect(run.statements.map((l) => l.index)).toEqual([1, 2])
    expect(run.end).toMatchObject({ ran: 2, stoppedAt: 2, why: 'failed', transaction: 'none' })
    // Outside a transaction the first was kept, as in any client.
    expect(await rows()).toBe(1)
  })

  it('stops the statement that runs at a Cancel, on the server, rolls back and runs no more', async () => {
    const admin = tool()
    const scriptId = id()
    const started = start(admin, {
      connection: 'w',
      scriptId,
      statements: [
        server.begin,
        `INSERT INTO ${server.t} VALUES (8, 8)`,
        server.sleep(30),
        `INSERT INTO ${server.t} VALUES (9, 9)`,
      ],
    })
    const at = performance.now()
    await vi.waitFor(
      () => expect(started.lines.filter((l) => l.type === 'statement')).toHaveLength(2),
      {
        timeout: 10_000,
      },
    )
    // Under way: the sleep has been sent.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const canceled = await admin.fetch(call('/cancel', { queryId: scriptId }))
    expect(await canceled.json()).toEqual({ canceled: true })
    await started.done
    expect(performance.now() - at).toBeLessThan(15_000)
    const statements = started.lines.filter((l): l is ScriptStatementLine => l.type === 'statement')
    expect(statements.map((l) => l.index)).toEqual([1, 2, 3])
    expect(statements[2]!.error).toMatchObject({
      code: 'canceled',
      message: 'The query was canceled.',
    })
    expect(started.lines.at(-1)).toMatchObject({
      type: 'end',
      ran: 3,
      stoppedAt: 3,
      why: 'canceled',
      transaction: 'rolled-back',
    })
    expect(await rows()).toBe(0)
    expect(events.at(-1)).toMatchObject({
      action: 'query',
      run: scriptId,
      statement: 'ROLLBACK -- canceled at statement 3',
    })
  })

  it.each([
    'the request is aborted',
    'the request is aborted once nothing else holds it',
    'the answer is no longer read',
  ])(
    'stops when the browser leaves (%s): its statement is stopped, its transaction rolled back, its connection closed',
    async (how) => {
      const admin = tool()
      const scriptId = id()
      const leaving = new AbortController()
      const started = start(
        admin,
        {
          connection: 'w',
          scriptId,
          statements: [
            server.backend,
            server.begin,
            `INSERT INTO ${server.t} VALUES (10, 10)`,
            server.sleep(30),
            'SELECT 5',
          ],
        },
        leaving.signal,
      )
      await vi.waitFor(
        () => expect(started.lines.filter((l) => l.type === 'statement')).toHaveLength(3),
        {
          timeout: 10_000,
        },
      )
      const backend = (started.lines[0] as ScriptStatementLine).result!.rows[0]![0]
      await new Promise((resolve) => setTimeout(resolve, 300))
      if (how === 'the answer is no longer read') started.leave()
      else {
        if (how === 'the request is aborted once nothing else holds it') await collectGarbage()
        leaving.abort()
      }
      await vi.waitFor(
        () =>
          expect(events.some((e) => e.run === scriptId && /browser left/.test(e.statement))).toBe(
            true,
          ),
        { timeout: 15_000 },
      )
      const sessions = server.mysql
        ? 'SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID = ?'
        : 'SELECT count(*) FROM pg_stat_activity WHERE pid = $1'
      await vi.waitFor(
        async () => expect(Number(await root.value(sessions, [Number(backend)]))).toBe(0),
        {
          timeout: 10_000,
        },
      )
      expect(await rows()).toBe(0)
      const sleep = events.find((e) => e.run === scriptId && e.statement === server.sleep(30))
      expect(sleep?.error).toBe('The browser left, so the statement was stopped.')
      expect(events.at(-1)).toMatchObject({
        statement: 'ROLLBACK -- the browser left at statement 4',
      })
      expect(events.some((e) => e.statement === 'SELECT 5')).toBe(false)
    },
  )

  it('keeps rows up to the row limit a result, and ten times that a run: past it a result keeps its count', async () => {
    const admin = tool({ maxRows: 4 })
    const run = await go(admin, [
      `SELECT i FROM ${n} ORDER BY i`,
      ...Array(11).fill(`SELECT i FROM ${n} WHERE i <= 4`),
    ])
    const [first, ...rest] = run.statements.map((l) => l.result!)
    expect(first).toMatchObject({ rowCount: 4, truncated: true, kept: true })
    expect(first!.rows).toEqual([['1'], ['2'], ['3'], ['4']])
    // 4 rows a result: ten results fill the run's 40, the eleventh's and twelfth's are counted only.
    expect(rest.map((r) => [r.kept, r.rowCount, r.rows.length])).toEqual([
      ...Array(9).fill([true, 4, 4]),
      [false, 4, 0],
      [false, 4, 0],
    ])
  })

  it('stops a statement at its time limit, and the run at its own, running nothing after', async () => {
    const quick = tool({ timeoutMs: 1_000 })
    const slow = await go(quick, [server.sleep(5), 'SELECT 2'])
    expect(slow.statements[0]!.error).toMatchObject({
      message: 'The statement ran past its 1000 ms limit and was stopped.',
    })
    expect(slow.end).toMatchObject({ ran: 1, stoppedAt: 1, why: 'failed' })

    // The run's limit comes long before the sleep's end, and long after the two before it.
    const short = tool({ scriptMs: 1_500 })
    const at = performance.now()
    const timed = await go(short, [
      server.begin,
      `INSERT INTO ${server.t} VALUES (11, 11)`,
      server.sleep(30),
      'SELECT 4',
    ])
    expect(performance.now() - at).toBeLessThan(15_000)
    expect(timed.statements.map((l) => l.index)).toEqual([1, 2, 3])
    expect(timed.statements[2]!.error).toMatchObject({
      code: 'script-time',
      message:
        'The run reached its 1500 ms limit, so this statement was stopped and none after it ran.',
    })
    expect(timed.end).toMatchObject({
      ran: 3,
      stoppedAt: 3,
      why: 'time',
      transaction: 'rolled-back',
      by: 'run',
      since: 1,
    })
    expect(await rows()).toBe(0)
  })

  it('refuses more than 1,000 statements, or more than 4 MiB of them, before anything is sent', async () => {
    const admin = tool()
    const many = await go(admin, Array(1_001).fill('SELECT 1'))
    expect(many.status).toBe(400)
    expect(many.error).toMatchObject({
      code: 'bad-request',
      message: 'A Go runs 1 to 1,000 statements: Import SQL runs more.',
    })
    const big = await go(admin, ['SELECT 1', `SELECT '${'x'.repeat(4_194_304)}'`])
    expect(big.status).toBe(413)
    expect(big.error).toMatchObject({
      code: 'too-large',
      message: 'A Go runs 4 MiB of statements at most: Import SQL runs more.',
    })
    expect((await go(admin, [])).status).toBe(400)
    expect((await go(admin, ['SELECT 1', ''])).status).toBe(400)
    expect(events).toEqual([])
  })

  it('refuses a read viewer: read access runs each statement on a session of its own', async () => {
    const admin = tool()
    const run = await go(admin, ['SELECT 1'], { connection: 'r' })
    expect(run.status).toBe(403)
    expect(run.error).toMatchObject({ code: 'read-only' })
    expect(events).toEqual([])
  })

  it('logs each statement with the run’s id, and what the run did at its end', async () => {
    const admin = tool()
    const scriptId = id()
    const run = await go(admin, [server.begin, `INSERT INTO ${server.t} VALUES (12, 12)`], {
      scriptId,
    })
    expect(run.end).toMatchObject({ transaction: 'committed' })
    expect(
      events.map(({ action, statement, run: of, error }) => ({
        action,
        statement,
        run: of,
        error,
      })),
    ).toEqual([
      { action: 'query', statement: server.begin, run: scriptId, error: undefined },
      {
        action: 'query',
        statement: `INSERT INTO ${server.t} VALUES (12, 12)`,
        run: scriptId,
        error: undefined,
      },
      {
        action: 'query',
        statement: 'COMMIT -- left open by the run',
        run: scriptId,
        error: undefined,
      },
    ])
    expect(events.map((e) => e.viewer)).toEqual(['ana', 'ana', 'ana'])
  })

  it('never hands its connection on: what it set is gone for the next request', async () => {
    const admin = tool()
    const set = server.mysql ? ['SET @leak := 7'] : ["SET application_name = 'otw-leak'"]
    expect((await go(admin, set)).end).toMatchObject({ why: 'done' })
    const asked = await admin.fetch(
      call('/query', {
        connection: 'w',
        sql: server.mysql ? 'SELECT @leak' : 'SHOW application_name',
      }),
    )
    expect(((await asked.json()) as { rows: unknown[][] }).rows).toEqual(
      server.mysql ? [[null]] : [['otw-db']],
    )
  })

  it('sends one statement a query, whatever the connection’s URL asks', async () => {
    const admin = tool({}, server.mysql ? 'multipleStatements=true' : '')
    const run = await go(admin, ['SELECT 1; SELECT 2'])
    expect(run.statements[0]!.error).toMatchObject({
      code: 'query-failed',
      sqlState: server.mysql ? '42000' : '42601',
    })
  })

  it('refuses a run with the id of one that runs (409)', async () => {
    const admin = tool()
    const scriptId = id()
    const first = start(admin, { connection: 'w', scriptId, statements: [server.sleep(2)] })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const second = await go(admin, ['SELECT 1'], { scriptId })
    expect(second.status).toBe(409)
    await first.done
  })

  it('ends a run when the tool is closed: its statement stopped, its transaction rolled back', async () => {
    const admin = tool()
    const scriptId = id()
    const started = start(admin, {
      connection: 'w',
      scriptId,
      statements: [server.begin, `INSERT INTO ${server.t} VALUES (13, 13)`, server.sleep(30)],
    })
    await vi.waitFor(
      () => expect(started.lines.filter((l) => l.type === 'statement')).toHaveLength(2),
      {
        timeout: 10_000,
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    const at = performance.now()
    await admin.close()
    expect(performance.now() - at).toBeLessThan(10_000)
    await started.done
    expect(started.lines.at(-1)).toMatchObject({ why: 'closed', transaction: 'rolled-back' })
    expect(await rows()).toBe(0)
  })
})

describe('read access on MySQL', () => {
  it('runs each statement on a session of its own: a variable one sets doesn’t reach the next', async () => {
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'r', url: inject('mysqlUrl'), access: 'read' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    try {
      const ask = async (sql: string) =>
        (
          (await (await admin.fetch(call('/query', { connection: 'r', sql }))).json()) as {
            rows: unknown[][]
          }
        ).rows
      expect(await ask('SELECT @x := 5')).toEqual([['5']])
      expect(await ask('SELECT @x')).toEqual([[null]])
    } finally {
      await admin.close()
    }
  })
})

describe('a connection whose driver runs a statement at a time', () => {
  it('refuses a Go: SQLite runs the editor’s statements one request each', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'otw-db-script-')), 'notes.db')
    new DatabaseSync(file).close()
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'w', url: `sqlite:${file}`, access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    try {
      const run = await go(admin, ['SELECT 1'])
      expect(run.status).toBe(400)
      expect(run.error).toMatchObject({ code: 'one-at-a-time' })
      const listed = (await (
        await admin.fetch(
          new Request('http://example.com/db/api/connections', {
            headers: { host: 'example.com', 'x-db-admin': '1' },
          }),
        )
      ).json()) as { connections: { capabilities: { script?: boolean } }[] }
      expect(listed.connections[0]!.capabilities.script).toBe(false)
    } finally {
      await admin.close()
    }
  })
})

describe('how many Go runs a connection takes at once', () => {
  /** Each holds a connection of its own on the server, for as long as its run lasts. */
  const admins: DbAdmin[] = []
  function tool() {
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'w', url: inject('mysqlUrl'), access: 'write' }],
      authorize: (request) => ({ id: request.headers.get('authorization')!.slice(7) }),
      audit: false,
      ui: false,
    })
    admins.push(admin)
    return admin
  }

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
  })

  /**
   * A Go whose statements never finish arriving: an answer to it came before its body was read.
   * Whether any of the body was asked for is said by `pulled`.
   */
  function unread(admin: DbAdmin, who: string) {
    let pulled = false
    // Nothing is asked for before something reads it.
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true
          return new Promise(() => {})
        },
      },
      { highWaterMark: 0 },
    )
    const request = new Request('http://example.com/db/api/script?connection=w', {
      method: 'POST',
      headers: {
        host: 'example.com',
        authorization: `Bearer ${who}`,
        'x-db-admin': '1',
        'content-type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit)
    const answered = Promise.race([
      admin.fetch(request).then(async (response) => ({
        status: response.status,
        error: ((await response.json()) as { error: { code: string; message: string } }).error,
      })),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
    ])
    return { answered, pulled: () => pulled }
  }

  /** A Go that runs until it is canceled. */
  function sleeper(admin: DbAdmin, who: string) {
    const scriptId = id()
    const started = start(
      admin,
      { connection: 'w', scriptId, statements: ['SELECT SLEEP(30)'] },
      undefined,
      who,
    )
    return {
      started,
      cancel: async () => {
        const canceled = await admin.fetch(call('/cancel', { queryId: scriptId }, { who }))
        expect(await canceled.json()).toEqual({ canceled: true })
        await started.done
      },
    }
  }

  /** Waits until the server runs `count` of the sleepers' statements. */
  async function sleeping(count: number) {
    const root = await mysql.createConnection({ uri: inject('mysqlUrl') })
    try {
      await vi.waitFor(
        async () => {
          const [rows] = (await root.query(
            "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO = 'SELECT SLEEP(30)'",
          )) as unknown as [{ n: number }[]]
          expect(Number(rows[0]!.n)).toBe(count)
        },
        { timeout: 10_000 },
      )
    } finally {
      await root.end()
    }
  }

  it('refuses a viewer’s third, and a connection’s seventh, before reading its body; a place frees when a run ends', async () => {
    const admin = tool()
    // Another createDbAdmin of the same connection, as a host that builds its handler again.
    const again = tool()
    const ana = [sleeper(admin, 'ana'), sleeper(again, 'ana')]
    await sleeping(2)

    const third = unread(admin, 'ana')
    expect(await third.answered).toEqual({
      status: 409,
      error: {
        code: 'script-limit',
        message:
          'You have 2 Go runs going on connection "w", the most one viewer runs at once. Try again when one has ended.',
      },
    })
    expect(third.pulled()).toBe(false)

    const others = [
      sleeper(admin, 'bea'),
      sleeper(admin, 'bea'),
      sleeper(again, 'cy'),
      sleeper(again, 'cy'),
    ]
    await sleeping(6)
    const seventh = unread(again, 'dee')
    expect(await seventh.answered).toEqual({
      status: 409,
      error: {
        code: 'script-limit',
        message:
          'Connection "w" has 6 Go runs going, the most it takes at once. Try again when one has ended.',
      },
    })
    expect(seventh.pulled()).toBe(false)

    // One of ana's ends: her place, and one of the connection's, are free again.
    await ana[0]!.cancel()
    const after = await go(admin, ['SELECT 1'])
    expect(after.status).toBe(200)
    expect(after.end).toMatchObject({ why: 'done' })
    await Promise.all([ana[1]!, ...others].map((sleeping) => sleeping.cancel()))
    // Every place is free once the runs have ended, a refused or failed one's too.
    expect((await go(admin, ['SELECT 1'])).status).toBe(200)
    expect((await go(admin, ['SELECT * FROM nowhere'])).end).toMatchObject({ why: 'failed' })
    const runs = await Promise.all([go(admin, ['SELECT 1']), go(admin, ['SELECT 2'])])
    expect(runs.map((run) => run.status)).toEqual([200, 200])
  })
})

describe('a Go on PostgreSQL that a cancel request can’t stop', () => {
  /*
   * A proxy in front of the server that passes sessions and drops PostgreSQL's cancel requests,
   * as a proxy that takes TLS connections only does: a Go that turned statement_timeout off
   * (a pg_dump file's first line does) must still end, at Cancel, at its limits and at close().
   */
  const admins: DbAdmin[] = []
  let proxy: { url: string; dropped: () => number; close(): Promise<void> }
  let root: pg.Client
  let events: AuditEvent[] = []

  beforeAll(async () => {
    const target = new URL(inject('postgresUrl'))
    let dropped = 0
    const sockets = new Set<net.Socket>()
    const server = net.createServer((client) => {
      sockets.add(client)
      client.on('close', () => sockets.delete(client))
      client.on('error', () => {})
      client.once('data', (first) => {
        // A cancel request: 16 bytes, its code 80877102.
        if (first.length >= 8 && first.readInt32BE(0) === 16 && first.readInt32BE(4) === 80877102) {
          dropped += 1
          client.destroy()
          return
        }
        const upstream = net.connect(Number(target.port), target.hostname, () => {
          upstream.write(first)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        sockets.add(upstream)
        upstream.on('close', () => {
          sockets.delete(upstream)
          client.destroy()
        })
        upstream.on('error', () => client.destroy())
        client.on('close', () => upstream.destroy())
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = new URL(target)
    url.host = `127.0.0.1:${(server.address() as net.AddressInfo).port}`
    proxy = {
      url: url.href,
      dropped: () => dropped,
      close: () =>
        new Promise((resolve) => {
          for (const socket of sockets) socket.destroy()
          server.close(() => resolve())
        }),
    }
    root = new pg.Client({ connectionString: inject('postgresUrl') })
    await root.connect()
    await root.query('DROP SCHEMA IF EXISTS otw_stubborn CASCADE')
    await root.query('CREATE SCHEMA otw_stubborn')
    await root.query('CREATE TABLE otw_stubborn.t (id int PRIMARY KEY)')
  })

  beforeEach(() => {
    events = []
  })

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
  })

  afterAll(async () => {
    await root.query('DROP SCHEMA IF EXISTS otw_stubborn CASCADE')
    await root.end()
    await proxy.close()
  })

  function tool(limits: DbAdminOptions['limits'] = {}) {
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'w', url: proxy.url, access: 'write' }],
      authorize: (request) => ({ id: request.headers.get('authorization')!.slice(7) }),
      audit: (event) => void events.push(event),
      ui: false,
      limits: { timeoutMs: 3_000, scriptMs: 60_000, ...limits },
    })
    admins.push(admin)
    return admin
  }

  /** The sessions on the server that run `like`, but the test's own. */
  const onServer = async (like: string) =>
    Number(
      (
        await root.query(
          'SELECT count(*) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()',
          [like],
        )
      ).rows[0].count,
    )

  /** That no session runs `like` any more: one hung up on takes the server a moment to see go. */
  const goneFromServer = (like: string) =>
    vi.waitFor(async () => expect(await onServer(like)).toBe(0), { timeout: 5_000 })

  const statementsOf = (started: Started) =>
    started.lines.filter((l): l is ScriptStatementLine => l.type === 'statement')

  it('stops at Cancel all the same: the statement canceled on the server, nothing after it run', async () => {
    const admin = tool()
    const scriptId = id()
    const started = start(admin, {
      connection: 'w',
      scriptId,
      statements: ['SET statement_timeout = 0', 'SELECT pg_sleep(40)', 'SELECT 1'],
    })
    await vi.waitFor(async () => expect(await onServer('SELECT pg_sleep(40)')).toBe(1), {
      timeout: 10_000,
    })
    const at = performance.now()
    const canceled = await admin.fetch(call('/cancel', { queryId: scriptId }))
    expect(await canceled.json()).toEqual({ canceled: true })
    await started.done
    expect(performance.now() - at).toBeLessThan(8_000)
    expect(proxy.dropped()).toBeGreaterThan(0)
    const statements = statementsOf(started)
    expect(statements.map((l) => l.index)).toEqual([1, 2])
    expect(statements[1]!.error).toMatchObject({ code: 'canceled' })
    expect(started.lines.at(-1)).toMatchObject({ type: 'end', why: 'canceled', stoppedAt: 2 })
    await goneFromServer('SELECT pg_sleep(40)')
    const closing = performance.now()
    await admin.close()
    expect(performance.now() - closing).toBeLessThan(3_000)
  })

  it("stops a statement at its time limit, pg_sleep('infinity') too, and close() ends a run at once", async () => {
    const admin = tool()
    const at = performance.now()
    const timed = await go(admin, ['SET statement_timeout = 0', "SELECT pg_sleep('infinity')"])
    expect(performance.now() - at).toBeLessThan(10_000)
    expect(timed.statements[1]!.error).toMatchObject({
      message: 'The statement ran past its 3000 ms limit and was stopped.',
    })
    expect(timed.end).toMatchObject({ why: 'failed', stoppedAt: 2 })
    await goneFromServer('%pg_sleep(%infinity%')

    const closed = tool({ timeoutMs: 600_000 })
    const started = start(closed, {
      connection: 'w',
      scriptId: id(),
      statements: ['SET statement_timeout = 0', "SELECT pg_sleep('infinity')"],
    })
    await vi.waitFor(async () => expect(await onServer('%pg_sleep(%infinity%')).toBe(1), {
      timeout: 10_000,
    })
    const closing = performance.now()
    await closed.close()
    expect(performance.now() - closing).toBeLessThan(8_000)
    await started.done
    expect(started.lines.at(-1)).toMatchObject({ type: 'end', why: 'closed' })
    await goneFromServer('%pg_sleep(%infinity%')
  })

  it('ends the server’s session when the statement catches the cancel too, and says what is kept is not known', async () => {
    const admin = tool({ timeoutMs: 600_000 })
    const scriptId = id()
    // A block that takes the cancel for an error it handles, and sleeps on.
    const stubborn = `DO $$ BEGIN LOOP BEGIN PERFORM pg_sleep(40); EXIT; EXCEPTION WHEN query_canceled THEN NULL; END; END LOOP; END $$`
    const started = start(admin, {
      connection: 'w',
      scriptId,
      statements: ['BEGIN', 'INSERT INTO otw_stubborn.t VALUES (1)', stubborn, 'SELECT 1'],
    })
    await vi.waitFor(async () => expect(await onServer('DO $$ BEGIN LOOP%')).toBe(1), {
      timeout: 10_000,
    })
    const at = performance.now()
    await admin.fetch(call('/cancel', { queryId: scriptId }))
    await started.done
    expect(performance.now() - at).toBeLessThan(15_000)
    expect(statementsOf(started).map((l) => l.index)).toEqual([1, 2, 3])
    expect(statementsOf(started)[2]!.error).toBeDefined()
    expect(started.lines.at(-1)).toMatchObject({
      type: 'end',
      why: 'canceled',
      stoppedAt: 3,
      transaction: 'unknown',
    })
    await vi.waitFor(async () => expect(await onServer('DO $$ BEGIN LOOP%')).toBe(0), {
      timeout: 5_000,
    })
    expect(Number((await root.query('SELECT count(*) FROM otw_stubborn.t')).rows[0].count)).toBe(0)
    // Nothing was sent to end the transaction: the audit says what became of it, as a comment.
    expect(events.some((e) => /^(?:ROLLBACK|COMMIT)/.test(e.statement))).toBe(false)
    expect(events.at(-1)!.statement).toBe(
      '-- canceled at statement 3: the connection went, and whether the transaction begun at statement 1 was kept is not known',
    )

    // Outside a transaction, at the statement's own time limit: nothing was left open.
    const alone = await go(tool({ timeoutMs: 2_000 }), [stubborn])
    expect(alone.end).toMatchObject({ why: 'failed', transaction: 'none' })
  })
})

describe('a Go on PostgreSQL and the pool', () => {
  it('takes a connection of its own: three runs at once leave the pool’s three to everyone else', async () => {
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'w', url: inject('postgresUrl'), access: 'write' }],
      authorize: (request) => ({ id: request.headers.get('authorization')!.slice(7) }),
      audit: false,
      ui: false,
    })
    const root = new pg.Client({ connectionString: inject('postgresUrl') })
    await root.connect()
    try {
      const runs = ['ana', 'bea', 'cy'].map((who) =>
        start(
          admin,
          {
            connection: 'w',
            scriptId: id(),
            statements: Array(3).fill('SELECT pg_sleep(4)'),
          },
          undefined,
          who,
        ),
      )
      await vi.waitFor(
        async () =>
          expect(
            Number(
              (
                await root.query(
                  "SELECT count(*) FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(4)' AND state = 'active'",
                )
              ).rows[0].count,
            ),
          ).toBe(3),
        { timeout: 10_000 },
      )
      const at = performance.now()
      const asked = await admin.fetch(call('/query', { connection: 'w', sql: 'SELECT 1 AS one' }))
      expect(asked.status).toBe(200)
      expect(performance.now() - at).toBeLessThan(3_000)
      await admin.close()
      await Promise.all(runs.map((run) => run.done))
    } finally {
      await root.end()
      await admin.close()
    }
  })
})

describe('a Go on PostgreSQL and its driver closed under it', () => {
  /** The databases a viewer opens: one more than the eight a connection keeps open. */
  const KEPT = Array.from({ length: 9 }, (_, n) => `otw_go_kept_${n}`)
  let root: pg.Client

  /** The statement marked `mark`, where the server still runs it. */
  const active = async (mark: string) =>
    Number(
      (
        await root.query(
          "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()",
          [`%${mark}%`],
        )
      ).rows[0].count,
    )

  beforeAll(async () => {
    root = new pg.Client({ connectionString: inject('postgresUrl') })
    await root.connect()
    for (const name of KEPT) {
      await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await root.query(`CREATE DATABASE ${name}`)
    }
  }, 120_000)

  afterAll(async () => {
    await root.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%otw-kept-%' AND pid <> pg_backend_pid()",
    )
    for (const name of KEPT) await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    await root.end()
  }, 120_000)

  it('keeps open the database a Go runs on when a viewer opens a ninth: the run goes on, and Cancel still stops it', async () => {
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'w', url: inject('postgresUrl'), access: 'write' }],
      authorize: (request) => ({ id: request.headers.get('authorization')!.slice(7) }),
      audit: false,
      ui: false,
      limits: { timeoutMs: 120_000 },
    })
    try {
      const scriptId = id()
      const started = start(admin, {
        connection: 'w',
        database: KEPT[0],
        scriptId,
        statements: [
          'SET statement_timeout = 0',
          'BEGIN',
          'CREATE TABLE kept (id int)',
          "SELECT pg_sleep(60), 'otw-kept-run'",
          'SELECT 1',
        ],
      })
      await vi.waitFor(async () => expect(await active('otw-kept-run')).toBe(1), {
        timeout: 15_000,
      })
      // Another viewer opens eight more of the server's databases: one too many to keep open.
      for (const database of KEPT.slice(1)) {
        const listed = await admin.fetch(
          new Request(`http://example.com/db/api/tables?connection=w&database=${database}`, {
            headers: { host: 'example.com', authorization: 'Bearer bea', 'x-db-admin': '1' },
          }),
        )
        expect(listed.status, database).toBe(200)
        await listed.text()
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      expect(started.lines.some((l) => l.type === 'end')).toBe(false)
      expect(await active('otw-kept-run')).toBe(1)
      const canceled = await admin.fetch(call('/cancel', { queryId: scriptId }))
      expect(await canceled.json()).toEqual({ canceled: true })
      await started.done
      expect(started.lines.at(-1)).toMatchObject({
        type: 'end',
        why: 'canceled',
        stoppedAt: 4,
        transaction: 'rolled-back',
      })
      expect(await active('otw-kept-run')).toBe(0)
      const kept = new pg.Client({ connectionString: urlAt(KEPT[0]!) })
      await kept.connect()
      try {
        expect((await kept.query("SELECT to_regclass('public.kept') AS kept")).rows).toEqual([
          { kept: null },
        ])
      } finally {
        await kept.end()
      }
    } finally {
      await admin.close()
    }
  })

  it('stops a statement that runs when the driver is closed, on the server too, before close() answers', async () => {
    const db = openDriver({ name: 'w', url: inject('postgresUrl'), access: 'write' })
    const session = await db.script!({ maxRows: 10, timeoutMs: 120_000 })
    await session.query('SET statement_timeout = 0', { maxRows: 10, timeoutMs: 120_000 })
    const running = session.query("SELECT pg_sleep(60), 'otw-kept-close'", {
      maxRows: 10,
      timeoutMs: 120_000,
    })
    const answer = running.then(
      () => null,
      (error: unknown) => error,
    )
    await vi.waitFor(async () => expect(await active('otw-kept-close')).toBe(1), {
      timeout: 15_000,
    })
    const at = performance.now()
    await db.close()
    expect(performance.now() - at).toBeLessThan(15_000)
    expect(await active('otw-kept-close')).toBe(0)
    expect(await answer).toMatchObject({ code: 'canceled' })
  })
})

/** The test server's URL at another of its databases. */
function urlAt(database: string): string {
  const url = new URL(inject('postgresUrl'))
  url.pathname = `/${database}`
  return url.href
}

describe('a Go a statement at a time, through query', () => {
  it('logs each statement with the Go’s id, as one on a session of its own does, and refuses an id that isn’t one', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'otw-db-script-')), 'notes.db')
    new DatabaseSync(file).close()
    const events: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'r', url: inject('mysqlUrl'), access: 'read' },
        { name: 'lite', url: `sqlite:${file}`, access: 'write' },
      ],
      authorize: () => ({ id: 'ana' }),
      audit: (event) => void events.push(event),
      ui: false,
    })
    try {
      const ask = (body: Record<string, unknown>) => admin.fetch(call('/query', body))
      for (const connection of ['r', 'lite']) {
        expect((await ask({ connection, sql: 'SELECT 1', run: 'go-7' })).status).toBe(200)
        expect((await ask({ connection, sql: 'SELECT * FROM nowhere', run: 'go-7' })).status).toBe(
          400,
        )
      }
      expect((await ask({ connection: 'r', sql: 'SELECT 2' })).status).toBe(200)
      expect(events.map((e) => [e.connection, e.statement, e.run])).toEqual([
        ['r', 'SELECT 1', 'go-7'],
        ['r', 'SELECT * FROM nowhere', 'go-7'],
        ['lite', 'SELECT 1', 'go-7'],
        ['lite', 'SELECT * FROM nowhere', 'go-7'],
        ['r', 'SELECT 2', undefined],
      ])
      expect(events.at(-1)).not.toHaveProperty('run')
      for (const run of ['go 7', 7, '', 'x'.repeat(65)]) {
        const refused = await ask({ connection: 'r', sql: 'SELECT 3', run })
        expect(refused.status).toBe(400)
        expect(await refused.json()).toMatchObject({ error: { code: 'bad-request' } })
      }
      expect(events).toHaveLength(5)
    } finally {
      await admin.close()
    }
  })
})
