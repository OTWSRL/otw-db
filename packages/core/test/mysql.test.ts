import { getEventListeners, once } from 'node:events'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import mysql from 'mysql2/promise'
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
  type MockInstance,
} from 'vitest'
import * as api from '../src/index.ts'
import { ConnectionError, createDbAdmin, mysqlDriver, QueryError } from '../src/index.ts'
import * as driverFile from '../src/drivers/mysql.ts'
import { toError } from '../src/drivers/mysql.ts'
import * as connectionFile from '../src/drivers/mysql-connection.ts'
import {
  connectionOptions,
  killQuery,
  loadMySql,
  watchStatement,
  type KillOutcome,
  type MySql,
} from '../src/drivers/mysql-connection.ts'

/** This file's own database on each server. */
const DATABASE = 'otw_db_mysql_test'
const limits = { maxRows: 100, timeoutMs: 10_000 }
const read = { ...limits, access: 'read' as const }
const write = { ...limits, access: 'write' as const }
/** Minutes of work. */
const SLOW = "SELECT BENCHMARK(5000000000, MD5('otw'))"
/**
 * Minutes of reading rows, which KILL QUERY ends with error 1317. A BENCHMARK or a SLEEP alone in
 * its statement answers a kill as if it had finished.
 */
const SCAN = `SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b,
  information_schema.COLUMNS c`
/** "You have an error in your SQL syntax": what a second statement in a query is, with multi-statements off. */
const SYNTAX = { name: 'QueryError', sqlState: '42000', details: { errno: 1064 } }

/** What the package offers of the driver's file; the rest of its exports are for the importer. */
const PUBLIC = ['backtick', 'mysqlDriver', 'mysqlLiteral']

type Key = 'mysqlUrl' | 'mariadbUrl'

/** The server's URL at this file's database, with `query` as its options. */
function urlOf(key: Key, query = ''): string {
  const url = new URL(inject(key))
  url.pathname = `/${DATABASE}`
  url.search = query
  return url.href
}

/**
 * A proxy in front of the server that passes everything on until a KILL comes by, and from then
 * on nothing of that connection: the kill is never answered, and nothing says so.
 */
async function proxyThatDropsKill(key: Key) {
  const server = new URL(inject(key))
  const open = new Set<Socket>()
  let hungUp = 0
  const proxy = createServer((client) => {
    const upstream = connect(Number(server.port), server.hostname)
    let dropping = false
    for (const socket of [client, upstream]) {
      open.add(socket)
      socket.on('error', () => {})
    }
    client.on('data', (data) => {
      dropping ||= data.includes('KILL QUERY')
      if (!dropping) upstream.write(data)
    })
    upstream.on('data', (data) => client.write(data))
    client.on('end', () => hungUp++)
  })
  await once(proxy.listen(0, '127.0.0.1'), 'listening')
  const url = new URL(urlOf(key))
  url.hostname = '127.0.0.1'
  url.port = String((proxy.address() as AddressInfo).port)
  return {
    url: url.href,
    /** How many of its clients have closed their end. */
    hungUp: () => hungUp,
    async close() {
      for (const socket of open) socket.destroy()
      proxy.close()
      await once(proxy, 'close')
    },
  }
}

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('%s', (_, key) => {
  let root: mysql.Connection

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await root.query(`CREATE DATABASE ${DATABASE}`)
  })

  afterAll(async () => {
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await root.end()
  })

  it('lists the server’s databases its login sees, empty ones too, without the server’s own', async () => {
    const empty = `${DATABASE}_empty`
    await root.query(`CREATE DATABASE IF NOT EXISTS ${empty}`)
    const driver = mysqlDriver(urlOf(key))
    try {
      const schemas = await driver.schemas!()
      expect(schemas).toContain(DATABASE)
      expect(schemas).toContain(empty)
      for (const own of ['mysql', 'information_schema', 'performance_schema', 'sys']) {
        expect(schemas).not.toContain(own)
      }
      expect(schemas).toEqual([...schemas].sort())
      // A database with no table: the tables alone have nothing to say it is there.
      expect((await driver.tables()).some((t) => t.schema === empty)).toBe(false)
    } finally {
      await driver.close()
      await root.query(`DROP DATABASE IF EXISTS ${empty}`)
    }
  })

  it('says the sql_mode a session starts with, as the SQL editor’s statements are read under it', async () => {
    const driver = mysqlDriver(urlOf(key))
    // A session of its own, as a Go's is: the shared server's mode isn't changed here, since
    // other files run on it meanwhile.
    const fresh = await mysql.createConnection({ uri: urlOf(key).replace(/^mariadb:/, 'mysql:') })
    try {
      const [[row]] = (await fresh.query('SELECT @@SESSION.sql_mode AS mode')) as unknown as [
        { mode: string }[],
      ]
      expect(row!.mode).toMatch(/STRICT_TRANS_TABLES/)
      expect(await driver.sqlMode!()).toBe(row!.mode)
    } finally {
      await fresh.end()
      await driver.close()
    }
  })

  describe('opened from a URL that asks for several statements in one query', () => {
    const ASKED = [
      'multipleStatements=true',
      'flags=MULTI_STATEMENTS',
      'multipleStatements=true&flags=MULTI_STATEMENTS',
    ]

    it.each(ASKED)(
      'refuses the SQL editor’s second statement as a syntax error, and runs neither: ?%s',
      async (asked) => {
        const driver = mysqlDriver(urlOf(key, `?${asked}`))
        try {
          await expect(driver.query('SELECT 1; SELECT 2', write)).rejects.toMatchObject(SYNTAX)
          await expect(
            driver.query('CREATE TABLE multi_made (x INTEGER); SELECT 2', write),
          ).rejects.toMatchObject(SYNTAX)
          expect(await driver.table(DATABASE, 'multi_made')).toBeNull()
          expect((await driver.query('SELECT 1 AS one', write)).rows).toEqual([['1']])
        } finally {
          await driver.close()
        }
      },
    )

    it.each(ASKED)(
      'keeps read access to reading: no second statement makes its session writable again: ?%s',
      async (asked) => {
        // Read access is the statement's first word, checked here, and a session the driver made
        // read-only. A second statement is past the first check, and can undo the second.
        const driver = mysqlDriver(urlOf(key, `?${asked}`))
        try {
          await expect(
            driver.query(
              'SELECT 1; SET SESSION TRANSACTION READ WRITE; CREATE TABLE multi_read (x INTEGER)',
              read,
            ),
          ).rejects.toMatchObject(SYNTAX)
          expect(await driver.table(DATABASE, 'multi_read')).toBeNull()
        } finally {
          await driver.close()
        }
      },
    )

    it('opens every connection of its own that way: the pool’s, and the one that carries KILL QUERY', async () => {
      const connection = await mysql.createConnection(
        connectionOptions(urlOf(key, '?multipleStatements=true&flags=MULTI_STATEMENTS')),
      )
      try {
        await expect(connection.query('DO 0; DO 0')).rejects.toMatchObject({ errno: 1064 })
        await connection.query('DO 0')
      } finally {
        await connection.end()
      }
    })
  })

  describe('errors', () => {
    it('keep the server’s error number beside its SQLSTATE, from the editor and from the grid', async () => {
      const driver = mysqlDriver(urlOf(key))
      try {
        const missing = { sqlState: '42S02', details: { errno: 1146 } }
        const refused = await driver.query('SELECT * FROM no_such_table', write).catch((e) => e)
        expect(refused).toBeInstanceOf(QueryError)
        expect(refused).toMatchObject(missing)
        await expect(
          driver.rows({ schema: DATABASE, table: 'no_such_table', limit: 1, offset: 0 }, limits),
        ).rejects.toMatchObject(missing)
        await expect(driver.query('SELEC 1', write)).rejects.toMatchObject(SYNTAX)
      } finally {
        await driver.close()
      }
    })

    it('show that number in the API’s answer to a statement the server refused', async () => {
      const admin = createDbAdmin({
        connections: [{ name: 'main', url: urlOf(key), access: 'write' }],
        authorize: () => ({ id: 'ana' }),
        audit: false,
        ui: false,
      })
      try {
        const response = await admin.fetch(
          new Request('http://example.com/api/query', {
            method: 'POST',
            headers: {
              'x-db-admin': '1',
              host: 'example.com',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ connection: 'main', sql: 'SELECT * FROM no_such_table' }),
          }),
        )
        expect(response.status).toBe(400)
        expect((await response.json()).error).toEqual({
          code: 'query-failed',
          message: `Table '${DATABASE}.no_such_table' doesn't exist`,
          sqlState: '42S02',
          errno: 1146,
        })
      } finally {
        await admin.close()
      }
    })

    it('carry no number for a statement the driver stopped itself: that error is its own', async () => {
      const driver = mysqlDriver(urlOf(key))
      try {
        const stopped = await driver.query(SLOW, { ...read, timeoutMs: 300 }).catch((e) => e)
        expect(stopped).toMatchObject({
          message: 'The statement ran past its 300 ms limit and was stopped.',
          sqlState: '70100',
        })
        expect(stopped.details).toEqual({})
      } finally {
        await driver.close()
      }
    })
  })

  describe('a statement of the driver’s own, on a connection it hands back to its pool', () => {
    /** Long enough for the limit, with room for a slow machine. The view's wait outlasts it. */
    const LIMIT = { timeoutMs: 1_200 }
    let driver: ReturnType<typeof mysqlDriver>

    beforeAll(async () => {
      await root.query(`CREATE TABLE ${DATABASE}.watch_quick (id INTEGER PRIMARY KEY)`)
      // A view whose one row takes 2.5 s to come, and says 1 if its wait was cut short.
      await root.query(`CREATE VIEW ${DATABASE}.watch_slow AS SELECT SLEEP(2.5) AS stopped`)
    })

    beforeEach(() => {
      driver = mysqlDriver(urlOf(key))
    })

    afterEach(async () => {
      await driver.close()
    })

    /** Whether a kill landed on the next statement on the pool's connection: its wait was cut. */
    async function nextRunsWhole(): Promise<void> {
      const whole = await driver.count(
        {
          schema: DATABASE,
          table: 'watch_slow',
          filters: [{ column: 'stopped', operator: '=', value: '0' }],
        },
        limits,
      )
      expect(whole).toBe(1)
    }

    /** The server's ids of the connections open on this file's database: the driver's. */
    async function threads(): Promise<number[]> {
      const [rows] = await root.query(
        'SELECT ID FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID()',
        [DATABASE],
      )
      return (rows as { ID: number | string }[]).map((row) => Number(row.ID))
    }

    it('leaves no time limit behind when it ends in time: the next one there has its own', async () => {
      expect(await driver.count({ schema: DATABASE, table: 'watch_quick' }, LIMIT)).toBe(0)
      await nextRunsWhole()
    })

    it('leaves none behind when the server refuses it either', async () => {
      await expect(
        driver.rows({ schema: DATABASE, table: 'no_such_table', limit: 1, offset: 0 }, LIMIT),
      ).rejects.toMatchObject({ details: { errno: 1146 } })
      await nextRunsWhole()
    })

    it('is not sent at all when its viewer had already asked to stop, and nothing is killed for it', async () => {
      // A kill goes on a connection of its own, the only ones the driver makes outside its pool.
      const kills = vi.spyOn(await loadMySql(), 'createConnection')
      try {
        const asked = AbortSignal.abort()
        const canceled = { code: 'canceled', status: 409, message: 'The query was canceled.' }
        await expect(
          driver.query('CREATE TABLE never_made (x INTEGER)', { ...write, signal: asked }),
        ).rejects.toMatchObject(canceled)
        await expect(
          driver.count({ schema: DATABASE, table: 'watch_quick' }, { ...LIMIT, signal: asked }),
        ).rejects.toMatchObject(canceled)
        expect(await driver.table(DATABASE, 'never_made')).toBeNull()
        await nextRunsWhole()
        expect(kills).not.toHaveBeenCalled()
      } finally {
        kills.mockRestore()
      }
    })

    it('closes the connection under a catalog read stopped at its limit: the kill may land after it answered', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await driver.info()
        // One connection in the pool, once the driver of the test before has gone from the server.
        const pooled = await vi.waitFor(async () => {
          const open = await threads()
          expect(open).toHaveLength(1)
          return open
        })
        // The catalog's 30 s are up just as its statement has been sent: the statement answers
        // by itself, and its kill is still on the way.
        const later = globalThis.setTimeout
        vi.stubGlobal('setTimeout', (run: () => void, ms?: number) => {
          if (ms !== 30_000) return later(run, ms)
          queueMicrotask(run)
          return later(() => {}, 0)
        })
        const stopped = await driver.info().catch((error: unknown) => error)
        vi.unstubAllGlobals()
        expect(stopped).toMatchObject({
          message: 'The statement ran past its 30000 ms limit and was stopped.',
          sqlState: '70100',
        })
        // Handed back to the pool, it would still be there for the next statement, and the kill.
        await vi.waitFor(async () => expect(await threads()).not.toContain(pooled[0]), {
          timeout: 5_000,
          interval: 50,
        })
        expect((await driver.info()).database).toBe(DATABASE)
      } finally {
        vi.unstubAllGlobals()
        failed.mockRestore()
      }
    })
  })

  describe('a statement on a connection that isn’t the pool’s, watched as the driver watches its own', () => {
    /** A connection of the caller's own, as an import's is, and a watch on what it runs. */
    async function open(timeoutMs: number) {
      const lib = await loadMySql()
      const options = connectionOptions(urlOf(key))
      const connection = await lib.createConnection(connectionOptions(urlOf(key)))
      const watch = () =>
        watchStatement(connection, {
          timeoutMs,
          graceMs: 10_000,
          kill: (thread) => killQuery(lib, options, thread),
        })
      return { connection, watch }
    }

    /** Whether a kill landed on what ran next: a SLEEP that was stopped answers 1. */
    async function nextRunsWhole(connection: mysql.Connection): Promise<void> {
      const [rows] = await connection.query('SELECT SLEEP(0.4) AS stopped')
      expect(rows).toEqual([{ stopped: 0 }])
    }

    it('is stopped at its time limit, and its connection lives on with no kill left on its way', async () => {
      const { connection, watch } = await open(300)
      try {
        const watching = watch()
        const started = performance.now()
        await expect(connection.query(SCAN).finally(watching.end)).rejects.toMatchObject({
          errno: 1317,
        })
        expect(performance.now() - started).toBeLessThan(5_000)
        expect(watching.stopped).toBe('timeout')
        expect(await watching.settled()).toBe('taken')
        await nextRunsWhole(connection)
      } finally {
        await connection.end()
      }
    })

    it('is stopped when asked, which answers once the server has taken the kill', async () => {
      const { connection, watch } = await open(60_000)
      try {
        const watching = watch()
        const running = connection.query(SCAN).finally(watching.end)
        const ended = vi.fn()
        running.then(ended, ended)
        await sleep(200)
        expect(ended).not.toHaveBeenCalled()
        expect(await watching.stop('cancel')).toBe('taken')
        await expect(running).rejects.toMatchObject({ errno: 1317 })
        expect(watching.stopped).toBe('cancel')
        expect(await watching.settled()).toBe('taken')
        await nextRunsWhole(connection)
      } finally {
        await connection.end()
      }
    })

    it('is left alone when it ends in time: nothing is sent to its connection afterwards', async () => {
      // A limit with room for a slow machine, and a wait after it that outlasts the limit.
      const { connection, watch } = await open(1_200)
      try {
        const watching = watch()
        await connection.query('DO 0').finally(watching.end)
        expect(watching.stopped).toBeNull()
        expect(await watching.settled()).toBeNull()
        // Past the limit that no longer counts, the next statement runs whole.
        const [rows] = await connection.query('SELECT SLEEP(2.5) AS stopped')
        expect(rows).toEqual([{ stopped: 0 }])
      } finally {
        await connection.end()
      }
    })

    it('is told within the kill’s own time when no answer to the kill comes back, and that kill’s connection is closed', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const proxy = await proxyThatDropsKill(key)
      const lib = await loadMySql()
      const connection = await lib.createConnection(connectionOptions(urlOf(key)))
      try {
        const watching = watchStatement(connection, {
          timeoutMs: 60_000,
          graceMs: 60_000,
          kill: (thread) => killQuery(lib, connectionOptions(proxy.url), thread, 700),
        })
        const running = connection.query(SCAN).finally(watching.end)
        running.catch(() => {})
        const started = performance.now()
        // Sent, as far as anyone here can tell: it may still land.
        expect(await watching.stop('cancel')).toBe('unanswered')
        expect(performance.now() - started).toBeGreaterThanOrEqual(650)
        expect(performance.now() - started).toBeLessThan(5_000)
        expect(await watching.settled()).toBe('unanswered')
        await vi.waitFor(() => expect(proxy.hungUp()).toBe(1), { timeout: 3_000 })
        expect(failed).toHaveBeenCalledWith(
          'otw-db: could not stop a MySQL query',
          expect.objectContaining({ message: 'It had no answer within 700 ms.' }),
        )
      } finally {
        connection.destroy()
        await proxy.close()
        failed.mockRestore()
      }
    })

    it('says nothing of a kill for a connection the server no longer has: what it was to stop has stopped', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const lib = await loadMySql()
      const gone = await lib.createConnection(connectionOptions(urlOf(key)))
      const thread = gone.threadId
      await gone.end()
      try {
        await vi.waitFor(async () => {
          const [left] = await root.query(
            'SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ?',
            [thread],
          )
          expect(left).toEqual([])
        })
        // The server's no (1094), so nothing is on its way; and nothing went wrong.
        expect(await killQuery(lib, connectionOptions(urlOf(key)), thread)).toBe('failed')
        expect(failed).not.toHaveBeenCalled()
      } finally {
        failed.mockRestore()
      }
    })

    it('is told of a kill the server would not take for any other reason: one for another login’s connection', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stranger = new URL(urlOf(key))
      Object.assign(stranger, {
        username: 'otw_db_stranger',
        password: 'stranger-pw',
        pathname: '',
      })
      await root.query("DROP USER IF EXISTS 'otw_db_stranger'@'%'")
      await root.query("CREATE USER 'otw_db_stranger'@'%' IDENTIFIED BY 'stranger-pw'")
      try {
        const options = connectionOptions(stranger.href)
        expect(await killQuery(await loadMySql(), options, root.threadId)).toBe('failed')
        expect(failed.mock.calls).toEqual([
          ['otw-db: could not stop a MySQL query', expect.objectContaining({ errno: 1095 })],
        ])
        // Root's connection was not that login's to stop, and goes on.
        await root.query('DO 0')
      } finally {
        await root.query("DROP USER IF EXISTS 'otw_db_stranger'@'%'")
        failed.mockRestore()
      }
    })
  })
})

describe('the watch on a running MySQL statement', () => {
  /** A connection that records what is done to it, and a kill that is answered when told to. */
  function watched(signal?: AbortSignal) {
    vi.useFakeTimers()
    const connection = { threadId: 42, destroy: vi.fn() }
    let answer!: (outcome?: KillOutcome) => void
    const answered = new Promise<KillOutcome>(
      (resolve) => (answer = (outcome = 'taken') => resolve(outcome)),
    )
    const kill = vi.fn((thread: number) => {
      void thread
      return answered
    })
    const watch = watchStatement(connection, {
      timeoutMs: 1_000,
      graceMs: 5_000,
      kill,
      ...(signal ? { signal } : {}),
    })
    return { connection, kill, watch, answer }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends one kill, to the statement’s own thread, when its time is up and not before', () => {
    const { connection, kill, watch } = watched()
    vi.advanceTimersByTime(999)
    expect(kill).not.toHaveBeenCalled()
    expect(watch.stopped).toBeNull()
    vi.advanceTimersByTime(1)
    expect(kill.mock.calls).toEqual([[42]])
    expect(watch.stopped).toBe('timeout')
    expect(connection.destroy).not.toHaveBeenCalled()
  })

  it('closes the connection under a statement the kill didn’t end, once its grace has passed, and says why', async () => {
    const { connection, watch } = watched()
    const abandoned = vi.fn()
    void watch.abandoned.then(abandoned)
    await vi.advanceTimersByTimeAsync(1_000 + 4_999)
    expect(connection.destroy).not.toHaveBeenCalled()
    expect(abandoned).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(connection.destroy).toHaveBeenCalledTimes(1)
    expect(abandoned).toHaveBeenCalledWith('timeout')
  })

  it('stops when its signal says so, or when asked, and only the first time', async () => {
    const controller = new AbortController()
    const signalled = watched(controller.signal)
    controller.abort()
    expect(signalled.kill.mock.calls).toEqual([[42]])
    expect(signalled.watch.stopped).toBe('cancel')
    void signalled.watch.stop('timeout')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(signalled.kill).toHaveBeenCalledTimes(1)
    expect(signalled.watch.stopped).toBe('cancel')

    const asked = watched()
    void asked.watch.stop('cancel')
    void asked.watch.stop('cancel')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asked.kill).toHaveBeenCalledTimes(1)
    // The grace counts from the stop, not from the time limit.
    await vi.advanceTimersByTimeAsync(4_000)
    expect(asked.connection.destroy).toHaveBeenCalledTimes(1)
  })

  it('answers a stop, a second one, and settled() when the kill has been answered, with what became of it', async () => {
    const { watch, answer } = watched()
    const heard = vi.fn()
    void watch.settled().then((outcome) => heard('nothing sent yet', outcome))
    await vi.advanceTimersByTimeAsync(0)
    expect(heard.mock.calls).toEqual([['nothing sent yet', null]])
    void watch.stop('cancel').then((outcome) => heard('stop', outcome))
    void watch.stop('cancel').then((outcome) => heard('second stop', outcome))
    void watch.settled().then((outcome) => heard('settled', outcome))
    await vi.advanceTimersByTimeAsync(100)
    expect(heard).toHaveBeenCalledTimes(1)
    answer('failed')
    await vi.advanceTimersByTimeAsync(0)
    expect(heard.mock.calls.sort()).toEqual(
      [
        ['nothing sent yet', null],
        ['second stop', 'failed'],
        ['settled', 'failed'],
        ['stop', 'failed'],
      ].sort(),
    )
  })

  it('waits for a kill’s answer no longer than its grace: by then the kill may still land, and it says so', async () => {
    // The statement answered, so its connection stays; nobody ever answers the kill.
    const ended = watched()
    const heard = vi.fn()
    void ended.watch.stop('cancel').then(heard)
    ended.watch.end()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(heard).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(heard.mock.calls).toEqual([['unanswered']])
    expect(await ended.watch.settled()).toBe('unanswered')
    expect(ended.connection.destroy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    // The statement didn't answer either: its connection goes, and the wait ends with it.
    const running = watched()
    void running.watch.stop('cancel')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(running.connection.destroy).toHaveBeenCalledTimes(1)
    expect(await running.watch.settled()).toBe('unanswered')
    // An answer that comes after all changes nothing said.
    running.answer('taken')
    await vi.advanceTimersByTimeAsync(0)
    expect(await running.watch.settled()).toBe('unanswered')
  })

  it.each([
    ['rejects', () => Promise.reject(new Error('no kill today'))],
    [
      'throws',
      () => {
        throw new Error('no kill today')
      },
    ],
  ])(
    'reports a kill that %s, at the time limit and when asked, and answers that it may be on its way',
    async (_, kill) => {
      vi.useFakeTimers()
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const options = { timeoutMs: 1_000, graceMs: 5_000, kill }
        const timed = watchStatement({ threadId: 42, destroy: vi.fn() }, options)
        // From a timer, where nobody would hear it: an error let out takes the process down.
        await vi.advanceTimersByTimeAsync(1_000)
        expect(timed.stopped).toBe('timeout')
        expect(await timed.settled()).toBe('unanswered')
        const asked = watchStatement({ threadId: 42, destroy: vi.fn() }, options)
        expect(await asked.stop('cancel')).toBe('unanswered')
        expect(failed.mock.calls).toEqual([
          ['otw-db: could not stop a MySQL query', new Error('no kill today')],
          ['otw-db: could not stop a MySQL query', new Error('no kill today')],
        ])
        timed.end()
        asked.end()
      } finally {
        failed.mockRestore()
      }
    },
  )

  it('isn’t made for a statement whose signal has already said stop: nothing is sent, and nothing left behind', () => {
    vi.useFakeTimers()
    const connection = { threadId: 42, destroy: vi.fn() }
    const kill = vi.fn(async (): Promise<KillOutcome> => 'taken')
    const signal = AbortSignal.abort()
    // A listener added now would never be called: the statement would run to its time limit.
    expect(() =>
      watchStatement(connection, { timeoutMs: 1_000, graceMs: 5_000, kill, signal }),
    ).toThrow(expect.objectContaining({ code: 'canceled', message: 'The query was canceled.' }))
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(kill).not.toHaveBeenCalled()
  })

  it('sends nothing once the statement has answered: a kill then would land on the next one', async () => {
    const controller = new AbortController()
    const { connection, kill, watch } = watched(controller.signal)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    watch.end()
    // Neither stays behind, for as long as the limit was, on a signal or a process that lives on.
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    controller.abort()
    const late = vi.fn()
    void watch.stop('cancel').then(late)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(kill).not.toHaveBeenCalled()
    // A stop that came too late is answered all the same: nobody waits on it.
    expect(late).toHaveBeenCalledTimes(1)
    expect(watch.stopped).toBeNull()
    expect(connection.destroy).not.toHaveBeenCalled()
  })

  it('leaves the connection open when the statement answers within the kill’s grace', async () => {
    const { connection, watch, answer } = watched()
    const abandoned = vi.fn()
    void watch.abandoned.then(abandoned)
    await vi.advanceTimersByTimeAsync(1_500)
    answer()
    await vi.advanceTimersByTimeAsync(0)
    watch.end()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connection.destroy).not.toHaveBeenCalled()
    expect(abandoned).not.toHaveBeenCalled()
    // What stopped it stays known after it answered.
    expect(watch.stopped).toBe('timeout')
  })

  it('counts the grace from the kill’s answer when told to: a statement told to stop has all of it, and one that answered first needs none', async () => {
    vi.useFakeTimers()
    const connection = { threadId: 42, destroy: vi.fn() }
    let answer!: (outcome: KillOutcome) => void
    const kill = () => new Promise<KillOutcome>((resolve) => (answer = resolve))
    const patient = () =>
      watchStatement(connection, { timeoutMs: 1_000, graceMs: 5_000, graceFrom: 'answer', kill })

    const slow = patient()
    const abandoned = vi.fn()
    void slow.abandoned.then(abandoned)
    // The kill is out for longer than the grace: only its own answer ends the wait for it.
    await vi.advanceTimersByTimeAsync(1_000 + 9_000)
    expect(vi.getTimerCount()).toBe(0)
    answer('taken')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(connection.destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(connection.destroy).toHaveBeenCalledTimes(1)
    expect(abandoned).toHaveBeenCalledWith('timeout')
    expect(await slow.settled()).toBe('taken')

    // The statement answers within the grace: its connection stays, and no timer does.
    const stopped = patient()
    await vi.advanceTimersByTimeAsync(1_000)
    answer('taken')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(vi.getTimerCount()).toBe(1)
    stopped.end()
    expect(vi.getTimerCount()).toBe(0)

    // The statement answers before its kill has: no grace is counted at all.
    const early = patient()
    await vi.advanceTimersByTimeAsync(1_000)
    early.end()
    expect(vi.getTimerCount()).toBe(0)
    answer('failed')
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(await early.settled()).toBe('failed')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connection.destroy).toHaveBeenCalledTimes(1)
  })

  it('leaves no timer either when the kill is answered just after the statement', async () => {
    const { connection, watch, answer } = watched()
    await vi.advanceTimersByTimeAsync(1_500)
    watch.end()
    // The grace still bounds the wait for the kill's answer.
    expect(vi.getTimerCount()).toBe(1)
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(await watch.settled()).toBe('taken')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connection.destroy).not.toHaveBeenCalled()
  })
})

describe('what the importer takes from the MySQL driver', () => {
  it('is the settings of the driver’s own connections, for the kill of an import too: the same for mariadb:// as for mysql://, and new each time', () => {
    const options = connectionOptions('mariadb://ana:secret@db.example:3307/shop?ssl=true')
    expect(options).toEqual({
      uri: 'mysql://ana:secret@db.example:3307/shop?ssl=true',
      flags: ['-MULTI_STATEMENTS', 'FOUND_ROWS', '-LOCAL_FILES'],
      connectAttributes: { program_name: 'otw-db' },
    })
    // mysql2 writes a URL's options into the object it is given: nobody shares one.
    expect(connectionOptions('mysql://db.example/shop')).not.toBe(
      connectionOptions('mysql://db.example/shop'),
    )
  })

  it('leaves the settings it was given as they were, when it sends a kill with them', async () => {
    const lib = await loadMySql()
    const options = connectionOptions(`${inject('mysqlUrl')}?multipleStatements=true`)
    const before = structuredClone(options)
    const connection = await lib.createConnection(connectionOptions(inject('mysqlUrl')))
    try {
      await killQuery(lib, options, connection.threadId)
      expect(options).toEqual(before)
    } finally {
      await connection.end()
    }
  })

  it('reports a kill it couldn’t send, and answers all the same: nothing is on its way', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const lib = await loadMySql()
      // Nothing listens on port 1.
      const outcome = await killQuery(lib, connectionOptions('mysql://root@127.0.0.1:1/none'), 7)
      expect(outcome).toBe('failed')
      expect(failed).toHaveBeenCalledWith('otw-db: could not stop a MySQL query', expect.anything())
      // Not a thread's number: nothing is connected for it.
      expect(await killQuery(lib, connectionOptions(inject('mysqlUrl')), 1.5)).toBe('failed')
    } finally {
      failed.mockRestore()
    }
  })

  describe('a kill that gets no answer', () => {
    /** mysql2 as far as a kill uses it: one connection, opened after `connectMs`. */
    function library(connection: object, connectMs = 0) {
      const createConnection = vi.fn(async () => {
        if (connectMs) await new Promise((resolve) => setTimeout(resolve, connectMs))
        return connection
      })
      return { createConnection } as unknown as MySql
    }
    const never = () => new Promise<never>(() => {})
    let failed: MockInstance<typeof console.error>

    beforeEach(() => {
      vi.useFakeTimers()
      failed = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      failed.mockRestore()
      vi.useRealTimers()
    })

    it.each([
      ['the time it was given', 500, 500],
      ['ten seconds, given none', 10_000, undefined],
    ])(
      'is given up after %s: its connection is cut, and it may still land',
      async (_, ms, given) => {
        const connection = { query: vi.fn(never), end: vi.fn(), destroy: vi.fn() }
        const heard = vi.fn()
        void killQuery(library(connection), {}, 7, given).then(heard)
        await vi.advanceTimersByTimeAsync(ms - 1)
        expect(connection.query.mock.calls).toEqual([['KILL QUERY 7']])
        expect(heard).not.toHaveBeenCalled()
        expect(connection.destroy).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(heard.mock.calls).toEqual([['unanswered']])
        expect(connection.destroy).toHaveBeenCalledTimes(1)
        expect(failed.mock.calls).toEqual([
          ['otw-db: could not stop a MySQL query', new Error(`It had no answer within ${ms} ms.`)],
        ])
        expect(vi.getTimerCount()).toBe(0)
      },
    )

    it('is never sent on a connection that opens only after its time is up', async () => {
      const connection = { query: vi.fn(never), end: vi.fn(), destroy: vi.fn() }
      const heard = vi.fn()
      void killQuery(library(connection, 800), {}, 7, 500).then(heard)
      await vi.advanceTimersByTimeAsync(500)
      // Nothing was sent, so nothing can land.
      expect(heard.mock.calls).toEqual([['failed']])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(connection.query).not.toHaveBeenCalled()
      expect(connection.destroy).toHaveBeenCalledTimes(1)
    })

    it('lets nothing out when its connection fails only after its time is up', async () => {
      const unheard = vi.fn()
      process.on('unhandledRejection', unheard)
      try {
        const createConnection = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 800))
          throw new Error('connect ETIMEDOUT')
        })
        const heard = vi.fn()
        void killQuery({ createConnection } as unknown as MySql, {}, 7, 500).then(heard)
        await vi.advanceTimersByTimeAsync(10_000)
        expect(heard.mock.calls).toEqual([['failed']])
        vi.useRealTimers()
        await new Promise((resolve) => setImmediate(resolve))
        expect(unheard).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unheard)
      }
    })

    it('was taken all the same when only its goodbye gets no answer, and that connection is cut too', async () => {
      const connection = { query: vi.fn(async () => [{}]), end: vi.fn(never), destroy: vi.fn() }
      const heard = vi.fn()
      void killQuery(library(connection), {}, 7, 500).then(heard)
      await vi.advanceTimersByTimeAsync(500)
      expect(heard.mock.calls).toEqual([['taken']])
      expect(connection.destroy).toHaveBeenCalledTimes(1)
      expect(failed).not.toHaveBeenCalled()
    })

    it('is in doubt when its connection fails once it was sent, and failed when the server refuses it', async () => {
      const lost = Object.assign(new Error('read ECONNRESET'), { fatal: true })
      const dropped = { query: vi.fn(() => Promise.reject(lost)), end: vi.fn(), destroy: vi.fn() }
      expect(await killQuery(library(dropped), {}, 7, 500)).toBe('unanswered')
      expect(dropped.destroy).toHaveBeenCalledTimes(1)
      const denied = { sqlMessage: 'You are not owner of thread 7', errno: 1095, sqlState: 'HY000' }
      const refused = {
        query: vi.fn(() => Promise.reject(denied)),
        end: vi.fn(),
        destroy: vi.fn(),
      }
      expect(await killQuery(library(refused), {}, 7, 500)).toBe('failed')
      // That connection still answers: it is told goodbye, not cut.
      expect(refused.end).toHaveBeenCalledTimes(1)
      expect(refused.destroy).not.toHaveBeenCalled()
      expect(failed.mock.calls).toEqual([
        ['otw-db: could not stop a MySQL query', lost],
        ['otw-db: could not stop a MySQL query', denied],
      ])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('failed with nothing to report when the server has no such thread any more: only that refusal is the wanted result', async () => {
      const unknown = { sqlMessage: 'Unknown thread id: 7', errno: 1094, sqlState: 'HY000' }
      const refused = {
        query: vi.fn(() => Promise.reject(unknown)),
        end: vi.fn(),
        destroy: vi.fn(),
      }
      expect(await killQuery(library(refused), {}, 7, 500)).toBe('failed')
      expect(refused.end).toHaveBeenCalledTimes(1)
      expect(refused.destroy).not.toHaveBeenCalled()
      expect(failed).not.toHaveBeenCalled()
      // The same number from anything but the server is no answer of its: the kill may land.
      const cut = Object.assign(new Error('read ECONNRESET'), { errno: 1094, fatal: true })
      const dropped = { query: vi.fn(() => Promise.reject(cut)), end: vi.fn(), destroy: vi.fn() }
      expect(await killQuery(library(dropped), {}, 7, 500)).toBe('unanswered')
      expect(failed.mock.calls).toEqual([['otw-db: could not stop a MySQL query', cut]])
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('reads mysql2’s errors as the API’s: the server’s refusal with its number, the rest as the connection’s', () => {
    const refused = toError({ sqlMessage: 'Duplicate entry', sqlState: '23000', errno: 1062 })
    expect(refused).toBeInstanceOf(QueryError)
    expect(refused).toMatchObject({
      message: 'Duplicate entry',
      sqlState: '23000',
      details: { errno: 1062 },
    })
    // A statement someone else's KILL QUERY ended keeps its number, under the SQLSTATE of a stop.
    expect(toError({ sqlMessage: 'Query execution was interrupted', errno: 1317 })).toMatchObject({
      sqlState: '70100',
      details: { errno: 1317 },
    })
    expect((toError({ sqlMessage: 'odd', sqlState: 'HY000' }) as QueryError).details).toEqual({})
    expect(
      (toError({ sqlMessage: 'odd', sqlState: 'HY000', errno: '1062' }) as QueryError).details,
    ).toEqual({})
    const lost = toError({ sqlMessage: 'gone', errno: 2013, fatal: true, message: 'gone away' })
    expect(lost).toBeInstanceOf(ConnectionError)
    expect(lost.message).toBe('The MySQL connection failed: gone away')
  })

  it('stays out of the package’s API', () => {
    for (const name of [...Object.keys(driverFile), ...Object.keys(connectionFile)]) {
      if (!PUBLIC.includes(name)) expect(api, name).not.toHaveProperty(name)
    }
    expect(Object.keys(api)).toEqual(expect.arrayContaining(PUBLIC))
    expect(Object.keys(driverFile)).toEqual(expect.arrayContaining(['hexLiteral', 'serverOf']))
    expect(Object.keys(connectionFile)).toEqual(
      expect.arrayContaining(['loadMySql', 'connectionOptions', 'killQuery', 'watchStatement']),
    )
  })
})
