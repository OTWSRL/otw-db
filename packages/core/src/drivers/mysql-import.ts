import type { Connection as CoreConnection } from 'mysql2'
import type { ConnectionOptions } from 'mysql2/promise'
import { ConnectionError, DbAdminError, QueryError } from '../errors.ts'
import type {
  ImportClosed,
  Importer,
  ImportError,
  ImportResult,
  ImportSession,
  ImportTarget,
} from '../types.ts'
import { READ_ALIKE, READ_ALIKE_IN_ASCII } from '../import/charsets.ts'
import { backtick, serverOf } from './mysql.ts'
import {
  connectionOptions,
  killQuery,
  watchStatement,
  type KillOutcome,
  type MySql,
  type StatementWatch,
} from './mysql-connection.ts'
import { whole } from './sql.ts'

/*
 * One import's connection to MySQL or MariaDB: the file's statements, one a round trip, on a
 * session that is the file's alone from its first statement to its last. Loaded when the first
 * import opens.
 *
 * What the session is after a statement is never read from the statement's text. The server
 * says it: whether a transaction is open with every answer, and the rest (the sql_mode, with
 * NO_BACKSLASH_ESCAPES and ANSI_QUOTES or without, the character set statements are read in, and
 * the database selected) when it is asked, which is whenever an answer says the session changed,
 * or could not say. An answer that says nothing is taken for "nothing changed" only on a
 * connection that has shown it does say, for each way a file can set a setting: on any other,
 * MariaDB's among them, the server is asked after every statement.
 */

/** The URL's options an import's connection takes. Where and who are the URL's own parts. */
const URL_OPTIONS: ReadonlySet<string> = new Set(['ssl', 'socketPath', 'connectTimeout'])

/** The answer to two statements sent as one, from a connection that runs one at a time. */
const SYNTAX_ERROR = 1064
/** "Query was empty": the statement is nothing on this server. */
const EMPTY_QUERY = 1065
/** "Got a packet bigger than 'max_allowed_packet' bytes", after which the server hangs up. */
const PACKET_TOO_LARGE = 1153
/**
 * "This version of MySQL doesn't yet support …": the server's number for what it does not take,
 * and the nearest to a statement an import does not send.
 */
const NOT_SUPPORTED = 1235
/** What a statement's packet holds beside its text, at most: the command, and two counts. */
const PACKET_HEAD = 3
/**
 * The most a statement's packet holds here, in bytes, whatever the server takes: four short of
 * what one packet of the protocol does (16 MiB less one). mysql2 (3.24.6) sends an empty packet
 * after one that comes closer than that, which the server reads as the next statement, and it
 * answers "Got packets out of order" to everything after. Anything longer goes as several
 * packets, which no import needs: the API takes 4 MiB of statements at most in one request.
 */
const PACKET_MOST = 0xffffff - 4

/**
 * The server's status with every OK: a transaction is open. The status has a bit for
 * NO_BACKSLASH_ESCAPES too (0x0200), which is not read: the server sets it where a SET sql_mode
 * runs and leaves it when a routine that ran one returns and its caller's mode is put back, so
 * from then on it is wrong with every answer.
 */
const IN_TRANSACTION = 0x0001
/** Something of the session changed with this statement, as far as the server reports it. */
const SESSION_CHANGED = 0x4000

/**
 * How long a statement that was told to stop has to answer, from when its kill was answered or
 * given up on, before its connection is closed under it; and how long the rollback at the end
 * has.
 */
const REPLY_MS = 120_000
/** The time limit of the connection's own statements, which ask and change nothing. */
const OWN_MS = 30_000
/** How long the server has to hang up after the goodbye. */
const GOODBYE_MS = 5_000
/** How long an import may sit unused, unless whoever opens it says: 5 minutes. */
const IDLE_MS = 300_000
/** What the server keeps an unused connection for beyond that, in seconds. */
const IDLE_MARGIN_S = 60
/** The longest wait_timeout a server takes, in seconds: a year. */
const WAIT_MOST_S = 31_536_000
/** The longest wait a timer keeps, in milliseconds: past it, it fires at once. */
const TIMER_MOST_MS = 2 ** 31 - 1

/**
 * What the server reports of the session with each answer: that something of it changed, which
 * database is selected, and the settings in the list. Each of the two tells when the other is
 * turned off: the list names the switch of the report of changes, and the report of changes
 * tells of any change to the list, or to the report of the database. So a file can't turn one
 * off unseen. The rest of the list is what a file's statements are read by: sql_mode,
 * autocommit, and the character set, which mysql2 follows (see `#answer`) and which decides
 * what is sent (see `#misread`).
 */
const REPORTS = [
  'session_track_schema = ON',
  'session_track_state_change = ON',
  "session_track_system_variables = 'sql_mode,character_set_client,autocommit,session_track_state_change'",
].join(', ')

/**
 * Sets a setting of the list to what it is, in each way a file can name one: nothing of the
 * session changes, and the server reports the setting as changed all the same, wherever it
 * reports that way at all.
 *
 * The settings above say what the server would report, not whether it does. It reports only to a
 * client it granted that at the handshake (CLIENT_SESSION_TRACK), which a proxy in between may
 * not pass on: every SET above still succeeds then and reads back as set, and no answer ever
 * says the session changed. And it may report some ways and not others: MariaDB (11.4) does not
 * report a SET that names each of its settings as @@name, whether plain, in a comment for
 * versions, prepared or in an EXECUTE IMMEDIATE. So a report of each way has to be seen to arrive.
 */
const PROOFS = [
  'SET SESSION sql_mode = @@SESSION.sql_mode',
  'SET sql_mode = @@SESSION.sql_mode',
  'SET @@SESSION.sql_mode = @@SESSION.sql_mode',
  'SET @@sql_mode = @@SESSION.sql_mode',
]

/** A character beyond ASCII. */
const BEYOND_ASCII = /\P{ASCII}/u

/**
 * The connection's character set once more, by name: the server then gives the session its own
 * collation for utf8mb4, as the `mysql` client's has. The handshake names a collation by number,
 * and no number is every server's own; mysql2's is utf8mb4_unicode_ci. Under that one, a file
 * with no SET NAMES of its own has its variables and routines made in another collation than
 * its columns, and a `WHERE name = @name` is refused as an illegal mix of the two (1267).
 */
const NAMES = 'SET NAMES utf8mb4'

/**
 * A question of the connection's own, answered with one row whatever the session has set for
 * its SELECTs. Each value as bytes: a file may ask for its results in any character set, and
 * bytes are sent as they are. Its own LIMIT comes before the session's sql_select_limit, which
 * at 0 would leave it no row.
 */
const question = (values: string[]) =>
  `SELECT ${values.map((value) => `CAST(${value} AS BINARY)`).join(', ')} LIMIT 1`

/** The session as only asking tells it, and the reports as they are now. */
const ASK = question([
  '@@SESSION.sql_mode',
  'DATABASE()',
  '@@SESSION.character_set_client',
  '@@SESSION.session_track_system_variables',
  '@@SESSION.session_track_state_change',
  '@@SESSION.session_track_schema',
])

/** The connection as it opened. */
const OPENED = question([
  'CONNECTION_ID()',
  'VERSION()',
  '@@SESSION.max_allowed_packet',
  '@@SESSION.wait_timeout',
])

const STUCK =
  'The statement did not stop when it was asked to, so the import’s connection was closed under it. Whether it finished is not known.'
const KILL_UNANSWERED =
  'A request to stop a statement got no answer and could still stop a later one, so the import’s connection was closed.'

/** What mysql2 says of a statement that failed. */
interface Failure {
  errno?: number
  sqlState?: string
  sqlMessage?: string
  code?: string
  message?: string
  fatal?: boolean
}

/** A statement's answer, as far as an import reads it. */
interface Reply {
  /** The server's no. */
  error?: ImportError
  /** The status of the OK the answer ended with. None when it ended with rows. */
  status?: number
  affected: number
  /** Of the OK the answer ended with: mysql2 doesn't tell those of an answer that ended with rows. */
  warnings: number
  /** Rows returned, counted. */
  rows: number
}

/** A row as it arrived: each value's bytes. */
type Row = (Buffer | null)[]

/** Sends one statement of the connection's own and answers for it; `row` is given each row. */
type Send = (sql: string, row: (values: Row) => void) => Promise<Reply>

/**
 * One connection's settings for an import of the server at `url`. Not the driver's own (see
 * `connectionOptions`): a file must run as it would in the `mysql` client, so nothing of the URL
 * that changes how statements are read or sent gets through, its character set, flags and time
 * zone among them.
 */
export function importOptions(url: string): ConnectionOptions {
  // mysql2 reads mysql:// addresses; mariadb:// is the same thing.
  const address = new URL(url.replace(/^mariadb:/i, 'mysql:'))
  for (const key of [...address.searchParams.keys()]) {
    if (!URL_OPTIONS.has(key)) address.searchParams.delete(key)
  }
  return {
    uri: address.href,
    // One statement a query, whoever asked otherwise: mysql2 drops a flag taken away. And as the
    // `mysql` client connects: a function's name stays a name before a space, rows changed are
    // counted and not rows matched, and the server can't ask this process for a file.
    flags: ['-MULTI_STATEMENTS', '-IGNORE_SPACE', '-FOUND_ROWS', '-LOCAL_FILES'],
    // For its character set, the wire's. The session's collation is set as it opens (see NAMES).
    charset: 'UTF8MB4_UNICODE_CI',
    connectAttributes: { program_name: 'otw-db' },
  }
}

/**
 * Opens one import's connection to the server at `url`, with `mysql` as mysql2. It answers once
 * the connection has proved it runs one statement a query, and the server reports its session.
 *
 * `idleMs` is how long the import may sit unused between statements: the server is asked to keep
 * the connection a minute longer than that, where it would drop it sooner. `closed` is called
 * once, when the connection has gone, however it went.
 */
export async function openImporter(
  mysql: MySql,
  url: string,
  { idleMs = IDLE_MS, closed = () => {} }: { idleMs?: number; closed?: () => void } = {},
): Promise<Importer> {
  const keepS = Math.min(Math.ceil(idleMs / 1_000) + IDLE_MARGIN_S, WAIT_MOST_S)
  if (!(idleMs > 0) || !Number.isSafeInteger(keepS)) {
    throw new DbAdminError(`${idleMs} isn't a time in milliseconds.`, 400, 'bad-request')
  }
  let core: CoreConnection
  try {
    const connection = await mysql.createConnection(importOptions(url))
    // The connection underneath takes a statement without a callback; the promise one doesn't.
    core = (connection as unknown as { connection: CoreConnection }).connection
  } catch (error) {
    throw new ConnectionError(`Could not connect to MySQL: ${(error as Error).message}`)
  }
  const kill = (thread: number) => killQuery(mysql, connectionOptions(url), thread)
  const importer = new MySqlImporter(core, kill, closed)
  await importer.open(keepS)
  return importer
}

class MySqlImporter implements Importer {
  #target: ImportTarget | undefined
  readonly #core: CoreConnection
  /** KILL QUERY for this connection, on one of its own. */
  readonly #kill: (thread: number) => Promise<KillOutcome>
  /** Told once, when the connection has gone, however it went. */
  readonly #closed: () => void
  /** The character set its text goes over the wire in, as the connection opened: utf8mb4. */
  readonly #wire: number
  /** The session's max_allowed_packet, in bytes. */
  #packet = 0
  /** The session as last asked; its character set none known, under which none is sent. */
  #session: ImportSession = {
    inTransaction: false,
    noBackslashEscapes: false,
    ansiQuotes: false,
    database: null,
    characterSet: '',
  }
  /** The server's reports of the session as they were set. */
  #reports = ''
  /**
   * An answer that reports no change means none: the reports were seen to arrive on this
   * connection for each way of setting a setting, and are still set as they were. Otherwise
   * every statement is asked after.
   */
  #reported = false
  /** The watch on the file's last statement: what `stop()` stops, while that one runs. */
  #stoppable: StatementWatch | null = null
  /** A statement of the file's was sent and has not answered. */
  #unanswered = false
  /** What runs now: a statement and all that is asked after it. */
  #running: Promise<unknown> | null = null
  /** `end()` was called: from then on nothing of the file's starts. */
  #ended = false
  #ending: Promise<ImportClosed> | null = null
  /** Why the connection is of no more use, once it is. */
  #gone: Error | null = null
  /** The same, when it went other than by `end()`. */
  #lost: Error | null = null
  /** The connection went under a statement of the file's: whether that one finished is not known. */
  #doubt = false
  readonly #listeners: ((error: Error) => void)[] = []
  /**
   * Whoever waits on a statement's answer, to be told when the connection goes and no answer
   * can come. Each is here only while it waits: an import has statements by the million, and
   * what one of them left behind would be kept for all of them.
   */
  readonly #waiting = new Set<(error: Error) => void>()

  constructor(
    core: CoreConnection,
    kill: (thread: number) => Promise<KillOutcome>,
    closed: () => void,
  ) {
    this.#core = core
    this.#kill = kill
    this.#closed = closed
    this.#wire = core.config.charsetNumber!
    // mysql2 tells the connection, and not the statement, of a connection that went under a
    // statement sent without a callback; and with no listener, that error is the process's end.
    core.on('error', (error: Error) => {
      this.#lose(new ConnectionError(`The import’s connection was lost: ${error.message}`))
    })
  }

  get target(): ImportTarget {
    return this.#target!
  }

  /**
   * Proves the connection runs one statement a query, gives its session the server's own
   * collation, has the server keep it for `keepS` seconds unused and report its session, sees
   * whether those reports arrive for each way of setting a setting, and reads where it is. A
   * connection that fails any of it is closed; one whose reports do not all arrive is asked
   * after every statement instead.
   */
  async open(keepS: number): Promise<void> {
    // No kill can be sent for these: the connection's id isn't known before they answer.
    const late = setTimeout(
      () => this.#lose(new ConnectionError(`MySQL did not answer within ${OWN_MS} ms.`)),
      OWN_MS,
    )
    try {
      const two = await this.#answer('DO 0; DO 0')
      if (two.error?.errno !== SYNTAX_ERROR) {
        throw new DbAdminError(
          'This connection would run two statements sent as one, so no import can use it. Nothing of the file was sent.',
          500,
          'unsafe-connection',
        )
      }
      const send: Send = (sql, row) => this.#answer(sql, row)
      const [thread, version, packet, wait] = await this.#one(OPENED, 4, send)
      const names = await this.#answer(NAMES)
      if (names.error) throw refused(names.error)
      const longer = Number(wait) < keepS ? `, wait_timeout = ${whole(keepS)}` : ''
      const set = await this.#answer(`SET SESSION ${REPORTS}${longer}`)
      if (set.error) throw refused(set.error)
      const proofs: Reply[] = []
      for (const proof of PROOFS) proofs.push(await this.#answer(proof))
      const { sqlMode, reports, ...session } = await this.#ask(send)
      this.#reports = reports
      this.#reported = proofs.every(sessionChanged)
      this.#packet = whole(Number(packet))
      this.#session = { inTransaction: inTransaction(set.status!), ...session }
      this.#target = { ...serverOf(version ?? ''), thread: whole(Number(thread)), sqlMode }
    } catch (error) {
      this.#lose(error as Error)
      throw error
    } finally {
      clearTimeout(late)
    }
  }

  use(database: string): Promise<ImportSession> {
    return this.#alone(async () => {
      const reply = await this.#statement(`USE ${backtick(database)}`, OWN_MS)
      if (reply.error) throw refused(reply.error)
      return this.#after(reply)
    })
  }

  run(sql: string, { timeoutMs }: { timeoutMs: number }): Promise<ImportResult> {
    return this.#alone(async () => {
      const limit = timeLimit(timeoutMs)
      const unsent = this.#tooLong(sql) ?? this.#misread(sql)
      if (unsent) return { error: unsent }
      const reply = await this.#statement(sql, limit, { ofFile: true })
      const nothing = reply.error?.errno === EMPTY_QUERY
      if (reply.error && !nothing) return { error: reply.error }
      const done = { affected: reply.affected, warnings: reply.warnings, rows: reply.rows }
      // The server has answered for it. That stands whatever comes of the connection after: a
      // statement that ran and is not counted would be run again.
      const session = await this.#sessionAfter(reply, nothing)
      return session ? { ...done, ...session } : { ...done, lost: this.#gone! }
    })
  }

  /**
   * The session after a statement of the file's that ran: null when the connection went before
   * it could say. `nothing` is a statement with nothing to run, so nothing changed: the session
   * is as its last statement left it, while there is one.
   */
  async #sessionAfter(reply: Reply, nothing: boolean): Promise<ImportSession | null> {
    if (nothing) return this.#gone ? null : this.#session
    try {
      return await this.#after(reply)
    } catch (error) {
      if (error !== this.#gone) throw error
      return null
    }
  }

  state(): Promise<ImportSession> {
    // An error carries no status, and on MariaDB what the statement changed before it failed is
    // reported with no later answer either: so the server is asked.
    return this.#alone(async () => this.#after(await this.#nothing(), true))
  }

  async stop(): Promise<void> {
    await this.#stoppable?.stop('cancel')
  }

  end(): Promise<ImportClosed> {
    this.#ended = true
    this.#ending ??= this.#close()
    return this.#ending
  }

  onLost(listener: (error: Error) => void): void {
    if (this.#lost) tell(listener, this.#lost)
    else if (!this.#gone) this.#listeners.push(listener)
  }

  /**
   * One thing at a time on the connection, a statement with all that is asked after it. While it
   * lasts a kill may be on its way, which would land on whatever else was sent. A call refused
   * here sent nothing, and its error says so (`unsent`): one on a connection already gone is not
   * the one in doubt that the connection went under.
   */
  #alone<T>(work: () => Promise<T>): Promise<T> {
    if (this.#ended) {
      return Promise.reject(unsent(new DbAdminError('The import has ended.', 409, 'conflict')))
    }
    if (this.#gone) {
      const error = unsent(new ConnectionError(this.#gone.message))
      error.cause = this.#gone
      return Promise.reject(error)
    }
    if (this.#running) {
      return Promise.reject(
        unsent(new DbAdminError('The import’s connection is busy.', 409, 'conflict')),
      )
    }
    const running = work().finally(() => (this.#running = null))
    this.#running = running
    return running
  }

  /**
   * The server's error for a statement that would cost the connection, with nothing sent: one
   * the server would hang up on, or one whose packet mysql2 would not send as it is.
   */
  #tooLong(sql: string): ImportError | null {
    // The server takes a packet shorter than max_allowed_packet, the statement's head included.
    const taken = this.#packet - PACKET_HEAD - 1
    const sent = PACKET_MOST - PACKET_HEAD
    const bytes = Buffer.byteLength(sql, 'utf8')
    if (bytes <= Math.min(taken, sent)) return null
    const most =
      taken <= sent
        ? `this server takes ${taken} at most in one statement (its max_allowed_packet is ${this.#packet})`
        : `an import sends ${sent} at most in one statement`
    return {
      errno: PACKET_TOO_LARGE,
      code: '08S01',
      message: `The statement is ${bytes} bytes, and ${most}.`,
      unsent: true,
    }
  }

  /**
   * The import's no to a statement the server would read otherwise than the browser cut and
   * checked it, with nothing sent: the person would have agreed to one statement, and the server
   * run another. The character set the session reads it in is the one the server last said.
   */
  #misread(sql: string): ImportError | null {
    const set = this.#session.characterSet
    if (READ_ALIKE.has(set)) return null
    const ascii = READ_ALIKE_IN_ASCII.has(set)
    if (ascii && !BEYOND_ASCII.test(sql)) return null
    const why = ascii
      ? `The statement holds text beyond ASCII, and the session reads statements as ${set}, as the file set it. Read as ${set}, the bytes of that text are other characters than this import read, and the server could end a string or a name where this import did not.`
      : `The session reads statements as ${set}, as the file set it, and in that set the server may not read even ASCII as this import does: it could end a string or a name where this import did not.`
    return {
      errno: NOT_SUPPORTED,
      code: '42000',
      message: `${why} So the statement was not sent: have the file set utf8mb4 first (SET NAMES utf8mb4).`,
      unsent: true,
    }
  }

  /**
   * One statement, sent and watched. Past `timeoutMs`, or at a `stop()` when it is the file's, it
   * is sent a KILL QUERY; once that kill has been answered or given up on, the statement has two
   * minutes for an answer of its own, and then the connection is closed under it. It answers
   * only once the kill has been answered too, so none is left on its way to whatever is sent
   * next; a kill that got no answer may still come, and costs the connection.
   *
   * It rejects only when the statement got no answer. The answer of one that did is given even
   * when the connection has gone since, for that kill or for anything else: `#after` then has
   * no session to tell.
   */
  async #statement(
    sql: string,
    timeoutMs: number,
    { ofFile = false, row }: { ofFile?: boolean; row?: (values: Row) => void } = {},
  ): Promise<Reply> {
    const watch = watchStatement(
      { threadId: this.target.thread, destroy: () => this.#lose(new ConnectionError(STUCK)) },
      { timeoutMs, graceMs: REPLY_MS, graceFrom: 'answer', kill: this.#kill },
    )
    if (ofFile) this.#stoppable = watch
    this.#unanswered = ofFile
    try {
      const reply = await this.#answer(sql, row)
      watch.end()
      if ((await watch.settled()) === 'unanswered') this.#lose(new ConnectionError(KILL_UNANSWERED))
      return reply
    } finally {
      watch.end()
    }
  }

  /**
   * One statement's answer, or the reason the connection can give none: whichever came first.
   * It settles where the answer arrives, so an answer and the end of the connection read from
   * the network in one go are heard in that order.
   *
   * `sql` is sent as it is, as one query: no values, so a `?` or a `:name` is the file's own.
   * Rows are counted as they arrive and let go: only a question of the connection's own has a
   * `row` to hand them to.
   */
  #answer(sql: string, row?: (values: Row) => void): Promise<Reply> {
    if (this.#gone) return Promise.reject(this.#gone)
    // mysql2 takes up the character set the server reports for the session, and would send the
    // text after a SET NAMES latin1 as latin1. The file's bytes are UTF-8 whatever it has set,
    // as they are when the `mysql` client reads it: the server is to make of them what it would.
    this.#core.config.charsetNumber = this.#wire
    return new Promise<Reply>((resolve, reject) => {
      const reply: Reply = { affected: 0, warnings: 0, rows: 0 }
      let failure: Failure | undefined
      // Told by `#lose` while it waits. Not through a promise that lasts as long as the
      // connection: each wait on one of those is kept until it settles, which is at the end.
      this.#waiting.add(reject)
      // Said here, where it arrives, and not by whoever waits for it: the next packet of the
      // same read may be the connection's end, and that leaves no statement in doubt.
      const answered = (answer: Reply) => {
        this.#unanswered = false
        this.#waiting.delete(reject)
        resolve(answer)
      }
      const failed = (error: unknown) => reject(this.#lose(error as Error))
      try {
        // No callback: with one, mysql2 keeps every row until the statement has ended.
        const query = this.#core.query({
          sql,
          rowsAsArray: true,
          typeCast: false,
          namedPlaceholders: false,
        })
        query.on('fields', (fields: unknown) => {
          if (fields) delete reply.status
        })
        query.on('result', (result: unknown) => {
          if (Array.isArray(result)) {
            reply.rows++
            return row?.(result as Row)
          }
          const ok = result as { serverStatus: number; affectedRows: number; warningStatus: number }
          reply.status = ok.serverStatus
          reply.affected = ok.affectedRows
          reply.warnings = ok.warningStatus
        })
        query.on('error', (error: Failure) => (failure = error))
        query.on('end', () => {
          if (!failure) return answered(reply)
          const error = serverError(failure)
          if (error) return answered({ ...reply, error })
          // Not the server's answer, so nothing says the connection can still be used.
          failed(new ConnectionError(`The import’s connection failed: ${failure.message}`))
        })
      } catch (error) {
        failed(error)
      }
    })
  }

  /**
   * The session after a statement that ran, as the server says it. What is asked for it runs on
   * the file's session, between two of the file's statements, and is not nothing there. The
   * file's next statement then reads of the question, and not of the file's own last one:
   * ROW_COUNT() is -1 and FOUND_ROWS() is 1, on both servers, and on MySQL the list SHOW
   * WARNINGS reads is empty. MariaDB keeps that list, through a statement that reads no table.
   * The `DO 0` sent first, where an answer came without its status, changes none of this.
   *
   * No way of asking leaves the three as they were (MySQL 8.4, MariaDB 11.4). What the session
   * is comes only as rows, and an answer with rows puts ROW_COUNT() at -1, as one without puts
   * it at what its own statement changed; a SELECT sets FOUND_ROWS(); and on MySQL every
   * statement empties the list but those that read it. Of those, GET DIAGNOSTICS leaves all
   * three, and it tells nothing of the session.
   *
   * So these read as in the `mysql` client only where nothing is asked: after a statement of the
   * file's that ran, returned no rows and changed nothing of the session, on a connection whose
   * reports are trusted (see PROOFS), which MariaDB's are not. One the server refused is asked
   * after as well, by `state()`, before the file's next statement is sent.
   */
  async #after(reply: Reply, ask = false): Promise<ImportSession> {
    // The statement was answered and the connection went all the same, for its kill.
    if (this.#gone) throw this.#gone
    // Rows end without the status an OK carries, and without a word on what changed.
    const hidden = reply.status === undefined
    const status = reply.status ?? (await this.#nothing()).status!
    const open = inTransaction(status)
    const changed = ask || hidden || !this.#reported || sessionChanged(reply)
    // The sql_mode is as it was last asked: nothing an answer carries says it better.
    if (!changed) return (this.#session = { ...this.#session, inTransaction: open })
    const { reports, ...asked } = await this.#ask((sql, row) =>
      this.#statement(sql, OWN_MS, { row }),
    )
    // Once a file has changed what the server reports, every statement is asked after.
    this.#reported &&= reports === this.#reports
    const { noBackslashEscapes, ansiQuotes, database, characterSet } = asked
    return (this.#session = {
      inTransaction: open,
      noBackslashEscapes,
      ansiQuotes,
      database,
      characterSet,
    })
  }

  /** A statement that does nothing, for the status its OK carries. */
  async #nothing(): Promise<Reply> {
    const reply = await this.#statement('DO 0', OWN_MS)
    if (reply.status === undefined) throw this.#unknown(reply.error?.message)
    return reply
  }

  /**
   * What only asking tells: the sql_mode whole, with NO_BACKSLASH_ESCAPES and ANSI_QUOTES or
   * without; the database selected; the character set statements are read in; and what the
   * server reports of the session now.
   */
  async #ask(send: Send) {
    const [sqlMode, database, client, ...reports] = await this.#one(ASK, 6, send)
    const modes = (sqlMode ?? '').split(',')
    return {
      sqlMode: sqlMode ?? '',
      noBackslashEscapes: modes.includes('NO_BACKSLASH_ESCAPES'),
      ansiQuotes: modes.includes('ANSI_QUOTES'),
      database: database ?? null,
      characterSet: client ?? '',
      reports: reports.join('\n'),
    }
  }

  /** The one row of `count` values a question of the connection's own is answered with, as text. */
  async #one(sql: string, count: number, send: Send): Promise<(string | null)[]> {
    const rows: Row[] = []
    const reply = await send(sql, (values) => rows.push(values))
    if (rows.length !== 1 || rows[0]!.length !== count) throw this.#unknown(reply.error?.message)
    return rows[0]!.map((value) => (value === null ? null : value.toString('utf8')))
  }

  /** The session's state can't be had, so nothing more can be split for it or sent to it. */
  #unknown(why = 'it gave no answer'): Error {
    return this.#lose(
      new ConnectionError(
        `The import’s connection could not say what state its session is in (${why}), so it was closed.`,
      ),
    )
  }

  /**
   * The connection is of no more use: it is closed, whatever waits on it is told, and the
   * listeners are, unless the import was ending anyway. The first reason is the one kept.
   */
  #lose(error: Error): Error {
    if (this.#gone) return this.#gone
    this.#gone = error
    this.#doubt = this.#unanswered
    this.#core.destroy()
    for (const told of this.#waiting) told(error)
    this.#waiting.clear()
    this.#closed()
    if (this.#ended) return error
    this.#lost = error
    for (const listener of this.#listeners.splice(0)) tell(listener, error)
    return error
  }

  /**
   * Stops what runs and waits for it, kill and all; then rolls back what the file left open, as
   * the server says is open then, and says goodbye.
   *
   * Only a rollback the server took is called one. A connection that went first, or one closed
   * on a rollback the server refused, has its transaction `abandoned`: nothing here says
   * whether one was still open by then, and the server keeps one kind after its connection, an
   * XA transaction already prepared.
   */
  async #close(): Promise<ImportClosed> {
    const running = this.#running
    await this.#stoppable?.stop('cancel')
    await running?.catch(() => {})
    try {
      const open = inTransaction((await this.#nothing()).status!)
      if (open) {
        const undone = await this.#statement('ROLLBACK', REPLY_MS)
        // The server's no, as inside an XA transaction, which only its own statements end.
        if (undone.error) throw this.#lose(new ConnectionError(undone.error.message))
      }
      await this.#goodbye()
      return { transaction: open ? 'rolled-back' : 'none', inDoubt: false }
    } catch (error) {
      if (error !== this.#gone) throw error
      return { transaction: 'abandoned', inDoubt: this.#doubt }
    } finally {
      this.#lose(new ConnectionError('The import has ended.'))
    }
  }

  /** QUIT, and the server's own hanging up heard: its thread is going by then. */
  #goodbye(): Promise<void> {
    return new Promise((resolve) => {
      const late = setTimeout(resolve, GOODBYE_MS)
      this.#core.once('end', () => {
        clearTimeout(late)
        resolve()
      })
      this.#core.end()
    })
  }
}

/** Whether a statement's answer came with the server's word that the session changed. */
function sessionChanged({ status = 0 }: Reply): boolean {
  return (status & SESSION_CHANGED) !== 0
}

/** Whether the status with an OK says a transaction is open. */
function inTransaction(status: number): boolean {
  return (status & IN_TRANSACTION) !== 0
}

/** The server's no to a statement, which leaves the connection as it was; null for anything else. */
function serverError({ errno, sqlState, sqlMessage, message, code, fatal }: Failure) {
  if (!Number.isInteger(errno) || fatal) return null
  // The message comes in the character set the file asked its results in, and may not read.
  return { errno: errno!, code: sqlState ?? 'HY000', message: sqlMessage || message || code || '' }
}

/** The server's no, for a statement of the importer's own that whoever asked must hear of. */
function refused({ errno, code, message }: ImportError): QueryError {
  return new QueryError(message, code, { errno })
}

/** A statement's time limit as a timer can keep it: a whole number of milliseconds, 24 days at most. */
function timeLimit(timeoutMs: number): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMER_MOST_MS) {
    throw unsent(
      new DbAdminError(`${timeoutMs} isn't a time limit in milliseconds.`, 400, 'bad-request'),
    )
  }
  return timeoutMs
}

/** An error for a call refused before anything of it was sent, said as an ImportError says it. */
function unsent<E extends Error>(error: E): E & { unsent: true } {
  return Object.assign(error, { unsent: true as const })
}

/** A listener of someone else's, called so that nothing it throws gets out. */
function tell(listener: (error: Error) => void, error: Error): void {
  try {
    listener(error)
  } catch (failure) {
    console.error('otw-db: an import’s listener failed', failure)
  }
}
