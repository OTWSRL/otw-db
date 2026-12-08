import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { queryObjects } from 'node:v8'
import mysql, { type ConnectionOptions } from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { ConnectionError, mysqlDriver, QueryError } from '../src/index.ts'
import { loadMySql, type MySql } from '../src/drivers/mysql-connection.ts'
import { importOptions, openImporter } from '../src/drivers/mysql-import.ts'
import type { Importer, ImportRan, ImportRanLast, ImportResult } from '../src/types.ts'
import { MySqlSplitter } from '../../ui/src/import/lex.ts'

/** This file's own database on each server, and one more to select and to drop. */
const DATABASE = 'otw_db_import_test'
const OTHER = 'otw_db_import_tést'
/** A login with rights on this file's databases and nothing else. */
const LOGIN = { user: 'otw_db_import', password: 'import-pw' }
const LIMIT = { timeoutMs: 10_000 }
/** Minutes of reading rows, which KILL QUERY ends with error 1317 on both servers. */
const SCAN = `SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b,
  information_schema.COLUMNS c`
/** A million rows, in well under a second: the next statement after a kill, run whole. */
const MILLION = 'SELECT COUNT(*) FROM numbers a, numbers b'
const INTERRUPTED = { error: { errno: 1317, code: '70100' } }
const BUSY = {
  status: 409,
  code: 'conflict',
  message: 'The import’s connection is busy.',
  unsent: true,
}
/** ASCII's characters that are not letters, digits or space: those a character set may read otherwise. */
const PUNCTUATION = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).filter(
  (c) => !/[\dA-Za-z]/.test(c),
)
/** A statement with every one of them in its string, and nothing beyond ASCII. */
const ASCII = `DO '${PUNCTUATION.join('').replace(/['\\]/g, '$&$&')}'`
/** The collation each server gives utf8mb4 text that names none: MySQL 8.4's, and MariaDB 11.4's. */
const OWN_COLLATION: Record<string, string> = {
  MySQL: 'utf8mb4_0900_ai_ci',
  MariaDB: 'utf8mb4_uca1400_ai_ci',
}

type Key = 'mysqlUrl' | 'mariadbUrl'

/** The server's URL at this file's database, with `query` as its options. */
function urlOf(key: Key, query = '', login?: typeof LOGIN): string {
  const url = new URL(inject(key))
  url.pathname = `/${DATABASE}`
  url.search = query
  if (login) Object.assign(url, { username: login.user, password: login.password })
  return url.href
}

/** The statement ran, and its session after it is known: its result, or the test fails with why not. */
function ran(result: ImportResult): ImportRan {
  if (result.error) throw new Error(`refused: ${result.error.errno} ${result.error.message}`)
  if (result.lost) throw new Error(`lost: ${result.lost.message}`)
  return result
}

/**
 * What a call after the connection went rejects with: an error of its own that says nothing of
 * the call was sent, with the one `onLost` listeners were told as its cause, and its words.
 */
async function unsentAfter(call: Promise<unknown>, lost: unknown): Promise<void> {
  const error = await call.then(
    () => expect.unreachable('it answered'),
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ConnectionError)
  expect(error).toMatchObject({ unsent: true, message: (lost as Error).message })
  expect((error as Error).cause).toBe(lost)
}

/** The statement ran and was its connection's last: its result, or the test fails with what came instead. */
function ranLast(result: ImportResult): ImportRanLast {
  if (result.error) throw new Error(`refused: ${result.error.errno} ${result.error.message}`)
  if (!result.lost) throw new Error(`not lost: ${JSON.stringify(result)}`)
  return result
}

/**
 * mysql2, with every connection after the first held back until `release()`: the first is the
 * import's own, the rest carry its KILL QUERY.
 */
function heldKills(lib: MySql) {
  let opened = 0
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const createConnection = async (options: ConnectionOptions) => {
    if (opened++ > 0) await released
    return lib.createConnection(options)
  }
  return { lib: { ...lib, createConnection } as MySql, release, kills: () => opened - 1 }
}

/** mysql2, with every connection after the first one that takes a statement and never answers. */
function deafKills(lib: MySql) {
  let opened = 0
  const deaf = { query: () => new Promise<never>(() => {}), end: async () => {}, destroy() {} }
  const createConnection = async (options: ConnectionOptions) =>
    opened++ > 0 ? deaf : lib.createConnection(options)
  return { ...lib, createConnection } as unknown as MySql
}

/** What mysql2 holds of a statement it was asked to send. */
interface Sent {
  sql: string
  onResult: unknown
  _rows: unknown[][]
}

/** The connection underneath mysql2's promise one: it sends the statements. */
interface Core {
  config: { namedPlaceholders?: boolean }
  /** Its id on the server as the handshake gave it: the low 32 bits. */
  threadId: number
  query(...asked: unknown[]): Sent
  end(): void
}

/** mysql2, with `change` applied to the connection underneath each one it opens. */
function tampered(lib: MySql, change: (core: Core) => void): MySql {
  const createConnection = async (options: ConnectionOptions) => {
    const connection = await lib.createConnection(options)
    change((connection as unknown as { connection: Core }).connection)
    return connection
  }
  return { ...lib, createConnection } as MySql
}

/** mysql2, with every statement its connections are asked to send written down as it holds it. */
function recorded(lib: MySql) {
  const sent: Sent[] = []
  const record = (core: Core) => {
    const query = core.query.bind(core)
    core.query = (...asked) => {
      const command = query(...asked)
      sent.push(command)
      return command
    }
  }
  return { lib: tampered(lib, record), sent }
}

/**
 * mysql2, with the statements `held` picks never sent: whoever asked waits on an answer that
 * can't come, as from a server that has stopped answering. `reached` is called for each.
 */
function withheld(lib: MySql, held: (sql: string) => boolean, reached: () => void): MySql {
  return tampered(lib, (core) => {
    const query = core.query.bind(core)
    core.query = (...asked) => {
      if (!held((asked[0] as Sent).sql)) return query(...asked)
      reached()
      return new EventEmitter() as unknown as Sent
    }
  })
}

/** mysql2, with each statement its connections are asked to send put through `change` first. */
function rewritten(lib: MySql, change: (sql: string) => string): MySql {
  return tampered(lib, (core) => {
    const query = core.query.bind(core)
    core.query = (asked, ...rest) =>
      query({ ...(asked as Sent), sql: change((asked as Sent).sql) }, ...rest)
  })
}

/**
 * mysql2, with its connections opened without asking the server to report their session with
 * each answer (CLIENT_SESSION_TRACK): as behind a proxy that does not pass that on. The server
 * takes every SET of the reports all the same, and says nothing.
 */
function untracked(lib: MySql): MySql {
  const createConnection = (options: ConnectionOptions) =>
    lib.createConnection({ ...options, flags: [...(options.flags as string[]), '-SESSION_TRACK'] })
  return { ...lib, createConnection } as MySql
}

/** The statements of `file` as the browser cuts them, for a session in either server's own mode. */
function cut(file: string, product: string): string[] {
  const splitter = new MySqlSplitter({
    mode: { noBackslashEscapes: false, ansiQuotes: false },
    maxStatement: 1_048_576,
    mariadb: product === 'MariaDB',
  })
  const found: string[] = []
  const take = () => {
    for (let next = splitter.next(); next; next = splitter.next()) found.push(next.text)
  }
  splitter.push(file)
  take()
  splitter.end()
  take()
  return found
}

/**
 * The container the server at `url` runs in, by the port it is published on: one these tests
 * started, or CI's service. Its own command-line client is in there with it. Null where there is
 * no Docker, or not one container that publishes that port: a TEST_*_URL that names a server
 * elsewhere.
 */
function containerOf(url: string): string | null {
  const published = `:${new URL(url).port}->`
  let running: string
  try {
    running = execFileSync('docker', ['ps', '--format', '{{.Names}}\t{{.Ports}}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  const names = running
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([, ports]) => ports?.includes(published))
    .map(([name]) => name!)
  return names.length === 1 ? names[0]! : null
}

/** Why a test that compares with the server's own client did not run. */
const NO_CLIENT =
  'No container of this server here to run its own client in: its TEST_*_URL names a server elsewhere.'

/**
 * Runs `file` in this file's database through the server's own command-line client, in
 * `container`, as `mysql --force < file` does: on past a statement the server refuses. It answers
 * with those refusals, each as the client reports it: the server's number, and the line it was on.
 */
function throughClient(key: Key, container: string, file: string): string[] {
  const url = new URL(inject(key))
  const client = key === 'mysqlUrl' ? 'mysql' : 'mariadb'
  const { status, stderr } = spawnSync(
    'docker',
    [
      ...['exec', '-i', container, client, '--host=127.0.0.1'],
      ...[`--user=${url.username}`, `--password=${url.password}`],
      // The file is UTF-8, and the client is told so. What the file sets, it does not follow.
      ...['--default-character-set=utf8mb4', '--force', DATABASE],
    ],
    { input: file, encoding: 'utf8' },
  )
  if (status !== 0) throw new Error(`The ${client} client did not run the file: ${stderr}`)
  return [...stderr.matchAll(/^ERROR (\d+) \(\w+\) at line (\d+)/gm)].map(
    ([, errno, line]) => `${errno} at line ${line}`,
  )
}

/**
 * mysql2, with nothing sent from `here()` on: its connections answer every statement themselves,
 * with an OK, and the connection's own question with the one row it asks for. At a speed no
 * server has, for a test that needs statements by the hundred thousand.
 */
function answeredHere(lib: MySql) {
  let answering = false
  const answer = (sql: string): Sent => {
    const command = new EventEmitter()
    queueMicrotask(() => {
      if (sql.startsWith('SELECT CAST(')) {
        command.emit('fields', [])
        command.emit(
          'result',
          ['', DATABASE, 'utf8mb4', '', 'ON', 'ON'].map((text) => Buffer.from(text)),
        )
      } else {
        command.emit('result', { serverStatus: 2, affectedRows: 0, warningStatus: 0 })
      }
      command.emit('end')
    })
    return command as unknown as Sent
  }
  const answered = tampered(lib, (core) => {
    const query = core.query.bind(core)
    core.query = (...asked) => (answering ? answer((asked[0] as Sent).sql) : query(...asked))
  })
  return { lib: answered, here: () => void (answering = true) }
}

/** A kind of object nothing makes: counting it is cheap. */
class Nothing {}

/**
 * The memory in use, in bytes, with everything nobody holds any more let go first. Node has the
 * engine collect it all before it counts what is left of a kind, which it offers for tests of
 * what is kept; the collector itself can't be called unless a flag says so as the process starts.
 */
function heapHeld(): number {
  queryObjects(Nothing, { format: 'count' })
  return process.memoryUsage().heapUsed
}

/** An error nobody asked for, as a server sends one before it hangs up: 1053, its shutdown. */
const HANGING_UP = packet(
  Buffer.concat([
    Buffer.from([0xff, 0x1d, 0x04]),
    Buffer.from('#08S01Server shutdown in progress'),
  ]),
)

/** One packet of the protocol, the first of its exchange: three bytes of length, and its number. */
function packet(payload: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUIntLE(payload.length, 0, 3)
  return Buffer.concat([head, payload])
}

/**
 * A relay to the server at `url`, as a proxy stands before one. After `hangUp()`, the next thing
 * the server sends goes on with HANGING_UP behind it in the same write: the client reads a
 * statement's answer and the end of its connection in one go. After `silence()`, the
 * connections open by then hear no more of the server, not its hanging up either: to their
 * clients it is still there. A connection made later is passed on as before.
 */
async function relay(url: string) {
  const address = new URL(url)
  const port = Number(address.port)
  const sockets = new Set<Socket>()
  const servers = new Set<Socket>()
  const silent = new Set<Socket>()
  let hangingUp = false
  const server = createServer((client) => {
    const upstream = connect(port, address.hostname)
    servers.add(upstream)
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      // One side going is the other's end, and no test's failure.
      socket.on('error', () => {})
      socket.on('close', () => {
        if (!silent.has(socket)) (socket === client ? upstream : client).destroy()
      })
    }
    client.pipe(upstream)
    upstream.on('data', (chunk: Buffer) => {
      if (silent.has(upstream)) return
      client.write(hangingUp ? Buffer.concat([chunk, HANGING_UP]) : chunk)
      hangingUp = false
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  address.port = String((server.address() as AddressInfo).port)
  return {
    url: address.href,
    hangUp: () => void (hangingUp = true),
    silence() {
      for (const upstream of servers) silent.add(upstream)
    },
    close() {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

/**
 * Makes the waits of these lengths, in milliseconds, as short as the test says, and answers
 * with every wait asked for from then on, at the length it was asked. A wait the code asks for
 * at another length is not shortened, and its own length is not in the list: so the list says
 * which lengths the code keeps, where the time a test takes only says about how long.
 */
function hurry(waits: [number, number][]): number[] {
  const shorter = new Map(waits)
  const asked: number[] = []
  const later = globalThis.setTimeout
  vi.stubGlobal('setTimeout', (run: () => void, ms?: number) => {
    asked.push(ms ?? 0)
    return later(run, shorter.get(ms ?? 0) ?? ms)
  })
  return asked
}

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('an import’s connection to %s', (product, key) => {
  let root: mysql.Connection
  const opened: Importer[] = []
  const others: mysql.Connection[] = []

  /** An import's connection, ended after the test. */
  async function open(
    query = '',
    { lib, login, idleMs }: { lib?: MySql; login?: typeof LOGIN; idleMs?: number } = {},
  ): Promise<Importer> {
    const importer = await openImporter(lib ?? (await loadMySql()), urlOf(key, query, login), {
      ...(idleMs === undefined ? {} : { idleMs }),
    })
    opened.push(importer)
    return importer
  }

  /** Someone else's connection to the same database, closed after the test. */
  async function someoneElse(): Promise<mysql.Connection> {
    const other = await mysql.createConnection({
      uri: inject(key).replace(/^mariadb:/, 'mysql:'),
      database: DATABASE,
    })
    others.push(other)
    return other
  }

  /** One value, read on the root connection. */
  async function value(sql: string, values: unknown[] = []): Promise<unknown> {
    const [rows] = await root.query({ sql, values, rowsAsArray: true })
    return (rows as unknown[][])[0]?.[0]
  }

  /** What `expression` is in the import's session: it writes it down, and root reads it. */
  async function says(importer: Importer, expression: string): Promise<unknown> {
    await root.query(`DELETE FROM ${DATABASE}.said`)
    ran(await importer.run(`INSERT INTO ${DATABASE}.said SELECT ${expression}`, LIMIT))
    return value(`SELECT v FROM ${DATABASE}.said`)
  }

  /** Whether the server still has the connection with this id. */
  async function alive(thread: number): Promise<boolean> {
    const found = await value('SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID = ?', [
      thread,
    ])
    return Number(found) === 1
  }

  async function gone(thread: number): Promise<void> {
    await vi.waitFor(async () => expect(await alive(thread)).toBe(false), {
      timeout: 5_000,
      interval: 50,
    })
  }

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: inject(key).replace(/^mariadb:/, 'mysql:') })
    for (const database of [DATABASE, OTHER]) {
      await root.query(`DROP DATABASE IF EXISTS \`${database}\``)
      await root.query(`CREATE DATABASE \`${database}\``)
    }
    await root.query(`DROP USER IF EXISTS '${LOGIN.user}'@'%'`)
    await root.query(`CREATE USER '${LOGIN.user}'@'%' IDENTIFIED BY '${LOGIN.password}'`)
    await root.query(`GRANT ALL ON \`${DATABASE}\`.* TO '${LOGIN.user}'@'%'`)
    await root.query(`USE ${DATABASE}`)
    await root.query('CREATE TABLE said (v TEXT)')
    await root.query('CREATE TABLE kept (n INTEGER) ENGINE=InnoDB')
    await root.query('CREATE TABLE locks (id INTEGER PRIMARY KEY, v INTEGER) ENGINE=InnoDB')
    await root.query('INSERT INTO locks VALUES (1,0),(2,0),(3,0),(4,0),(5,0),(6,0),(7,0),(8,0)')
    await root.query('CREATE TABLE digits (i INTEGER)')
    await root.query('INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)')
    await root.query('CREATE TABLE numbers (i INTEGER)')
    await root.query(
      'INSERT INTO numbers SELECT a.i + 10 * b.i + 100 * c.i FROM digits a, digits b, digits c',
    )
    await root.query(
      `CREATE PROCEDURE tracking_off() BEGIN
         SET session_track_state_change = OFF, session_track_system_variables = ''; END`,
    )
    await root.query(
      `CREATE PROCEDURE hides_and_fails() BEGIN
         SET session_track_system_variables = '', session_track_state_change = OFF;
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'; END`,
    )
    await root.query('CREATE PROCEDURE rows_and_more() BEGIN SELECT 1; SELECT i FROM digits; END')
    // What a routine sets of sql_mode is its own: its caller's is put back when it returns.
    await root.query(
      "CREATE PROCEDURE backslashes_plain() BEGIN SET sql_mode = 'NO_BACKSLASH_ESCAPES'; END",
    )
    await root.query("CREATE PROCEDURE backslashes_escape() BEGIN SET sql_mode = ''; END")
    await root.query(
      `CREATE FUNCTION backslashes_plain_too() RETURNS INTEGER DETERMINISTIC NO SQL BEGIN
         SET sql_mode = 'NO_BACKSLASH_ESCAPES'; RETURN 1; END`,
    )
    // Declared as the binary log wants it, which is not what it does.
    await root.query(
      `CREATE FUNCTION quietly() RETURNS INTEGER DETERMINISTIC NO SQL BEGIN
         SET session_track_system_variables = '', session_track_state_change = OFF;
         RETURN 1; END`,
    )
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all(opened.splice(0).map((importer) => importer.end()))
    for (const other of others.splice(0)) other.destroy()
  })

  afterAll(async () => {
    for (const database of [DATABASE, OTHER]) {
      await root.query(`DROP DATABASE IF EXISTS \`${database}\``)
    }
    await root.query(`DROP USER IF EXISTS '${LOGIN.user}'@'%'`)
    await root.end()
  })

  describe('as it opens', () => {
    it('runs one statement a round trip whatever the URL says: ?multipleStatements=true&charset=latin1&flags=MULTI_STATEMENTS', async () => {
      const importer = await open(
        '?multipleStatements=true&charset=latin1&flags=MULTI_STATEMENTS&namedPlaceholders=true',
      )
      const two = await importer.run(
        'CREATE TABLE two_first (x INTEGER); CREATE TABLE two_second (x INTEGER)',
        LIMIT,
      )
      expect(two).toMatchObject({ error: { errno: 1064, code: '42000' } })
      expect(
        await value(
          `SELECT COUNT(*) FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE 'two_%'`,
          [DATABASE],
        ),
      ).toBe(0)
      // The URL's character set would have its text read as latin1.
      expect(
        await says(importer, "CONCAT(@@character_set_client, ' ', @@character_set_connection)"),
      ).toBe('utf8mb4 utf8mb4')
      // And the connection is as good as before the refusal.
      expect(ran(await importer.run('DO 0', LIMIT))).toMatchObject({ affected: 0, rows: 0 })
    })

    it('takes from the URL where the server is and who logs in, and of its options only ssl, socketPath and connectTimeout', () => {
      const options = importOptions(
        'mariadb://ana:s%40cret@db.example:3307/shop?charset=latin1&ssl=%7B%7D&flags=MULTI_STATEMENTS&multipleStatements=true&timezone=Z&namedPlaceholders=true&connectTimeout=500&socketPath=%2Ftmp%2Fmy.sock&__proto__=1&infileStreamFactory=1',
      )
      expect(options).toEqual({
        uri: 'mysql://ana:s%40cret@db.example:3307/shop?ssl=%7B%7D&connectTimeout=500&socketPath=%2Ftmp%2Fmy.sock',
        flags: ['-MULTI_STATEMENTS', '-IGNORE_SPACE', '-FOUND_ROWS', '-LOCAL_FILES'],
        charset: 'UTF8MB4_UNICODE_CI',
        connectAttributes: { program_name: 'otw-db' },
      })
    })

    it('refuses a connection that would run two statements sent as one, and leaves none behind', async () => {
      const lib = await loadMySql()
      const threads: number[] = []
      // A mysql2 that no longer drops the flag it is told to: nothing else could let it through.
      const createConnection = async (options: ConnectionOptions) => {
        const connection = await lib.createConnection({
          ...options,
          flags: ['MULTI_STATEMENTS', '-LOCAL_FILES'],
        })
        threads.push(connection.threadId)
        return connection
      }
      const opening = openImporter({ ...lib, createConnection } as MySql, urlOf(key))
      await expect(opening).rejects.toMatchObject({
        status: 500,
        code: 'unsafe-connection',
        message:
          'This connection would run two statements sent as one, so no import can use it. Nothing of the file was sent.',
      })
      expect(threads).toHaveLength(1)
      await gone(threads[0]!)
    })

    it('gives a server that takes the connection and then says nothing thirty seconds, and lets the connection go', async () => {
      const threads: number[] = []
      const lib = await loadMySql()
      const createConnection = async (options: ConnectionOptions) => {
        const connection = await lib.createConnection(options)
        threads.push(connection.threadId)
        // Asked, it answers nothing, and never ends.
        const core = (connection as unknown as { connection: Core }).connection
        core.query = () => new EventEmitter() as unknown as Sent
        return connection
      }
      const waits = hurry([[30_000, 300]])
      const started = performance.now()
      const silent = await openImporter({ ...lib, createConnection } as MySql, urlOf(key)).catch(
        (e: unknown) => e,
      )
      expect(silent).toBeInstanceOf(ConnectionError)
      expect(silent).toMatchObject({ message: 'MySQL did not answer within 30000 ms.' })
      expect(waits).toContain(30_000)
      expect(performance.now() - started).toBeLessThan(5_000)
      await gone(threads[0]!)
    })

    it('asks its own questions of a session that opens with no row for a SELECT (sql_select_limit = 0)', async () => {
      const lib = await loadMySql()
      // As a server's own setting, or its init_connect, would have every session open.
      const createConnection = async (options: ConnectionOptions) => {
        const connection = await lib.createConnection(options)
        await connection.query('SET sql_select_limit = 0')
        return connection
      }
      const importer = await open('', { lib: { ...lib, createConnection } as MySql })
      expect(importer.target).toMatchObject({ product, thread: expect.any(Number) })
      expect(await says(importer, 'CONNECTION_ID()')).toBe(String(importer.target.thread))
      expect(await importer.state()).toMatchObject({ database: DATABASE, ansiQuotes: false })
    })

    it('has the server report its session whatever the session opened with: reports a server has off are turned on', async () => {
      const lib = await loadMySql()
      // As a server set to report nothing would have every session open.
      const createConnection = async (options: ConnectionOptions) => {
        const connection = await lib.createConnection(options)
        await connection.query(
          "SET session_track_schema = OFF, session_track_state_change = OFF, session_track_system_variables = ''",
        )
        return connection
      }
      const importer = await open('', { lib: { ...lib, createConnection } as MySql })
      try {
        ran(await importer.run('CREATE DATABASE otw_db_import_reported', LIMIT))
        expect(ran(await importer.run('USE otw_db_import_reported', LIMIT)).database).toBe(
          'otw_db_import_reported',
        )
        expect(ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT)).ansiQuotes).toBe(true)
        // No setting of the session changes with this one: only the report of the database tells.
        expect(
          ran(await importer.run('DROP DATABASE otw_db_import_reported', LIMIT)).database,
        ).toBe(null)
      } finally {
        await root.query('DROP DATABASE IF EXISTS otw_db_import_reported')
      }
    })

    it('behaves as the mysql client’s does: a function’s name is still a name, rows changed are counted, and no local file is asked for', async () => {
      const local = await value('SELECT @@GLOBAL.local_infile')
      // On for the whole server meanwhile, which no other test's connection can use: every one
      // of the driver's connects without the right to be asked for a file.
      await root.query('SET GLOBAL local_infile = 1')
      try {
        const importer = await open()
        expect(importer.target.sqlMode).not.toContain('IGNORE_SPACE')
        ran(await importer.run('CREATE TABLE count (x INTEGER)', LIMIT))
        expect(ran(await importer.run('INSERT INTO count VALUES (1)', LIMIT)).affected).toBe(1)
        // Rows it changed, not rows it matched.
        expect(ran(await importer.run('UPDATE count SET x = 1', LIMIT)).affected).toBe(0)
        const refused = await importer.run(
          "LOAD DATA LOCAL INFILE '/etc/hostname' INTO TABLE count",
          LIMIT,
        )
        // The server's own no: it never asked this process for the file.
        expect(refused.error?.errno).toBe(product === 'MySQL' ? 3948 : 4166)
        expect(await importer.state()).toMatchObject({ inTransaction: false })
      } finally {
        await root.query(`SET GLOBAL local_infile = ${Number(local)}`)
        await root.query('DROP TABLE IF EXISTS count')
      }
    })

    it('compares text as the mysql client’s session does: by the server’s own collation for utf8mb4, so what a file sets compares with a column', async () => {
      const importer = await open()
      try {
        ran(
          await importer.run(
            'CREATE TABLE collated (name VARCHAR(20) CHARACTER SET utf8mb4)',
            LIMIT,
          ),
        )
        // What this server gives utf8mb4 text that names no collation.
        const own = await value(
          `SELECT COLLATION_NAME FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'collated'`,
          [DATABASE],
        )
        expect(own).toBe(OWN_COLLATION[product])
        expect(await says(importer, '@@collation_connection')).toBe(own)
        ran(await importer.run("INSERT INTO collated VALUES ('x')", LIMIT))
        // No SET NAMES in the file. Under another collation the server refuses the comparison:
        // 1267, "Illegal mix of collations".
        ran(await importer.run("SET @name = 'x'", LIMIT))
        expect(
          ran(await importer.run('SELECT name FROM collated WHERE name = @name', LIMIT)).rows,
        ).toBe(1)
        // And its text still goes and comes as utf8mb4.
        expect(
          await says(
            importer,
            "CONCAT_WS(' ', @@character_set_client, @@character_set_connection, @@character_set_results)",
          ),
        ).toBe('utf8mb4 utf8mb4 utf8mb4')
      } finally {
        await root.query('DROP TABLE IF EXISTS collated')
      }
    })

    it('says which server it reached, its own id there, and the sql_mode its session opened with', async () => {
      const importer = await open()
      const version = String(await value('SELECT VERSION()'))
      expect(importer.target).toEqual({
        product,
        version: /^[\d.]+/.exec(version)![0],
        thread: expect.any(Number),
        sqlMode: await value('SELECT @@GLOBAL.sql_mode'),
      })
      expect(await says(importer, 'CONNECTION_ID()')).toBe(String(importer.target.thread))
      expect(await importer.state()).toEqual({
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        database: DATABASE,
        characterSet: 'utf8mb4',
      })
    })

    it('takes its id from the server’s CONNECTION_ID(), not from the handshake, which holds only its low 32 bits', async () => {
      const threads: number[] = []
      // The handshake's id as it would be past 2^32 connections: another's.
      const lib = tampered(await loadMySql(), (core) => {
        threads.push(core.threadId)
        core.threadId = 1
      })
      const importer = await open('', { lib })
      expect(importer.target.thread).toBe(threads[0])
      expect(await says(importer, 'CONNECTION_ID()')).toBe(String(importer.target.thread))
      // And that is the id its kill names.
      expect(await importer.run(SCAN, { timeoutMs: 300 })).toMatchObject(INTERRUPTED)
    })

    it('opens for a login with rights on its own database alone, and stops its statements too', async () => {
      const importer = await open('', { login: LOGIN })
      expect(await says(importer, 'CURRENT_USER()')).toBe(`${LOGIN.user}@%`)
      const started = performance.now()
      // A wait alone in its statement answers a kill as if it had finished.
      ran(await importer.run('DO SLEEP(30)', { timeoutMs: 300 }))
      expect(performance.now() - started).toBeLessThan(5_000)
      expect(ran(await importer.run(MILLION, LIMIT)).rows).toBe(1)
    })

    it('asks the server to keep it through the time an import may sit unused: raised when lower, never lowered', async () => {
      const usual = Number(await value('SELECT @@GLOBAL.wait_timeout'))
      expect(usual).toBeGreaterThan(1_000)
      // The server's own setting, so every connection that opens meanwhile takes it, the other
      // test files' too: five minutes is under what an import asks for, and far over the time
      // any test leaves a connection unused.
      await root.query('SET GLOBAL wait_timeout = 300')
      try {
        // Five minutes unused, given none; a minute more than it was told otherwise.
        expect(await says(await open(), '@@SESSION.wait_timeout')).toBe('360')
        expect(await says(await open('', { idleMs: 600_000 }), '@@SESSION.wait_timeout')).toBe(
          '660',
        )
        expect(await says(await open('', { idleMs: 30_000 }), '@@SESSION.wait_timeout')).toBe('300')
      } finally {
        await root.query(`SET GLOBAL wait_timeout = ${usual}`)
      }
      expect(await says(await open(), '@@SESSION.wait_timeout')).toBe(String(usual))
      await expect(open('', { idleMs: Number.NaN })).rejects.toMatchObject({ status: 400 })
    })
  })

  describe('from one statement to the next', () => {
    it('keeps what the file set: session settings, user variables, LOCK TABLES and an open transaction', async () => {
      const importer = await open()
      await root.query('DELETE FROM kept')
      ran(await importer.run('SET @n = 41, SESSION group_concat_max_len = 4321', LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (@n + 1)', LIMIT))
      expect(await value('SELECT n FROM kept')).toBe(42)
      expect(await says(importer, '@@SESSION.group_concat_max_len')).toBe('4321')

      ran(await importer.run('LOCK TABLES kept WRITE', LIMIT))
      const other = await someoneElse()
      await other.query('SET SESSION lock_wait_timeout = 1')
      await expect(other.query('SELECT COUNT(*) FROM kept')).rejects.toMatchObject({ errno: 1205 })
      ran(await importer.run('UNLOCK TABLES', LIMIT))
      await other.query('SELECT COUNT(*) FROM kept')

      expect(ran(await importer.run('START TRANSACTION', LIMIT)).inTransaction).toBe(true)
      const inserted = ran(await importer.run('INSERT INTO kept VALUES (7), (8)', LIMIT))
      expect(inserted).toMatchObject({ affected: 2, warnings: 0, rows: 0, inTransaction: true })
      // Not committed on the file's behalf: nobody else sees them yet.
      expect(await value('SELECT COUNT(*) FROM kept WHERE n IN (7, 8)')).toBe(0)
      expect(ran(await importer.run('DO 0', LIMIT)).inTransaction).toBe(true)
      expect(ran(await importer.run('COMMIT', LIMIT)).inTransaction).toBe(false)
      expect(await value('SELECT COUNT(*) FROM kept WHERE n IN (7, 8)')).toBe(2)
    })

    it('says a transaction is open when a statement that returned rows began it', async () => {
      const importer = await open()
      ran(await importer.run('SET autocommit = 0', LIMIT))
      expect(ran(await importer.run('DO 0', LIMIT)).inTransaction).toBe(false)
      expect(ran(await importer.run('SELECT * FROM kept', LIMIT)).inTransaction).toBe(true)
      expect(ran(await importer.run('ROLLBACK', LIMIT)).inTransaction).toBe(false)
    })

    it('reports the transaction gone after a deadlock a second connection provoked', async () => {
      const importer = await open()
      const other = await someoneElse()
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('UPDATE locks SET v = 1 WHERE id = 1', LIMIT))
      // The other has changed more rows, so the server undoes the import's transaction.
      await other.query('START TRANSACTION')
      await other.query('UPDATE locks SET v = 2 WHERE id >= 2')
      const waiting = other.query('UPDATE locks SET v = 2 WHERE id = 1')
      await sleep(300)
      const deadlocked = await importer.run('UPDATE locks SET v = 1 WHERE id = 2', LIMIT)
      expect(deadlocked).toMatchObject({ error: { errno: 1213, code: '40001' } })
      // The server's own no: it was sent.
      expect(deadlocked.error).not.toHaveProperty('unsent')
      expect(await importer.state()).toMatchObject({ inTransaction: false })
      await waiting
      await other.query('ROLLBACK')
      expect(await value('SELECT SUM(v) FROM locks')).toBe('0')
    })

    it('reports the transaction still open after a lock wait that ran out (1205), as the server’s default leaves it', async () => {
      expect(await value('SELECT @@GLOBAL.innodb_rollback_on_timeout')).toBe(0)
      const importer = await open()
      const other = await someoneElse()
      ran(await importer.run('SET SESSION innodb_lock_wait_timeout = 1', LIMIT))
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('UPDATE locks SET v = 3 WHERE id = 1', LIMIT))
      await other.query('START TRANSACTION')
      await other.query('UPDATE locks SET v = 4 WHERE id = 2')
      const waited = await importer.run('UPDATE locks SET v = 3 WHERE id = 2', LIMIT)
      expect(waited).toMatchObject({ error: { errno: 1205, code: 'HY000' } })
      expect(await importer.state()).toMatchObject({ inTransaction: true })
      await other.query('ROLLBACK')
      // What it did before the wait is still its own to commit.
      ran(await importer.run('COMMIT', LIMIT))
      expect(await value('SELECT v FROM locks WHERE id = 1')).toBe(3)
      await root.query('UPDATE locks SET v = 0')
    })

    it('counts a statement that is nothing on this server as done: a comment for another version, and an empty one (1065)', async () => {
      const importer = await open()
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (65)', LIMIT))
      const skipped = { affected: 0, warnings: 0, rows: 0, inTransaction: true, database: DATABASE }
      expect(
        await importer.run('/*!999999 CREATE TABLE never_made (x INTEGER) */', LIMIT),
      ).toMatchObject(skipped)
      // The server answers this one with an error, "Query was empty".
      expect(await importer.run(' ', LIMIT)).toEqual({
        ...skipped,
        noBackslashEscapes: false,
        ansiQuotes: false,
        characterSet: 'utf8mb4',
      })
      ran(await importer.run('ROLLBACK', LIMIT))
    })

    it('runs one statement at a time: another is refused while one runs, and nothing of it is sent', async () => {
      const importer = await open()
      await root.query('DELETE FROM kept')
      const first = importer.run('DO SLEEP(0.4)', LIMIT)
      await expect(importer.run('INSERT INTO kept VALUES (1)', LIMIT)).rejects.toMatchObject(BUSY)
      await expect(importer.state()).rejects.toMatchObject(BUSY)
      await expect(importer.use(OTHER)).rejects.toMatchObject(BUSY)
      ran(await first)
      expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
      expect(await importer.state()).toMatchObject({ database: DATABASE })
    })
  })

  describe('the file’s text', () => {
    /** Not ASCII, not all of it latin1, and four bytes for the last. */
    const TEXT = 'é€ñ – 日本 🙂'
    const BYTES = Buffer.from(TEXT, 'utf8').toString('hex').toUpperCase()
    /** A statement with a :name outside any quotes: the label of its loop. */
    const LABELLED = 'CREATE PROCEDURE labelled() BEGIN here:LOOP LEAVE here; END LOOP; END'
    /** A statement of that many bytes, which does nothing. */
    const statement = (bytes: number) => `DO '${'x'.repeat(bytes - 5)}'`

    beforeAll(async () => {
      await root.query(
        `CREATE TABLE bytes_kept (
           id INTEGER PRIMARY KEY, l VARCHAR(100) CHARACTER SET latin1, b VARBINARY(100),
           u VARCHAR(100) CHARACTER SET utf8mb4)`,
      )
    })

    it('reaches the server as the bytes the file holds after SET NAMES latin1', async () => {
      const importer = await open()
      ran(await importer.run('SET NAMES latin1', LIMIT))
      // Twice: the second is sent after the server has said its character set changed.
      ran(await importer.run(`INSERT INTO bytes_kept (id, l) VALUES (1, '${TEXT}')`, LIMIT))
      ran(await importer.run(`INSERT INTO bytes_kept (id, l) VALUES (2, '${TEXT}')`, LIMIT))
      expect(await value('SELECT HEX(l) FROM bytes_kept WHERE id = 1')).toBe(BYTES)
      expect(await value('SELECT HEX(l) FROM bytes_kept WHERE id = 2')).toBe(BYTES)
    })

    it('reaches the server as the bytes the file holds after SET NAMES binary, and after utf8mb4 again', async () => {
      const importer = await open()
      ran(await importer.run('SET NAMES binary', LIMIT))
      ran(await importer.run(`INSERT INTO bytes_kept (id, b) VALUES (3, '${TEXT}')`, LIMIT))
      expect(await value('SELECT HEX(b) FROM bytes_kept WHERE id = 3')).toBe(BYTES)
      ran(await importer.run('SET NAMES utf8mb4', LIMIT))
      ran(await importer.run(`INSERT INTO bytes_kept (id, u) VALUES (4, '${TEXT}')`, LIMIT))
      expect(await value('SELECT u FROM bytes_kept WHERE id = 4')).toBe(TEXT)
    })

    describe('once the file has set a character set', () => {
      const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex').toUpperCase()
      /**
       * A file whose statements read two ways after a character that ends, in UTF-8, on a byte
       * that takes a backslash for its second in the sets below. Its lines, as the browser
       * reads them and cuts them, and as a server reading such a set does:
       * 2. One string, a SELECT's text in it. A shorter string, and that SELECT run.
       * 3. A string that ends on a backslash. A string that never ends.
       * 4. One statement, another's text in its string. Two statements, and a comment.
       */
      const file = (set: string, character: string) =>
        [
          `${set};`,
          `INSERT INTO read_as (id, v) VALUES (1, '${character}');`,
          `INSERT INTO read_as (id, v) VALUES (2, CONCAT('${character}\\', (SELECT 7))) -- '));`,
          `INSERT INTO read_as (id, v) VALUES (3, '${character}\\\\');`,
          `INSERT INTO read_as (id, v) VALUES (4, '${character}\\'); INSERT INTO read_as (id, v) VALUES (5, 0) -- ');`,
          "INSERT INTO read_as (id, v) VALUES (6, 'plain');",
          '',
        ].join('\n')

      beforeAll(async () => {
        await root.query('CREATE TABLE read_as (id INTEGER PRIMARY KEY, v VARBINARY(200))')
      })

      /** What the table holds, by id, as bytes. */
      async function stored(): Promise<Record<string, string>> {
        const [rows] = await root.query({
          sql: 'SELECT id, HEX(v) FROM read_as ORDER BY id',
          rowsAsArray: true,
        })
        return Object.fromEntries(rows as [number, string][])
      }

      /** The file as an import runs it: cut by the browser, a statement a query, on past a refusal. */
      async function imported(text: string) {
        await root.query('TRUNCATE read_as')
        const importer = await open()
        const refused: string[] = []
        for (const [index, statement] of cut(text, product).entries()) {
          const result = await importer.run(statement, LIMIT)
          if (result.error) refused.push(`${result.error.errno} at line ${index + 1}`)
        }
        return { rows: await stored(), refused }
      }

      /** The same file through the server's own client, in `container`. */
      async function piped(container: string, text: string) {
        await root.query('TRUNCATE read_as')
        const refused = throughClient(key, container, text)
        return { rows: await stored(), refused }
      }

      it('is read as the browser cut it while that set is utf8mb4, and stores what the mysql client stores', async ({
        skip,
      }) => {
        const container = containerOf(inject(key))
        if (!container) return skip(NO_CLIENT)
        const text = file('SET NAMES utf8mb4', '中')
        expect(cut(text, product)).toHaveLength(6)
        const here = await imported(text)
        expect(here).toEqual({
          rows: {
            1: hex('中'),
            2: hex("中', (SELECT 7))) -- "),
            3: hex('中\\'),
            4: hex("中'); INSERT INTO read_as (id, v) VALUES (5, 0) -- "),
            6: hex('plain'),
          },
          refused: [],
        })
        expect(await piped(container, text)).toEqual(here)
      })

      // Each character ends, in UTF-8, on a byte that is the first of two in its set: AD in
      // gbk, big5 and gb18030, and 82 in sjis and cp932. A backslash can be the second.
      const SETS = [
        ['SET NAMES gbk', '中'],
        ['SET NAMES sjis', 'あ'],
        ['SET NAMES big5', '中'],
        ['SET NAMES cp932', 'あ'],
        ['SET NAMES gb18030', '中'],
        ['SET character_set_client = gbk', '中'],
        ['SET CHARACTER SET gbk', '中'],
        // Neither of these two is reported as a change of the session by MariaDB.
        ['SET @@character_set_client = gbk', '中'],
        ['/*!40101 SET @@character_set_client = sjis */', 'あ'],
      ] as const
      // MariaDB has no gb18030.
      const known = SETS.filter(([set]) => product === 'MySQL' || !set.endsWith('gb18030'))

      /**
       * The same file with nothing beyond ASCII in it, which every one of those sets reads as
       * UTF-8 does: a quote a backslash escapes, a SELECT's text in a string, and a string that
       * ends on a backslash.
       */
      const ascii = (set: string) =>
        [
          `${set};`,
          "INSERT INTO read_as (id, v) VALUES (1, 'a\\'b');",
          "INSERT INTO read_as (id, v) VALUES (2, CONCAT('c\\', (SELECT 7))) -- '));",
          "INSERT INTO read_as (id, v) VALUES (3, 'd\\\\');",
          '',
        ].join('\n')
      /** What that file stores, as the browser cut it. */
      const ASCII_ROWS = { 1: hex("a'b"), 2: hex("c', (SELECT 7))) -- "), 3: hex('d\\') }

      it.each(known)(
        'is sent after %s only while it is ASCII, which the server then reads as the browser cut it: text beyond ASCII is refused unsent',
        async (set, character) => {
          const text = file(set, character)
          // Cut as before: the browser reads UTF-8, whatever the file says.
          expect(cut(text, product)).toHaveLength(6)
          expect(await imported(text)).toEqual({
            rows: { 6: hex('plain') },
            refused: [2, 3, 4, 5].map((line) => `1235 at line ${line}`),
          })
          expect(cut(ascii(set), product)).toHaveLength(4)
          expect(await imported(ascii(set))).toEqual({ rows: ASCII_ROWS, refused: [] })
        },
      )

      it.for(known)(
        'is read in that set after %s by the mysql client’s server too: ASCII as the browser cut it, and text beyond ASCII otherwise',
        async ([set, character], { skip }) => {
          const container = containerOf(inject(key))
          if (!container) return skip(NO_CLIENT)
          expect(await piped(container, ascii(set))).toEqual({ rows: ASCII_ROWS, refused: [] })
          const there = await piped(container, file(set, character))
          // Line 2: the string ended at the quote the browser read as escaped, and the SELECT
          // behind it ran. Line 3: a string with no end. Line 4: two statements, which the
          // client's connection runs both of.
          expect(there.refused).toEqual(['1064 at line 4'])
          expect(there.rows[2]).toMatch(/37$/)
          expect(there.rows[2]).not.toContain(hex('SELECT'))
          expect(Object.keys(there.rows)).toEqual(['1', '2', '4', '5', '6'])
          expect(there.rows[5]).toBe(hex('0'))
        },
      )

      it.each([
        ['SET NAMES gbk', ['SET NAMES gbk'], 'gbk'],
        ['SET @@character_set_client = big5', ['SET @@character_set_client = big5'], 'big5'],
        [
          'SET NAMES sjis, prepared',
          ["PREPARE names FROM 'SET NAMES sjis'", 'EXECUTE names'],
          'sjis',
        ],
      ])(
        'says why it did not send a statement with text beyond ASCII after %s, and sends it once the file has set utf8mb4 again',
        async (_, statements, set) => {
          const { lib, sent } = recorded(await loadMySql())
          const importer = await open('', { lib })
          await root.query('TRUNCATE read_as')
          for (const sql of statements) ran(await importer.run(sql, LIMIT))
          sent.length = 0
          const beyond = "INSERT INTO read_as (id, v) VALUES (7, 'é\\'')"
          expect(await importer.run(beyond, LIMIT)).toEqual({
            error: {
              errno: 1235,
              code: '42000',
              message: `The statement holds text beyond ASCII, and the session reads statements as ${set}, as the file set it. Read as ${set}, the bytes of that text are other characters than this import read, and the server could end a string or a name where this import did not. So the statement was not sent: have the file set utf8mb4 first (SET NAMES utf8mb4).`,
              unsent: true,
            },
          })
          expect(sent).toEqual([])
          // The connection is as it was, and ASCII goes as before.
          ran(await importer.run("INSERT INTO read_as (id, v) VALUES (8, 'a\\'b')", LIMIT))
          ran(await importer.run('SET NAMES utf8mb4', LIMIT))
          ran(await importer.run(beyond, LIMIT))
          expect(await stored()).toEqual({ 7: hex("é'"), 8: hex("a'b") })
        },
      )

      it('takes statements in each set a client may use as far as the server reads them as the browser does, as each server shows: any under UTF-8 and the sets of one byte a character, ASCII alone under the others, none under swe7', async () => {
        // A connection of the test's own, which tells mysql2 nothing of what it sets: its text
        // goes as UTF-8 whatever the server reads it as, and its answers come as utf8mb4.
        const probe = await mysql.createConnection({
          uri: inject(key).replace(/^mariadb:/, 'mysql:'),
          flags: ['-SESSION_TRACK'],
        })
        others.push(probe)
        /** What the server makes of each ASCII character that is not a letter or a digit, between two letters. */
        const reads = async () => {
          const answers: string[] = []
          for (const c of PUNCTUATION) {
            for (const sql of [
              `SELECT x${c}y`,
              `SELECT 1 AS x${c}y FROM DUAL WHERE 'x${c}y' = 'x${c}y'`,
            ]) {
              answers.push(
                await probe.query(sql).then(
                  ([rows]) => JSON.stringify(rows),
                  (error: { errno: number; sqlMessage: string }) =>
                    `${error.errno} ${error.sqlMessage}`,
                ),
              )
            }
          }
          return answers.join('\n')
        }
        const asUtf8 = await reads()
        const [sets] = await root.query({
          sql: 'SELECT CHARACTER_SET_NAME, MAXLEN FROM information_schema.CHARACTER_SETS ORDER BY 1',
          rowsAsArray: true,
        })
        const shown: { set: string; ascii: boolean; beyond: boolean }[] = []
        const taken: typeof shown = []
        const { lib, sent } = recorded(await loadMySql())
        for (const [set, longest] of sets as [string, number][]) {
          // ucs2, utf16 and utf32 are no client's.
          const client = await probe.query(`SET character_set_client = ${set}`).then(
            () => true,
            () => false,
          )
          if (!client) continue
          const ascii = (await reads()) === asUtf8
          await probe.query('SET character_set_client = utf8mb4')
          shown.push({ set, ascii, beyond: ascii && (longest === 1 || set.startsWith('utf8')) })
          const importer = await open('', { lib })
          ran(await importer.run(`SET NAMES ${set}`, LIMIT))
          /** Whether the statement reached the server, whatever the server made of it. */
          const sends = async (sql: string) => {
            sent.length = 0
            await importer.run(sql, LIMIT)
            return sent.some((asked) => asked.sql === sql)
          }
          taken.push({ set, ascii: await sends(ASCII), beyond: await sends("DO 'é'") })
          await importer.end()
        }
        expect(taken).toEqual(shown)
        // Each kind is on both servers.
        expect(shown.filter(({ ascii }) => !ascii).map(({ set }) => set)).toEqual(['swe7'])
        expect(shown.filter(({ ascii, beyond }) => ascii && !beyond).map(({ set }) => set)).toEqual(
          [
            'big5',
            'cp932',
            'eucjpms',
            'euckr',
            product === 'MySQL' ? 'gb18030' : '',
            'gb2312',
            'gbk',
            'sjis',
            'ujis',
          ].filter(Boolean),
        )
      }, 60_000)
    })

    it('keeps ? and :name as the file wrote them, in strings and in names, whatever the URL says', async () => {
      const importer = await open('?namedPlaceholders=true')
      ran(await importer.run('CREATE TABLE `odd:name?` (`a?b` TEXT, `:c` TEXT)', LIMIT))
      ran(
        await importer.run(
          "INSERT INTO `odd:name?` (`a?b`, `:c`) VALUES ('what? :name ?? ?', ':x')",
          LIMIT,
        ),
      )
      expect(await value('SELECT CONCAT(`a?b`, `:c`) FROM `odd:name?`')).toBe('what? :name ?? ?:x')
      await root.query('DROP TABLE `odd:name?`')
      // Outside any quotes too, where a :name would be taken for a placeholder: a label.
      ran(await importer.run(LABELLED, LIMIT))
      ran(await importer.run('CALL labelled()', LIMIT))
      await root.query('DROP PROCEDURE labelled')
    })

    it('keeps :name as the file wrote it on a connection set to take names for placeholders: each statement says no', async () => {
      // Nothing of the URL sets this. A connection that had it would refuse the label below as
      // a placeholder with no value, before anything was sent.
      const lib = tampered(await loadMySql(), (core) => (core.config.namedPlaceholders = true))
      const importer = await open('', { lib })
      try {
        ran(await importer.run(LABELLED, LIMIT))
        ran(await importer.run('CALL labelled()', LIMIT))
        expect(await says(importer, "'at :noon ?'")).toBe('at :noon ?')
      } finally {
        await root.query('DROP PROCEDURE IF EXISTS labelled')
      }
    })

    it('is refused unsent when it is longer than the server takes in one packet: the connection it would have cost lives on', async () => {
      // A session takes its limit from the server's own setting as it opens, so that is set
      // while this one does, for every connection that opens meanwhile, the other test files'
      // too: 8 MiB is under what both servers take by themselves, and far over any statement a
      // test sends, where the API takes 4 MiB at most.
      const usual = Number(await value('SELECT @@GLOBAL.max_allowed_packet'))
      const most = 8 * 1_048_576
      expect(usual).toBeGreaterThan(most)
      await root.query(`SET GLOBAL max_allowed_packet = ${most}`)
      let importer: Importer
      try {
        importer = await open()
      } finally {
        await root.query(`SET GLOBAL max_allowed_packet = ${usual}`)
      }
      // Its length, a byte for the command and two more the protocol may put before it.
      ran(await importer.run(statement(most - 4), LIMIT))
      for (const bytes of [most - 3, most, 2 * most]) {
        expect(await importer.run(statement(bytes), LIMIT)).toEqual({
          error: {
            errno: 1153,
            code: '08S01',
            message: `The statement is ${bytes} bytes, and this server takes ${most - 4} at most in one statement (its max_allowed_packet is ${most}).`,
            unsent: true,
          },
        })
      }
      // Counted in bytes, not in characters: half as many of these as the server takes bytes.
      expect(await importer.run(`DO '${'é'.repeat(most / 2)}'`, LIMIT)).toMatchObject({
        error: {
          errno: 1153,
          message: expect.stringContaining(`is ${most + 5} bytes`),
          unsent: true,
        },
      })
      // Sent, the server would have answered any of them the same, and closed the connection.
      expect(await alive(importer.target.thread)).toBe(true)
      expect(await importer.state()).toMatchObject({ database: DATABASE })
    })

    it('is refused unsent when it would fill a packet of the protocol to its last bytes: sent, the connection answers nothing after it', async () => {
      // Both servers take this much by themselves: the limit here is not theirs.
      expect(Number(await value('SELECT @@GLOBAL.max_allowed_packet'))).toBeGreaterThanOrEqual(
        16_777_216,
      )
      const importer = await open()
      // With the three bytes MySQL has before a statement's text, four short of a full packet.
      const longest = 16_777_208
      ran(await importer.run(statement(longest), LIMIT))
      expect(ran(await importer.run('DO 0', LIMIT))).toMatchObject({ database: DATABASE })
      for (const bytes of [longest + 1, longest + 2, 16_777_216]) {
        expect(await importer.run(statement(bytes), LIMIT)).toEqual({
          error: {
            errno: 1153,
            code: '08S01',
            message: `The statement is ${bytes} bytes, and an import sends ${longest} at most in one statement.`,
            unsent: true,
          },
        })
      }
      expect(await alive(importer.target.thread)).toBe(true)
      expect(await importer.state()).toMatchObject({ database: DATABASE })
    })
  })

  describe('the rows a statement returns', () => {
    it('are counted and never kept: a million of them leave nothing behind', async () => {
      const { lib, sent } = recorded(await loadMySql())
      const importer = await open('', { lib })
      const returned = ran(await importer.run('SELECT a.i, b.i FROM numbers a, numbers b', LIMIT))
      expect(returned).toMatchObject({ rows: 1_000_000, affected: 0, inTransaction: false })
      const command = sent.find((asked) => asked.sql.startsWith('SELECT a.i'))!
      // With a callback, mysql2 keeps every row for it until the statement ends.
      expect(command.onResult).toBeFalsy()
      expect(command._rows.flat()).toHaveLength(0)
      // Nor of any other statement the connection sent, its own included.
      expect(sent.every((asked) => !asked.onResult)).toBe(true)
    })

    it('are counted over every result a CALL returns, with what it changed', async () => {
      const importer = await open()
      expect(ran(await importer.run('CALL rows_and_more()', LIMIT))).toMatchObject({
        rows: 11,
        affected: 0,
      })
      expect(ran(await importer.run('SHOW TABLES', LIMIT)).rows).toBeGreaterThan(4)
    })
  })

  describe('how the session reads strings, and where it is', () => {
    it('follows SET sql_mode to NO_BACKSLASH_ESCAPES and ANSI_QUOTES and back', async () => {
      const importer = await open()
      const bits = async (sql: string) => {
        const { noBackslashEscapes, ansiQuotes } = ran(await importer.run(sql, LIMIT))
        return { noBackslashEscapes, ansiQuotes }
      }
      const off = { noBackslashEscapes: false, ansiQuotes: false }
      expect(await bits('DO 0')).toEqual(off)
      expect(await bits("SET sql_mode = 'NO_BACKSLASH_ESCAPES'")).toEqual({
        noBackslashEscapes: true,
        ansiQuotes: false,
      })
      expect(await bits("SET sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')")).toEqual({
        noBackslashEscapes: true,
        ansiQuotes: true,
      })
      // A statement that changes nothing leaves them as they are.
      expect(await bits('INSERT INTO kept VALUES (15)')).toEqual({
        noBackslashEscapes: true,
        ansiQuotes: true,
      })
      expect(await bits("SET sql_mode = 'ANSI_QUOTES'")).toEqual({
        noBackslashEscapes: false,
        ansiQuotes: true,
      })
      expect(await bits("SET sql_mode = ''")).toEqual(off)
      // A mode that stands for several, and one set where no SET is in the text.
      expect(await bits("SET sql_mode = 'ANSI'")).toEqual({
        noBackslashEscapes: false,
        ansiQuotes: true,
      })
      expect(await bits("SET sql_mode = ''")).toEqual(off)
      expect(
        await bits("PREPARE quoted FROM 'SET sql_mode = ''ANSI_QUOTES,NO_BACKSLASH_ESCAPES'''"),
      ).toEqual(off)
      expect(await bits('EXECUTE quoted')).toEqual({ noBackslashEscapes: true, ansiQuotes: true })
      expect(await importer.state()).toMatchObject({ noBackslashEscapes: true, ansiQuotes: true })
    })

    it.each([
      ['as @@sql_mode', ["SET @@sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES'"]],
      ['with :=', ["SET @@sql_mode := 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES'"]],
      [
        'in a comment for versions',
        ["/*!40101 SET @@sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES' */"],
      ],
      [
        'in a prepared statement made of pieces',
        [
          "SET @mode = CONCAT('SET @', '@sql_mode = ''NO_BACKSLASH_ESCAPES,ANSI_QUOTES''')",
          'PREPARE mode FROM @mode',
          'EXECUTE mode',
        ],
      ],
      ...(product === 'MariaDB'
        ? [
            [
              'in an EXECUTE IMMEDIATE',
              ["EXECUTE IMMEDIATE 'SET @@sql_mode = ''NO_BACKSLASH_ESCAPES,ANSI_QUOTES'''"],
            ] as [string, string[]],
          ]
        : []),
    ])(
      'follows SET sql_mode %s, a form MariaDB does not report as a change of the session',
      async (_, statements) => {
        const importer = await open()
        let last: ImportRan | undefined
        for (const sql of statements) last = ran(await importer.run(sql, LIMIT))
        expect(last).toMatchObject({ noBackslashEscapes: true, ansiQuotes: true })
        expect(ran(await importer.run('SET @@sql_mode = DEFAULT', LIMIT))).toMatchObject({
          noBackslashEscapes: false,
          ansiQuotes: false,
        })
      },
    )

    it('reads NO_BACKSLASH_ESCAPES from the sql_mode it asked for: a routine that sets it leaves the server’s status wrong for its caller', async () => {
      const importer = await open()
      const plain = async (sql: string) => ran(await importer.run(sql, LIMIT)).noBackslashEscapes
      /** How many characters the session reads in a string of two backslashes: one, or with the mode two. */
      const read = () => says(importer, "LENGTH('\\\\')")
      expect(await plain("SET sql_mode = ''")).toBe(false)
      // The procedure's SET marks every later answer's status; its caller's mode is put back.
      expect(await plain('CALL backslashes_plain()')).toBe(false)
      expect(await plain('INSERT INTO kept VALUES (92)')).toBe(false)
      expect(await read()).toBe('1')
      expect(await importer.state()).toMatchObject({ noBackslashEscapes: false })

      expect(await plain("SET sql_mode = 'NO_BACKSLASH_ESCAPES'")).toBe(true)
      // And the other way: the procedure's SET takes the mark away, and the mode stays.
      expect(await plain('CALL backslashes_escape()')).toBe(true)
      expect(await plain('INSERT INTO kept VALUES (92)')).toBe(true)
      expect(await read()).toBe('2')
      expect(await importer.state()).toMatchObject({ noBackslashEscapes: true })

      expect(await plain("SET sql_mode = ''")).toBe(false)
      // A function does as a procedure does, wherever a statement calls it.
      expect(await plain('DO backslashes_plain_too()')).toBe(false)
      expect(await plain('INSERT INTO kept VALUES (backslashes_plain_too())')).toBe(false)
      expect(await plain('DO 0')).toBe(false)
      expect(await read()).toBe('1')
    })

    it('asks its own questions past what the file sets for its SELECTs: after SET sql_select_limit = 0 the session is still read', async () => {
      const importer = await open()
      expect(ran(await importer.run('SET sql_select_limit = 0', LIMIT))).toMatchObject({
        ansiQuotes: false,
        database: DATABASE,
      })
      expect(ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT)).ansiQuotes).toBe(true)
      // The file's own SELECT gets what it asked for: no row.
      expect(ran(await importer.run('SELECT i FROM digits', LIMIT)).rows).toBe(0)
      expect(await importer.state()).toMatchObject({ ansiQuotes: true, database: DATABASE })
    })

    it.each([
      ['its report of changes', ['SET session_track_state_change = OFF']],
      ['its list of settings to report', ["SET session_track_system_variables = ''"]],
      ['that list, for another', ["SET session_track_system_variables = 'autocommit'"]],
      [
        'both, the report first',
        ["SET session_track_state_change = OFF, session_track_system_variables = ''"],
      ],
      [
        'both, the list first',
        ["SET session_track_system_variables = '', session_track_state_change = OFF"],
      ],
      ['its report of the database', ['SET session_track_schema = OFF']],
      ['both, in a procedure', ['CALL tracking_off()']],
      ['both, in a function a SELECT calls', ['SELECT quietly()']],
      [
        'both, in a prepared statement',
        [
          `PREPARE quiet FROM "SET session_track_system_variables = '', session_track_state_change = OFF"`,
          'EXECUTE quiet',
        ],
      ],
    ])(
      'follows them still when the file turns off what the server reports of its session: %s',
      async (_, statements) => {
        const importer = await open()
        for (const sql of statements) ran(await importer.run(sql, LIMIT))
        expect(ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT))).toMatchObject({
          ansiQuotes: true,
          database: DATABASE,
        })
        expect(ran(await importer.run('USE mysql', LIMIT)).database).toBe('mysql')
        expect(ran(await importer.run("SET sql_mode = ''", LIMIT))).toMatchObject({
          ansiQuotes: false,
          database: 'mysql',
        })
      },
    )

    it('follows them in the very statement that turns the reports off and sets the mode', async () => {
      const importer = await open()
      const quiet = await importer.run(
        "SET session_track_system_variables = '', session_track_state_change = OFF, sql_mode = 'ANSI_QUOTES'",
        LIMIT,
      )
      expect(ran(quiet)).toMatchObject({ ansiQuotes: true, noBackslashEscapes: false })
    })

    it('follows them on a connection the server reports nothing on, though it took every SET of the reports: each statement is asked after', async () => {
      const { lib, sent } = recorded(untracked(await loadMySql()))
      const importer = await open('', { lib })
      const off = { noBackslashEscapes: false, ansiQuotes: false, database: DATABASE }
      // The reports are set as on any other connection: nothing read back tells the two apart.
      const reports = (from: Importer) =>
        says(
          from,
          "CONCAT_WS(' ', @@session_track_state_change, @@session_track_schema, @@session_track_system_variables)",
        )
      expect(await reports(importer)).toContain('sql_mode')
      expect(await reports(importer)).toBe(await reports(await open()))
      expect(ran(await importer.run('DO 0', LIMIT))).toMatchObject(off)
      // With the statement's own result, not with a later one's.
      expect(ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT))).toMatchObject({
        ...off,
        ansiQuotes: true,
      })
      expect(ran(await importer.run("SET sql_mode = 'NO_BACKSLASH_ESCAPES'", LIMIT))).toMatchObject(
        { ...off, noBackslashEscapes: true },
      )
      expect(ran(await importer.run(`USE \`${OTHER}\``, LIMIT))).toMatchObject({
        noBackslashEscapes: true,
        database: OTHER,
      })
      expect(ran(await importer.run('START TRANSACTION', LIMIT)).inTransaction).toBe(true)
      expect(ran(await importer.run("SET sql_mode = ''", LIMIT))).toMatchObject({
        ...off,
        database: OTHER,
        inTransaction: true,
      })
      expect(await importer.use(DATABASE)).toMatchObject({ ...off, inTransaction: true })
      // A statement that changes nothing is asked after too: no answer here says that it did not.
      sent.length = 0
      ran(await importer.run('INSERT INTO kept VALUES (23)', LIMIT))
      expect(sent.map(({ sql }) => sql.slice(0, 41))).toEqual([
        'INSERT INTO kept VALUES (23)',
        'SELECT CAST(@@SESSION.sql_mode AS BINARY)',
      ])
    })

    it('trusts the server’s reports once it has seen each way of setting a setting reported, as it opened: MySQL’s, so a statement that changes nothing is asked nothing after; MariaDB does not report SET @@name, so there each is asked after', async () => {
      const { lib, sent } = recorded(await loadMySql())
      const importer = await open('', { lib })
      // What it proved the reports with left the session as it was.
      expect(await says(importer, '@@SESSION.sql_mode')).toBe(
        await value('SELECT @@GLOBAL.sql_mode'),
      )
      sent.length = 0
      ran(await importer.run('INSERT INTO kept VALUES (24)', LIMIT))
      ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT))
      const asked = 'SELECT CAST(@@SESSION.sql_mode AS BINARY)'
      expect(sent.map(({ sql }) => sql.slice(0, 41))).toEqual([
        'INSERT INTO kept VALUES (24)',
        ...(product === 'MySQL' ? [] : [asked]),
        "SET sql_mode = 'ANSI_QUOTES'",
        asked,
      ])
    })

    describe('by a question of its own, which the file’s next statement can tell was asked', () => {
      /** Three rows, the last with a warning: its value is out of range, and the mode lets it. */
      const INSERT = 'INSERT INTO asked_after (t) VALUES (1), (2), (300)'
      /** One row of the thousand it would be without its limit. */
      const SELECT = 'SELECT SQL_CALC_FOUND_ROWS i FROM numbers LIMIT 1'

      beforeAll(async () => {
        await root.query('CREATE TABLE asked_after (t TINYINT)')
      })

      /**
       * What a statement right after `statement` reads of it, in the import's session. Read
       * into a variable: a statement that writes to a table has emptied MariaDB's warnings
       * by the time it counts them.
       */
      async function readsAfter(importer: Importer, statement: string) {
        const read: Record<string, unknown> = {}
        for (const expression of ['ROW_COUNT()', 'FOUND_ROWS()', '@@warning_count']) {
          ran(await importer.run(statement, LIMIT))
          ran(await importer.run(`SET @read_after = ${expression}`, LIMIT))
          read[expression] = await says(importer, '@read_after')
        }
        return read
      }

      it('is not asked after a statement that returned no rows and changed nothing of the session, where the server’s reports are trusted: the next reads of that one, as in the mysql client; on MariaDB it is', async () => {
        const importer = await open()
        ran(await importer.run("SET sql_mode = ''", LIMIT))
        // MariaDB keeps the warnings through the question, which reads no table.
        expect(await readsAfter(importer, INSERT)).toMatchObject({
          'ROW_COUNT()': product === 'MySQL' ? '3' : '-1',
          '@@warning_count': '1',
        })
      })

      it('is asked after a statement that returned rows, and after every statement on a connection that reports nothing: the next reads ROW_COUNT() as -1 and FOUND_ROWS() as 1, and on MySQL no warning', async () => {
        // What is left of the warnings is each server's own: MariaDB keeps them through a
        // statement that reads no table, as the question is, and MySQL through none.
        const warnings = product === 'MySQL' ? '0' : '1'
        const reporting = await open()
        ran(await reporting.run("SET sql_mode = ''", LIMIT))
        expect(await readsAfter(reporting, SELECT)).toMatchObject({ 'FOUND_ROWS()': '1' })
        const silent = await open('', { lib: untracked(await loadMySql()) })
        ran(await silent.run("SET sql_mode = ''", LIMIT))
        expect(await readsAfter(silent, INSERT)).toEqual({
          'ROW_COUNT()': '-1',
          'FOUND_ROWS()': '1',
          '@@warning_count': warnings,
        })
        expect(await readsAfter(silent, SELECT)).toMatchObject({ 'FOUND_ROWS()': '1' })
        // The mysql client asks nothing in between: there, each reads of the file's statement.
        const client = await someoneElse()
        const direct = async (statement: string, expression: string) => {
          await client.query(statement)
          const [rows] = await client.query({ sql: `SELECT ${expression}`, rowsAsArray: true })
          return String((rows as unknown[][])[0]![0])
        }
        await client.query("SET sql_mode = ''")
        expect(await direct(INSERT, 'ROW_COUNT()')).toBe('3')
        expect(await direct(INSERT, '@@warning_count')).toBe('1')
        expect(await direct(SELECT, 'FOUND_ROWS()')).toBe('1000')
      })
    })

    it('asks the server after a refused statement, which may have changed the session before it failed', async () => {
      const importer = await open()
      const failed = await importer.run('CALL hides_and_fails()', LIMIT)
      expect(failed).toMatchObject({ error: { errno: 1644, code: '45000', message: 'no' } })
      expect(await importer.state()).toMatchObject({ ansiQuotes: false, database: DATABASE })
      // The reports were turned off before it failed: only asking shows what follows.
      expect(ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT)).ansiQuotes).toBe(true)
      expect(ran(await importer.run(`USE \`${OTHER}\``, LIMIT)).database).toBe(OTHER)
    })

    it('says which database is selected as the server says it: after use(), a USE in the file, and its DROP', async () => {
      const importer = await open()
      expect(await importer.use(OTHER)).toEqual({
        inTransaction: false,
        noBackslashEscapes: false,
        ansiQuotes: false,
        database: OTHER,
        characterSet: 'utf8mb4',
      })
      expect(ran(await importer.run(`USE ${DATABASE}`, LIMIT)).database).toBe(DATABASE)
      ran(await importer.run('CREATE DATABASE otw_db_import_dropped', LIMIT))
      expect(ran(await importer.run('USE otw_db_import_dropped', LIMIT)).database).toBe(
        'otw_db_import_dropped',
      )
      expect(ran(await importer.run('DROP DATABASE otw_db_import_dropped', LIMIT)).database).toBe(
        null,
      )
      expect(await importer.state()).toMatchObject({ database: null })
    })

    it('reads the database’s name as it is, whatever character set the file asked for its results', async () => {
      const importer = await open()
      expect(await importer.use(OTHER)).toMatchObject({ database: OTHER })
      // In latin1 its é is one byte, and in utf16 every letter is two.
      expect(ran(await importer.run('SET NAMES latin1', LIMIT)).database).toBe(OTHER)
      expect(await importer.state()).toMatchObject({ database: OTHER, ansiQuotes: false })
      const wide = ran(await importer.run('SET character_set_results = utf16', LIMIT))
      expect(wide).toMatchObject({ database: OTHER, ansiQuotes: false })
      expect(ran(await importer.run("SET sql_mode = 'ANSI_QUOTES'", LIMIT)).ansiQuotes).toBe(true)
    })

    it('takes use()’s database as a name and nothing else, and says the server’s no', async () => {
      const importer = await open()
      const missing = await importer.use('no_such`; DROP DATABASE x; --').catch((e: unknown) => e)
      expect(missing).toBeInstanceOf(QueryError)
      expect(missing).toMatchObject({ sqlState: '42000', details: { errno: 1049 } })
      await expect(importer.use('')).rejects.toMatchObject({ status: 400, code: 'bad-request' })
      expect(await importer.state()).toMatchObject({ database: DATABASE })
    })
  })

  describe('a statement past its time limit', () => {
    it('is stopped and answers as interrupted (1317); the connection lives, and the next statement runs whole', async () => {
      const importer = await open()
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (1317)', LIMIT))
      const started = performance.now()
      const stopped = await importer.run(SCAN, { timeoutMs: 300 })
      expect(stopped).toMatchObject(INTERRUPTED)
      expect(performance.now() - started).toBeLessThan(5_000)
      // The same connection, with what the file had open on it.
      expect(await alive(importer.target.thread)).toBe(true)
      expect(await importer.state()).toMatchObject({ inTransaction: true })
      expect(ran(await importer.run(MILLION, LIMIT)).rows).toBe(1)
      ran(await importer.run('COMMIT', LIMIT))
      expect(await value('SELECT COUNT(*) FROM kept WHERE n = 1317')).toBe(1)
    })

    it('answers only once its kill has been answered, as it ended if it ended first; and that kill stops nothing later', async () => {
      const held = heldKills(await loadMySql())
      const importer = await open('', { lib: held.lib })
      // The statement ends at 300 ms. Its kill, sent at 100 ms, is still looking for the server.
      const answered = vi.fn()
      const running = importer.run('DO SLEEP(0.3)', { timeoutMs: 100 })
      void running.then(answered, answered)
      await sleep(700)
      expect(held.kills()).toBe(1)
      expect(answered).not.toHaveBeenCalled()
      // Nothing else is sent meanwhile: the kill would land on it.
      await expect(importer.run('DO 0', LIMIT)).rejects.toMatchObject(BUSY)
      await expect(importer.state()).rejects.toMatchObject(BUSY)
      held.release()
      expect(ran(await running)).toMatchObject({ affected: 0, rows: 0 })
      // The server took the kill with nothing running, and the next statement runs whole.
      expect(ran(await importer.run(MILLION, LIMIT)).rows).toBe(1)
      expect(ran(await importer.run(MILLION, LIMIT)).rows).toBe(1)
      expect(held.kills()).toBe(1)
    })

    it('has its connection closed under it when it will not stop: two minutes after its kill was answered or given up, lost and in doubt', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const importer = await open('', { lib: deafKills(await loadMySql()) })
      const lost = vi.fn()
      importer.onLost(lost)
      // Two minutes for the statement's own answer become 900 ms; the kill's ten seconds, 200.
      const waits = hurry([
        [120_000, 900],
        [10_000, 200],
      ])
      try {
        const started = performance.now()
        const abandoned = await importer.run(SCAN, { timeoutMs: 300 }).catch((e: unknown) => e)
        expect(abandoned).toBeInstanceOf(ConnectionError)
        expect(abandoned).toMatchObject({
          message:
            'The statement did not stop when it was asked to, so the import’s connection was closed under it. Whether it finished is not known.',
        })
        // Its own limit, then the kill's time, and only then the two minutes: one after the other.
        expect(performance.now() - started).toBeGreaterThanOrEqual(300 + 200 + 900 - 20)
        expect(performance.now() - started).toBeLessThan(5_000)
        expect(waits.filter((ms) => ms === 120_000)).toHaveLength(1)
        expect(waits.filter((ms) => ms === 10_000)).toHaveLength(1)
        expect(lost.mock.calls).toEqual([[abandoned]])
        // It was sent, and got no answer: in doubt, not unsent.
        expect(abandoned).not.toHaveProperty('unsent')
        await unsentAfter(importer.run('DO 0', LIMIT), abandoned)
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: true })
      } finally {
        await root.query(`KILL ${importer.target.thread}`).catch(() => {})
        failed.mockRestore()
      }
    })

    it('has its connection closed when its kill got no answer, though it ended by itself: that kill may still land, and the statement is answered for as it ran', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const importer = await open('', { lib: deafKills(await loadMySql()) })
      const lost = vi.fn()
      importer.onLost(lost)
      await root.query('DELETE FROM kept')
      hurry([[10_000, 200]])
      try {
        const unanswered = ranLast(
          await importer.run('INSERT INTO kept SELECT 6 + SLEEP(0.6)', { timeoutMs: 100 }),
        )
        // It ran whole, and the server said so: that is not lost with the connection.
        expect(unanswered).toEqual({
          affected: 1,
          warnings: 0,
          rows: 0,
          lost: expect.any(ConnectionError),
        })
        expect(unanswered.lost).toMatchObject({
          message:
            'A request to stop a statement got no answer and could still stop a later one, so the import’s connection was closed.',
        })
        expect(await value('SELECT GROUP_CONCAT(n) FROM kept')).toBe('6')
        expect(lost.mock.calls).toEqual([[unanswered.lost]])
        await unsentAfter(importer.run('DO 0', LIMIT), unanswered.lost)
        await gone(importer.target.thread)
        // The statement itself had answered: none is in doubt.
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
      } finally {
        failed.mockRestore()
      }
    })

    it('answers for a refused statement too when its kill got no answer: the server’s no, and then the connection is gone', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const importer = await open('', { lib: deafKills(await loadMySql()) })
      hurry([[10_000, 200]])
      try {
        // It waits, and then its row is one the table already has.
        const refused = await importer.run('INSERT INTO locks SELECT 1, SLEEP(0.6)', {
          timeoutMs: 100,
        })
        expect(refused).toMatchObject({ error: { errno: 1062, code: '23000' } })
        await expect(importer.state()).rejects.toMatchObject({
          message:
            'A request to stop a statement got no answer and could still stop a later one, so the import’s connection was closed.',
        })
      } finally {
        failed.mockRestore()
      }
    })

    it.each([Number.NaN, 0, -1, 1.5, Infinity, 2 ** 31])(
      'is refused before it is sent when its limit isn’t a time a timer can keep: %s',
      async (timeoutMs) => {
        const importer = await open()
        await root.query('DELETE FROM kept')
        await expect(
          importer.run('INSERT INTO kept VALUES (1)', { timeoutMs }),
        ).rejects.toMatchObject({ status: 400, code: 'bad-request', unsent: true })
        expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
        expect(ran(await importer.run('DO 0', LIMIT)).rows).toBe(0)
      },
    )
  })

  describe('a statement that ran on a connection that then could not say what its session is', () => {
    const ASKED = 'SELECT CAST(@@SESSION.sql_mode AS BINARY)'

    it('is answered for as it ran, and counted, when the server gave the connection’s own question no row', async () => {
      let unanswered = false
      const lib = rewritten(await loadMySql(), (sql) =>
        unanswered && sql.startsWith(ASKED) ? 'SELECT 1 FROM DUAL WHERE 1 = 0' : sql,
      )
      const importer = await open('', { lib })
      const lost = vi.fn()
      importer.onLost(lost)
      await root.query('DELETE FROM kept')
      // From here the server is asked after every statement.
      ran(await importer.run("SET session_track_system_variables = ''", LIMIT))
      unanswered = true
      const result = ranLast(await importer.run('INSERT INTO kept VALUES (4), (5)', LIMIT))
      expect(result).toEqual({
        affected: 2,
        warnings: 0,
        rows: 0,
        lost: expect.any(ConnectionError),
      })
      expect(result.lost).toMatchObject({
        message:
          'The import’s connection could not say what state its session is in (it gave no answer), so it was closed.',
      })
      // As the server has it: the statement ran.
      expect(await value('SELECT GROUP_CONCAT(n ORDER BY n) FROM kept')).toBe('4,5')
      expect(lost.mock.calls).toEqual([[result.lost]])
      await unsentAfter(importer.run('INSERT INTO kept VALUES (6)', LIMIT), result.lost)
      await gone(importer.target.thread)
      expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
      expect(await value('SELECT COUNT(*) FROM kept')).toBe(2)
    })

    it('is answered for as it ran when the connection went before its own question was answered', async () => {
      const unheard = vi.fn()
      process.on('uncaughtException', unheard)
      process.on('unhandledRejection', unheard)
      try {
        let silent = false
        let reached!: () => void
        const asked = new Promise<void>((resolve) => (reached = resolve))
        const lib = withheld(
          await loadMySql(),
          (sql) => silent && sql.startsWith(ASKED),
          () => reached(),
        )
        const importer = await open('', { lib })
        const lost = vi.fn()
        importer.onLost(lost)
        await root.query('DELETE FROM kept')
        ran(await importer.run("SET session_track_system_variables = ''", LIMIT))
        silent = true
        const running = importer.run('INSERT INTO kept VALUES (7)', LIMIT)
        await asked
        await root.query(`KILL ${importer.target.thread}`)
        const result = ranLast(await running)
        expect(result).toEqual({
          affected: 1,
          warnings: 0,
          rows: 0,
          lost: expect.any(ConnectionError),
        })
        expect(await value('SELECT GROUP_CONCAT(n) FROM kept')).toBe('7')
        expect(lost.mock.calls).toEqual([[result.lost]])
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
        await sleep(100)
        expect(unheard).not.toHaveBeenCalled()
      } finally {
        process.off('uncaughtException', unheard)
        process.off('unhandledRejection', unheard)
      }
    })

    it('is answered for as it ran when what it returned was rows, and the connection went before it said more', async () => {
      let silent = false
      let reached!: () => void
      const asked = new Promise<void>((resolve) => (reached = resolve))
      const lib = withheld(
        await loadMySql(),
        (sql) => silent && sql === 'DO 0',
        () => reached(),
      )
      const importer = await open('', { lib })
      silent = true
      const running = importer.run('SELECT i FROM digits', LIMIT)
      await asked
      await root.query(`KILL ${importer.target.thread}`)
      expect(await running).toEqual({
        affected: 0,
        warnings: 0,
        rows: 10,
        lost: expect.any(ConnectionError),
      })
    })

    it('rejects when it is the connection’s own question that got no answer, with no statement of the file’s to answer for: state() and use()', async () => {
      let silent = false
      const lib = rewritten(await loadMySql(), (sql) =>
        silent && sql.startsWith(ASKED) ? 'SELECT 1 FROM DUAL WHERE 1 = 0' : sql,
      )
      const importer = await open('', { lib })
      silent = true
      const failed = await importer.state().catch((e: unknown) => e)
      expect(failed).toBeInstanceOf(ConnectionError)
      await unsentAfter(importer.use(OTHER), failed)
      expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
    })
  })

  describe('stopped when asked', () => {
    it('ends the statement that runs, which answers as interrupted; with none running, nothing is sent', async () => {
      const held = heldKills(await loadMySql())
      held.release()
      const importer = await open('', { lib: held.lib })
      await importer.stop()
      expect(held.kills()).toBe(0)
      // A statement of the connection's own is not the file's to stop: it would cost the session.
      const using = importer.use(OTHER)
      await importer.stop()
      expect(await using).toMatchObject({ database: OTHER })
      expect(held.kills()).toBe(0)
      await importer.use(DATABASE)
      const started = performance.now()
      const running = importer.run(SCAN, LIMIT)
      await sleep(200)
      // Two asks, one kill.
      await Promise.all([importer.stop(), importer.stop()])
      expect(await running).toMatchObject(INTERRUPTED)
      // By the asking, long before its own limit would have stopped it.
      expect(performance.now() - started).toBeLessThan(LIMIT.timeoutMs / 2)
      expect(held.kills()).toBe(1)
      await importer.stop()
      expect(held.kills()).toBe(1)
      expect(ran(await importer.run(MILLION, LIMIT)).rows).toBe(1)
    })
  })

  describe('stopped when its connection has already gone, and it has not heard', () => {
    it('says nothing of the kill the server has no connection for (1094): what it was to stop has stopped', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const proxy = await relay(urlOf(key))
      try {
        const importer = await openImporter(await loadMySql(), proxy.url)
        opened.push(importer)
        const running = importer.run('SELECT SLEEP(30)', LIMIT).catch((e: unknown) => e)
        await sleep(200)
        proxy.silence()
        await root.query(`KILL ${importer.target.thread}`)
        await gone(importer.target.thread)
        // The kill goes on a connection of its own, made now, and is answered: no such thread.
        await importer.stop()
        expect(failed).not.toHaveBeenCalled()
        // Its own connection is as it was: only the end of that says the statement has none.
        proxy.close()
        expect(await running).toBeInstanceOf(ConnectionError)
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: true })
        expect(failed).not.toHaveBeenCalled()
      } finally {
        proxy.close()
        failed.mockRestore()
      }
    })
  })

  describe('a connection the server drops', () => {
    it('marks the import lost when it sat unused, with no error left for the process to die of', async () => {
      const unheard = vi.fn()
      process.on('uncaughtException', unheard)
      process.on('unhandledRejection', unheard)
      try {
        const importer = await open()
        const lost = vi.fn()
        importer.onLost(lost)
        ran(await importer.run('START TRANSACTION', LIMIT))
        ran(await importer.run('INSERT INTO kept VALUES (2013)', LIMIT))
        await root.query(`KILL ${importer.target.thread}`)
        await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        const [error] = lost.mock.calls[0]!
        expect(error).toBeInstanceOf(ConnectionError)
        expect(error.message).toBe(
          'The import’s connection was lost: Connection lost: The server closed the connection.',
        )
        // Whoever asks later is told straight away, and nothing more is sent.
        const late = vi.fn()
        importer.onLost(late)
        expect(late.mock.calls).toEqual([[error]])
        await unsentAfter(importer.run('DO 0', LIMIT), error)
        await unsentAfter(importer.state(), error)
        await unsentAfter(importer.use(DATABASE), error)
        await importer.stop()
        // No rollback was asked of the server, so none is claimed: what it had open went with
        // the connection, as the server does it. No statement was cut short.
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
        expect(await value('SELECT COUNT(*) FROM kept WHERE n = 2013')).toBe(0)
        await sleep(100)
        expect(lost).toHaveBeenCalledTimes(1)
        expect(unheard).not.toHaveBeenCalled()
      } finally {
        process.off('uncaughtException', unheard)
        process.off('unhandledRejection', unheard)
      }
    })

    it('marks it lost under a running statement, which is then in doubt', async () => {
      const unheard = vi.fn()
      process.on('uncaughtException', unheard)
      process.on('unhandledRejection', unheard)
      try {
        const importer = await open()
        const lost = vi.fn()
        importer.onLost(lost)
        const running = importer.run('SELECT SLEEP(30)', LIMIT).catch((e: unknown) => e)
        await sleep(200)
        await root.query(`KILL ${importer.target.thread}`)
        const error = await running
        expect(error).toBeInstanceOf(ConnectionError)
        expect(lost.mock.calls).toEqual([[error]])
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: true })
        await sleep(100)
        expect(unheard).not.toHaveBeenCalled()
      } finally {
        process.off('uncaughtException', unheard)
        process.off('unhandledRejection', unheard)
      }
    })

    it('takes an error that is not the server’s for the end of the connection, never for a statement’s answer', async () => {
      // As mysql2 answers a statement it can't send, on a connection it has found closed.
      const unsent = Object.assign(new Error('Can’t add new command when connection is closed'), {
        fatal: true,
      })
      let closed = false
      const lib = tampered(await loadMySql(), (core) => {
        const query = core.query.bind(core)
        core.query = (...asked) => {
          if (!closed) return query(...asked)
          const command = new EventEmitter()
          process.nextTick(() => {
            command.emit('error', unsent)
            command.emit('end')
          })
          return command as unknown as Sent
        }
      })
      const importer = await open('', { lib })
      const lost = vi.fn()
      importer.onLost(lost)
      closed = true
      const failed = await importer
        .run('INSERT INTO kept VALUES (1)', LIMIT)
        .catch((e: unknown) => e)
      expect(failed).toBeInstanceOf(ConnectionError)
      expect(failed).toMatchObject({
        message: 'The import’s connection failed: Can’t add new command when connection is closed',
      })
      expect(lost.mock.calls).toEqual([[failed]])
      // Nothing answered for it: whether it ran is not known.
      expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: true })
    })

    describe('in the same read as a statement’s answer', () => {
      let proxy: Awaited<ReturnType<typeof relay>> | undefined

      /** An import's connection through a relay, which hangs up behind the next answer. */
      async function hangingUp(): Promise<Importer> {
        proxy = await relay(urlOf(key))
        const importer = await openImporter(await loadMySql(), proxy.url)
        opened.push(importer)
        await root.query('DELETE FROM kept')
        proxy.hangUp()
        return importer
      }

      afterEach(() => proxy?.close())

      it('answers for the statement as it ran, and has none in doubt: the answer came first', async () => {
        const importer = await hangingUp()
        const lost = vi.fn()
        importer.onLost(lost)
        const result = ranLast(await importer.run('INSERT INTO kept VALUES (53)', LIMIT))
        expect(result).toEqual({
          affected: 1,
          warnings: 0,
          rows: 0,
          lost: expect.any(ConnectionError),
        })
        expect(result.lost).toMatchObject({
          message: 'The import’s connection was lost: Server shutdown in progress',
        })
        expect(await value('SELECT GROUP_CONCAT(n) FROM kept')).toBe('53')
        expect(lost.mock.calls).toEqual([[result.lost]])
        await unsentAfter(importer.run('DO 0', LIMIT), result.lost)
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
      })

      it('answers for a refused statement as refused', async () => {
        const importer = await hangingUp()
        const refused = await importer.run('INSERT INTO locks VALUES (1, 0)', LIMIT)
        expect(refused).toMatchObject({ error: { errno: 1062, code: '23000' } })
        await expect(importer.state()).rejects.toMatchObject({
          message: 'The import’s connection was lost: Server shutdown in progress',
        })
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
      })

      it('says of a statement that is nothing on this server (1065) that it was the last, with no session it can no longer vouch for', async () => {
        const importer = await hangingUp()
        const result = ranLast(await importer.run(' ', LIMIT))
        expect(result).toEqual({
          affected: 0,
          warnings: 0,
          rows: 0,
          lost: expect.any(ConnectionError),
        })
        await unsentAfter(importer.run('DO 0', LIMIT), result.lost)
      })
    })

    it('tells every listener, and one that throws stops neither the others nor the process', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const importer = await open()
        const told = vi.fn()
        importer.onLost(() => {
          throw new Error('a listener’s own trouble')
        })
        importer.onLost(told)
        await root.query(`KILL ${importer.target.thread}`)
        await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        expect(failed).toHaveBeenCalledWith(
          'otw-db: an import’s listener failed',
          new Error('a listener’s own trouble'),
        )
      } finally {
        failed.mockRestore()
      }
    })
  })

  describe('ended', () => {
    /** Connections that went without a goodbye, as the server counts them: all of them, whoever's. */
    async function aborted(): Promise<number> {
      const [rows] = await root.query("SHOW GLOBAL STATUS LIKE 'Aborted_clients'")
      return Number((rows as { Value: string }[])[0]!.Value)
    }

    /** The transactions prepared and left on the server, by the names their XA statements gave. */
    async function prepared(): Promise<string[]> {
      const [rows] = await root.query('XA RECOVER')
      // As text from MySQL, and as bytes from MariaDB.
      return (rows as { data: string | Buffer }[]).map((left) => left.data.toString())
    }

    /**
     * Undoes the transaction prepared as `name` on the connection `thread`, which must have gone
     * first: until then it is nobody else's to end. Left there, it would hold its locks against
     * every test that follows.
     */
    async function undo(name: string, thread: number): Promise<void> {
      await gone(thread).catch(() => {})
      await root.query(`XA ROLLBACK '${name}'`)
    }

    it('says goodbye, so the server counts no connection of its own as gone without one', async () => {
      // The count is the whole server's, and the other test files drop connections on it at
      // times, the Go's in bursts. One of theirs can fall into a try, so tries go on for a while;
      // a connection of an import's that went without its goodbye is counted in every one.
      let quiet = false
      const until = performance.now() + 10_000
      for (let tries = 0; !quiet && (tries < 5 || performance.now() < until); tries++) {
        const before = await aborted()
        const importer = await open()
        ran(await importer.run('START TRANSACTION', LIMIT))
        await importer.end()
        await gone(importer.target.thread)
        quiet = (await aborted()) === before
      }
      expect(quiet).toBe(true)
    })

    it('rolls back what the file left open, and leaves no thread of its own on the server', async () => {
      const { lib, sent } = recorded(await loadMySql())
      const importer = await open('', { lib })
      const waits = hurry([])
      const lost = vi.fn()
      importer.onLost(lost)
      await root.query('DELETE FROM kept')
      ran(await importer.run('INSERT INTO kept VALUES (1)', LIMIT))
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (2)', LIMIT))
      const ending = importer.end()
      // No further statement, from the moment it is asked.
      const ENDED = {
        status: 409,
        code: 'conflict',
        message: 'The import has ended.',
        unsent: true,
      }
      await expect(importer.run('INSERT INTO kept VALUES (3)', LIMIT)).rejects.toMatchObject(ENDED)
      expect(await ending).toEqual({ transaction: 'rolled-back', inDoubt: false })
      // Rolled back by a statement of its own, answered before the end is: not left to the
      // server's clearing up after a connection that has gone.
      expect(sent.slice(-2).map((asked) => asked.sql)).toEqual(['DO 0', 'ROLLBACK'])
      // The rollback has the two minutes a stopped statement has; the goodbye, five seconds.
      expect(waits.filter((ms) => ms === 120_000)).toHaveLength(1)
      expect(waits.filter((ms) => ms === 5_000)).toHaveLength(1)
      await gone(importer.target.thread)
      expect(await value('SELECT GROUP_CONCAT(n) FROM kept')).toBe('1')
      // A second end answers as the first did, and nothing runs after.
      expect(await importer.end()).toEqual({ transaction: 'rolled-back', inDoubt: false })
      await expect(importer.state()).rejects.toMatchObject(ENDED)
      await expect(importer.use(DATABASE)).rejects.toMatchObject(ENDED)
      await importer.stop()
      // Gone by its own end: that is not a connection lost.
      await sleep(100)
      expect(lost).not.toHaveBeenCalled()
      const late = vi.fn()
      importer.onLost(late)
      expect(late).not.toHaveBeenCalled()
    })

    it('says so when nothing was open to roll back, as its last statement left it, and rolls nothing back', async () => {
      const { lib, sent } = recorded(await loadMySql())
      const importer = await open('', { lib })
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('COMMIT', LIMIT))
      expect(await importer.end()).toEqual({ transaction: 'none', inDoubt: false })
      const statements = sent.map((asked) => asked.sql)
      expect(statements.at(-1)).toBe('DO 0')
      expect(statements).toContain('COMMIT')
      expect(statements).not.toContain('ROLLBACK')
      await gone(importer.target.thread)
    })

    it('waits five seconds for the server to hang up after its goodbye, then closes the connection itself', async () => {
      // A goodbye that never reaches the server: it never hangs up.
      const lib = tampered(await loadMySql(), (core) => (core.end = () => {}))
      const importer = await open('', { lib })
      const waits = hurry([[5_000, 300]])
      const started = performance.now()
      expect(await importer.end()).toEqual({ transaction: 'none', inDoubt: false })
      expect(waits.filter((ms) => ms === 5_000)).toHaveLength(1)
      expect(performance.now() - started).toBeGreaterThanOrEqual(250)
      expect(performance.now() - started).toBeLessThan(3_000)
      await gone(importer.target.thread)
    })

    it('rolls back a transaction a refused statement left open, though nobody asked its state', async () => {
      const importer = await open()
      await root.query('DELETE FROM kept')
      ran(await importer.run('SET autocommit = 0', LIMIT))
      // The INSERT opens the transaction and is then stopped: its own rows go, the rest wait.
      ran(await importer.run('COMMIT', LIMIT))
      const stopped = await importer.run(
        'INSERT INTO kept SELECT a.i FROM numbers a, numbers b, numbers c',
        { timeoutMs: 300 },
      )
      expect(stopped).toMatchObject(INTERRUPTED)
      expect(await importer.end()).toEqual({ transaction: 'rolled-back', inDoubt: false })
      expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
    })

    it('closes the connection on a rollback the server refuses (an XA transaction) and claims none: one not yet prepared, the server undoes', async () => {
      const importer = await open()
      await root.query('DELETE FROM kept')
      ran(await importer.run("XA START 'otw-db-import'", LIMIT))
      expect(ran(await importer.run('INSERT INTO kept VALUES (1399)', LIMIT)).inTransaction).toBe(
        true,
      )
      expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
      await gone(importer.target.thread)
      expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
      await root.query('INSERT INTO kept VALUES (1)')
      await root.query('DELETE FROM kept')
    })

    it('claims no rollback of an XA transaction already prepared: the server keeps it, locks and all, after its connection', async () => {
      const importer = await open()
      await root.query('DELETE FROM kept')
      // MySQL lets a transaction go from its connection as it is prepared, unless told not to;
      // told so, it keeps it there as MariaDB does, until the connection goes.
      if (product === 'MySQL') ran(await importer.run('SET xa_detach_on_prepare = OFF', LIMIT))
      ran(await importer.run("XA START 'otw-db-kept'", LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (1399)', LIMIT))
      ran(await importer.run("XA END 'otw-db-kept'", LIMIT))
      ran(await importer.run("XA PREPARE 'otw-db-kept'", LIMIT))
      try {
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: false })
        await gone(importer.target.thread)
        // Neither committed nor undone: it waits for whoever ends it by its name.
        expect(await prepared()).toContain('otw-db-kept')
        expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
      } finally {
        await undo('otw-db-kept', importer.target.thread)
      }
      expect(await prepared()).not.toContain('otw-db-kept')
    })

    it.runIf(product === 'MySQL')(
      'says none was open after an XA PREPARE that MySQL took off the connection: that one is the server’s, as the file left it',
      async () => {
        const importer = await open()
        expect(await says(importer, '@@SESSION.xa_detach_on_prepare')).toBe('1')
        ran(await importer.run("XA START 'otw-db-let-go'", LIMIT))
        ran(await importer.run('INSERT INTO kept VALUES (1399)', LIMIT))
        ran(await importer.run("XA END 'otw-db-let-go'", LIMIT))
        expect(ran(await importer.run("XA PREPARE 'otw-db-let-go'", LIMIT)).inTransaction).toBe(
          false,
        )
        try {
          expect(await importer.end()).toEqual({ transaction: 'none', inDoubt: false })
          expect(await prepared()).toContain('otw-db-let-go')
        } finally {
          await undo('otw-db-let-go', importer.target.thread)
        }
      },
    )

    it('stops the statement that runs, waits for it, then rolls back and closes', async () => {
      const importer = await open()
      await root.query('DELETE FROM kept')
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (9)', LIMIT))
      const running = importer.run(SCAN, LIMIT)
      await sleep(200)
      const started = performance.now()
      expect(await importer.end()).toEqual({ transaction: 'rolled-back', inDoubt: false })
      expect(performance.now() - started).toBeLessThan(5_000)
      expect(await running).toMatchObject(INTERRUPTED)
      await gone(importer.target.thread)
      expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
    })

    it('waits for a kill on its way before its rollback, so the kill can’t land on that', async () => {
      const held = heldKills(await loadMySql())
      const importer = await open('', { lib: held.lib })
      await root.query('DELETE FROM kept')
      ran(await importer.run('START TRANSACTION', LIMIT))
      ran(await importer.run('INSERT INTO kept VALUES (9)', LIMIT))
      const running = importer.run('DO SLEEP(0.3)', { timeoutMs: 100 })
      await sleep(500)
      const ended = vi.fn()
      const ending = importer.end()
      void ending.then(ended)
      await sleep(400)
      // The statement has answered, its kill has not: nothing is sent, the rollback neither.
      expect(ended).not.toHaveBeenCalled()
      expect(await alive(importer.target.thread)).toBe(true)
      // Its own transaction, among whatever else is open on the server.
      expect(
        await value(
          'SELECT COUNT(*) FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = ?',
          [importer.target.thread],
        ),
      ).toBe(1)
      held.release()
      expect(await ending).toEqual({ transaction: 'rolled-back', inDoubt: false })
      ran(await running)
      expect(held.kills()).toBe(1)
      await gone(importer.target.thread)
    })

    it('closes the connection under a statement that will not stop, and says it is in doubt; no listener is told of a loss', async () => {
      const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
      const importer = await open('', { lib: deafKills(await loadMySql()) })
      const lost = vi.fn()
      importer.onLost(lost)
      const waits = hurry([
        [120_000, 900],
        [10_000, 200],
      ])
      try {
        const running = importer.run(SCAN, LIMIT).catch((e: unknown) => e)
        await sleep(200)
        const started = performance.now()
        expect(await importer.end()).toEqual({ transaction: 'abandoned', inDoubt: true })
        // The kill's time first, and then the two minutes.
        expect(performance.now() - started).toBeGreaterThanOrEqual(200 + 900 - 20)
        expect(waits.filter((ms) => ms === 120_000)).toHaveLength(1)
        expect(await running).toBeInstanceOf(ConnectionError)
        expect(lost).not.toHaveBeenCalled()
      } finally {
        await root.query(`KILL ${importer.target.thread}`).catch(() => {})
        failed.mockRestore()
      }
    })
  })

  describe('from the driver', () => {
    it('is opened by importer(), on the driver’s own server and database', async () => {
      const driver = mysqlDriver(urlOf(key, '?multipleStatements=true'))
      try {
        const importer = await driver.importer!()
        expect(importer.target.product).toBe(product)
        expect(await importer.state()).toMatchObject({ database: DATABASE })
        expect(await importer.run('DO 0; DO 0', LIMIT)).toMatchObject({ error: { errno: 1064 } })
        expect(await importer.end()).toEqual({ transaction: 'none', inDoubt: false })
      } finally {
        await driver.close()
      }
    })

    it('is ended by the driver’s close() when still open, and none opens after', async () => {
      const driver = mysqlDriver(urlOf(key))
      await root.query('DELETE FROM kept')
      // Longer unused than this server keeps a connection by itself: so it is asked to.
      const usual = Number(await value('SELECT @@GLOBAL.wait_timeout'))
      const first = await driver.importer!({ idleMs: usual * 1_000 })
      expect(await says(first, '@@SESSION.wait_timeout')).toBe(String(usual + 60))
      await root.query('DELETE FROM kept')
      const second = await driver.importer!()
      const ended = await driver.importer!()
      await ended.end()
      // One that has ended is the driver's no longer: close() has nothing to ask of it.
      const again = vi.spyOn(ended, 'end')
      ran(await first.run('START TRANSACTION', LIMIT))
      ran(await first.run('INSERT INTO kept VALUES (1)', LIMIT))
      const running = second.run(SCAN, LIMIT)
      await sleep(200)
      await driver.close()
      expect(await running).toMatchObject(INTERRUPTED)
      expect(again).not.toHaveBeenCalled()
      for (const importer of [first, second, ended]) await gone(importer.target.thread)
      expect(await value('SELECT COUNT(*) FROM kept')).toBe(0)
      expect(await first.end()).toEqual({ transaction: 'rolled-back', inDoubt: false })
      const connected = vi.spyOn(await loadMySql(), 'createConnection')
      try {
        const closed = await driver.importer!().catch((e: unknown) => e)
        expect(closed).toBeInstanceOf(ConnectionError)
        expect(closed).toMatchObject({ message: 'This connection to MySQL was closed. Try again.' })
        // Refused before anything is opened, not opened and then ended.
        expect(connected).not.toHaveBeenCalled()
      } finally {
        connected.mockRestore()
      }
    })

    it('is ended too when close() comes while it is still opening, and close() waits for that', async () => {
      const driver = mysqlDriver(urlOf(key))
      const over = vi.fn()
      const opening = driver.importer!().catch((e: unknown) => e)
      void opening.then(over)
      await driver.close()
      // A turn for what the import's own caller is told: by then it has opened and ended.
      await sleep(0)
      expect(over).toHaveBeenCalledTimes(1)
      const closed = await opening
      expect(closed).toBeInstanceOf(ConnectionError)
      await vi.waitFor(
        async () =>
          expect(
            await value(
              'SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID()',
              [DATABASE],
            ),
          ).toBe(0),
        { timeout: 5_000, interval: 50 },
      )
    })
  })
})

describe('the importer’s code', () => {
  it('is loaded when the first import opens: the driver’s file names it only in an import() and for its types', () => {
    const source = readFileSync(new URL('../src/drivers/mysql.ts', import.meta.url), 'utf8')
    const named = source.split('\n').filter((line) => line.includes('mysql-import'))
    expect(named.map((line) => line.trim())).toEqual([
      "const { openImporter } = await import('./mysql-import.ts')",
    ])
  })

  it('keeps nothing of a statement once it has answered: a file of ten times the statements leaves no more behind', async () => {
    // A dump written a row a statement has millions of them, and what the host has is 384 MB.
    const { lib, here } = answeredHere(untracked(await loadMySql()))
    const importer = await openImporter(lib, inject('mysqlUrl'))
    try {
      here()
      const run = async (statements: number) => {
        for (let i = 0; i < statements; i++) ran(await importer.run('DO 0', LIMIT))
      }
      const some = 20_000
      await run(some)
      const afterSome = heapHeld()
      await run(9 * some)
      // Each was answered twice: for itself, and for the question after it. Anything kept of an
      // answer would be a hundred bytes or more: 256 for each, when each left a listener behind.
      expect((heapHeld() - afterSome) / (9 * some)).toBeLessThan(32)
    } finally {
      await importer.end()
    }
  }, 60_000)

  it('refuses a URL that isn’t one as a connection that could not be made', async () => {
    const failed = await openImporter(await loadMySql(), 'not a url').catch((e: unknown) => e)
    expect(failed).toBeInstanceOf(ConnectionError)
    expect(failed).toMatchObject({
      message: expect.stringMatching(/^Could not connect to MySQL: /),
    })
  })
})
