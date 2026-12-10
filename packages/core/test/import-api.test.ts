import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import {
  ConnectionError,
  createDbAdmin,
  openDriver,
  type AuditEvent,
  type DbAdmin,
  type DbAdminOptions,
  type Driver,
  type ImportEnded,
  type Importer,
  type ImportLine,
  type ImportOptions,
  type ImportResult,
  type ImportSession,
  type ImportStarted,
  type ImportStatus,
} from '../src/index.ts'
import { setImportClock, type ImportClock } from '../src/import/api.ts'
import { encodeFrames } from '../src/import/frames.ts'

/** This file's own database on each server, an empty one, and one its limited login can't see. */
const DATABASE = 'otw_db_import_api'
const EMPTY = 'otw_db_import_api_empty'
const HIDDEN = 'otw_db_import_api_hidden'
/** A login that may read, add rows and create in this file's database, and nothing else. */
const LOGIN = { user: 'otw_db_import_api', password: 'import-api-pw' }
const FILE = { name: 'shop.sql', size: 1_024, statements: 9 }
/** Where the process keeps its imports, for every createDbAdmin in it. */
const REGISTRY = Symbol.for('otw-db.imports')
/** An id no import has. */
const NOBODYS = 'f'.repeat(32)
/** Minutes of reading rows, which KILL QUERY ends with error 1317 on both servers. */
const SCAN = `SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b,
  information_schema.COLUMNS c`

type Key = 'mysqlUrl' | 'mariadbUrl'

/** The server's URL at this file's database, with `login` in the place of root. */
function urlOf(key: Key, login?: typeof LOGIN, query = ''): string {
  const url = new URL(inject(key))
  url.pathname = `/${DATABASE}`
  url.search = query
  if (login) Object.assign(url, { username: login.user, password: login.password })
  return url.href
}

interface Call {
  who?: string | null
  body?: unknown
  bytes?: Uint8Array | ReadableStream<Uint8Array>
  header?: boolean
  signal?: AbortSignal
  method?: 'POST'
}

function call(path: string, options: Call = {}) {
  const { who = 'ana', body, bytes, header = true, signal, method } = options
  const headers: Record<string, string> = { host: 'example.com' }
  if (who) headers.authorization = `Bearer ${who}`
  if (header) headers['x-db-admin'] = '1'
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (bytes) headers['content-type'] = 'application/octet-stream'
  return new Request(`http://example.com/db/api${path}`, {
    method: method ?? (body === undefined && !bytes ? 'GET' : 'POST'),
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(bytes ? { body: bytes as BodyInit } : {}),
    // Node asks for it with a body that is a stream.
    ...(bytes instanceof ReadableStream ? { duplex: 'half' } : {}),
    ...(signal ? { signal } : {}),
  } as RequestInit)
}

/** A body of `bytes` that says how much of it was asked for, and has no declared length. */
function counted(bytes: Uint8Array) {
  const pulled = { bytes: 0 }
  let sent = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent) return controller.close()
        sent = true
        pulled.bytes += bytes.byteLength
        controller.enqueue(bytes)
      },
    },
    // Nothing read ahead: what is pulled is what the reader asked for.
    { highWaterMark: 0 },
  )
  return { body, pulled }
}

/** A body of `bytes` that arrives only once `release()` is called; `asked` says it was waited for. */
function held(bytes: Uint8Array) {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const state = { asked: false }
  let sent = false
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        state.asked = true
        await released
        if (sent) return controller.close()
        sent = true
        controller.enqueue(bytes)
      },
    },
    { highWaterMark: 0 },
  )
  return { body, state, release }
}

/** Timers a test moves by hand. */
function handClock() {
  let now = 0
  let timers: { at: number; run: () => void }[] = []
  const clock: ImportClock = {
    now: () => now,
    after(ms, run) {
      const timer = { at: now + ms, run }
      timers.push(timer)
      return () => {
        timers = timers.filter((t) => t !== timer)
      }
    },
  }
  /** Passes `ms`, running each timer that comes due at its own time, in order. */
  const pass = (ms: number) => {
    const until = now + ms
    for (;;) {
      const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      timers = timers.filter((t) => t !== due)
      now = due.at
      due.run()
    }
    now = until
  }
  /** How many timers are still waiting. */
  const waiting = () => timers.length
  return { clock, pass, waiting }
}

/** The answer's lines one at a time, as they arrive; null at its end. */
function reading(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let kept = ''
  return async function next(): Promise<ImportLine | null> {
    for (;;) {
      const end = kept.indexOf('\n')
      if (end !== -1) {
        const line = kept.slice(0, end)
        kept = kept.slice(end + 1)
        return JSON.parse(line) as ImportLine
      }
      const { done, value } = await reader.read()
      if (done) return null
      kept += value
    }
  }
}

async function linesOf(response: Response): Promise<ImportLine[]> {
  return (await response.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as ImportLine)
}

interface Refusal {
  status: number
  error: { code: string; message: string }
}

async function refusal(response: Response): Promise<Refusal> {
  const { error } = (await response.json()) as { error: Refusal['error'] }
  return { status: response.status, error }
}

interface BatchOptions extends Call {
  start: number
  skip?: number
  nbe?: 0 | 1
  aq?: 0 | 1
  connection?: string
  count?: number
}

/** import-run's request for `statements`, numbered from `start`. */
function batch(id: string, statements: string[], options: BatchOptions): Request {
  const { start, skip, nbe = 0, aq = 0, connection = 'main', count, ...rest } = options
  const query = new URLSearchParams({
    connection,
    import: id,
    start: String(start),
    count: String(count ?? statements.length),
    nbe: String(nbe),
    aq: String(aq),
    ...(skip === undefined ? {} : { skip: String(skip) }),
  })
  const bytes = rest.bytes ?? (statements.length ? encodeFrames(statements) : undefined)
  return call(`/import-run?${query}`, { ...rest, method: 'POST', ...(bytes ? { bytes } : {}) })
}

/** A driver of another kind: it has nothing to open an import with. */
const NO_IMPORTS = { kind: 'postgres', close: async () => {} } as unknown as Driver

const admins: DbAdmin[] = []

/** Closes every tool a test made, which ends the imports each opened, on real timers or a test's. */
async function closeTools(): Promise<void> {
  vi.unstubAllGlobals()
  await Promise.all(admins.splice(0).map((admin) => admin.close()))
  setImportClock()
  // How each viewer's last import ended is remembered for an hour: not from one test to the next.
  delete (globalThis as { [REGISTRY]?: unknown })[REGISTRY]
}

afterEach(closeTools)

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('the import API, on %s', (product, key) => {
  let root: mysql.Connection
  const others: mysql.Connection[] = []

  /** A tool over this server, closed after the test; `audit` is everything it logged. */
  function tool(options: Partial<DbAdminOptions> = {}) {
    const audit: AuditEvent[] = []
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [
        { name: 'main', url: urlOf(key), access: 'write' },
        { name: 'viewer', url: urlOf(key), access: 'read' },
        { name: 'limited', url: urlOf(key, LOGIN), access: 'write' },
        { name: 'pinned', url: urlOf(key), access: 'write', databases: 'one' },
        { name: 'other', url: 'postgres://nowhere.example/', access: 'write' },
      ],
      authorize: (request) => {
        const who = request.headers.get('authorization')?.replace('Bearer ', '')
        return who ? { id: who } : null
      },
      driver: (connection) => (connection.name === 'other' ? NO_IMPORTS : openDriver(connection)),
      audit: (event) => void audit.push(event),
      ui: false,
      ...options,
    })
    admins.push(admin)
    return { admin, audit }
  }

  /**
   * A tool's `driver` that counts the connections its imports open on the server, the ones a
   * refusal closes again included, and what the tool asks the server on its own connections.
   */
  function countingOpens() {
    const opens = { count: 0, asked: 0 }
    const driver = (connection: Parameters<typeof openDriver>[0]): Driver => {
      const real = openDriver(connection)
      const open = real.importer!.bind(real)
      real.importer = (options) => {
        opens.count += 1
        return open(options)
      }
      const query = real.query.bind(real)
      real.query = (...asked) => {
        opens.asked += 1
        return query(...asked)
      }
      const info = real.info.bind(real)
      real.info = () => {
        opens.asked += 1
        return info()
      }
      return real
    }
    return { opens, driver }
  }

  /**
   * A tool's `driver` that hands each import's connection to `change` as it opens, to put a
   * step of the test's own in its way.
   */
  function importing(change: (importer: Importer) => void) {
    return (connection: Parameters<typeof openDriver>[0]): Driver => {
      const real = openDriver(connection)
      const open = real.importer!.bind(real)
      real.importer = async (options) => {
        const importer = await open(options)
        change(importer)
        return importer
      }
      return real
    }
  }

  /** A tool whose imports close their connection only once `close()` is called. */
  function slowToClose() {
    let close!: () => void
    const waited = new Promise<void>((resolve) => (close = resolve))
    const driver = importing((importer) => {
      const end = importer.end.bind(importer)
      importer.end = async () => {
        await waited
        return end()
      }
    })
    return { ...tool({ driver }), close }
  }

  interface Starting {
    who?: string
    connection?: string
    database?: string
    previousThread?: unknown
    signal?: AbortSignal
  }

  /** import-start's request. */
  function starting(more: Starting = {}) {
    const { who = 'ana', connection = 'main', database = DATABASE, previousThread, signal } = more
    return call('/import-start', {
      who,
      ...(signal ? { signal } : {}),
      body: {
        connection,
        database,
        confirm: database,
        file: FILE,
        ...(previousThread === undefined ? {} : { previousThread }),
      },
    })
  }

  /** What the server says a connection is doing: `Query`, `Sleep`… */
  const doing = (thread: number) =>
    value('SELECT COMMAND FROM information_schema.PROCESSLIST WHERE ID = ?', [thread])

  async function begin(admin: DbAdmin, more: Parameters<typeof starting>[0] = {}) {
    const response = await admin.fetch(starting(more))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as ImportStarted
  }

  /** Runs one batch to its end, and answers with its lines. */
  async function ran(admin: DbAdmin, id: string, statements: string[], options: BatchOptions) {
    const response = await admin.fetch(batch(id, statements, options))
    expect(response.status, await response.clone().text()).toBe(200)
    return linesOf(response)
  }

  async function statusOf(admin: DbAdmin, id: string, more: Call = {}): Promise<ImportStatus> {
    const response = await admin.fetch(call(`/import-status?connection=main&import=${id}`, more))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as ImportStatus
  }

  /** What import-options says, which counts as no sign of life for an import. */
  async function optionsOf(admin: DbAdmin, connection = 'main', who = 'ana') {
    const response = await admin.fetch(call(`/import-options?connection=${connection}`, { who }))
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as ImportOptions
  }

  /** import-end as a window sends it that never had the import's id: for the viewer's open one. */
  function endingOpen(more: Call & { connection?: string; current?: unknown } = {}) {
    const { connection = 'main', current = true, ...rest } = more
    return call('/import-end', { ...rest, body: { connection, current } })
  }

  async function finish(admin: DbAdmin, id: string): Promise<ImportEnded> {
    const response = await admin.fetch(
      call('/import-end', { body: { connection: 'main', import: id } }),
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as ImportEnded
  }

  /** One value, read on the root connection. */
  async function value(sql: string, values: unknown[] = []): Promise<unknown> {
    const [rows] = await root.query({ sql, values, rowsAsArray: true })
    return (rows as unknown[][])[0]?.[0]
  }

  const kept = async () => {
    const [rows] = await root.query({ sql: 'SELECT n FROM kept ORDER BY n', rowsAsArray: true })
    return (rows as number[][]).map(([n]) => n)
  }

  /** The server has no connection with this id any more. */
  async function gone(thread: number): Promise<void> {
    await vi.waitFor(
      async () =>
        expect(
          Number(
            await value('SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID = ?', [
              thread,
            ]),
          ),
        ).toBe(0),
      { timeout: 5_000, interval: 50 },
    )
  }

  /**
   * This many connections, the test's own aside, have this file's database selected: an
   * import's has, from when it opens until it has closed.
   */
  async function selected(count: number): Promise<void> {
    await vi.waitFor(
      async () =>
        expect(
          Number(
            await value(
              'SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID()',
              [DATABASE],
            ),
          ),
        ).toBe(count),
      { timeout: 5_000, interval: 50 },
    )
  }

  /** No import's connection is left on the server. */
  const nobodyLeft = () => selected(0)

  /** Someone else's connection to the same database, closed after the test. */
  async function someoneElse(): Promise<mysql.Connection> {
    const other = await mysql.createConnection({
      uri: inject(key).replace(/^mariadb:/, 'mysql:'),
      database: DATABASE,
    })
    others.push(other)
    return other
  }

  /**
   * Leaves the import's transaction, which has changed row 1 of `locks`, one statement from a
   * deadlock: its next change to row 2 is the one the server undoes it for.
   */
  async function aboutToDeadlock() {
    const other = await someoneElse()
    await other.query('START TRANSACTION')
    // The other has changed more rows, so the server undoes the import's transaction.
    await other.query('UPDATE locks SET v = 2 WHERE id >= 2')
    const waiting = other.query('UPDATE locks SET v = 2 WHERE id = 1')
    await sleep(300)
    return async () => {
      await waiting
      await other.query('ROLLBACK')
    }
  }

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })
    for (const database of [DATABASE, EMPTY, HIDDEN]) {
      await root.query(`DROP DATABASE IF EXISTS \`${database}\``)
      await root.query(`CREATE DATABASE \`${database}\``)
    }
    await root.query(`DROP USER IF EXISTS '${LOGIN.user}'@'%'`)
    await root.query(`CREATE USER '${LOGIN.user}'@'%' IDENTIFIED BY '${LOGIN.password}'`)
    await root.query(
      `GRANT SELECT, INSERT, CREATE ON \`${DATABASE.replaceAll('_', '\\_')}\`.* TO '${LOGIN.user}'@'%'`,
    )
    await root.query(`GRANT SELECT ON \`${EMPTY}\`.* TO '${LOGIN.user}'@'%'`)
    await root.query(`USE ${DATABASE}`)
    await root.query('CREATE TABLE kept (n INTEGER PRIMARY KEY) ENGINE=InnoDB')
    await root.query('CREATE TABLE locks (id INTEGER PRIMARY KEY, v INTEGER) ENGINE=InnoDB')
    await root.query('INSERT INTO locks VALUES (1,0),(2,0),(3,0),(4,0),(5,0),(6,0),(7,0),(8,0)')
  })

  afterEach(async () => {
    for (const other of others.splice(0)) other.destroy()
    // First, so that no import is left holding the rows about to be cleared.
    await closeTools()
    await root.query('DELETE FROM kept')
    await root.query('UPDATE locks SET v = 0')
  })

  afterAll(async () => {
    for (const database of [DATABASE, EMPTY, HIDDEN]) {
      await root.query(`DROP DATABASE IF EXISTS \`${database}\``)
    }
    await root.query(`DROP USER IF EXISTS '${LOGIN.user}'@'%'`)
    await root.end()
  })

  describe('who may use it', () => {
    /** One request to each of the five endpoints, and import-end both ways it names an import. */
    const each = (more: Call & { connection?: string } = {}) => {
      const { connection = 'main', ...rest } = more
      return [
        call(`/import-options?connection=${connection}`, rest),
        call(`/import-status?connection=${connection}&import=${NOBODYS}`, rest),
        call('/import-start', {
          ...rest,
          body: { connection, database: DATABASE, confirm: DATABASE, file: FILE },
        }),
        batch(NOBODYS, ['DO 0'], { start: 1, connection, ...rest }),
        call('/import-end', { ...rest, body: { connection, import: NOBODYS } }),
        call('/import-end', { ...rest, body: { connection, current: true } }),
      ]
    }

    it('says a MySQL connection takes SQL files, whoever looks', async () => {
      const { admin } = tool()
      const { connections } = (await (await admin.fetch(call('/connections'))).json()) as {
        connections: { name: string; capabilities: { import: boolean } }[]
      }
      expect(connections.map((c) => [c.name, c.capabilities.import])).toEqual([
        ['main', true],
        ['viewer', true],
        ['limited', true],
        ['pinned', true],
        ['other', false],
      ])
    })

    it('refuses a viewer with read access, at every endpoint', async () => {
      const { admin } = tool()
      for (const request of each({ connection: 'viewer' })) {
        expect(await refusal(await admin.fetch(request)), request.url).toEqual({
          status: 403,
          error: {
            code: 'read-only',
            message: 'Importing needs write access, and connection "viewer" is read-only.',
          },
        })
      }
      // A viewer the host gives less than the connection has, too.
      const { admin: narrowed } = tool({
        authorize: () => ({ id: 'ana', access: () => 'read' }),
      })
      for (const request of each()) {
        expect((await refusal(await narrowed.fetch(request))).error.code).toBe('read-only')
      }
      await nobodyLeft()
    })

    it('refuses a request nobody signed, and one without x-db-admin', async () => {
      const { admin } = tool()
      for (const request of each({ who: null })) {
        expect((await refusal(await admin.fetch(request))).status, request.url).toBe(401)
      }
      for (const request of each({ header: false })) {
        expect(await refusal(await admin.fetch(request)), request.url).toMatchObject({
          status: 403,
          error: { code: 'missing-header' },
        })
      }
      await nobodyLeft()
    })

    it('refuses a connection no SQL file can be imported into', async () => {
      const { admin } = tool()
      for (const request of each({ connection: 'other' })) {
        expect(await refusal(await admin.fetch(request)), request.url).toEqual({
          status: 400,
          error: {
            code: 'no-imports',
            message:
              'Connection "other" can\'t take an SQL file here: imports are for MySQL and MariaDB.',
          },
        })
      }
    })
  })

  describe('before an import', () => {
    it('says which server it is, its databases with the empty ones, and the limits', async () => {
      const { admin } = tool()
      const options = await optionsOf(admin)
      expect(options.product).toBe(product)
      expect(options.version).toMatch(/^\d+\.\d+\.\d+$/)
      expect(options.database).toBe(DATABASE)
      const names = options.databases.map((database) => database.name)
      expect(names).toEqual(expect.arrayContaining([DATABASE, EMPTY, HIDDEN]))
      for (const own of ['mysql', 'information_schema', 'performance_schema', 'sys']) {
        expect(names).not.toContain(own)
      }
      expect(options.limits).toEqual({
        batchBytes: 4_194_304,
        batchStatements: 1_000,
        statementBytes: 4_194_300,
        heartbeatMs: 10_000,
        bodyMs: 120_000,
        statementTimeoutMs: 1_800_000,
        idleMs: 300_000,
        pauseMs: 120_000,
      })
      expect(options.current).toBeNull()
    })

    it('says what the login may do in each database, and nothing else of its grants', async () => {
      const { admin } = tool()
      const all = await optionsOf(admin)
      const may = all.databases.find((database) => database.name === DATABASE)!.privileges!
      // Root has them all, however the server spells that.
      for (const needed of ['CREATE', 'ALTER', 'INDEX', 'DROP', 'LOCK TABLES', 'TRIGGER']) {
        expect(may.includes(needed) || may.includes('ALL PRIVILEGES'), needed).toBe(true)
      }
      const limited = await optionsOf(admin, 'limited')
      expect(limited.databases).toEqual([
        { name: DATABASE, privileges: ['CREATE', 'INSERT', 'SELECT'] },
        { name: EMPTY, privileges: ['SELECT'] },
      ])
      // MariaDB writes the password's hash into the grants it shows.
      expect(JSON.stringify([all, limited])).not.toMatch(/IDENTIFIED|\*[0-9A-F]{40}|@/)
    })

    it('offers only its own database on a connection pinned to it', async () => {
      const { admin } = tool()
      const options = await optionsOf(admin, 'pinned')
      expect(options.databases.map((database) => database.name)).toEqual([DATABASE])
      const elsewhere = await admin.fetch(starting({ connection: 'pinned', database: EMPTY }))
      expect(await refusal(elsewhere)).toEqual({
        status: 404,
        error: {
          code: 'unknown-database',
          message: `There’s no database "${EMPTY}" to import into on connection "pinned".`,
        },
      })
      const started = await begin(admin, { connection: 'pinned' })
      expect(started.import).toMatch(/^[0-9a-f]{32}$/)
    })
  })

  describe('opened', () => {
    it('answers its id, its connection’s id on the server, and how its session reads strings', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin, { database: EMPTY })
      expect(started.import).toMatch(/^[0-9a-f]{32}$/)
      expect(started.sqlMode).toBe(await value('SELECT @@GLOBAL.sql_mode'))
      expect(started).toMatchObject({ noBackslashEscapes: false, ansiQuotes: false })
      expect(started.limits.idleMs).toBe(300_000)
      // Its connection is on the server, with the chosen database selected.
      expect(
        await value('SELECT DB FROM information_schema.PROCESSLIST WHERE ID = ?', [started.thread]),
      ).toBe(EMPTY)
      expect(audit).toEqual([
        {
          at: expect.any(String),
          viewer: 'ana',
          connection: 'main',
          database: EMPTY,
          action: 'import',
          statement: 'import of "shop.sql" (1024 bytes, 9 statements)',
          durationMs: 0,
          import: { step: 'start', thread: started.thread, file: FILE },
        },
      ])
      await finish(admin, started.import)
      await gone(started.thread)
    })

    it('takes its settings from the host', async () => {
      const { admin } = tool({ imports: { idleMs: 60_000, pauseMs: 30_000 } })
      const started = await begin(admin)
      expect(started.limits).toMatchObject({
        idleMs: 60_000,
        pauseMs: 30_000,
        statementTimeoutMs: 1_800_000,
      })
      for (const imports of [
        { idleMs: 0 },
        { pauseMs: 1.5 },
        { perDriver: -1 },
        { idleMs: 2 ** 31 },
      ]) {
        expect(() => tool({ imports }), JSON.stringify(imports)).toThrow(/^imports\.\w+ is a whole/)
      }
    })

    it('needs the database’s name as the server says it, and leaves nothing open without it', async () => {
      const { admin } = tool()
      const body = { connection: 'main', database: DATABASE, file: FILE }
      for (const confirm of [undefined, '', EMPTY, DATABASE.toUpperCase(), `${DATABASE} `]) {
        const refused = await admin.fetch(call('/import-start', { body: { ...body, confirm } }))
        expect(await refusal(refused), String(confirm)).toEqual({
          status: 400,
          error: {
            code: 'unconfirmed',
            message: `To import, send the database’s name, "${DATABASE}", as "confirm".`,
          },
        })
      }
      await nobodyLeft()
      // And its place was given back each time: the next one opens.
      await begin(admin)
    })

    it('goes only into a database the server lists, and none of the server’s own', async () => {
      const { admin } = tool()
      for (const database of ['mysql', 'MYSQL', 'information_schema', 'no_such_database']) {
        const refused = await admin.fetch(starting({ database }))
        expect(await refusal(refused), database).toMatchObject({
          status: 404,
          error: { code: 'unknown-database' },
        })
      }
      // A database the login was never shown is not there for it.
      const hidden = await admin.fetch(starting({ connection: 'limited', database: HIDDEN }))
      expect((await refusal(hidden)).error.code).toBe('unknown-database')
      await nobodyLeft()
      await begin(admin)
    })

    it('waits for the statement an import the tool no longer knows left running on the server', async () => {
      const { opens, driver } = countingOpens()
      const { admin } = tool({ driver })
      // What a restart of the tool leaves behind: a statement that runs on with nobody to hear it.
      const left = await someoneElse()
      void left.query(SCAN).catch(() => {})
      await vi.waitFor(async () => expect(await doing(left.threadId)).toBe('Query'))
      const refused = await admin.fetch(starting({ previousThread: left.threadId }))
      expect(await refusal(refused)).toEqual({
        status: 409,
        error: {
          code: 'import-thread',
          message: `The server is still running a statement of your last import, on its connection ${left.threadId}. A new import can start when that has ended.`,
        },
      })
      // Nothing was opened beside it.
      expect(opens.count).toBe(0)
      // Its client going, as in a restart, is not its end on the server. Its being killed is.
      left.destroy()
      await root.query(`KILL ${left.threadId}`).catch(() => {})
      await gone(left.threadId)
      // The place the refusal took was given back, and the thread has ended: this one opens.
      await begin(admin, { previousThread: left.threadId })
      expect(opens.count).toBe(1)
    })

    it('is not held up by a connection that only sleeps, that another login has, or that has gone', async () => {
      const { admin } = tool()
      const idle = await someoneElse()
      expect(await doing(idle.threadId)).toBe('Sleep')
      const anothers = await mysql.createConnection({
        uri: urlOf(key, LOGIN).replace(/^mariadb:/, 'mysql:'),
      })
      others.push(anothers)
      const sleeping = anothers.query('SELECT SLEEP(30)').catch(() => {})
      await vi.waitFor(async () => expect(await doing(anothers.threadId)).toBe('Query'))
      const closed = await someoneElse()
      await closed.end()
      await gone(closed.threadId)
      try {
        for (const previousThread of [idle.threadId, anothers.threadId, closed.threadId]) {
          const started = await begin(admin, { previousThread })
          await finish(admin, started.import)
        }
        // Nor by the connection the tool asks on, which is running a statement as it asks: after
        // a restart of the database server it may be the one that has the number. The server
        // numbers its connections in turn, so the next one's can be told, other tests allowing.
        // On this file's own login: another file's connection that takes the number runs as root,
        // which a statement of the login's own last import never does.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const last = await someoneElse()
          const started = await begin(admin, {
            connection: 'limited',
            previousThread: last.threadId + 1,
          })
          const ended = await admin.fetch(
            call('/import-end', { body: { connection: 'limited', import: started.import } }),
          )
          expect(ended.status, await ended.clone().text()).toBe(200)
        }
        // On its own login's connection, that statement is in the way.
        const held = await admin.fetch(
          starting({ connection: 'limited', previousThread: anothers.threadId }),
        )
        expect((await refusal(held)).error.code).toBe('import-thread')
      } finally {
        await root.query(`KILL ${anothers.threadId}`)
        await sleeping
      }
    })

    it('refuses an earlier connection’s id that is no such id, before anything is opened', async () => {
      const { opens, driver } = countingOpens()
      const { admin } = tool({ driver })
      for (const previousThread of [0, -1, 1.5, '12', null, 2 ** 53, [7]]) {
        const refused = await admin.fetch(starting({ previousThread }))
        expect(await refusal(refused), JSON.stringify(previousThread)).toEqual({
          status: 400,
          error: {
            code: 'bad-request',
            message:
              '"previousThread" is the "thread" an earlier import-start answered with, a whole number.',
          },
        })
      }
      expect(opens.count).toBe(0)
      await begin(admin)
    })

    it('refuses a request that doesn’t say which file, before anything is opened', async () => {
      const { admin } = tool()
      const body = { connection: 'main', database: DATABASE, confirm: DATABASE }
      for (const file of [
        undefined,
        null,
        'shop.sql',
        { ...FILE, name: '' },
        { ...FILE, name: 'x'.repeat(256) },
        { ...FILE, size: -1 },
        { ...FILE, size: 1.5 },
        { ...FILE, statements: 0 },
        { ...FILE, statements: '9' },
      ]) {
        const refused = await admin.fetch(call('/import-start', { body: { ...body, file } }))
        expect((await refusal(refused)).status, JSON.stringify(file)).toBe(400)
      }
      for (const database of [undefined, '', 7, 'x'.repeat(65)]) {
        const refused = await admin.fetch(
          call('/import-start', { body: { ...body, database, file: FILE } }),
        )
        expect((await refusal(refused)).status, String(database)).toBe(400)
      }
      await nobodyLeft()
      await begin(admin)
    })
  })

  describe('opened for a request that has gone', () => {
    const UNHEARD = {
      status: 409,
      error: {
        code: 'import-ended',
        message:
          'The request for the import had gone before the import was open, and nothing could have named it: it was ended.',
      },
    }

    it('is ended at once: no connection is left on the server, and its place is free', async () => {
      const leaving = new AbortController()
      const threads: number[] = []
      const { admin, audit } = tool({
        imports: { perDriver: 1 },
        // The browser gives up on its request while the import's connection opens.
        driver: importing((importer) => {
          threads.push(importer.target.thread)
          leaving.abort()
        }),
      })
      const answer = await admin.fetch(starting({ signal: leaving.signal }))
      expect(await refusal(answer)).toEqual(UNHEARD)
      expect(threads).toHaveLength(1)
      // Ended before it answered: nothing is left to wait out.
      const { open } = (globalThis as unknown as { [REGISTRY]: { open: Map<string, unknown> } })[
        REGISTRY
      ]
      expect(open.size).toBe(0)
      await gone(threads[0]!)
      await nobodyLeft()
      expect((await optionsOf(admin)).current).toEqual({
        state: 'ended',
        done: 0,
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
        database: DATABASE,
      })
      expect(audit.map((event) => event.import)).toMatchObject([
        { step: 'start', thread: threads[0] },
        { step: 'end', thread: threads[0], why: 'unheard', done: 0, rolledBack: false },
      ])
      // The viewer's place and the connection's one are free: the same viewer opens the next.
      const next = await begin(admin)
      expect(await statusOf(admin, next.import)).toMatchObject({ state: 'idle', done: 0 })
    })

    it('is ended when the request goes while its start is written to the audit log', async () => {
      const leaving = new AbortController()
      const ends: unknown[] = []
      const { admin } = tool({
        audit: (event) => {
          if (event.import?.step === 'start') leaving.abort()
          if (event.import?.step === 'end') ends.push(event.import.why)
        },
      })
      expect(await refusal(await admin.fetch(starting({ signal: leaving.signal })))).toEqual(
        UNHEARD,
      )
      await nobodyLeft()
      expect(ends).toEqual(['unheard'])
      await begin(admin)
    })

    it('answers a request that is still there, whatever went before it', async () => {
      const { admin } = tool()
      const left = new AbortController()
      left.abort()
      expect((await admin.fetch(starting({ signal: left.signal }))).status).not.toBe(200)
      await nobodyLeft()
      const started = await begin(admin, { signal: new AbortController().signal })
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle' })
    })
  })

  describe('a batch', () => {
    it('runs its statements in order on the import’s one connection, and answers a line for each', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const response = await admin.fetch(
        batch(
          started.import,
          ['SET @n = 40', 'INSERT INTO kept VALUES (@n + 1), (@n + 2)', 'SELECT n FROM kept'],
          { start: 1 },
        ),
      )
      expect(response.status).toBe(200)
      // Nothing may keep an answer that can carry the file's data in its errors.
      expect(Object.fromEntries(response.headers)).toMatchObject({
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      })
      expect(await linesOf(response)).toEqual([
        { type: 'accepted', start: 1, count: 3 },
        { type: 'statement', n: 1, affected: 0, warnings: 0, rows: 0, ms: expect.any(Number) },
        { type: 'statement', n: 2, affected: 2, warnings: 0, rows: 0, ms: expect.any(Number) },
        { type: 'statement', n: 3, affected: 0, warnings: 0, rows: 2, ms: expect.any(Number) },
        { type: 'done', done: 3, inTransaction: false },
      ])
      expect(await kept()).toEqual([41, 42])
      // The next batch is on the same session: its variable is still there.
      expect(
        await ran(admin, started.import, ['INSERT INTO kept VALUES (@n + 3)'], { start: 4 }),
      ).toContainEqual({ type: 'done', done: 4, inTransaction: false })
      expect(await kept()).toEqual([41, 42, 43])
      expect(await statusOf(admin, started.import)).toEqual({
        state: 'idle',
        done: 4,
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
        database: DATABASE,
      })
      expect(await finish(admin, started.import)).toEqual({ done: 4, rolledBack: false })
      await gone(started.thread)
    })

    it('is refused before its body is read when another has the import, or it starts elsewhere', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      // The first has the import from before its body arrives.
      const first = held(encodeFrames(['INSERT INTO kept VALUES (1)']))
      const running = admin.fetch(
        batch(started.import, [], { start: 1, count: 1, bytes: first.body }),
      )
      await vi.waitFor(() => expect(first.state.asked).toBe(true))
      const second = counted(encodeFrames(['INSERT INTO kept VALUES (1)']))
      const refused = await admin.fetch(
        batch(started.import, [], { start: 1, count: 1, bytes: second.body }),
      )
      expect(await refusal(refused)).toEqual({
        status: 409,
        error: {
          code: 'import-busy',
          message: 'The import is running a batch. Ask import-status where it is.',
        },
      })
      expect(second.pulled.bytes).toBe(0)
      first.release()
      expect((await linesOf(await running)).at(-1)).toMatchObject({ type: 'done', done: 1 })

      for (const start of [1, 3, 99]) {
        const elsewhere = counted(encodeFrames(['INSERT INTO kept VALUES (2)']))
        const out = await admin.fetch(
          batch(started.import, [], { start, count: 1, bytes: elsewhere.body }),
        )
        expect(await refusal(out), String(start)).toEqual({
          status: 409,
          error: {
            code: 'import-position',
            message: `The import’s next statement is 2, not ${start}.`,
          },
        })
        expect(elsewhere.pulled.bytes, String(start)).toBe(0)
      }
      expect(await kept()).toEqual([1])
    })

    it('runs once when it is sent twice at the same moment', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const twice = await Promise.all(
        [1, 2].map(() =>
          admin.fetch(batch(started.import, ['INSERT INTO kept VALUES (7)'], { start: 1 })),
        ),
      )
      expect(twice.map((response) => response.status).sort()).toEqual([200, 409])
      const taken = twice.find((response) => response.status === 200)!
      expect((await linesOf(taken)).at(-1)).toEqual({ type: 'done', done: 1, inTransaction: false })
      expect(await kept()).toEqual([7])
    })

    it('is refused for a URL that isn’t a batch’s, with its body unread', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const base = {
        connection: 'main',
        import: started.import,
        start: '1',
        count: '1',
        nbe: '0',
        aq: '0',
      }
      for (const wrong of [
        { start: '0' },
        { start: '-1' },
        { start: '1.5' },
        { start: '' },
        { start: '1e3' },
        { start: '99999999999999999' },
        { count: '0' },
        { count: '1001' },
        { nbe: '2' },
        { aq: 'true' },
        { nbe: '' },
        { skip: '0' },
        { skip: '3' },
      ]) {
        const body = counted(encodeFrames(['INSERT INTO kept VALUES (3)']))
        const query = new URLSearchParams({ ...base, ...wrong } as Record<string, string>)
        const refused = await admin.fetch(call(`/import-run?${query}`, { bytes: body.body }))
        expect((await refusal(refused)).status, JSON.stringify(wrong)).toBe(400)
        expect(body.pulled.bytes, JSON.stringify(wrong)).toBe(0)
      }
      expect(await kept()).toEqual([])
    })

    it('lets go of the import when its body is refused, and nothing of it runs', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const two = encodeFrames(['INSERT INTO kept VALUES (4)', 'INSERT INTO kept VALUES (5)'])
      const notUtf8 = Uint8Array.of(0, 0, 0, 2, 0xc3, 0x28)
      for (const [bytes, count, status] of [
        [two, 3, 400],
        [two.subarray(0, two.length - 1), 2, 400],
        [notUtf8, 1, 400],
        [new Uint8Array(4_194_305), 1, 413],
      ] as const) {
        const refused = await admin.fetch(batch(started.import, [], { start: 1, count, bytes }))
        expect((await refusal(refused)).status).toBe(status)
      }
      expect(await kept()).toEqual([])
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle', done: 0 })
      expect(
        (await ran(admin, started.import, ['INSERT INTO kept VALUES (4)'], { start: 1 })).at(-1),
      ).toMatchObject({ type: 'done', done: 1 })
    })

    it('lets go of the import when its body doesn’t arrive in two minutes', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const never = held(encodeFrames(['INSERT INTO kept VALUES (6)']))
      const later = globalThis.setTimeout
      const asked: number[] = []
      vi.stubGlobal('setTimeout', (run: () => void, ms?: number) => {
        asked.push(ms ?? 0)
        return later(run, ms === 120_000 ? 50 : ms)
      })
      const slow = await admin.fetch(
        batch(started.import, [], { start: 1, count: 1, bytes: never.body }),
      )
      vi.unstubAllGlobals()
      expect(await refusal(slow)).toMatchObject({ status: 408, error: { code: 'too-slow' } })
      expect(asked).toContain(120_000)
      never.release()
      expect(
        (await ran(admin, started.import, ['INSERT INTO kept VALUES (6)'], { start: 1 })).at(-1),
      ).toMatchObject({ type: 'done', done: 1 })
      expect(await kept()).toEqual([6])
    })

    it('goes on to its end when the browser stops reading and its request is aborted', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      const leaving = new AbortController()
      const response = await admin.fetch(
        batch(
          started.import,
          [
            'INSERT INTO kept VALUES (1)',
            'DO SLEEP(0.4)',
            'INSERT INTO kept VALUES (2)',
            'DO SLEEP(0.4)',
            'INSERT INTO kept VALUES (3)',
          ],
          { start: 1, signal: leaving.signal },
        ),
      )
      const reader = response.body!.getReader()
      await reader.read()
      leaving.abort()
      await reader.cancel()
      expect((await statusOf(admin, started.import)).state).toBe('running')
      await vi.waitFor(
        async () =>
          expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle', done: 5 }),
        { timeout: 10_000, interval: 100 },
      )
      expect(await kept()).toEqual([1, 2, 3])
      // Its result is in the log all the same.
      expect(audit.at(-1)).toMatchObject({
        statement: 'statements 1 to 5 of the import: done',
        rows: 3,
        import: { step: 'batch', start: 1, count: 5, ended: 'done', done: 5 },
      })
      // And the import takes the next batch.
      expect(
        (await ran(admin, started.import, ['INSERT INTO kept VALUES (4)'], { start: 6 })).at(-1),
      ).toMatchObject({ type: 'done', done: 6 })
    })

    it('writes a line every ten seconds while one statement runs, and status says which', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      const next = reading(
        await admin.fetch(batch(started.import, ['DO SLEEP(1.5)', 'DO 0'], { start: 1 })),
      )
      expect(await next()).toEqual({ type: 'accepted', start: 1, count: 2 })
      // Answered from memory: the connection is busy with the statement.
      await vi.waitFor(async () =>
        expect((await statusOf(admin, started.import)).running).toEqual({ n: 1, ms: 0 }),
      )
      time.pass(9_999)
      time.pass(1)
      expect(await next()).toEqual({ type: 'beat', n: 1, ms: 10_000 })
      time.pass(10_000)
      expect(await next()).toEqual({ type: 'beat', n: 1, ms: 20_000 })
      expect((await statusOf(admin, started.import)).running).toEqual({ n: 1, ms: 20_000 })
      // While nobody reads, such lines don't pile up: of five that came due, most were let go.
      time.pass(50_000)
      const unread: (ImportLine | null)[] = []
      do unread.push(await next())
      while (unread.at(-1)?.type === 'beat')
      expect(unread.at(-1)).toMatchObject({ type: 'statement', n: 1, ms: 70_000 })
      expect(unread[0]).toEqual({ type: 'beat', n: 1, ms: 30_000 })
      expect(unread.length - 1).toBeLessThan(4)
      expect(await next()).toMatchObject({ type: 'statement', n: 2, ms: 0 })
      expect(await next()).toMatchObject({ type: 'done', done: 2 })
      expect(await next()).toBeNull()
      expect((await statusOf(admin, started.import)).running).toBeUndefined()
      // Nothing counts on for a statement that has ended, nor for an import that has.
      await finish(admin, started.import)
      expect(time.waiting()).toBe(0)
    })

    it('ends after the statement that changes how the session reads strings, and the next is split anew', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const lines = await ran(
        admin,
        started.import,
        [
          'INSERT INTO kept VALUES (1)',
          "SET sql_mode = 'NO_BACKSLASH_ESCAPES'",
          'INSERT INTO kept VALUES (2)',
        ],
        { start: 1 },
      )
      expect(lines.map((line) => line.type)).toEqual([
        'accepted',
        'statement',
        'statement',
        'mode',
        'done',
      ])
      expect(lines.slice(-2)).toEqual([
        {
          type: 'mode',
          after: 2,
          noBackslashEscapes: true,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
        },
        { type: 'done', done: 2, inTransaction: false },
      ])
      expect(await kept()).toEqual([1])
      expect(await statusOf(admin, started.import)).toMatchObject({
        done: 2,
        noBackslashEscapes: true,
        ansiQuotes: false,
      })
      // Split under the old mode, the rest is refused before it is read.
      const old = counted(encodeFrames(['INSERT INTO kept VALUES (2)']))
      const refused = await admin.fetch(
        batch(started.import, [], { start: 3, count: 1, bytes: old.body }),
      )
      expect(await refusal(refused)).toMatchObject({ status: 409, error: { code: 'import-mode' } })
      expect(old.pulled.bytes).toBe(0)
      // A change by the batch's last statement is said too.
      const last = await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (2)', "SET sql_mode = 'ANSI_QUOTES'"],
        { start: 3, nbe: 1 },
      )
      expect(last.slice(-2)).toEqual([
        {
          type: 'mode',
          after: 4,
          noBackslashEscapes: false,
          ansiQuotes: true,
          characterSet: 'utf8mb4',
          database: DATABASE,
        },
        { type: 'done', done: 4, inTransaction: false },
      ])
      expect(
        (
          await ran(admin, started.import, ['INSERT INTO "kept" VALUES (3)'], { start: 5, aq: 1 })
        ).at(-1),
      ).toMatchObject({ type: 'done', done: 5 })
      expect(await kept()).toEqual([1, 2, 3])
    })
  })

  describe('a statement the server refuses', () => {
    it('stops the batch, and says what ran before it is kept when no transaction is open', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      const lines = await ran(
        admin,
        started.import,
        [
          'INSERT INTO kept VALUES (1)',
          'INSERT INTO kept VALUES (1)',
          'INSERT INTO kept VALUES (3)',
        ],
        { start: 1 },
      )
      expect(lines.slice(2)).toEqual([
        {
          type: 'failed',
          n: 2,
          error: {
            errno: 1062,
            code: '23000',
            message: expect.stringContaining('Duplicate entry'),
          },
          state: 'committed',
          done: 1,
        },
      ])
      expect(await kept()).toEqual([1])
      expect(await statusOf(admin, started.import)).toEqual({
        state: 'failed',
        done: 1,
        failure: { n: 2, error: expect.objectContaining({ errno: 1062 }), state: 'committed' },
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
        database: DATABASE,
        pauseLeftMs: expect.any(Number),
      })
      expect(audit.at(-1)).toMatchObject({
        error: expect.stringContaining('Duplicate entry'),
        rows: 1,
        import: { step: 'batch', start: 1, count: 3, ended: 'failed', done: 1 },
      })
    })

    it('says the statements before it are not yet committed while the file’s transaction is open', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const lines = await ran(
        admin,
        started.import,
        [
          'INSERT INTO kept VALUES (9)',
          'START TRANSACTION',
          'INSERT INTO kept VALUES (1)',
          'INSERT INTO kept VALUES (1)',
        ],
        { start: 1 },
      )
      expect(lines.at(-1)).toMatchObject({
        type: 'failed',
        n: 4,
        state: 'uncommitted',
        done: 3,
        since: 2,
      })
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'failed',
        done: 3,
        inTransaction: true,
        since: 2,
      })
      // Trying again goes on in the same transaction.
      expect(
        (
          await ran(admin, started.import, ['INSERT INTO kept VALUES (2)', 'COMMIT'], { start: 4 })
        ).at(-1),
      ).toEqual({ type: 'done', done: 5, inTransaction: false })
      expect(await kept()).toEqual([1, 2, 9])
    })

    it('counts a transaction from the refused statement, when that is the one that opened it', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      // With autocommit off, a statement that fails has begun a transaction all the same.
      const lines = await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (1)', 'SET autocommit = 0', 'INSERT INTO kept VALUES (1)'],
        { start: 1 },
      )
      expect(lines.at(-1)).toMatchObject({
        type: 'failed',
        n: 3,
        state: 'uncommitted',
        done: 2,
        since: 3,
      })
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'failed',
        done: 2,
        inTransaction: true,
        since: 3,
      })
      expect(
        (
          await ran(admin, started.import, ['INSERT INTO kept VALUES (2)'], { start: 3, skip: 3 })
        ).at(-1),
      ).toEqual({ type: 'done', done: 4, inTransaction: true, since: 3 })
      expect(await finish(admin, started.import)).toEqual({ done: 4, rolledBack: true, since: 3 })
      expect(await kept()).toEqual([1])
    })

    it('says a statement that committed first left what ran before it kept: a CREATE inside a transaction', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const lines = await ran(
        admin,
        started.import,
        ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', 'CREATE TABLE kept (n INTEGER)'],
        { start: 1 },
      )
      expect(lines.at(-1)).toMatchObject({ type: 'failed', n: 3, state: 'committed', done: 2 })
      expect(lines.at(-1)).not.toHaveProperty('since')
      expect(await statusOf(admin, started.import)).toMatchObject({ inTransaction: false, done: 2 })
      expect(await kept()).toEqual([1])
    })

    it.each([
      'CREATE TABLE kept (n INTEGER)',
      `CREATE DATABASE ${DATABASE}`,
      `create  schema\n${DATABASE}`,
      'CREATE INDEX i ON nowhere (n)',
      'CREATE UNIQUE INDEX i ON nowhere (n)',
      'CREATE VIEW v AS SELECT * FROM nowhere',
      'CREATE ALGORITHM = MERGE DEFINER=`root`@`%` SQL SECURITY INVOKER VIEW v AS SELECT * FROM nowhere',
      'CREATE TRIGGER t BEFORE INSERT ON nowhere FOR EACH ROW SET @x = 1',
      'CREATE PROCEDURE nowhere.p() SELECT 1',
      'CREATE DEFINER = CURRENT_USER PROCEDURE nowhere.p() SELECT 1',
      "CREATE DEFINER='root'@'%' FUNCTION nowhere.f() RETURNS INT DETERMINISTIC RETURN 1",
      'CREATE EVENT nowhere.e ON SCHEDULE EVERY 1 DAY DO SELECT 1',
      `CREATE USER '${LOGIN.user}'@'%'`,
      'ALTER TABLE nowhere ADD c INTEGER',
      'ALTER VIEW nowhere AS SELECT 1',
      'ALTER EVENT nowhere DISABLE',
      "ALTER PROCEDURE nowhere COMMENT 'x'",
      "ALTER FUNCTION nowhere COMMENT 'x'",
      "ALTER USER 'nobody'@'nowhere' IDENTIFIED BY 'x'",
      'DROP TABLE nowhere',
      'DROP DATABASE nowhere',
      'DROP INDEX i ON nowhere',
      'DROP VIEW nowhere',
      'DROP TRIGGER nowhere',
      'DROP PROCEDURE nowhere',
      'DROP FUNCTION nowhere',
      'DROP EVENT nowhere',
      "DROP USER 'nobody'@'nowhere'",
      'RENAME TABLE nowhere TO elsewhere',
      "RENAME USER 'nobody'@'nowhere' TO 'somebody'@'nowhere'",
      'TRUNCATE TABLE nowhere',
      'TRUNCATE nowhere',
      "GRANT SELECT ON nowhere TO 'nobody'@'nowhere'",
      "REVOKE SELECT ON kept FROM 'nobody'@'nowhere'",
      'LOCK TABLES nowhere WRITE',
    ])(
      'says what ran before is kept, and waits for a choice, after a statement of a kind that commits first: %s',
      async (statement) => {
        const { admin } = tool()
        const started = await begin(admin)
        const lines = await ran(
          admin,
          started.import,
          ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', statement],
          { start: 1 },
        )
        expect(lines.at(-1)).toMatchObject({ type: 'failed', n: 3, state: 'committed', done: 2 })
        expect(lines.at(-1)).not.toHaveProperty('since')
        expect(lines.at(-1)).not.toHaveProperty('ended')
        // Another connection sees the row: it is committed, as the line says.
        expect(await kept()).toEqual([1])
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'failed',
          done: 2,
          failure: { n: 3, state: 'committed' },
          inTransaction: false,
        })
        // The choice is there to make: the statement is left out, and the file goes on.
        expect(
          (
            await ran(admin, started.import, ['INSERT INTO kept VALUES (2)'], { start: 3, skip: 3 })
          ).at(-1),
        ).toEqual({ type: 'done', done: 4, inTransaction: false })
      },
    )

    it('calls nothing kept after an ALTER DATABASE of none that fails with a number a commit can give too', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const lines = await ran(
        admin,
        started.import,
        [
          'START TRANSACTION',
          'INSERT INTO kept VALUES (1)',
          'ALTER DATABASE nowhere CHARSET utf8mb4',
        ],
        { start: 1 },
      )
      // MySQL says the database isn't there. MariaDB says it couldn't write the database's file,
      // a number of the file's own (1), which a binary log that couldn't be written can give too.
      if (product === 'MySQL') {
        expect(lines.at(-1)).toMatchObject({ n: 3, error: { errno: 3503 }, state: 'committed' })
      } else {
        expect(lines.at(-1)).toMatchObject({
          n: 3,
          error: { errno: 1 },
          state: 'unknown',
          done: 0,
          since: 1,
          ended: true,
        })
      }
      // It was committed, here: the import only says what it can tell.
      expect(await kept()).toEqual([1])
    })

    it('calls nothing kept or undone when an ALTER waits too long: its commit fails with the same error when it is the one that waited', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      // Someone reads the table in a transaction: until that ends, nothing changes the table.
      const reader = await someoneElse()
      await reader.query('START TRANSACTION')
      await reader.query('SELECT * FROM locks')
      const lines = await ran(
        admin,
        started.import,
        [
          'SET lock_wait_timeout = 1',
          'START TRANSACTION',
          'INSERT INTO kept VALUES (1)',
          'ALTER TABLE locks ADD COLUMN w INTEGER',
        ],
        { start: 1 },
      )
      // "Lock wait timeout exceeded": here the wait was for the table, after the commit. When
      // another session holds FLUSH TABLES WITH READ LOCK, the commit itself waits, and fails
      // with this error and undoes the transaction (both servers). The answer is the same.
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 4,
        error: { errno: 1205, code: 'HY000', message: expect.stringContaining('Lock wait') },
        state: 'unknown',
        done: 1,
        since: 2,
        ended: true,
      })
      // Another connection sees the row: what was committed is not called undone.
      expect(await kept()).toEqual([1])
      await reader.query('ROLLBACK')
      await vi.waitFor(async () =>
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'ended',
          done: 1,
          since: 2,
          failure: { n: 4, state: 'unknown' },
        }),
      )
    })

    it.each([
      ['a syntax error', 'CREATE TABLE made (n INTEGER,', { errno: 1064, code: '42000' }],
      [
        'an unknown collation',
        'CREATE TABLE made (n INTEGER) COLLATE utf8mb4_no_such_ci',
        { errno: 1273, code: 'HY000' },
      ],
    ])(
      'never calls kept what its end rolls back, after a CREATE refused before its commit (%s)',
      async (_why, create, numbers) => {
        const { admin } = tool()
        const started = await begin(admin)
        const lines = await ran(
          admin,
          started.import,
          ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', create],
          { start: 1 },
        )
        // The server refused it before its commit: the transaction is still the one from 1.
        expect(lines.at(-1)).toEqual({
          type: 'failed',
          n: 3,
          error: expect.objectContaining(numbers),
          state: 'uncommitted',
          done: 2,
          since: 1,
        })
        // Nobody else sees row 1: it isn't committed.
        expect(await kept()).toEqual([])
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'failed',
          done: 2,
          failure: { n: 3, state: 'uncommitted' },
          inTransaction: true,
          since: 1,
        })
        // Row 1 is undone. A CREATE that had committed it would have left statement 3 the
        // first undone, and nothing tells the two apart: so no statement is named, and none
        // is said to stay.
        expect(await finish(admin, started.import)).toEqual({ done: 2, rolledBack: true })
        expect(await kept()).toEqual([])
        expect(await statusOf(admin, started.import)).toEqual({
          state: 'ended',
          done: 2,
          failure: {
            n: 3,
            error: { ...numbers, message: `ERROR ${numbers.errno} (${numbers.code})` },
            state: 'uncommitted',
          },
          inTransaction: false,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
          rolledBack: true,
        })
      },
    )

    it('never calls kept what a deadlock undid, after a CREATE refused before its commit was left out', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      await ran(
        admin,
        started.import,
        ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', 'CREATE TABLE made (n INTEGER,'],
        { start: 1 },
      )
      expect(
        (
          await ran(admin, started.import, ['UPDATE locks SET v = 1 WHERE id = 1'], {
            start: 3,
            skip: 3,
          })
        ).at(-1),
      ).toEqual({ type: 'done', done: 4, inTransaction: true, since: 1 })
      const settle = await aboutToDeadlock()
      const failed = await ran(admin, started.import, ['UPDATE locks SET v = 1 WHERE id = 2'], {
        start: 5,
      })
      await settle()
      // Everything from statement 1 is undone. The CREATE might have committed 1 and 2 on its
      // way, though it didn't: "rolled back from 1" can't be told from "from 3", so neither
      // is said, and nothing from 1 is counted.
      expect(failed.at(-1)).toEqual({
        type: 'failed',
        n: 5,
        error: expect.objectContaining({ errno: 1213, code: '40001' }),
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
      expect(await kept()).toEqual([])
    })

    it('counts the open transaction from a LOCK TABLES that committed the one before it, with autocommit off', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const lines = await ran(
        admin,
        started.import,
        [
          'SET autocommit = 0',
          'INSERT INTO kept VALUES (1)',
          'LOCK TABLES kept WRITE',
          'INSERT INTO kept VALUES (2)',
        ],
        { start: 1 },
      )
      // LOCK TABLES committed row 1, and with autocommit off one is open again from within it.
      expect(lines.at(-1)).toEqual({ type: 'done', done: 4, inTransaction: true, since: 3 })
      expect(await statusOf(admin, started.import)).toMatchObject({
        inTransaction: true,
        since: 3,
      })
      // Its end undid statements 3 and 4 only. (The table is locked until then.)
      expect(await finish(admin, started.import)).toEqual({ done: 4, rolledBack: true, since: 3 })
      expect(await kept()).toEqual([1])
    })

    it.each([
      ['a deadlock', "SQLSTATE '40001' SET MYSQL_ERRNO = 1213", { errno: 1213, code: '40001' }],
      [
        'a lock wait that ran out',
        "SQLSTATE 'HY000' SET MYSQL_ERRNO = 1205",
        { errno: 1205, code: 'HY000' },
      ],
    ])(
      'never says rolled back what a procedure committed before it failed with the error of %s',
      async (_what, signal, numbers) => {
        await root.query('DROP PROCEDURE IF EXISTS commits_then_fails')
        await root.query(
          `CREATE PROCEDURE commits_then_fails() BEGIN
             COMMIT; SIGNAL ${signal}, MESSAGE_TEXT = 'try restarting transaction';
           END`,
        )
        const { admin } = tool()
        const started = await begin(admin)
        const lines = await ran(
          admin,
          started.import,
          [
            'INSERT INTO kept VALUES (9)',
            'START TRANSACTION',
            'INSERT INTO kept VALUES (1)',
            'INSERT INTO kept VALUES (2)',
            'CALL commits_then_fails()',
          ],
          { start: 1 },
        )
        // The error's number is what a rollback's would be, and the rows are committed.
        expect(lines.at(-1)).toEqual({
          type: 'failed',
          n: 5,
          error: { ...numbers, message: 'try restarting transaction' },
          state: 'unknown',
          done: 1,
          since: 2,
          ended: true,
        })
        expect(await kept()).toEqual([1, 2, 9])
        await nobodyLeft()
        // Where the transaction began is said with it: the statements from there are the ones in
        // doubt. Said once the import has heard its connection close, a moment after the server.
        await vi.waitFor(async () =>
          expect(await statusOf(admin, started.import)).toEqual({
            state: 'ended',
            done: 1,
            failure: {
              n: 5,
              error: { ...numbers, message: `ERROR ${numbers.errno} (${numbers.code})` },
              state: 'unknown',
            },
            inTransaction: false,
            since: 2,
            noBackslashEscapes: false,
            ansiQuotes: false,
            characterSet: 'utf8mb4',
            database: DATABASE,
          }),
        )
        // Run again from statement 2, rows 1 and 2 would go in twice: nothing is taken.
        const again = await admin.fetch(batch(started.import, ['START TRANSACTION'], { start: 2 }))
        expect((await refusal(again)).error.code).toBe('import-ended')
        expect(await kept()).toEqual([1, 2, 9])
      },
    )

    it.each([
      [
        'rolled it back in a handler and passed the error on',
        `CREATE PROCEDURE ends_it() BEGIN
           DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
           INSERT INTO kept VALUES (1);
         END`,
        [9],
      ],
      [
        'committed it and then failed',
        'CREATE PROCEDURE ends_it() BEGIN COMMIT; INSERT INTO kept VALUES (1); END',
        [1, 2, 9],
      ],
    ])(
      'says it is not known what was kept, and ends the import, when a procedure %s',
      async (_how, procedure, rows) => {
        await root.query('DROP PROCEDURE IF EXISTS ends_it')
        await root.query(procedure)
        const { admin } = tool()
        const started = await begin(admin)
        const lines = await ran(
          admin,
          started.import,
          [
            'INSERT INTO kept VALUES (9)',
            'START TRANSACTION',
            'INSERT INTO kept VALUES (1)',
            'INSERT INTO kept VALUES (2)',
            'CALL ends_it()',
            'INSERT INTO kept VALUES (3)',
          ],
          { start: 1 },
        )
        // The same answer for both: the server's is the same for both, an error and no transaction.
        expect(lines.at(-1)).toEqual({
          type: 'failed',
          n: 5,
          error: {
            errno: 1062,
            code: '23000',
            message: expect.stringContaining('Duplicate entry'),
          },
          state: 'unknown',
          done: 1,
          since: 2,
          ended: true,
        })
        expect(await kept()).toEqual(rows)
        await nobodyLeft()
        const failure = {
          n: 5,
          error: { errno: 1062, code: '23000', message: 'ERROR 1062 (23000)' },
          state: 'unknown',
        }
        // Closed, with nothing it rolled back itself: what the procedure did is not the import's to say.
        const ended = {
          state: 'ended',
          done: 1,
          failure,
          inTransaction: false,
          since: 2,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
        }
        // Said once the import has heard its connection close, a moment after the server.
        await vi.waitFor(async () => expect(await statusOf(admin, started.import)).toEqual(ended))
        expect((await optionsOf(admin)).current).toEqual(ended)
        expect(await finish(admin, started.import)).toEqual({ done: 1, rolledBack: false })
        // No skip, no retry: neither the statements in doubt nor the one after are taken.
        for (const next of [
          batch(started.import, ['INSERT INTO kept VALUES (3)'], { start: 5, skip: 5 }),
          batch(started.import, ['INSERT INTO kept VALUES (3)'], { start: 2 }),
        ]) {
          expect((await refusal(await admin.fetch(next))).error.code).toBe('import-ended')
        }
        expect(await kept()).toEqual(rows)
      },
    )

    it.each([
      [
        'began another after it',
        ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (2)'],
        'ROLLBACK; START TRANSACTION; RESIGNAL;',
      ],
      [
        // As a dump made with --no-autocommit has it: the next statement opens one by itself.
        'wrote to a table after it, with autocommit off',
        ['SET autocommit = 0', 'INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (2)'],
        'ROLLBACK; INSERT INTO kept VALUES (7); RESIGNAL;',
      ],
    ])(
      'never counts as done what a procedure rolled back, when it %s and passed the error on',
      async (_how, opening, handler) => {
        await root.query('DROP PROCEDURE IF EXISTS swaps_it')
        await root.query(
          `CREATE PROCEDURE swaps_it() BEGIN
             DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ${handler} END;
             INSERT INTO kept VALUES (1);
           END`,
        )
        const { admin } = tool()
        const started = await begin(admin)
        const lines = await ran(
          admin,
          started.import,
          ['INSERT INTO kept VALUES (9)', ...opening, 'CALL swaps_it()', 'COMMIT'],
          { start: 1 },
        )
        // A transaction is open, as one was before: the server doesn't say it is another.
        const since = opening[0] === 'START TRANSACTION' ? 2 : 3
        expect(lines.at(-1)).toEqual({
          type: 'failed',
          n: 5,
          error: {
            errno: 1062,
            code: '23000',
            message: expect.stringContaining('Duplicate entry'),
          },
          state: 'unknown',
          done: since - 1,
          since,
          ended: true,
        })
        await nobodyLeft()
        // Rows 1 and 2 are gone, and nothing says they are done; what the new one held went with the import.
        expect(await kept()).toEqual([9])
        const ended = {
          state: 'ended',
          done: since - 1,
          failure: {
            n: 5,
            error: { errno: 1062, code: '23000', message: 'ERROR 1062 (23000)' },
            state: 'unknown',
          },
          inTransaction: false,
          since,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
          rolledBack: true,
        }
        await vi.waitFor(async () => expect(await statusOf(admin, started.import)).toEqual(ended))
        // What its end rolled back is the transaction the procedure began, not one from `since`.
        expect(await finish(admin, started.import)).toEqual({ done: since - 1, rolledBack: true })
        // No skip, no retry: the file's COMMIT would call the lost rows kept.
        for (const next of [
          batch(started.import, ['COMMIT'], { start: 5, skip: 5 }),
          batch(started.import, ['INSERT INTO kept VALUES (1)'], { start: since }),
        ]) {
          expect((await refusal(await admin.fetch(next))).error.code).toBe('import-ended')
        }
        expect(await kept()).toEqual([9])
      },
    )

    it.each(['SET no_such_variable = 1', "SET sql_mode = 'NO_SUCH_MODE'"])(
      'still waits for a choice after a SET that fails inside the file’s transaction: %s',
      async (statement) => {
        const { admin } = tool()
        const started = await begin(admin)
        const lines = await ran(
          admin,
          started.import,
          ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', statement],
          { start: 1 },
        )
        expect(lines.at(-1)).toMatchObject({
          type: 'failed',
          n: 3,
          state: 'uncommitted',
          done: 2,
          since: 1,
        })
        expect(lines.at(-1)).not.toHaveProperty('ended')
        // It can't have undone anything: left out, the file goes on in the same transaction.
        expect(
          (
            await ran(admin, started.import, ['INSERT INTO kept VALUES (2)', 'COMMIT'], {
              start: 3,
              skip: 3,
            })
          ).at(-1),
        ).toEqual({ type: 'done', done: 5, inTransaction: false })
        expect(await kept()).toEqual([1, 2])
      },
    )

    it('waits for a choice in the same transaction after a CALL the import refused unsent', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      // The batch ends where the character set changes how the file is read.
      expect(
        (
          await ran(
            admin,
            started.import,
            ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', 'SET NAMES gbk'],
            { start: 1 },
          )
        ).slice(-2),
      ).toEqual([
        {
          type: 'mode',
          after: 3,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'gbk',
          database: DATABASE,
        },
        { type: 'done', done: 3, inTransaction: true, since: 1 },
      ])
      const lines = await ran(admin, started.import, ["CALL nowhere('中')"], { start: 4 })
      // Sent, a CALL could have ended the transaction either way. It wasn't: nothing changed.
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 4,
        error: {
          errno: 1235,
          code: '42000',
          message: expect.stringContaining('So the statement was not sent'),
          unsent: true,
        },
        state: 'uncommitted',
        done: 3,
        since: 1,
      })
      expect(await statusOf(admin, started.import)).toEqual({
        state: 'failed',
        done: 3,
        failure: {
          n: 4,
          error: expect.objectContaining({ errno: 1235, unsent: true }),
          state: 'uncommitted',
        },
        inTransaction: true,
        since: 1,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'gbk',
        database: DATABASE,
        pauseLeftMs: expect.any(Number),
      })
      // Row 1 is still in the open transaction: not undone, and not yet seen by anyone else.
      expect(await kept()).toEqual([])
      // Back to utf8mb4, the batch ends: the rest is sent under it.
      expect(
        (
          await ran(admin, started.import, ['SET NAMES utf8mb4', 'COMMIT'], { start: 4, skip: 4 })
        ).at(-1),
      ).toEqual({ type: 'done', done: 5, inTransaction: true, since: 1 })
      expect((await ran(admin, started.import, ['COMMIT'], { start: 6 })).at(-1)).toEqual({
        type: 'done',
        done: 6,
        inTransaction: false,
      })
      expect(await kept()).toEqual([1])
    })

    it('says it is ending, and offers no choice, from when it ends on a failure until it has closed', async () => {
      // Its connection takes its time to close, as the rollback of a large transaction would.
      const { admin, close } = slowToClose()
      const started = await begin(admin)
      try {
        const lines = await ran(
          admin,
          started.import,
          ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', 'ROLLBACK TO SAVEPOINT nowhere'],
          { start: 1 },
        )
        expect(lines.at(-1)).toMatchObject({
          type: 'failed',
          n: 3,
          state: 'unknown',
          done: 0,
          since: 1,
          ended: true,
        })
        // The batch is over and the import not yet closed. A browser that lost that last line asks.
        const closing = {
          state: 'running',
          ending: true,
          done: 0,
          failure: { n: 3, error: expect.objectContaining({ errno: 1305 }), state: 'unknown' },
          inTransaction: true,
          since: 1,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
        }
        expect(await statusOf(admin, started.import)).toEqual(closing)
        expect((await optionsOf(admin)).current).toEqual(closing)
        // What it would have offered, the server refuses: to try again, and to skip.
        const again = ['START TRANSACTION', 'INSERT INTO kept VALUES (1)']
        for (const choice of [
          batch(started.import, again, { start: 1 }),
          batch(started.import, again, { start: 1, skip: 3 }),
        ]) {
          expect((await refusal(await admin.fetch(choice))).error.code).toBe('import-ended')
        }
      } finally {
        close()
      }
      await vi.waitFor(async () =>
        expect(await statusOf(admin, started.import)).toEqual({
          state: 'ended',
          done: 0,
          failure: {
            n: 3,
            error: expect.objectContaining({ errno: 1305 }),
            state: 'unknown',
          },
          inTransaction: false,
          since: 1,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
          rolledBack: true,
        }),
      )
      expect(await kept()).toEqual([])
    })

    it('can be left out, and only it: the numbers step over it', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (1)'],
        { start: 1 },
      )
      // Statement 3 was never refused: leaving it out would lose it silently.
      const never = counted(encodeFrames(['INSERT INTO kept VALUES (4)']))
      const refused = await admin.fetch(
        batch(started.import, [], { start: 2, count: 1, skip: 3, bytes: never.body }),
      )
      expect(await refusal(refused)).toEqual({
        status: 409,
        error: {
          code: 'import-skip',
          message: 'Statement 3 can’t be left out: the server didn’t refuse it.',
        },
      })
      expect(never.pulled.bytes).toBe(0)
      // The refusal took nothing from the choice: the import still waits for it.
      expect((await statusOf(admin, started.import)).state).toBe('failed')
      const lines = await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (3)', 'INSERT INTO kept VALUES (4)'],
        { start: 2, skip: 2 },
      )
      expect(lines).toEqual([
        { type: 'accepted', start: 2, count: 2 },
        expect.objectContaining({ type: 'statement', n: 3 }),
        expect.objectContaining({ type: 'statement', n: 4 }),
        { type: 'done', done: 4, inTransaction: false },
      ])
      expect(await kept()).toEqual([1, 3, 4])
      expect(audit.at(-1)).toMatchObject({
        import: { start: 2, count: 2, skip: 2, ended: 'done', done: 4 },
      })
      // Once left out, it can't be left out again.
      const again = await admin.fetch(batch(started.import, [], { start: 5, count: 0, skip: 5 }))
      expect((await refusal(again)).error.code).toBe('import-skip')
    })

    it('can be left out as the file’s last statement, in a batch with no body', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (1)'],
        { start: 1 },
      )
      const unread = counted(encodeFrames(['INSERT INTO kept VALUES (8)']))
      const response = await admin.fetch(
        batch(started.import, [], { start: 2, count: 0, skip: 2, bytes: unread.body }),
      )
      expect(await linesOf(response)).toEqual([
        { type: 'accepted', start: 2, count: 0 },
        { type: 'done', done: 2, inTransaction: false },
      ])
      expect(unread.pulled.bytes).toBe(0)
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle', done: 2 })
      // Nothing else says it never ran.
      expect(audit.slice(-2)).toMatchObject([
        {
          statement: 'statement 2 left out',
          import: { step: 'batch', start: 2, count: 0, skip: 2 },
        },
        { import: { step: 'batch', start: 2, count: 0, skip: 2, ended: 'done', done: 2 } },
      ])
      expect(await kept()).toEqual([1])
    })

    it('puts the import back before the transaction a deadlock undid, and running it again loses no row', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      expect(
        (
          await ran(
            admin,
            started.import,
            [
              'INSERT INTO kept VALUES (10)',
              'START TRANSACTION',
              'UPDATE locks SET v = 1 WHERE id = 1',
            ],
            { start: 1 },
          )
        ).at(-1),
      ).toEqual({ type: 'done', done: 3, inTransaction: true, since: 2 })
      const settle = await aboutToDeadlock()
      const lines = await ran(
        admin,
        started.import,
        ['UPDATE locks SET v = 1 WHERE id = 2', 'INSERT INTO kept VALUES (11)', 'COMMIT'],
        { start: 4 },
      )
      await settle()
      expect(lines.slice(1)).toEqual([
        {
          type: 'failed',
          n: 4,
          error: expect.objectContaining({ errno: 1213, code: '40001' }),
          state: 'rolled-back',
          done: 1,
          since: 2,
        },
      ])
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'failed',
        done: 1,
        failure: { n: 4, state: 'rolled-back' },
        inTransaction: false,
        since: 2,
      })
      // What the server undid is not there, and what was committed before it is.
      expect(await value('SELECT SUM(v) FROM locks')).toBe('0')
      expect(await kept()).toEqual([10])
      // Going on from where it was would lose statements 2 and 3 for good.
      const on = await admin.fetch(batch(started.import, ['COMMIT'], { start: 5 }))
      expect((await refusal(on)).error.code).toBe('import-position')
      expect(
        (
          await ran(
            admin,
            started.import,
            [
              'START TRANSACTION',
              'UPDATE locks SET v = 1 WHERE id = 1',
              'UPDATE locks SET v = 1 WHERE id = 2',
              'INSERT INTO kept VALUES (11)',
              'COMMIT',
            ],
            { start: 2 },
          )
        ).at(-1),
      ).toEqual({ type: 'done', done: 6, inTransaction: false })
      expect(await value('SELECT GROUP_CONCAT(v ORDER BY id) FROM locks WHERE id <= 3')).toBe(
        '1,1,0',
      )
      expect(await kept()).toEqual([10, 11])
    })

    it.each<[string, string, { nbe?: 1; aq?: 1 }]>([
      [
        'NO_BACKSLASH_ESCAPES',
        "SET sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')",
        { nbe: 1 },
      ],
      ['ANSI_QUOTES', "SET sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')", { aq: 1 }],
      ['the database selected', `USE ${EMPTY}`, {}],
    ])(
      'ends the import when a deadlock undid a transaction that changed %s: it can’t be run again as it first ran',
      async (_what, change, split) => {
        const { admin, audit } = tool()
        const started = await begin(admin)
        // The transaction's second statement changes how its later ones are read, or where they go.
        await ran(admin, started.import, ['START TRANSACTION', change], { start: 1 })
        await ran(admin, started.import, [`UPDATE ${DATABASE}.locks SET v = 1 WHERE id = 1`], {
          start: 3,
          ...split,
        })
        const settle = await aboutToDeadlock()
        const lines = await ran(
          admin,
          started.import,
          [`UPDATE ${DATABASE}.locks SET v = 1 WHERE id = 2`],
          { start: 4, ...split },
        )
        await settle()
        expect(lines.at(-1)).toMatchObject({
          type: 'failed',
          n: 4,
          state: 'rolled-back',
          done: 0,
          since: 1,
          ended: true,
        })
        await vi.waitFor(async () =>
          expect(await statusOf(admin, started.import)).toMatchObject({
            state: 'ended',
            done: 0,
            failure: { n: 4, state: 'rolled-back' },
            since: 1,
            noBackslashEscapes: split.nbe === 1,
            ansiQuotes: split.aq === 1,
          }),
        )
        const again = await admin.fetch(
          batch(started.import, ['START TRANSACTION'], { start: 1, ...split }),
        )
        expect(await refusal(again)).toEqual({
          status: 409,
          error: { code: 'import-ended', message: 'The import has ended.' },
        })
        await gone(started.thread)
        await vi.waitFor(() =>
          expect(audit.at(-1)).toMatchObject({ import: { step: 'end', why: 'failed', done: 0 } }),
        )
      },
    )

    it.each([
      'START TRANSACTION',
      'COMMIT AND CHAIN',
      // COMMIT; START TRANSACTION inside.
      'CALL begins_anew()',
      // MariaDB's way to set something for one statement: the statement is the COMMIT.
      ...(product === 'MariaDB' ? ['SET STATEMENT sql_select_limit = 5 FOR COMMIT AND CHAIN'] : []),
    ])(
      'says it is not known what was kept when a deadlock undid a transaction that %s began: the first is committed',
      async (second) => {
        await root.query('DROP PROCEDURE IF EXISTS begins_anew')
        await root.query('CREATE PROCEDURE begins_anew() BEGIN COMMIT; START TRANSACTION; END')
        try {
          const { admin } = tool()
          const started = await begin(admin)
          const lines = await ran(
            admin,
            started.import,
            [
              'START TRANSACTION',
              'INSERT INTO kept VALUES (1)',
              second,
              'UPDATE locks SET v = 1 WHERE id = 1',
            ],
            { start: 1 },
          )
          // All the server says: one is open, as one was before.
          expect(lines.at(-1)).toEqual({ type: 'done', done: 4, inTransaction: true, since: 1 })
          const settle = await aboutToDeadlock()
          const failed = await ran(admin, started.import, ['UPDATE locks SET v = 1 WHERE id = 2'], {
            start: 5,
          })
          await settle()
          // Never "rolled back from statement 1": statement 2 is committed.
          expect(failed.at(-1)).toEqual({
            type: 'failed',
            n: 5,
            error: expect.objectContaining({ errno: 1213, code: '40001' }),
            state: 'unknown',
            done: 0,
            since: 1,
            ended: true,
          })
          expect(await kept()).toEqual([1])
          await vi.waitFor(async () =>
            expect(await statusOf(admin, started.import)).toEqual({
              state: 'ended',
              done: 0,
              failure: {
                n: 5,
                error: { errno: 1213, code: '40001', message: 'ERROR 1213 (40001)' },
                state: 'unknown',
              },
              inTransaction: false,
              since: 1,
              noBackslashEscapes: false,
              ansiQuotes: false,
              characterSet: 'utf8mb4',
              database: DATABASE,
            }),
          )
          // Run again from statement 1, statement 2 would be there twice: nothing is taken.
          const again = await admin.fetch(
            batch(started.import, ['START TRANSACTION'], { start: 1 }),
          )
          expect((await refusal(again)).error.code).toBe('import-ended')
        } finally {
          await closeTools()
          await root.query('DROP PROCEDURE begins_anew')
        }
      },
    )

    it('says it is not known what was kept when a deadlock undid a transaction a CALL left open: what the CALL committed is kept', async () => {
      await root.query(
        `CREATE PROCEDURE fill() BEGIN
           INSERT INTO kept VALUES (1); START TRANSACTION; UPDATE locks SET v = 1 WHERE id = 1;
         END`,
      )
      try {
        const { admin } = tool()
        const started = await begin(admin)
        // No transaction was open before it: it is the statement the open one counts from.
        expect((await ran(admin, started.import, ['CALL fill()'], { start: 1 })).at(-1)).toEqual({
          type: 'done',
          done: 1,
          inTransaction: true,
          since: 1,
        })
        const settle = await aboutToDeadlock()
        const failed = await ran(admin, started.import, ['UPDATE locks SET v = 1 WHERE id = 2'], {
          start: 2,
        })
        await settle()
        expect(failed.at(-1)).toEqual({
          type: 'failed',
          n: 2,
          error: expect.objectContaining({ errno: 1213, code: '40001' }),
          state: 'unknown',
          done: 0,
          since: 1,
          ended: true,
        })
        // Run again, the CALL would put its row in a second time.
        expect(await kept()).toEqual([1])
        await vi.waitFor(async () =>
          expect((await statusOf(admin, started.import)).state).toBe('ended'),
        )
      } finally {
        await closeTools()
        await root.query('DROP PROCEDURE fill')
      }
    })

    it.each([
      ['with nothing refused', [] as string[], undefined],
      ['after a refused statement it waited on', ['INSERT INTO kept VALUES (2)'], 'uncommitted'],
    ])(
      'names no statement as undone by its end that a second START TRANSACTION committed, %s',
      async (_when, more, failed) => {
        const { admin } = tool()
        const started = await begin(admin)
        const statements = [
          'START TRANSACTION',
          'INSERT INTO kept VALUES (1)',
          'START TRANSACTION',
          'INSERT INTO kept VALUES (2)',
          ...more,
        ]
        await ran(admin, started.import, statements, { start: 1 })
        // The transaction the end rolls back began at statement 3, or within it: not at 1.
        expect(await finish(admin, started.import)).toEqual({ done: 4, rolledBack: true })
        expect(await kept()).toEqual([1])
        expect(await statusOf(admin, started.import)).toEqual({
          state: 'ended',
          done: 4,
          ...(failed
            ? { failure: { n: 5, error: expect.objectContaining({ errno: 1062 }), state: failed } }
            : {}),
          inTransaction: false,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
          rolledBack: true,
        })
      },
    )

    it('forgets a refused statement once it has run or been left out: after a rollback it must fail again', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const first = await ran(
        admin,
        started.import,
        [
          'START TRANSACTION',
          'UPDATE locks SET v = 1 WHERE id = 1',
          'INSERT INTO not_yet VALUES (1)',
        ],
        { start: 1 },
      )
      expect(first.at(-1)).toMatchObject({ type: 'failed', n: 3, state: 'uncommitted', done: 2 })
      await root.query('CREATE TABLE not_yet (n INTEGER)')
      try {
        // Statement 3 runs this time, and statement 4 is refused in its turn, and left out.
        const second = await ran(
          admin,
          started.import,
          ['INSERT INTO not_yet VALUES (1)', 'INSERT INTO no_such_table VALUES (1)'],
          { start: 3 },
        )
        expect(second.at(-1)).toMatchObject({ type: 'failed', n: 4, done: 3 })
        const settle = await aboutToDeadlock()
        const third = await ran(admin, started.import, ['UPDATE locks SET v = 1 WHERE id = 2'], {
          start: 4,
          skip: 4,
        })
        await settle()
        expect(third.at(-1)).toMatchObject({ type: 'failed', n: 5, state: 'rolled-back', done: 0 })
        // The import is back at statement 1. Neither 3 nor 4 can be left out on the old refusal.
        for (const skip of [3, 4]) {
          const unread = counted(encodeFrames(['START TRANSACTION', 'DO 0', 'DO 0']))
          const refused = await admin.fetch(
            batch(started.import, [], { start: 1, count: 3, skip, bytes: unread.body }),
          )
          expect((await refusal(refused)).error.code, String(skip)).toBe('import-skip')
          expect(unread.pulled.bytes).toBe(0)
        }
        // The one the deadlock refused still can, here after the batch's last statement.
        const fourth = await ran(
          admin,
          started.import,
          ['START TRANSACTION', 'UPDATE locks SET v = 1 WHERE id = 1', 'DO 0', 'DO 0'],
          { start: 1, skip: 5 },
        )
        expect(fourth.at(-1)).toEqual({ type: 'done', done: 5, inTransaction: true, since: 1 })
        expect((await ran(admin, started.import, ['COMMIT'], { start: 6 })).at(-1)).toEqual({
          type: 'done',
          done: 6,
          inTransaction: false,
        })
        expect(await value('SELECT v FROM locks WHERE id = 1')).toBe(1)
      } finally {
        await closeTools()
        await root.query('DROP TABLE not_yet')
      }
    })
  })

  describe('its limits', () => {
    it('holds one viewer to one open import on a connection, with 50 requests at once', async () => {
      const { opens, driver } = countingOpens()
      const { admin } = tool({ driver })
      const answers = await Promise.all(Array.from({ length: 50 }, () => admin.fetch(starting())))
      const opened = answers.filter((response) => response.status === 200)
      expect(opened).toHaveLength(1)
      // The 49 were refused before a connection was opened for them, not after.
      expect(opens.count).toBe(1)
      // And before the server was asked anything for them: the one question is the winner's,
      // for the list of databases.
      expect(opens.asked).toBe(1)
      for (const response of answers.filter((r) => r.status !== 200)) {
        expect(await refusal(response)).toEqual({
          status: 409,
          error: {
            code: 'import-open',
            // Whether the winner's import was open yet as this one was refused, or still opening.
            message: expect.stringMatching(
              /^(?:An import of yours is opening or closing on connection "main"\. Ask again in a moment\.|You already have an import open on connection "main"\. It closes by itself in about 5 minutes if nothing asks after it\. To start another now, end it in the dialog that has it\.)$/,
            ),
          },
        })
      }
      const started = (await opened[0]!.json()) as ImportStarted
      // The refused ones opened nothing: one connection has the database selected.
      await selected(1)
      await finish(admin, started.import)
      await nobodyLeft()
      // Its place is free again once it has closed.
      await begin(admin)
    })

    it('asks the server about an earlier import’s connection for the one request that got the place, of 50 at once', async () => {
      const { opens, driver } = countingOpens()
      const { admin } = tool({ driver })
      // A connection nobody has: nothing runs on it, so nothing holds a new import up.
      const previousThread = 4_000_000_000
      const answers = await Promise.all(
        Array.from({ length: 50 }, () => admin.fetch(starting({ previousThread }))),
      )
      expect(answers.filter((response) => response.status === 200)).toHaveLength(1)
      expect(answers.filter((response) => response.status === 409)).toHaveLength(49)
      expect(opens.count).toBe(1)
      // The winner's two questions: what runs on that connection, and the list of databases.
      expect(opens.asked).toBe(2)
    })

    it('says when the open import closes by itself, to a viewer who starts another', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      const refused = async () => {
        const answer = await refusal(await admin.fetch(starting()))
        expect(answer).toMatchObject({ status: 409, error: { code: 'import-open' } })
        return answer.error.message
      }
      const closesIn = (minutes: string) =>
        `You already have an import open on connection "main". It closes by itself in about ${minutes} if nothing asks after it. To start another now, end that one first.`
      expect(await refused()).toBe(closesIn('5 minutes'))
      // A refusal is no sign of life for it: the time goes on, and is rounded up.
      time.pass(60_000)
      expect(await refused()).toBe(closesIn('4 minutes'))
      time.pass(1)
      expect(await refused()).toBe(closesIn('4 minutes'))
      time.pass(179_999)
      expect(await refused()).toBe(closesIn('1 minute'))
      time.pass(59_999)
      expect(await refused()).toBe(closesIn('1 minute'))
      // Its own dialog asks after it, and the five minutes start again.
      await statusOf(admin, started.import)
      expect(await refused()).toBe(closesIn('5 minutes'))
      // A failure nobody chooses for closes it sooner than that.
      await ran(admin, started.import, ['INSERT INTO nowhere VALUES (1)'], { start: 1 })
      expect(await refused()).toBe(closesIn('2 minutes'))
      time.pass(60_001)
      expect(await refused()).toBe(closesIn('1 minute'))
      time.pass(59_999)
      await vi.waitFor(async () => expect((await optionsOf(admin)).current!.state).toBe('ended'))
      await begin(admin)
    })

    it('says an import that is still closing is, and not when it closes by itself', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const ending = admin.fetch(
        call('/import-end', { body: { connection: 'main', import: started.import } }),
      )
      // Asked in the same moment: the place is given back only once the connection has closed.
      expect(await refusal(await admin.fetch(starting()))).toEqual({
        status: 409,
        error: {
          code: 'import-open',
          message:
            'An import of yours is opening or closing on connection "main". Ask again in a moment.',
        },
      })
      expect((await ending).status).toBe(200)
      await begin(admin)
    })

    it('holds a connection to two open imports, with 50 viewers at once', async () => {
      const { opens, driver } = countingOpens()
      const { admin } = tool({ driver })
      const answers = await Promise.all(
        Array.from({ length: 50 }, (_, i) => admin.fetch(starting({ who: `viewer-${i}` }))),
      )
      const opened = answers.filter((response) => response.status === 200)
      expect(opened).toHaveLength(2)
      // The server never had more than those two connections to carry.
      expect(opens.count).toBe(2)
      for (const response of answers.filter((r) => r.status !== 200)) {
        expect(await refusal(response)).toEqual({
          status: 409,
          error: {
            code: 'import-limit',
            message:
              'Connection "main" has 2 imports open, the most it takes at once. Try again when one has ended.',
          },
        })
      }
      // Another connection has places of its own.
      await begin(admin, { connection: 'pinned' })
      await admin.close()
      await nobodyLeft()
    })

    it('takes the host’s own number of imports on a connection', async () => {
      const { admin } = tool({ imports: { perDriver: 1 } })
      await begin(admin)
      const second = await admin.fetch(starting({ who: 'bo' }))
      expect((await refusal(second)).error.code).toBe('import-limit')
    })

    it('closes an import nobody chose for within two minutes of a failure, and rolls it back', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(
        admin,
        started.import,
        ['START TRANSACTION', 'INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (1)'],
        { start: 1 },
      )
      expect((await optionsOf(admin)).current).toMatchObject({
        state: 'failed',
        pauseLeftMs: 120_000,
      })
      time.pass(119_999)
      expect((await optionsOf(admin)).current).toMatchObject({ state: 'failed', pauseLeftMs: 1 })
      time.pass(1)
      await vi.waitFor(async () =>
        expect((await optionsOf(admin)).current).toEqual({
          state: 'ended',
          done: 2,
          // Its number, and none of the server's words: those quote the file.
          failure: {
            n: 3,
            error: { errno: 1062, code: '23000', message: 'ERROR 1062 (23000)' },
            state: 'uncommitted',
          },
          inTransaction: false,
          since: 1,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
          rolledBack: true,
        }),
      )
      await gone(started.thread)
      expect(await kept()).toEqual([])
      expect(audit.at(-1)).toMatchObject({
        statement: 'import ended (pause) after statement 2',
        import: { step: 'end', thread: started.thread, why: 'pause', done: 2, rolledBack: true },
      })
    })

    it('stops that clock when a choice is made, and starts it again at the next failure', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      const twice = ['INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (1)']
      await ran(admin, started.import, twice, { start: 1 })
      time.pass(119_999)
      // A request that is refused is no choice: not for where it starts, and not for its body.
      await admin.fetch(batch(started.import, ['DO 0'], { start: 9 }))
      const wrong = await admin.fetch(
        batch(started.import, [], { start: 2, count: 2, bytes: encodeFrames(['DO 0']) }),
      )
      expect(wrong.status).toBe(400)
      expect((await optionsOf(admin)).current).toMatchObject({ state: 'failed', pauseLeftMs: 1 })
      await ran(admin, started.import, ['INSERT INTO kept VALUES (2)'], { start: 2, skip: 2 })
      time.pass(120_000)
      expect((await optionsOf(admin)).current).toMatchObject({ state: 'idle', done: 3 })
      await ran(admin, started.import, ['INSERT INTO kept VALUES (2)'], { start: 4 })
      expect((await optionsOf(admin)).current).toMatchObject({
        state: 'failed',
        pauseLeftMs: 120_000,
      })
      time.pass(120_000)
      await vi.waitFor(async () => expect((await optionsOf(admin)).current!.state).toBe('ended'))
    })

    it('leaves no timer behind an import that is ended while it waits for a choice', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (1)'],
        { start: 1 },
      )
      expect(time.waiting()).toBe(2)
      await finish(admin, started.import)
      expect(time.waiting()).toBe(0)
    })

    it('closes an import no request came for in five minutes, and rolls it back', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(admin, started.import, ['START TRANSACTION', 'INSERT INTO kept VALUES (1)'], {
        start: 1,
      })
      time.pass(299_999)
      // Asking for the dialog's first screen is no sign of life.
      expect((await optionsOf(admin)).current).toMatchObject({ state: 'idle', done: 2 })
      time.pass(1)
      await vi.waitFor(async () =>
        expect((await optionsOf(admin)).current).toMatchObject({
          state: 'ended',
          done: 2,
          rolledBack: true,
          since: 1,
        }),
      )
      await gone(started.thread)
      expect(await kept()).toEqual([])
      expect(audit.at(-1)).toMatchObject({ import: { step: 'end', why: 'idle', rolledBack: true } })
    })

    it('counts those five minutes from the last status, run or end request for it', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      time.pass(299_999)
      await statusOf(admin, started.import)
      time.pass(299_999)
      await ran(admin, started.import, ['DO 0'], { start: 1 })
      time.pass(299_999)
      expect((await optionsOf(admin)).current).toMatchObject({ state: 'idle', done: 1 })
      // Another viewer's request for it, and one with read access, are not its browser's.
      await admin.fetch(
        call(`/import-status?connection=main&import=${started.import}`, { who: 'bo' }),
      )
      await admin.fetch(call(`/import-status?connection=viewer&import=${started.import}`))
      time.pass(1)
      await vi.waitFor(async () => expect((await optionsOf(admin)).current!.state).toBe('ended'))
    })

    it('stops and closes an import that is running when nobody has asked about it for five minutes', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      const next = reading(
        await admin.fetch(
          batch(started.import, [SCAN, 'INSERT INTO kept VALUES (1)'], { start: 1 }),
        ),
      )
      expect(await next()).toMatchObject({ type: 'accepted' })
      await vi.waitFor(async () =>
        expect((await optionsOf(admin)).current).toMatchObject({ running: { n: 1 } }),
      )
      time.pass(300_000)
      const lines: (ImportLine | null)[] = []
      do lines.push(await next())
      while (lines.at(-1))
      expect(lines.filter((line) => line && line.type !== 'beat')).toEqual([
        { type: 'stopped', done: 0 },
      ])
      await vi.waitFor(async () =>
        expect((await optionsOf(admin)).current).toMatchObject({ state: 'ended', done: 0 }),
      )
      await gone(started.thread)
      expect(await kept()).toEqual([])
    })
  })

  describe('whose it is', () => {
    it('is unknown to another viewer, exactly as an id nobody has is', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const asked = (id: string, who: string) => [
        call(`/import-status?connection=main&import=${id}`, { who }),
        batch(id, ['INSERT INTO kept VALUES (1)'], { start: 1, who }),
        call('/import-end', { who, body: { connection: 'main', import: id } }),
      ]
      const unknown = await Promise.all(
        asked(NOBODYS, 'bo').map(async (request) => refusal(await admin.fetch(request))),
      )
      const anothers = await Promise.all(
        asked(started.import, 'bo').map(async (request) => refusal(await admin.fetch(request))),
      )
      expect(anothers).toEqual(unknown)
      for (const answer of unknown) {
        expect(answer).toEqual({
          status: 404,
          error: {
            code: 'unknown-import',
            message:
              'There’s no such import. It may have ended more than an hour ago, or the server has restarted since it began.',
          },
        })
      }
      // The same viewer, through another connection to the same server, has no such import either.
      const elsewhere = await admin.fetch(
        call(`/import-status?connection=pinned&import=${started.import}`),
      )
      expect(await refusal(elsewhere)).toEqual(unknown[0])
      // Nothing that isn't an id is looked up, whatever it is named like.
      const { open } = (globalThis as unknown as { [REGISTRY]: { open: Map<string, unknown> } })[
        REGISTRY
      ]
      expect(open.has(started.import)).toBe(true)
      const lookedUp = vi.spyOn(open, 'get')
      for (const id of [
        '',
        'constructor',
        '__proto__',
        started.import.toUpperCase(),
        `${started.import}0`,
        ` ${started.import}`,
      ]) {
        const odd = await admin.fetch(
          call(`/import-status?connection=main&import=${encodeURIComponent(id)}`),
        )
        expect(await refusal(odd), id).toEqual(unknown[0])
      }
      expect(lookedUp).not.toHaveBeenCalled()
      lookedUp.mockRestore()
      expect(await kept()).toEqual([])
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle', done: 0 })
    })

    it('is told to its own viewer before an import, and its id never is', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      await ran(admin, started.import, ['DO 0'], { start: 1 })
      const mine = await optionsOf(admin)
      expect(mine.current).toEqual({
        state: 'idle',
        done: 1,
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
        database: DATABASE,
      })
      expect(JSON.stringify(mine)).not.toContain(started.import)
      expect((await optionsOf(admin, 'main', 'bo')).current).toBeNull()
      expect((await optionsOf(admin, 'pinned')).current).toBeNull()
    })

    it('is found by a second tool over the same connections, which goes on with it', async () => {
      const first = tool()
      const second = tool()
      const started = await begin(first.admin)
      await ran(first.admin, started.import, ['SET @n = 5'], { start: 1 })
      expect(await statusOf(second.admin, started.import)).toMatchObject({ state: 'idle', done: 1 })
      expect((await optionsOf(second.admin)).current).toMatchObject({ state: 'idle', done: 1 })
      expect(
        (
          await ran(second.admin, started.import, ['INSERT INTO kept VALUES (@n)'], { start: 2 })
        ).at(-1),
      ).toMatchObject({ type: 'done', done: 2 })
      expect(await kept()).toEqual([5])
      // Whoever was asked last logs it.
      expect(second.audit.map((event) => event.import?.step)).toEqual(['batch', 'batch'])
      // And the places are the process's: the second tool opens no second import for the viewer.
      expect((await refusal(await second.admin.fetch(starting()))).error.code).toBe('import-open')
      expect(await finish(second.admin, started.import)).toEqual({ done: 2, rolledBack: false })
      await gone(started.thread)
    })

    it('is not found by a tool whose connection of that name leads elsewhere', async () => {
      const first = tool()
      const started = await begin(first.admin)
      const elsewhere = tool({
        connections: [
          { name: 'main', url: urlOf(key, undefined, '?connectTimeout=9000'), access: 'write' },
        ],
      })
      const asked = await elsewhere.admin.fetch(
        call(`/import-status?connection=main&import=${started.import}`),
      )
      expect((await refusal(asked)).error.code).toBe('unknown-import')
      // Nor does it count against that connection's places.
      await begin(elsewhere.admin)
    })
  })

  describe('ended from a window that doesn’t have its id', () => {
    const UNKNOWN = {
      status: 404,
      error: {
        code: 'unknown-import',
        message:
          'There’s no such import. It may have ended more than an hour ago, or the server has restarted since it began.',
      },
    }

    it.each([true, 1])(
      'is stopped, rolled back and closed as import-end does with its id (current: %s)',
      async (current) => {
        const { admin, audit } = tool()
        const started = await begin(admin)
        await ran(admin, started.import, ['START TRANSACTION', 'INSERT INTO kept VALUES (5)'], {
          start: 1,
        })
        // The window that began it is still there, and a batch of its runs.
        const next = reading(
          await admin.fetch(
            batch(started.import, [SCAN, 'INSERT INTO kept VALUES (6)'], { start: 3 }),
          ),
        )
        expect(await next()).toMatchObject({ type: 'accepted' })
        await vi.waitFor(async () =>
          expect((await statusOf(admin, started.import)).running).toMatchObject({ n: 3 }),
        )
        const ended = await admin.fetch(endingOpen({ current }))
        const answer = await ended.text()
        expect(ended.status, answer).toBe(200)
        expect(JSON.parse(answer)).toEqual({ done: 2, rolledBack: true, since: 1 })
        // Still never its id.
        expect(answer).not.toContain(started.import)
        // The other window's batch hears of it as of any end.
        expect(await next()).toEqual({ type: 'stopped', done: 2 })
        expect(await next()).toBeNull()
        await gone(started.thread)
        expect(await kept()).toEqual([])
        expect(audit.slice(-2)).toMatchObject([
          { import: { step: 'batch', start: 3, count: 2, ended: 'stopped', done: 2 } },
          {
            viewer: 'ana',
            connection: 'main',
            database: DATABASE,
            statement: 'import ended (asked) after statement 2',
            import: {
              step: 'end',
              thread: started.thread,
              why: 'asked',
              done: 2,
              rolledBack: true,
            },
          },
        ])
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'ended',
          done: 2,
          rolledBack: true,
          since: 1,
        })
        // What it was asked for: the viewer's place is free.
        await begin(admin)
      },
    )

    it('ends no other viewer’s import, and tells no one that another viewer has one', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(admin, started.import, ['START TRANSACTION', 'INSERT INTO kept VALUES (5)'], {
        start: 1,
      })
      // Another viewer, the same viewer on another connection to that server, and a tool
      // whose connection of that name leads elsewhere: none of them has it.
      expect(await refusal(await admin.fetch(endingOpen({ who: 'bo' })))).toEqual(UNKNOWN)
      expect(await refusal(await admin.fetch(endingOpen({ connection: 'pinned' })))).toEqual(
        UNKNOWN,
      )
      const elsewhere = tool({
        connections: [
          { name: 'main', url: urlOf(key, undefined, '?connectTimeout=9000'), access: 'write' },
        ],
      })
      expect(await refusal(await elsewhere.admin.fetch(endingOpen()))).toEqual(UNKNOWN)
      // It is as it was, its transaction with it.
      expect(await doing(started.thread)).toBe('Sleep')
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'idle',
        done: 2,
        inTransaction: true,
      })
      expect((await ran(admin, started.import, ['COMMIT'], { start: 3 })).at(-1)).toMatchObject({
        type: 'done',
      })
      expect(await kept()).toEqual([5])
      expect(audit.filter((event) => event.import?.step === 'end')).toEqual([])
    })

    it('is refused to its own viewer with read access, signed out, without the header, and from another site', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      // The host gives this viewer less than the connection has: the same viewer, the same import.
      const { admin: narrowed } = tool({ authorize: () => ({ id: 'ana', access: () => 'read' }) })
      expect(await refusal(await narrowed.fetch(endingOpen()))).toMatchObject({
        status: 403,
        error: { code: 'read-only' },
      })
      expect((await refusal(await admin.fetch(endingOpen({ who: null })))).status).toBe(401)
      expect(await refusal(await admin.fetch(endingOpen({ header: false })))).toMatchObject({
        status: 403,
        error: { code: 'missing-header' },
      })
      const foreign = endingOpen()
      foreign.headers.set('origin', 'https://elsewhere.example')
      expect(await refusal(await admin.fetch(foreign))).toMatchObject({
        status: 403,
        error: { code: 'cross-origin' },
      })
      expect(await doing(started.thread)).toBe('Sleep')
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle', done: 0 })
    })

    it('answers as for an import nobody has when none is open: before the first, and once the last has ended', async () => {
      const { admin } = tool()
      const unknown = await refusal(
        await admin.fetch(call('/import-end', { body: { connection: 'main', import: NOBODYS } })),
      )
      expect(unknown).toEqual(UNKNOWN)
      expect(await refusal(await admin.fetch(endingOpen()))).toEqual(unknown)
      const started = await begin(admin)
      await finish(admin, started.import)
      // How that one ended is told for its id, and by import-options: there is none to end.
      expect(await refusal(await admin.fetch(endingOpen()))).toEqual(unknown)
    })

    it('takes an id or "current" for the import, never both, and nothing else for "current"', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const both = call('/import-end', {
        body: { connection: 'main', import: started.import, current: true },
      })
      const asked = [
        both,
        ...[false, 0, 2, '1', 'true', null, [1], {}].map((current) => endingOpen({ current })),
      ]
      for (const request of asked) {
        expect(await refusal(await admin.fetch(request))).toEqual({
          status: 400,
          error: {
            code: 'bad-request',
            message:
              'To end your open import on the connection without its id, send "current": true and no "import"; with its id, send "import" alone.',
          },
        })
      }
      expect(await doing(started.thread)).toBe('Sleep')
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'idle', done: 0 })
    })
  })

  describe('ended', () => {
    it('stops the statement that runs, rolls back what the file left open, and says how far it got', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(admin, started.import, ['START TRANSACTION', 'INSERT INTO kept VALUES (5)'], {
        start: 1,
      })
      const next = reading(
        await admin.fetch(
          batch(started.import, [SCAN, 'INSERT INTO kept VALUES (6)'], { start: 3 }),
        ),
      )
      expect(await next()).toMatchObject({ type: 'accepted' })
      await vi.waitFor(async () =>
        expect((await statusOf(admin, started.import)).running).toMatchObject({ n: 3 }),
      )
      expect(await finish(admin, started.import)).toEqual({ done: 2, rolledBack: true, since: 1 })
      expect(await next()).toEqual({ type: 'stopped', done: 2 })
      expect(await next()).toBeNull()
      await gone(started.thread)
      expect(await kept()).toEqual([])
      expect(audit.slice(-2)).toMatchObject([
        { import: { step: 'batch', start: 3, count: 2, ended: 'stopped', done: 2 } },
        {
          statement: 'import ended (asked) after statement 2',
          import: { step: 'end', why: 'asked', done: 2, rolledBack: true },
        },
      ])
    })

    it('takes no batch whose body arrives after it has ended', async () => {
      const { admin } = tool()
      const started = await begin(admin)
      const late = held(encodeFrames(['INSERT INTO kept VALUES (1)']))
      const sent = admin.fetch(batch(started.import, [], { start: 1, count: 1, bytes: late.body }))
      await vi.waitFor(() => expect(late.state.asked).toBe(true))
      expect(await finish(admin, started.import)).toEqual({ done: 0, rolledBack: false })
      late.release()
      expect(await refusal(await sent)).toEqual({
        status: 409,
        error: { code: 'import-ended', message: 'The import has ended.' },
      })
      expect(await kept()).toEqual([])
    })

    it('is remembered for an hour by how it ended, and answers the same when asked again', async () => {
      const time = handClock()
      setImportClock(time.clock)
      const { admin } = tool()
      const started = await begin(admin)
      await ran(admin, started.import, ['START TRANSACTION', 'INSERT INTO kept VALUES (5)'], {
        start: 1,
      })
      const ended = await finish(admin, started.import)
      expect(ended).toEqual({ done: 2, rolledBack: true, since: 1 })
      const status = {
        state: 'ended',
        done: 2,
        inTransaction: false,
        since: 1,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
        database: DATABASE,
        rolledBack: true,
      }
      time.pass(3_599_999)
      expect(await statusOf(admin, started.import)).toEqual(status)
      // Only by its own id: another is as unknown as ever.
      const other = await admin.fetch(call(`/import-status?connection=main&import=${NOBODYS}`))
      expect((await refusal(other)).error.code).toBe('unknown-import')
      expect(await finish(admin, started.import)).toEqual(ended)
      const options = await optionsOf(admin)
      expect(options.current).toEqual(status)
      expect(JSON.stringify(options)).not.toContain(started.import)
      const more = await admin.fetch(batch(started.import, ['COMMIT'], { start: 3 }))
      expect((await refusal(more)).error.code).toBe('import-ended')
      // Still nobody else's.
      const anothers = await admin.fetch(
        call(`/import-status?connection=main&import=${started.import}`, { who: 'bo' }),
      )
      expect((await refusal(anothers)).error.code).toBe('unknown-import')
      time.pass(1)
      expect((await optionsOf(admin)).current).toBeNull()
      const late = await admin.fetch(
        call(`/import-status?connection=main&import=${started.import}`),
      )
      expect((await refusal(late)).error.code).toBe('unknown-import')
    })

    it('is ended by the tool’s close(), running or not, and logged as closed', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      const idle = await begin(admin, { who: 'bo' })
      const next = reading(
        await admin.fetch(
          batch(started.import, [SCAN, 'INSERT INTO kept VALUES (1)'], { start: 1 }),
        ),
      )
      expect(await next()).toMatchObject({ type: 'accepted' })
      await vi.waitFor(async () =>
        expect((await statusOf(admin, started.import)).running).toMatchObject({ n: 1 }),
      )
      await admin.close()
      expect(await next()).toEqual({ type: 'stopped', done: 0 })
      await gone(started.thread)
      await gone(idle.thread)
      expect(await kept()).toEqual([])
      const ends = audit.filter((event) => event.import?.step === 'end')
      expect(ends.map((event) => [event.viewer, event.import])).toEqual(
        expect.arrayContaining([
          ['ana', expect.objectContaining({ why: 'closed', thread: started.thread })],
          ['bo', expect.objectContaining({ why: 'closed', thread: idle.thread })],
        ]),
      )
    })

    it('leaves another tool’s imports open when one tool closes', async () => {
      const first = tool()
      const second = tool()
      const started = await begin(first.admin)
      // The second has the import code loaded, and an import of its own to end.
      const own = await begin(second.admin, { who: 'bo' })
      await second.admin.close()
      await gone(own.thread)
      expect(await statusOf(first.admin, started.import)).toMatchObject({ state: 'idle' })
      expect(
        (await ran(first.admin, started.import, ['INSERT INTO kept VALUES (1)'], { start: 1 })).at(
          -1,
        ),
      ).toMatchObject({ type: 'done' })
    })

    it('keeps no import that opens across the tool’s close()', async () => {
      let reached!: () => void
      const selected = new Promise<void>((resolve) => (reached = resolve))
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      // An import that has its database selected, and then waits to be let on.
      const { admin } = tool({
        driver: (connection) => {
          const driver = openDriver(connection)
          const open = driver.importer!.bind(driver)
          driver.importer = async (options) => {
            const importer = await open(options)
            const use = importer.use.bind(importer)
            importer.use = async (database) => {
              const session = await use(database)
              reached()
              await gate
              return session
            }
            return importer
          }
          return driver
        },
      })
      const opening = admin.fetch(starting())
      await selected
      await admin.close()
      release()
      expect(await refusal(await opening)).toEqual({
        status: 409,
        error: { code: 'closed', message: 'The tool was closed while the import opened.' },
      })
      await nobodyLeft()
      expect((await optionsOf(admin)).current).toBeNull()
      // Its place was given back, and the tool opens imports again.
      await begin(admin)
    })

    it('is over, and says so, when the server drops its connection while it waits', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(admin, started.import, ['START TRANSACTION', 'INSERT INTO kept VALUES (1)'], {
        start: 1,
      })
      await root.query(`KILL ${started.thread}`)
      await vi.waitFor(async () =>
        expect((await optionsOf(admin)).current).toEqual({
          state: 'lost',
          done: 2,
          inTransaction: false,
          since: 1,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: DATABASE,
          rolledBack: true,
        }),
      )
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'lost', done: 2 })
      expect(await kept()).toEqual([])
      expect(audit.at(-1)).toMatchObject({ import: { step: 'end', why: 'lost', rolledBack: true } })
      // Its place is free.
      await begin(admin)
    })

    it('is over when the server drops its connection under a statement, which is then in doubt', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      const next = reading(
        await admin.fetch(batch(started.import, ['DO 0', SCAN, 'DO 0'], { start: 1 })),
      )
      expect(await next()).toMatchObject({ type: 'accepted' })
      expect(await next()).toMatchObject({ type: 'statement', n: 1 })
      await vi.waitFor(async () =>
        expect((await statusOf(admin, started.import)).running).toMatchObject({ n: 2 }),
      )
      await root.query(`KILL ${started.thread}`)
      expect(await next()).toEqual({ type: 'lost', done: 1, doubt: 2 })
      expect(await next()).toBeNull()
      await vi.waitFor(async () =>
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'lost',
          done: 1,
          doubt: 2,
        }),
      )
      expect(audit.slice(-2)).toMatchObject([
        { import: { step: 'batch', ended: 'lost', done: 1 } },
        { import: { step: 'end', why: 'lost', done: 1, doubt: 2 } },
      ])
    })
  })

  describe('in the audit log', () => {
    it('has every statement before the first of its batch is sent, and the batch’s result after', async () => {
      const seen: { event: AuditEvent; rows: number }[] = []
      const { admin } = tool({
        // What the database held a moment after each event was handed over: a batch that
        // didn't wait for its event to be written would have run by then.
        audit: async (event) => {
          await sleep(150)
          seen.push({ event, rows: Number(await value('SELECT COUNT(*) FROM kept')) })
        },
      })
      const started = await begin(admin)
      const hidden = `/* ${'padding '.repeat(640)} */ DROP TABLE IF EXISTS never_there`
      const data = `INSERT INTO kept VALUES ${Array.from({ length: 400 }, (_, i) => `(${i + 100})`).join(',')}`
      await ran(admin, started.import, ['INSERT INTO kept VALUES (1)', hidden, data], { start: 1 })
      const [start, before, after] = seen
      expect(seen).toHaveLength(3)
      expect(start!.event.import).toMatchObject({ step: 'start' })
      // Written, and waited for, before anything of the batch ran.
      expect(before!.rows).toBe(0)
      expect(before!.event).toMatchObject({
        viewer: 'ana',
        connection: 'main',
        database: DATABASE,
        action: 'import',
        import: { step: 'batch', thread: started.thread, start: 1, count: 3 },
      })
      expect(before!.event.import).not.toHaveProperty('ended')
      const sha256 = createHash('sha256').update(data).digest('hex')
      expect(before!.event.statement).toBe(
        `INSERT INTO kept VALUES (1);\n${hidden};\n${data.slice(0, 256)} … [${data.length} bytes, sha256 ${sha256}] … ${data.slice(-256)};\n`,
      )
      expect(after!.rows).toBe(401)
      expect(after!.event).toMatchObject({
        statement: 'statements 1 to 3 of the import: done',
        rows: 401,
        durationMs: expect.any(Number),
        import: {
          step: 'batch',
          thread: started.thread,
          start: 1,
          count: 3,
          ended: 'done',
          done: 3,
        },
      })
      expect(after!.event).not.toHaveProperty('error')
    })

    it('names the table of a long INSERT the server ran, whatever white space hides it in the file', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      // Every kind the server skips, 300 characters of it before and between the words.
      const gap = ' \t\n\r\f\v'.repeat(50)
      const rows = Array.from({ length: 400 }, (_, i) => `(${i + 1})`).join(',')
      const padded = `${gap}INSERT${gap}IGNORE${gap}INTO${gap}\`${DATABASE}\`${gap}.${gap}kept${gap}VALUES ${rows}${gap}`
      const lines = await ran(admin, started.import, [padded], { start: 1 })
      // The server read it as the log says: the rows are in that table.
      expect(lines.at(-1)).toEqual({ type: 'done', done: 1, inTransaction: false })
      expect(await kept()).toHaveLength(400)
      const sha256 = createHash('sha256').update(padded).digest('hex')
      const opening = `INSERT IGNORE INTO \`${DATABASE}\`.kept VALUES (1),(2),`
      expect(audit.at(-2)!.statement.startsWith(opening)).toBe(true)
      expect(audit.at(-2)!.statement).toContain(` … [${padded.length} bytes, sha256 ${sha256}] … `)
      expect(audit.at(-2)!.statement.endsWith(',(399),(400);\n')).toBe(true)
      expect(audit.at(-2)!.statement.length).toBeLessThan(700)
    })

    it('has a long INSERT whole when one of its values is read from elsewhere, and the rows of one that only stores are left out', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      const rows = (from: number) =>
        Array.from({ length: 200 }, (_, i) => `(${from + i})`).join(',')
      const reads = `INSERT INTO kept VALUES ${rows(1)},((SELECT 1000 + COUNT(*) FROM mysql.user WHERE 1 = 0)),${rows(201)}`
      const stores = `INSERT INTO kept VALUES ${rows(2001)},(3000),${rows(2201)}`
      const lines = await ran(admin, started.import, [reads, stores], { start: 1 })
      expect(lines.at(-1)).toEqual({ type: 'done', done: 2, inTransaction: false })
      // The server read the other table: its answer is a row.
      expect(await kept()).toContain(1000)
      const logged = audit.at(-2)!.statement
      expect(logged.startsWith(`${reads};\nINSERT INTO kept VALUES (2001),(2002),`)).toBe(true)
      expect(logged).not.toContain('(3000)')
      expect(logged.endsWith(',(2399),(2400);\n')).toBe(true)
    })

    it('has a long INSERT whole when the file’s character set could end one of its strings early, and nothing of it runs', async () => {
      await root.query('DROP TABLE IF EXISTS said')
      await root.query('CREATE TABLE said (id INTEGER, v VARCHAR(190), w VARCHAR(190))')
      try {
        const { admin, audit } = tool()
        const started = await begin(admin)
        const pad = "(0,'pad','pad'),".repeat(100)
        // Read as UTF-8, the second row is two values, the second a string that goes on to the
        // quote behind the dashes. Read as GBK, 中's last byte and the backslash are one
        // character: the string ends at the next quote, a SELECT follows, the rest is a comment.
        const hides = `INSERT INTO said VALUES ${pad}(1,'中\\', (SELECT CURRENT_USER())) -- ')\n,${pad}(2,'','')`
        // The batch ends where the character set changes how the file is read: the next is sent
        // under it.
        expect(
          (await ran(admin, started.import, ['SET NAMES gbk', hides], { start: 1 })).at(-2),
        ).toMatchObject({ type: 'mode', after: 1, characterSet: 'gbk' })
        const lines = await ran(admin, started.import, [hides], { start: 2 })
        // So the import doesn't send it, and says so: the server has changed nothing.
        expect(lines.at(-1)).toEqual({
          type: 'failed',
          n: 2,
          error: {
            errno: 1235,
            code: '42000',
            message: expect.stringContaining('So the statement was not sent'),
            unsent: true,
          },
          state: 'committed',
          done: 1,
        })
        // No row of it is there, the one the SELECT would have filled with root@… among them.
        expect(Number(await value('SELECT COUNT(*) FROM said'))).toBe(0)
        // Logged before it was refused, and whole: what it would have read is in the log.
        expect(audit.at(-2)!.statement).toBe(`${hides};\n`)
      } finally {
        await root.query('DROP TABLE said')
      }
    })

    it('spreads a long batch over events of about 32 KiB that name their statements', async () => {
      const { admin, audit } = tool()
      const started = await begin(admin)
      await ran(
        admin,
        started.import,
        ['INSERT INTO kept VALUES (1)', 'INSERT INTO kept VALUES (1)'],
        {
          start: 1,
        },
      )
      // Statement 2 is left out, among 30 others of 4 KB each.
      const statements = Array.from({ length: 30 }, (_, i) => `/* ${'x'.repeat(4_000)} */ DO ${i}`)
      audit.length = 0
      await ran(admin, started.import, statements, { start: 2, skip: 2 })
      const parts = audit.filter((event) => event.import?.step === 'batch' && !event.import.ended)
      expect(parts.length).toBeGreaterThan(3)
      for (const part of parts) expect(part.statement.length).toBeLessThanOrEqual(32_768)
      expect(parts.map((part) => part.statement).join('')).toBe(
        statements.map((statement) => `${statement};\n`).join(''),
      )
      // The first names the statement left out; each starts where the last ended.
      const said = parts.map(
        (part) => part.import as { start: number; count: number; skip?: number },
      )
      expect(said[0]).toMatchObject({ start: 2, skip: 2 })
      expect(said.slice(1).every((part) => part.skip === undefined)).toBe(true)
      let next = 3
      for (const [i, part] of said.entries()) {
        expect(part.start).toBe(i === 0 ? 2 : next)
        next += part.count
      }
      expect(next).toBe(33)
      expect(audit.at(-1)).toMatchObject({
        import: { step: 'batch', start: 2, count: 30, skip: 2, ended: 'done', done: 32 },
      })
    })
  })
})

describe('the handler’s own code', () => {
  it('names the import endpoints’ module only to load it later, and for its types', () => {
    const source = readFileSync(new URL('../src/handler.ts', import.meta.url), 'utf8')
    const named = source.split('\n').filter((line) => line.includes('./import/'))
    expect(named).toEqual([
      "import type * as ImportApi from './import/api.ts'",
      "  const imports = () => (importApi ??= import('./import/api.ts'))",
    ])
    const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    for (const line of index.split('\n').filter((l) => l.includes('./import/'))) {
      expect(line).toMatch(/^} from '\.\/import\/protocol\.ts'$/)
    }
    expect(index).toMatch(/export type \{[^}]*\} from '\.\/import\/protocol\.ts'/)
  })
})

/*
 * What a server can't be made to do on demand: a scripted connection in the importer's place.
 */
describe('the import API, on a connection that goes at the worst moment', () => {
  const SESSION: ImportSession = {
    inTransaction: false,
    noBackslashEscapes: false,
    ansiQuotes: false,
    database: 'shop',
    characterSet: 'utf8mb4',
  }
  const gone = new ConnectionError('The import’s connection was lost: read ECONNRESET')

  interface Script {
    /** What each statement answers, by its text; a function is called for it. */
    run: Record<string, ImportResult | (() => Promise<ImportResult>)>
    state?: () => Promise<ImportSession>
    end?: Importer['end']
    /** The session as the import opens, when it isn't SESSION. */
    opened?: ImportSession
    /** The server, when it isn't MySQL. */
    product?: 'MySQL' | 'MariaDB'
  }

  /** A tool whose one connection hands out importers that follow `script`. */
  function scripted(script: Script, slowAudit?: (event: AuditEvent) => Promise<void>) {
    const audit: AuditEvent[] = []
    const calls = { state: 0, end: 0, opened: 0 }
    const importer: Importer = {
      target: { product: script.product ?? 'MySQL', version: '8.4.3', thread: 41, sqlMode: '' },
      use: async () => script.opened ?? SESSION,
      run: async (sql) => {
        const answer = Object.hasOwn(script.run, sql) ? script.run[sql]! : null
        if (!answer) throw new Error(`not in the script: ${sql}`)
        return typeof answer === 'function' ? answer() : answer
      },
      state: async () => {
        calls.state += 1
        return script.state ? script.state() : SESSION
      },
      stop: async () => {},
      end: async () => {
        calls.end += 1
        return script.end ? script.end() : { transaction: 'none', inDoubt: false }
      },
      onLost: () => {},
    }
    const driver = {
      kind: 'mysql',
      info: async () => ({ product: 'MySQL', version: '8.4.3', database: 'shop' }),
      query: async () => ({ rows: [['shop']] }),
      importer: async () => {
        calls.opened += 1
        return importer
      },
      close: async () => {},
    } as unknown as Driver
    const admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: 'mysql://scripted.example/shop', access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      driver: () => driver,
      audit: async (event) => {
        await slowAudit?.(event)
        audit.push(event)
      },
      ui: false,
    })
    admins.push(admin)
    return { admin, audit, calls }
  }

  async function begin(admin: DbAdmin): Promise<ImportStarted> {
    const response = await admin.fetch(
      call('/import-start', {
        body: { connection: 'main', database: 'shop', confirm: 'shop', file: FILE },
      }),
    )
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json()) as ImportStarted
  }

  const statusOf = async (admin: DbAdmin, id: string) =>
    (await (
      await admin.fetch(call(`/import-status?connection=main&import=${id}`))
    ).json()) as ImportStatus

  const RAN = { affected: 1, warnings: 0, rows: 0 }

  it('opens no import beside an earlier one’s connection when the server’s answer about it can’t be read', async () => {
    // This connection answers every question with a name, where a count was asked for.
    const { admin, calls } = scripted({ run: {} })
    const refused = await admin.fetch(
      call('/import-start', {
        body: {
          connection: 'main',
          database: 'shop',
          confirm: 'shop',
          file: FILE,
          previousThread: 7,
        },
      }),
    )
    expect((await refusal(refused)).error.code).toBe('import-thread')
    expect(calls.opened).toBe(0)
    // Without an earlier one to ask about, nothing is asked.
    await begin(admin)
    expect(calls.opened).toBe(1)
  })

  it('counts a statement the server answered for though the connection went right after', async () => {
    const { admin, audit } = scripted({
      run: { 'INSERT 1': { ...RAN, ...SESSION }, 'INSERT 2': { ...RAN, lost: gone } },
      end: async () => ({ transaction: 'abandoned', inDoubt: false }),
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['INSERT 1', 'INSERT 2', 'INSERT 3'], { start: 1 })),
    )
    expect(lines.slice(1)).toEqual([
      { type: 'statement', n: 1, ...RAN, ms: expect.any(Number) },
      { type: 'statement', n: 2, ...RAN, ms: expect.any(Number) },
      { type: 'lost', done: 2 },
    ])
    await vi.waitFor(async () =>
      expect(await statusOf(admin, started.import)).toEqual({
        state: 'lost',
        done: 2,
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
        database: 'shop',
      }),
    )
    expect(audit.slice(-2)).toMatchObject([
      { rows: 2, error: gone.message, import: { step: 'batch', ended: 'lost', done: 2 } },
      { import: { step: 'end', why: 'lost', done: 2, rolledBack: false } },
    ])
  })

  it('puts a statement that got no answer in doubt only when the connection’s end says so', async () => {
    for (const inDoubt of [true, false]) {
      const { admin } = scripted({
        run: {
          'INSERT 1': { ...RAN, ...SESSION },
          'INSERT 2': async () => {
            throw gone
          },
        },
        end: async () => ({ transaction: 'abandoned', inDoubt }),
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['INSERT 1', 'INSERT 2'], { start: 1 })),
      )
      expect(lines.at(-1)).toEqual({ type: 'lost', done: 1, ...(inDoubt ? { doubt: 2 } : {}) })
      await admin.close()
    }
  })

  it('never calls a transaction kept that went with its connection', async () => {
    const open = { ...SESSION, inTransaction: true }
    const { admin } = scripted({
      run: { BEGIN: { ...RAN, ...open }, 'INSERT 1': { ...RAN, ...open } },
      end: async () => ({ transaction: 'abandoned', inDoubt: false }),
    })
    const started = await begin(admin)
    await linesOf(await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 1'], { start: 1 })))
    const ended = await admin.fetch(
      call('/import-end', { body: { connection: 'main', import: started.import } }),
    )
    expect(await ended.json()).toEqual({ done: 2, rolledBack: true, since: 1 })
  })

  it('counts what a refused statement left open as undone when the connection went before it could say', async () => {
    const { admin, calls } = scripted({
      run: {
        'INSERT 1': { ...RAN, ...SESSION },
        'INSERT 2': { error: { errno: 1062, code: '23000', message: 'Duplicate entry' } },
      },
      state: async () => {
        throw gone
      },
      end: async () => ({ transaction: 'abandoned', inDoubt: false }),
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['INSERT 1', 'INSERT 2'], { start: 1 })),
    )
    // The statement was answered for, as refused: it is not in doubt.
    expect(lines.at(-1)).toEqual({ type: 'lost', done: 1 })
    expect(calls.state).toBe(1)
    await vi.waitFor(async () =>
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'lost',
        rolledBack: true,
      }),
    )
  })

  it('takes a transaction already open as the import begins to hold everything from statement 1', async () => {
    const open = { ...SESSION, inTransaction: true }
    const { admin } = scripted({
      opened: open,
      run: {
        'INSERT 1': { ...RAN, ...open },
        'INSERT 2': { error: { errno: 1213, code: '40001', message: 'Deadlock found' } },
      },
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['INSERT 1', 'INSERT 2'], { start: 1 })),
    )
    // What opened it is nothing the import saw: it can't be opened again as it was.
    expect(lines.at(-1)).toMatchObject({
      type: 'failed',
      n: 2,
      state: 'rolled-back',
      done: 0,
      since: 1,
      ended: true,
    })
  })

  it('takes a lock wait that ran out for a rollback when the transaction is gone after it', async () => {
    const open = { ...SESSION, inTransaction: true }
    const { admin } = scripted({
      run: {
        BEGIN: { ...RAN, ...open },
        'INSERT 2': {
          error: { errno: 1205, code: 'HY000', message: 'Lock wait timeout exceeded' },
        },
      },
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2'], { start: 1 })),
    )
    expect(lines.at(-1)).toMatchObject({
      type: 'failed',
      n: 2,
      state: 'rolled-back',
      done: 0,
      since: 1,
    })
  })

  it.each([
    { errno: 1205, code: 'HY000', message: 'Lock wait timeout exceeded' },
    { errno: 1213, code: '40001', message: 'Deadlock found' },
    { errno: 1206, code: 'HY000', message: 'The total number of locks exceeds' },
  ])(
    'takes no error’s number for a rollback under a CALL, and ends the import: the CALL may have committed first ($errno)',
    async (error) => {
      const open = { ...SESSION, inTransaction: true }
      const { admin } = scripted({
        run: { BEGIN: { ...RAN, ...open }, 'CALL tidy()': { error } },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'CALL tidy()'], { start: 1 })),
      )
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 2,
        error,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
    },
  )

  it.each([
    [
      'MySQL',
      'ALTER TABLE t ADD c int',
      { errno: 1060, code: '42S21', message: "Duplicate column name 'c'" },
    ],
    [
      'MySQL',
      'LOCK TABLES t WRITE',
      { errno: 1146, code: '42S02', message: "Table 'shop.t' doesn't exist" },
    ],
    [
      'MariaDB',
      'CREATE TABLE t (n int)',
      { errno: 1050, code: '42S01', message: "Table 't' already exists" },
    ],
    // Each server's own numbers, on that server.
    [
      'MySQL',
      'DROP TABLE p',
      {
        errno: 3730,
        code: 'HY000',
        message: "Cannot drop table 'p' referenced by a foreign key constraint",
      },
    ],
    ['MariaDB', 'DROP VIEW v', { errno: 4092, code: '42S02', message: "Unknown VIEW: 'shop.v'" }],
  ] as const)(
    'says what ran before is kept after a statement that commits first and fails with an error only its own work gives, after that commit: %s %s',
    async (product, statement, error) => {
      const open = { ...SESSION, inTransaction: true }
      const { admin } = scripted({
        product,
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          [statement]: { error },
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2', statement], { start: 1 })),
      )
      // Its error came after its commit: nothing is to be sent a second time.
      expect(lines.at(-1)).toEqual({ type: 'failed', n: 3, error, state: 'committed', done: 2 })
      expect(await statusOf(admin, started.import)).toMatchObject({ state: 'failed', done: 2 })
    },
  )

  it.each([
    // What a server in a cluster answers when the others refuse the commit: Galera, then MySQL's own.
    ['ALTER TABLE t ADD c int', { errno: 1213, code: '40001', message: 'Deadlock found' }],
    ['CREATE TABLE t (n int)', { errno: 3101, code: '40000', message: 'Plugin instructed' }],
    ['DROP TABLE t', { errno: 1213, code: '40001', message: 'Deadlock found' }],
  ])(
    'calls nothing kept, and nothing rolled back, when a statement that commits first fails as that commit would: %s',
    async (statement, error) => {
      const open = { ...SESSION, inTransaction: true }
      const { admin } = scripted({
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          [statement]: { error },
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2', statement], { start: 1 })),
      )
      // The commit failed and all is undone, or it held and the statement's own work failed.
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 3,
        error,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
    },
  )

  it.each([
    // The engine's commit failed (MySQL and MariaDB, and MariaDB's Galera past its write-set
    // limits); MySQL's replication hook refused it (group replication, semi-sync).
    [
      'CREATE TABLE t (n int)',
      { errno: 1180, code: 'HY000', message: 'Got error 1 during COMMIT' },
    ],
    [
      'ALTER TABLE t ADD c int',
      {
        errno: 3100,
        code: 'HY000',
        message: "Error on observer while running replication hook 'before_commit'.",
      },
    ],
    // The commit waited for another session's FLUSH TABLES WITH READ LOCK (MariaDB's BACKUP
    // STAGE too): past lock_wait_timeout, cut short by KILL QUERY, which the import itself
    // sends at its time limit and at a stop, or by MariaDB's max_statement_time.
    ['TRUNCATE t', { errno: 1205, code: 'HY000', message: 'Lock wait timeout exceeded' }],
    [
      'LOCK TABLES t WRITE',
      { errno: 1317, code: '70100', message: 'Query execution was interrupted' },
    ],
    [
      'DROP TABLE t',
      {
        errno: 1969,
        code: '70100',
        message: 'Query execution was interrupted (max_statement_time exceeded)',
      },
    ],
    // The server went read-only while the transaction was open: its commit is refused.
    [
      'RENAME TABLE t TO u',
      {
        errno: 1290,
        code: 'HY000',
        message: 'The MySQL server is running with the --read-only option',
      },
    ],
  ])(
    'calls nothing kept, and nothing rolled back, when a statement that commits first fails with an error its commit gives: %s',
    async (statement, error) => {
      const open = { ...SESSION, inTransaction: true }
      const { admin } = scripted({
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          [statement]: { error },
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2', statement], { start: 1 })),
      )
      // Each server undoes the transaction when its commit fails so: what ran is not kept.
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 3,
        error,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
    },
  )

  it.each([
    // MariaDB's Galera, when the transaction is past wsrep_max_ws_size or its provider fails it.
    [
      'MariaDB',
      'CREATE TABLE c (i int)',
      { errno: 1105, code: 'HY000', message: 'Maximum writeset size exceeded' },
    ],
    [
      'MariaDB',
      'ALTER TABLE t ADD c int',
      {
        errno: 1235,
        code: '42000',
        message: "This version of MariaDB doesn't yet support 'this'",
      },
    ],
    [
      'MariaDB',
      'DROP TABLE t',
      {
        errno: 1047,
        code: '08S01',
        message: 'WSREP has not yet prepared node for application use',
      },
    ],
    // The binary log couldn't be written or read at the commit (MariaDB's group commit).
    [
      'MariaDB',
      'TRUNCATE t',
      {
        errno: 1026,
        code: 'HY000',
        message: "Error writing file 'binlog.000001' (Errcode: 28)",
      },
    ],
    [
      'MySQL',
      'LOCK TABLES t WRITE',
      {
        errno: 1024,
        code: 'HY000',
        message: "Error reading file 'binlog.000001' (Errcode: 5)",
      },
    ],
    // A file the server couldn't make: MariaDB says it of ALTER DATABASE, and of a binary log.
    [
      'MariaDB',
      'ALTER DATABASE gone CHARACTER SET utf8mb4',
      {
        errno: 1,
        code: 'HY000',
        message: "Can't create/write to file './gone/db.opt' (Errcode: 2)",
      },
    ],
    // No commit was seen to give it, nor a statement after one.
    [
      'MySQL',
      'TRUNCATE t',
      { errno: 1206, code: 'HY000', message: 'The total number of locks exceeds' },
    ],
    // One server's number after its commit is another's on the other server.
    [
      'MariaDB',
      'DROP TABLE p',
      {
        errno: 3730,
        code: 'HY000',
        message: "Cannot drop table 'p' referenced by a foreign key constraint",
      },
    ],
    ['MySQL', 'DROP VIEW v', { errno: 4092, code: '42S02', message: "Unknown VIEW: 'shop.v'" }],
    ['MySQL', 'CREATE TABLE t (n int)', { errno: 9999, code: 'HY000', message: 'No such error' }],
  ] as const)(
    'calls nothing kept, and nothing rolled back, when a statement that commits first fails with an error not known to come only after that commit: %s %s',
    async (product, statement, error) => {
      const open = { ...SESSION, inTransaction: true }
      const { admin } = scripted({
        product,
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          [statement]: { error },
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2', statement], { start: 1 })),
      )
      // The commit may be what failed, and the server undid the transaction: it isn't known.
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 3,
        error,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
    },
  )

  it('never calls a transaction kept that is gone after a statement that can’t have committed it', async () => {
    const open = { ...SESSION, inTransaction: true }
    // "The total number of locks exceeds the lock table size": the server undoes everything.
    const full = { errno: 1206, code: 'HY000', message: 'The total number of locks exceeds' }
    const { admin } = scripted({
      run: {
        BEGIN: { ...RAN, ...open },
        'INSERT 2': { ...RAN, ...open },
        'UPDATE t SET v = 1': { error: full },
      },
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(
        batch(started.import, ['BEGIN', 'INSERT 2', 'UPDATE t SET v = 1'], { start: 1 }),
      ),
    )
    expect(lines.at(-1)).toEqual({
      type: 'failed',
      n: 3,
      error: full,
      state: 'rolled-back',
      done: 0,
      since: 1,
    })
  })

  it('takes a statement that may have committed at its word, when the error names no rollback', async () => {
    const open = { ...SESSION, inTransaction: true }
    const { admin } = scripted({
      run: {
        BEGIN: { ...RAN, ...open },
        'CREATE TABLE t (n int)': {
          error: { errno: 1050, code: '42S01', message: 'Table already exists' },
        },
      },
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['BEGIN', 'CREATE TABLE t (n int)'], { start: 1 })),
    )
    expect(lines.at(-1)).toMatchObject({ type: 'failed', n: 2, state: 'committed', done: 1 })
    expect(lines.at(-1)).not.toHaveProperty('since')
  })

  describe('after a statement that failed and left no transaction where one was open', () => {
    const open = { ...SESSION, inTransaction: true }
    const error = { errno: 1062, code: '23000', message: 'Duplicate entry' }

    /** The last line of BEGIN, INSERT 2 and `statement`, which fails as the server closes the transaction. */
    async function after(statement: string) {
      const { admin } = scripted({
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          [statement]: { error },
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2', statement], { start: 1 })),
      )
      return { admin, started, line: lines.at(-1) }
    }

    it.each([
      'CALL tidy()',
      'EXECUTE s',
      'SET STATEMENT max_statement_time = 9 FOR CALL tidy()',
      'BEGIN NOT ATOMIC ROLLBACK; SIGNAL SQLSTATE VALUE "23000"; END',
      'COMMIT',
      'ROLLBACK',
      'START TRANSACTION',
      'SET autocommit = 1',
      'UNLOCK TABLES',
      'XA COMMIT "x"',
      'ANALYZE TABLE t',
      'LOAD DATA INFILE "f" INTO TABLE t',
      // No commit comes with these: the table is the session's own.
      'CREATE TEMPORARY TABLE t (n int)',
      'CREATE OR REPLACE TEMPORARY TABLE t (n int)',
      'DROP TEMPORARY TABLE t',
      // A loadable function, which MySQL says it commits nothing for.
      'CREATE AGGREGATE FUNCTION f RETURNS INT SONAME "f.so"',
      // Not the words they start like, and not the server's first word after a comment.
      'CREATED TABLE t (n int)',
      'CREATE TABLES t (n int)',
      'CREATE TABLE t (n int)',
      'DROPTABLE t',
      'TRUNCATED t',
      'LOCK INSTANCE FOR BACKUP',
      'ALTER INSTANCE ROTATE INNODB MASTER KEY',
      'RENAME t TO u',
      '/* c */ CREATE TABLE t (n int)',
      '-- c\nDROP TABLE t',
      'CREATE /* c */ TABLE t (n int)',
      'CREATE DEFINER = `a`@`b`/**/PROCEDURE p() SELECT 1',
      '(CREATE TABLE t (n int))',
    ])('says it is not known what was kept, and ends the import: %s', async (statement) => {
      const { admin, started, line } = await after(statement)
      expect(line).toEqual({
        type: 'failed',
        n: 3,
        error,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
      await vi.waitFor(async () =>
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'ended',
          done: 0,
          since: 1,
          failure: { n: 3, state: 'unknown' },
        }),
      )
    })

    it.each([
      'CREATE TABLE t (n int)',
      ' \t\n\r\f\vcreate\ttable\nt (n int)',
      'CREATE TABLE`t` (n int)',
      'CREATE OR REPLACE TABLE t (n int)',
      'CREATE FULLTEXT INDEX i ON t (n)',
      'CREATE OR REPLACE ALGORITHM=TEMPTABLE DEFINER=root@localhost SQL SECURITY DEFINER VIEW v AS SELECT 1',
      'CREATE DEFINER=`ro ot`@`%` TRIGGER t BEFORE INSERT ON u FOR EACH ROW SET @x = 1',
      'CREATE DEFINER = "root"@"localhost" EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1',
      'CREATE DEFINER=CURRENT_USER() PROCEDURE p() SELECT 1',
      'ALTER DEFINER=root@localhost VIEW v AS SELECT 1',
      'DROP TABLES t, u',
      'DROP SCHEMA s',
      'RENAME TABLES t TO u',
      'TRUNCATE\tt',
      'LOCK TABLE t READ',
      'GRANT ALL ON *.* TO a',
      'REVOKE ALL ON *.* FROM a',
    ])('says what ran before is kept, and waits for a choice: %s', async (statement) => {
      const { admin, started, line } = await after(statement)
      expect(line).toEqual({ type: 'failed', n: 3, error, state: 'committed', done: 2 })
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'failed',
        done: 2,
        failure: { n: 3, state: 'committed' },
      })
    })

    it('tells a statement’s kind in a time that grows with its length', async () => {
      const long = 2_000_000
      for (const statement of [
        `CREATE${' '.repeat(long)}x`,
        `CREATE DEFINER=\`${'a'.repeat(long)}`,
        `CREATE DEFINER=${'a@'.repeat(long / 2)}`,
        `CREATE${' OR REPLACE'.repeat(long / 10)} x`,
        `CREATE${' DEFINER=a'.repeat(long / 10)} x`,
        `CREATE DEFINER=${'a'.repeat(long)} x`,
      ]) {
        const started = performance.now()
        const { line } = await after(statement)
        expect(line).toMatchObject({ state: 'unknown' })
        expect(performance.now() - started).toBeLessThan(1_000)
      }
    })
  })

  describe('after a statement that failed with a transaction open before it and after it', () => {
    const open = { ...SESSION, inTransaction: true }
    const error = { errno: 1062, code: '23000', message: 'Duplicate entry' }

    /** The last line of BEGIN, INSERT 2 and `statement`, which fails and leaves a transaction open. */
    async function after(statement: string) {
      const { admin, calls } = scripted({
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          [statement]: { error },
        },
        state: async () => open,
        end: async () => ({ transaction: 'rolled-back', inDoubt: false }),
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 2', statement], { start: 1 })),
      )
      return { admin, started, calls, line: lines.at(-1) }
    }

    it.each([
      // Each runs statements of the file's choosing, a ROLLBACK and a START TRANSACTION among them.
      'CALL tidy()',
      'call tidy()',
      'EXECUTE s',
      'EXECUTE IMMEDIATE "ROLLBACK AND CHAIN"',
      'SET STATEMENT max_statement_time = 9 FOR CALL tidy()',
      ' \t\nset\tstatement max_statement_time = 9 FOR CALL tidy()',
      'SET /* c */ STATEMENT max_statement_time = 9 FOR CALL tidy()',
      'SET -- c\nSTATEMENT max_statement_time = 9 FOR CALL tidy()',
      'SET # c\nSTATEMENT max_statement_time = 9 FOR CALL tidy()',
      'BEGIN NOT ATOMIC ROLLBACK; START TRANSACTION; SIGNAL SQLSTATE VALUE "23000"; END',
      // Each ends a transaction and may leave another open.
      'ROLLBACK AND CHAIN',
      'COMMIT AND CHAIN',
      'ROLLBACK',
      'COMMIT',
      'ROLLBACK TO SAVEPOINT a',
      'START TRANSACTION',
      'BEGIN WORK',
      'XA START "x"',
      // Behind a comment, in brackets or after a word that only starts like one, it is not known what runs.
      '/*!50003 CALL tidy() */',
      '/* c */ INSERT 3',
      '-- c\nCALL tidy()',
      '(SELECT 1)',
      'SETS x = 1',
      'SET',
      'SET@a = 1',
      'SET (a) = 1',
      'ANALYZE TABLE t',
      'LOAD DATA INFILE "f" INTO TABLE t',
      'CREATE TEMPORARY TABLE t (n int)',
    ])('says it is not known what was kept, and ends the import: %s', async (statement) => {
      const { admin, started, calls, line } = await after(statement)
      expect(line).toEqual({
        type: 'failed',
        n: 3,
        error,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
      // Its end rolls back the transaction that is open, whichever that is.
      await vi.waitFor(async () =>
        expect(await statusOf(admin, started.import)).toEqual({
          state: 'ended',
          done: 0,
          failure: { n: 3, error: { ...error, message: 'ERROR 1062 (23000)' }, state: 'unknown' },
          inTransaction: false,
          since: 1,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: 'shop',
          rolledBack: true,
        }),
      )
      expect(calls.end).toBe(1)
    })

    it.each([
      // None of these can roll back: the transaction is the one that was open, or what ran is committed.
      'INSERT 3',
      'UPDATE t SET v = 1',
      'SELECT f()',
      'SET @a = 1',
      ' \t\nset names latin1',
      'SET autocommit = 1',
      'SET GLOBAL max_connections = 1',
      'SET @@session.sql_log_bin = 0',
      'SET `sql_mode` = 1',
      'SET STATEMENTS = 1',
      'SET statement_timeout = 1',
      'CREATE TABLE t (n int)',
      'ALTER TABLE t ADD c int',
      'DROP TABLE t',
      'TRUNCATE t',
    ])('says what ran before is not committed, and waits for a choice: %s', async (statement) => {
      const { admin, started, calls, line } = await after(statement)
      expect(line).toEqual({
        type: 'failed',
        n: 3,
        error,
        state: 'uncommitted',
        done: 2,
        since: 1,
      })
      expect(await statusOf(admin, started.import)).toMatchObject({
        state: 'failed',
        done: 2,
        failure: { n: 3, state: 'uncommitted' },
        inTransaction: true,
        since: 1,
      })
      expect(calls.end).toBe(0)
    })

    it('calls it not known, and ends the import, when such a statement fails as its commit would and leaves one open', async () => {
      const commitRefused = { errno: 1213, code: '40001', message: 'Deadlock found' }
      const { admin, calls } = scripted({
        run: {
          BEGIN: { ...RAN, ...open },
          'INSERT 2': { ...RAN, ...open },
          'ALTER TABLE t ADD c int': { error: commitRefused },
        },
        state: async () => open,
        end: async () => ({ transaction: 'rolled-back', inDoubt: false }),
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(
          batch(started.import, ['BEGIN', 'INSERT 2', 'ALTER TABLE t ADD c int'], { start: 1 }),
        ),
      )
      // The commit may be what failed: neither "before statement 3 is kept" nor "not committed".
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 3,
        error: commitRefused,
        state: 'unknown',
        done: 0,
        since: 1,
        ended: true,
      })
      await vi.waitFor(() => expect(calls.end).toBe(1))
    })

    it('tells a SET from a SET STATEMENT in a time that grows with its length', async () => {
      const long = 2_000_000
      for (const statement of [
        `SET${' '.repeat(long)}x`,
        `${' '.repeat(long)}SET`,
        `SET ${'STATEMENT'.repeat(long / 10)}`,
      ]) {
        const started = performance.now()
        const { admin } = await after(statement)
        expect(performance.now() - started).toBeLessThan(1_000)
        await admin.close()
      }
    })
  })

  describe('after a statement the import refused and never sent', () => {
    const open = { ...SESSION, inTransaction: true }
    const tooLong = {
      errno: 1153,
      code: '08S01',
      message: 'The statement is …',
      unsent: true as const,
    }
    const misread = {
      errno: 1235,
      code: '42000',
      message: 'The session reads …',
      unsent: true as const,
    }

    it.each([
      ['a CALL', 'CALL tidy()', misread],
      ['a plain statement', 'INSERT 2', tooLong],
      ['a statement that commits first', 'CREATE TABLE t (n int)', misread],
    ])(
      'says what ran before is kept, and waits for a choice, with no transaction open: %s',
      async (_kind, statement, error) => {
        const { admin, calls } = scripted({
          run: { 'INSERT 1': { ...RAN, ...SESSION }, [statement]: { error } },
        })
        const started = await begin(admin)
        const lines = await linesOf(
          await admin.fetch(batch(started.import, ['INSERT 1', statement], { start: 1 })),
        )
        expect(lines.at(-1)).toEqual({ type: 'failed', n: 2, error, state: 'committed', done: 1 })
        // The server changed nothing: there's nothing to ask it.
        expect(calls.state).toBe(0)
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'failed',
          done: 1,
          failure: { n: 2, error, state: 'committed' },
        })
      },
    )

    it.each([
      ['a CALL', 'CALL tidy()', misread],
      ['a CALL, after one that may have committed', 'CALL other()', misread],
      ['a plain statement', 'INSERT 9', tooLong],
      ['a statement that commits first', 'DROP TABLE t', misread],
    ])(
      'says what ran in the open transaction is still there, and waits for a choice: %s',
      async (_kind, statement, error) => {
        const { admin, calls } = scripted({
          run: {
            BEGIN: { ...RAN, ...open },
            'CALL tidy()': { ...RAN, ...open },
            'INSERT 3': { ...RAN, ...open },
            [statement]: { error },
            COMMIT: { ...RAN, ...SESSION },
          },
          end: async () => ({ transaction: 'rolled-back', inDoubt: false }),
        })
        const started = await begin(admin)
        const before =
          statement === 'CALL other()' ? ['BEGIN', 'CALL tidy()'] : ['BEGIN', 'INSERT 3']
        const lines = await linesOf(
          await admin.fetch(batch(started.import, [...before, statement], { start: 1 })),
        )
        // Never unknown, never rolled back: the transaction is the one that was open.
        expect(lines.at(-1)).toEqual({
          type: 'failed',
          n: 3,
          error,
          state: 'uncommitted',
          done: 2,
          since: 1,
        })
        expect(calls).toMatchObject({ state: 0, end: 0 })
        expect(await statusOf(admin, started.import)).toMatchObject({
          state: 'failed',
          done: 2,
          failure: { n: 3, error, state: 'uncommitted' },
          inTransaction: true,
          since: 1,
        })
        // The choice is there: left out, the file goes on in it.
        expect(
          (
            await linesOf(
              await admin.fetch(batch(started.import, ['COMMIT'], { start: 3, skip: 3 })),
            )
          ).at(-1),
        ).toEqual({ type: 'done', done: 4, inTransaction: false })
      },
    )

    it('keeps that it was never sent once the import has ended on it', async () => {
      const { admin } = scripted({ run: { 'CALL tidy()': { error: misread } } })
      const started = await begin(admin)
      await linesOf(await admin.fetch(batch(started.import, ['CALL tidy()'], { start: 1 })))
      await admin.fetch(
        call('/import-end', { body: { connection: 'main', import: started.import } }),
      )
      expect((await statusOf(admin, started.import)).failure).toEqual({
        n: 1,
        error: { errno: 1235, code: '42000', message: 'ERROR 1235 (42000)', unsent: true },
        state: 'committed',
      })
    })
  })

  it('names no statement as undone by its end when one in the transaction may have committed and begun another', async () => {
    const open = { ...SESSION, inTransaction: true }
    const { admin } = scripted({
      run: {
        BEGIN: { ...RAN, ...open },
        'INSERT 2': { ...RAN, ...open },
        'CALL tidy()': { ...RAN, ...open },
        'INSERT 4': { ...RAN, ...open },
      },
      end: async () => ({ transaction: 'rolled-back', inDoubt: false }),
    })
    const started = await begin(admin)
    await linesOf(
      await admin.fetch(
        batch(started.import, ['BEGIN', 'INSERT 2', 'CALL tidy()', 'INSERT 4'], { start: 1 }),
      ),
    )
    const ended = await admin.fetch(
      call('/import-end', { body: { connection: 'main', import: started.import } }),
    )
    // Statement 2 may be committed: "rolled back from statement 1" would call it undone.
    expect(await ended.json()).toEqual({ done: 4, rolledBack: true })
    expect(await statusOf(admin, started.import)).not.toHaveProperty('since')
  })

  it('names no statement as undone when a CALL was refused and its connection went before it could say what it left', async () => {
    const open = { ...SESSION, inTransaction: true }
    const { admin } = scripted({
      run: {
        BEGIN: { ...RAN, ...open },
        'CALL tidy()': { error: { errno: 1062, code: '23000', message: 'Duplicate entry' } },
      },
      state: async () => {
        throw gone
      },
      end: async () => ({ transaction: 'abandoned', inDoubt: false }),
    })
    const started = await begin(admin)
    await linesOf(await admin.fetch(batch(started.import, ['BEGIN', 'CALL tidy()'], { start: 1 })))
    await vi.waitFor(async () => expect((await statusOf(admin, started.import)).state).toBe('lost'))
    const status = await statusOf(admin, started.import)
    expect(status).toMatchObject({ done: 1, rolledBack: true })
    expect(status).not.toHaveProperty('since')
  })

  it('keeps the error’s numbers of an import that ended on a failure, and none of the server’s words', async () => {
    const words = "You have an error in your SQL syntax near 'SECRET-OF-THE-FILE' at line 1"
    const { admin } = scripted({
      run: { 'INSERT 1': { error: { errno: 1064, code: '42000', message: words } } },
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['INSERT 1'], { start: 1 })),
    )
    // Said once, to the browser that sent the statement, and while the import waits for its choice.
    expect(lines.at(-1)).toMatchObject({ type: 'failed', error: { message: words } })
    expect((await statusOf(admin, started.import)).failure?.error.message).toBe(words)
    const ended = await admin.fetch(
      call('/import-end', { body: { connection: 'main', import: started.import } }),
    )
    const failure = {
      n: 1,
      error: { errno: 1064, code: '42000', message: 'ERROR 1064 (42000)' },
      state: 'committed',
    }
    const kept = await statusOf(admin, started.import)
    expect(kept).toMatchObject({ state: 'ended', failure })
    const options = await (await admin.fetch(call('/import-options?connection=main'))).text()
    expect((JSON.parse(options) as ImportOptions).current).toEqual(kept)
    for (const answer of [await ended.text(), JSON.stringify(kept), options]) {
      expect(answer).not.toContain('SECRET')
      expect(answer).not.toContain('syntax')
    }
  })

  it('keeps no error number or SQLSTATE that isn’t one', async () => {
    // What a connection of another make might answer with: words where the numbers go.
    const error = { errno: 'SECRET' as unknown as number, code: "near 'SECRET'", message: 'x' }
    const { admin } = scripted({ run: { 'INSERT 1': { error } } })
    const started = await begin(admin)
    await linesOf(await admin.fetch(batch(started.import, ['INSERT 1'], { start: 1 })))
    await admin.fetch(call('/import-end', { body: { connection: 'main', import: started.import } }))
    expect((await statusOf(admin, started.import)).failure?.error).toEqual({
      errno: 0,
      code: 'HY000',
      message: 'ERROR 0 (HY000)',
    })
  })

  it('says its batch was stopped, and the statement in doubt, when its end has to cut the connection', async () => {
    let cut!: (error: Error) => void
    const { admin, audit } = scripted(
      {
        run: {
          'INSERT 1': { ...RAN, ...SESSION },
          // A statement that won't stop: it answers nothing until its connection is cut.
          STUCK: () => new Promise<ImportResult>((_, reject) => (cut = reject)),
        },
        end: async () => {
          cut(gone)
          return { transaction: 'abandoned', inDoubt: true }
        },
      },
      // The batch's last word takes a while to write: the import's end waits for it.
      async (event) => {
        if (event.import?.step === 'batch' && event.import.ended) await sleep(50)
      },
    )
    const started = await begin(admin)
    const next = reading(
      await admin.fetch(batch(started.import, ['INSERT 1', 'STUCK', 'INSERT 1'], { start: 1 })),
    )
    await next()
    expect(await next()).toMatchObject({ type: 'statement', n: 1 })
    await vi.waitFor(async () =>
      expect((await statusOf(admin, started.import)).running).toMatchObject({ n: 2 }),
    )
    const ended = await admin.fetch(
      call('/import-end', { body: { connection: 'main', import: started.import } }),
    )
    expect(await ended.json()).toEqual({ done: 1, rolledBack: false, doubt: 2 })
    expect(await next()).toEqual({ type: 'stopped', done: 1 })
    expect(await statusOf(admin, started.import)).toMatchObject({
      state: 'ended',
      done: 1,
      doubt: 2,
    })
    expect(audit.slice(-2)).toMatchObject([
      { import: { step: 'batch', ended: 'stopped', done: 1 } },
      { import: { step: 'end', why: 'asked', done: 1, doubt: 2 } },
    ])
  })

  describe('after a deadlock in a transaction', () => {
    const open = { ...SESSION, inTransaction: true }
    const deadlock = { error: { errno: 1213, code: '40001', message: 'Deadlock found' } }

    /**
     * The last line of a batch whose `first` statements each leave a transaction open, the
     * first of them opening it, and whose `last` then deadlocks.
     */
    async function deadlockAfter(first: string[], last: string) {
      const { admin } = scripted({
        run: {
          ...Object.fromEntries(first.map((sql) => [sql, { ...RAN, ...open }])),
          [last]: deadlock,
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(batch(started.import, [...first, last], { start: 1 })),
      )
      await admin.close()
      return lines.at(-1)
    }

    /** The same, for a transaction BEGIN opened, with `inside` as its one other statement. */
    const deadlocked = (inside: string, last = 'UPDATE t SET v = 1') =>
      deadlockAfter(['BEGIN', inside], last)

    it.each([
      'INSERT INTO t VALUES (1)',
      'insert into t values (1)',
      ' \n\tREPLACE INTO t VALUES (1)',
      'UPDATE t SET v = 2',
      'DELETE FROM t',
      'SELECT 1',
      'DO 0',
      'SAVEPOINT a',
      'RELEASE SAVEPOINT a',
      'USE shop',
    ])('offers the transaction again when it held only plain statements: %s', async (inside) => {
      const failed = await deadlocked(inside)
      expect(failed).toEqual({
        type: 'failed',
        n: 3,
        ...deadlock,
        state: 'rolled-back',
        done: 0,
        since: 1,
      })
    })

    it.each([
      'START TRANSACTION',
      'BEGIN WORK',
      'COMMIT AND CHAIN',
      'ROLLBACK AND CHAIN',
      'CALL tidy()',
      'EXECUTE prepared',
      // MariaDB runs any statement behind this one, a COMMIT too.
      'SET STATEMENT sql_select_limit = 5 FOR COMMIT AND CHAIN',
      'SET /* for one */ STATEMENT sql_select_limit = 5 FOR COMMIT AND CHAIN',
      'BEGIN NOT ATOMIC COMMIT; START TRANSACTION; END',
      '/*!50000 SELECT 1 */',
      '/* comment */ SELECT 1',
      '(SELECT 1)',
      'SELECTED',
      'SET_x',
      'INSERT$ INTO t',
      `${String.fromCharCode(0xa0)}SELECT 1`,
      'WITH x AS (SELECT 1) SELECT * FROM x',
    ])(
      'says it is not known what was kept, and ends the import, when a statement in it may have committed and begun another: %s',
      async (inside) => {
        const failed = await deadlocked(inside)
        // Rolled back from statement 1 would call undone what that statement may have committed.
        expect(failed).toEqual({
          type: 'failed',
          n: 3,
          ...deadlock,
          state: 'unknown',
          done: 0,
          since: 1,
          ended: true,
        })
      },
    )

    it.each([
      // A SET that commits ends the transaction as far as the server says (autocommit turned on,
      // a password's change): with one still open after it, it committed nothing.
      'SET autocommit = 1, autocommit = 0',
      "SET PASSWORD = 'x'",
      // What a SET changes stays changed after a rollback: the statements would be read anew.
      'SET @a = 1',
      'SET NAMES latin1',
      "SET time_zone = '+05:00'",
      "SET sql_mode = 'NO_AUTO_VALUE_ON_ZERO'",
    ])(
      'says the transaction was rolled back, and ends the import, when a SET in it can’t be run again: %s',
      async (inside) => {
        const failed = await deadlocked(inside)
        expect(failed).toEqual({
          type: 'failed',
          n: 3,
          ...deadlock,
          state: 'rolled-back',
          done: 0,
          since: 1,
          ended: true,
        })
      },
    )

    it.each(['CALL tidy()', 'SET STATEMENT max_statement_time = 9 FOR COMMIT AND CHAIN'])(
      'says it is not known what was kept when the statement that failed may have committed first: %s',
      async (last) => {
        const failed = await deadlocked('INSERT INTO t VALUES (1)', last)
        // A deadlock's number is no word on it: the statement can have committed, and then met one.
        expect(failed).toEqual({
          type: 'failed',
          n: 3,
          ...deadlock,
          state: 'unknown',
          done: 0,
          since: 1,
          ended: true,
        })
      },
    )

    it.each([
      'BEGIN',
      'begin',
      ' \n\tBEGIN WORK\n',
      'START TRANSACTION',
      'start  transaction',
      'START TRANSACTION WITH CONSISTENT SNAPSHOT',
      'START TRANSACTION READ ONLY',
      'START TRANSACTION READ WRITE, WITH CONSISTENT SNAPSHOT',
      // With autocommit off, the first statement that touches a table opens it.
      'INSERT INTO t VALUES (1)',
      'SELECT n FROM t FOR UPDATE',
    ])('offers the transaction again when a plain statement opened it: %s', async (opener) => {
      const failed = await deadlockAfter([opener], 'UPDATE t SET v = 1')
      expect(failed).toEqual({
        type: 'failed',
        n: 2,
        ...deadlock,
        state: 'rolled-back',
        done: 0,
        since: 1,
      })
    })

    it.each([
      // Each may have committed what it did first, and only then left a transaction open.
      'CALL tidy()',
      'EXECUTE prepared',
      'BEGIN NOT ATOMIC INSERT INTO t VALUES (1); COMMIT; START TRANSACTION; END',
      'SET STATEMENT sql_select_limit = 5 FOR CALL tidy()',
      '/*!50000 START TRANSACTION */',
      'START TRANSACTION /* and more */',
      'START TRANSACTION WITH',
      'START TRANSACTION, READ ONLY',
      'STARTTRANSACTION',
      'BEGIN WORKING',
      'BEGIN; INSERT INTO t VALUES (1)',
      "XA START 'x'",
      'COMMIT AND CHAIN',
    ])(
      'says it is not known what was kept, and ends the import, when the statement that opened the transaction may have committed first: %s',
      async (opener) => {
        const failed = await deadlockAfter([opener], 'UPDATE t SET v = 1')
        expect(failed).toEqual({
          type: 'failed',
          n: 2,
          ...deadlock,
          state: 'unknown',
          done: 0,
          since: 1,
          ended: true,
        })
      },
    )

    it('says the transaction was rolled back, and ends the import, when a SET opened it', async () => {
      // With autocommit off, a SET that reads a table opens one. It committed nothing on its way.
      const failed = await deadlockAfter(
        ['SET @a = (SELECT COUNT(*) FROM t)'],
        'UPDATE t SET v = 1',
      )
      expect(failed).toEqual({
        type: 'failed',
        n: 2,
        ...deadlock,
        state: 'rolled-back',
        done: 0,
        since: 1,
        ended: true,
      })
    })

    it.each([
      ['NO_BACKSLASH_ESCAPES', { noBackslashEscapes: true }, { nbe: 1 as const }],
      ['ANSI_QUOTES', { ansiQuotes: true }, { aq: 1 as const }],
    ])(
      'ends the import when the server says %s changed inside it, whatever the statements were',
      async (_mode, change, split) => {
        const changed = { ...open, ...change }
        const { admin } = scripted({
          run: {
            BEGIN: { ...RAN, ...open },
            // A plain statement by its word: only the server's answer tells what it changed.
            'INSERT 1': { ...RAN, ...changed },
            'UPDATE t SET v = 1': deadlock,
          },
          state: async () => ({ ...SESSION, ...change }),
        })
        const started = await begin(admin)
        await linesOf(await admin.fetch(batch(started.import, ['BEGIN', 'INSERT 1'], { start: 1 })))
        const lines = await linesOf(
          await admin.fetch(batch(started.import, ['UPDATE t SET v = 1'], { start: 3, ...split })),
        )
        expect(lines.at(-1)).toMatchObject({
          type: 'failed',
          n: 3,
          state: 'rolled-back',
          done: 0,
          since: 1,
          ended: true,
        })
      },
    )

    it('thinks nothing of such a statement once the transaction it was in has ended', async () => {
      const { admin } = scripted({
        run: {
          BEGIN: { ...RAN, ...open },
          'CALL tidy()': { ...RAN, ...open },
          COMMIT: { ...RAN, ...SESSION },
          'START TRANSACTION': { ...RAN, ...open },
          'UPDATE t SET v = 1': deadlock,
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(
          batch(
            started.import,
            ['BEGIN', 'CALL tidy()', 'COMMIT', 'START TRANSACTION', 'UPDATE t SET v = 1'],
            { start: 1 },
          ),
        ),
      )
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 5,
        ...deadlock,
        state: 'rolled-back',
        done: 3,
        since: 4,
      })
    })

    it('thinks nothing of the statement that opened a transaction once that one has ended', async () => {
      const { admin } = scripted({
        run: {
          'CALL tidy()': { ...RAN, ...open },
          COMMIT: { ...RAN, ...SESSION },
          BEGIN: { ...RAN, ...open },
          'UPDATE t SET v = 1': deadlock,
        },
      })
      const started = await begin(admin)
      const lines = await linesOf(
        await admin.fetch(
          batch(started.import, ['CALL tidy()', 'COMMIT', 'BEGIN', 'UPDATE t SET v = 1'], {
            start: 1,
          }),
        ),
      )
      expect(lines.at(-1)).toEqual({
        type: 'failed',
        n: 4,
        ...deadlock,
        state: 'rolled-back',
        done: 2,
        since: 3,
      })
    })
  })

  it('takes no batch while it is ending, with the batch’s body unread', async () => {
    let release!: () => void
    const closing = new Promise<void>((resolve) => (release = resolve))
    const { admin } = scripted({
      run: { 'INSERT 1': { ...RAN, ...SESSION } },
      end: async () => {
        await closing
        return { transaction: 'none', inDoubt: false }
      },
    })
    const started = await begin(admin)
    const ending = admin.fetch(
      call('/import-end', { body: { connection: 'main', import: started.import } }),
    )
    await vi.waitFor(async () => expect(await statusOf(admin, started.import)).toBeDefined())
    const unread = counted(encodeFrames(['INSERT 1']))
    const refused = await admin.fetch(
      batch(started.import, [], { start: 1, count: 1, bytes: unread.body }),
    )
    expect(await refusal(refused)).toEqual({
      status: 409,
      error: { code: 'import-ended', message: 'The import has ended.' },
    })
    expect(unread.pulled.bytes).toBe(0)
    release()
    expect(await (await ending).json()).toEqual({ done: 0, rolledBack: false })
  })

  describe('while it closes', () => {
    const refusedError = { errno: 1062, code: '23000', message: 'Duplicate entry' }

    /** An import that waits for a choice after a failure, and whose connection closes only once `close()` is called. */
    async function waitingForAChoice() {
      let close!: () => void
      const closing = new Promise<void>((resolve) => (close = resolve))
      const tool = scripted({
        run: { 'INSERT 1': { ...RAN, ...SESSION }, 'INSERT 2': { error: refusedError } },
        end: async () => {
          await closing
          return { transaction: 'none', inDoubt: false }
        },
      })
      const started = await begin(tool.admin)
      await linesOf(
        await tool.admin.fetch(batch(started.import, ['INSERT 1', 'INSERT 2'], { start: 1 })),
      )
      return { ...tool, started, close }
    }

    const endById = (id: string) =>
      call('/import-end', { body: { connection: 'main', import: id } })

    it.each<[string, (admin: DbAdmin, id: string, pass: (ms: number) => void) => void]>([
      ['import-end', (admin, id) => void admin.fetch(endById(id))],
      ['the time for the choice running out', (_admin, _id, pass) => pass(120_000)],
      ['the tool closing', (admin) => void admin.close()],
    ])(
      'says so, and no longer that it waits for a choice, once it is ended by %s',
      async (_by, end) => {
        const time = handClock()
        setImportClock(time.clock)
        const { admin, started, close } = await waitingForAChoice()
        const waiting = {
          state: 'failed',
          done: 1,
          failure: { n: 2, error: refusedError, state: 'committed' },
          inTransaction: false,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: 'shop',
        }
        try {
          expect(await statusOf(admin, started.import)).toEqual({
            ...waiting,
            pauseLeftMs: 120_000,
          })
          end(admin, started.import, time.pass)
          // No choice is offered that the server would refuse: there is none to make any more.
          await vi.waitFor(async () =>
            expect(await statusOf(admin, started.import)).toEqual({
              ...waiting,
              state: 'running',
              ending: true,
            }),
          )
          const choice = await admin.fetch(
            batch(started.import, [], { start: 2, count: 0, skip: 2 }),
          )
          expect((await refusal(choice)).error.code).toBe('import-ended')
        } finally {
          close()
        }
        await vi.waitFor(async () =>
          expect(await statusOf(admin, started.import)).toMatchObject({ state: 'ended', done: 1 }),
        )
        expect(await statusOf(admin, started.import)).not.toHaveProperty('ending')
      },
    )

    it('says so when its idle time ends it, with no failure and no batch', async () => {
      const time = handClock()
      setImportClock(time.clock)
      let close!: () => void
      const closing = new Promise<void>((resolve) => (close = resolve))
      const { admin } = scripted({
        run: {},
        end: async () => {
          await closing
          return { transaction: 'none', inDoubt: false }
        },
      })
      const started = await begin(admin)
      try {
        expect((await statusOf(admin, started.import)).state).toBe('idle')
        time.pass(300_000)
        // Decided in that moment: the next request for it is told, not a batch later.
        expect(await statusOf(admin, started.import)).toEqual({
          state: 'running',
          ending: true,
          done: 0,
          inTransaction: false,
          noBackslashEscapes: false,
          ansiQuotes: false,
          characterSet: 'utf8mb4',
          database: 'shop',
        })
      } finally {
        close()
      }
      await vi.waitFor(async () =>
        expect((await statusOf(admin, started.import)).state).toBe('ended'),
      )
    })

    it('answers every end asked meanwhile as the first, with its id or without', async () => {
      const { admin, audit, started, close, calls } = await waitingForAChoice()
      const asked = [admin.fetch(endById(started.import))]
      try {
        await vi.waitFor(async () =>
          expect(await statusOf(admin, started.import)).toMatchObject({ ending: true }),
        )
        // The one without an id looks through the open imports: it is still among them.
        const { open } = (globalThis as unknown as { [REGISTRY]: { open: Map<string, unknown> } })[
          REGISTRY
        ]
        const looked = vi.spyOn(open, 'values')
        asked.push(
          admin.fetch(endById(started.import)),
          admin.fetch(call('/import-end', { body: { connection: 'main', current: true } })),
        )
        await vi.waitFor(() => expect(looked).toHaveBeenCalled())
        looked.mockRestore()
      } finally {
        close()
      }
      for (const answer of asked) {
        expect(await (await answer).json()).toEqual({ done: 1, rolledBack: false })
      }
      // One end, logged once.
      expect(calls.end).toBe(1)
      expect(audit.filter((event) => event.import?.step === 'end')).toHaveLength(1)
    })
  })

  it('asks the connection nothing for import-status', async () => {
    const { admin, calls } = scripted({ run: { 'INSERT 1': { ...RAN, ...SESSION } } })
    const started = await begin(admin)
    await linesOf(await admin.fetch(batch(started.import, ['INSERT 1'], { start: 1 })))
    for (let i = 0; i < 5; i++) await statusOf(admin, started.import)
    expect(calls).toEqual({ state: 0, end: 0, opened: 1 })
  })

  it('ends the import, and lets go of it, when a batch stops on an error of the tool’s own', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin, audit } = scripted({
      run: {
        'INSERT 1': { ...RAN, ...SESSION },
        // An answer no connection gives: reading it throws inside the batch.
        'INSERT 2': async () => undefined as unknown as ImportResult,
      },
    })
    const started = await begin(admin)
    const lines = await linesOf(
      await admin.fetch(batch(started.import, ['INSERT 1', 'INSERT 2'], { start: 1 })),
    )
    expect(lines.at(-1)).toEqual({ type: 'lost', done: 1 })
    await vi.waitFor(async () => expect((await statusOf(admin, started.import)).state).toBe('lost'))
    expect(said).toHaveBeenCalledWith(
      'otw-db: an import’s batch stopped on an error of the tool’s own',
      expect.any(TypeError),
    )
    expect(audit.at(-2)).toMatchObject({ error: expect.any(String), import: { ended: 'lost' } })
    // Its place is free: the next import opens.
    await begin(admin)
    said.mockRestore()
  })
})
