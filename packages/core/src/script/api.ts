import { createHash } from 'node:crypto'
import { cameAfterCommit, COMMITS_FIRST, ONLY_SETS, STAYS_WITHIN } from '../drivers/mysql-kinds.ts'
import { DbAdminError, QueryError } from '../errors.ts'
import type {
  Access,
  AuditEvent,
  ConnectionConfig,
  Driver,
  Limits,
  ScriptSession,
  Viewer,
} from '../types.ts'
import {
  SCRIPT_HEARTBEAT_MS,
  SCRIPT_MAX_BYTES,
  SCRIPT_MAX_STATEMENTS,
  type ScriptEndLine,
  type ScriptError,
  type ScriptLine,
  type ScriptStop,
} from './protocol.ts'

/*
 * The SQL editor's Go: every statement of the editor on one session of their own, for a write
 * viewer on a driver that has `script()`. Loaded on the first Go, so a host whose viewers never
 * press it never loads it.
 *
 * The run belongs to its request, unlike an import: the browser that leaves stops it as Cancel
 * does. The statement that runs is stopped on the server, no other starts, a transaction left
 * open is rolled back, and the connection is closed. After the last statement has run, a
 * transaction still open is committed instead: what a Go leaves open would otherwise end with
 * its connection, unseen, as a rollback.
 */

/** What a Go needs of the createDbAdmin it runs in. */
export interface ScriptContext {
  connection: ConnectionConfig
  access: Access
  db: Driver
  database?: string
  viewer: Viewer
  record(event: Omit<AuditEvent, 'at'>): Promise<void>
  /** The host's limits, each filled in. */
  limits: Required<Limits>
  /** Runs and queries under way by id, which Cancel finds them by. */
  running: Map<string, { viewer: string; controller: AbortController }>
  /** The createDbAdmin it belongs to: `close()` ends its own runs. */
  owner: object
}

const SCRIPT_ID = /^[A-Za-z0-9_-]{1,64}$/
/** How many results' rows a run keeps, in rows: ten times the row limit. */
const KEPT_RESULTS = 10
/**
 * Go runs at once: a viewer's on one connection, and a connection's, of all its viewers. Each
 * holds a connection to the server of its own for as long as it runs, up to `scriptMs`.
 */
const VIEWER_RUNS = 2
const CONNECTION_RUNS = 6
/**
 * Where the places runs take are counted: on the process, as an import's are, so that a host
 * that builds its handler again (the CMS does, when settings change) counts the runs of the last.
 */
const PLACES = Symbol.for('otw-db.scripts')

/** The runs under way in this process, for each createDbAdmin's `close()`. */
const runs = new Set<Run>()

/**
 * The drivers runs are under way on, and how many on each. A driver closed under a run would cut
 * its connection with its statement still running on the server, holding what it holds: the
 * handler keeps these open (see `holds`).
 */
const holding = new Map<Driver, number>()

/** Whether a Go runs on `db`, from when its place is taken until it has ended. */
export function holds(db: Driver): boolean {
  return holding.has(db)
}

/**
 * Runs a Go, answering its lines as it goes. Everything refused is refused before the first, and
 * a place is taken for the run before `read` is asked for its body, up to 8 MB: a viewer who
 * sends more at once than a run takes is refused without each of them being read.
 * The request's signal aborting is the browser leaving.
 */
export async function script(
  context: ScriptContext,
  read: () => Promise<Record<string, unknown>>,
  request: Request,
): Promise<Response> {
  if (context.access !== 'write') {
    throw new DbAdminError(
      `Connection "${context.connection.name}" is read-only: read access runs each statement on a session of its own.`,
      403,
      'read-only',
    )
  }
  if (typeof context.db.script !== 'function') {
    throw new DbAdminError(
      `Connection "${context.connection.name}" runs its statements one at a time, a request each.`,
      400,
      'one-at-a-time',
    )
  }
  const release = takePlace(context)
  let run: Run | undefined
  try {
    const { statements, scriptId } = bodyOf(await read())
    if (context.running.has(scriptId)) {
      throw new DbAdminError(`Query "${scriptId}" is already running.`, 409, 'query-running')
    }
    run = new Run(context, scriptId, statements, request, release)
    await run.open()
  } catch (error) {
    run?.forget()
    release()
    throw error
  }
  return run.answer()
}

/** Ends this createDbAdmin's runs: each statement stopped, each transaction rolled back. */
export async function close(owner: object): Promise<void> {
  await Promise.all([...runs].filter((run) => run.owner === owner).map((run) => run.stop('closed')))
}

/** The places runs hold, by viewer on a connection and by connection, for the whole process. */
interface Places {
  viewers: Map<string, number>
  connections: Map<string, number>
}

/**
 * Takes the viewer's place on the connection and one of the connection's, or refuses (409, as an
 * import's places do). The answer gives both back, once. Two createDbAdmins may give one name to
 * two servers: a place is one server's.
 */
function takePlace(context: ScriptContext): () => void {
  const places = ((globalThis as { [PLACES]?: Places })[PLACES] ??= {
    viewers: new Map(),
    connections: new Map(),
  })
  const { name, url } = context.connection
  const server = JSON.stringify([name, createHash('sha256').update(url).digest('hex')])
  const viewer = JSON.stringify([context.viewer.id, server])
  const mine = places.viewers.get(viewer) ?? 0
  if (mine >= VIEWER_RUNS) {
    throw new DbAdminError(
      `You have ${mine} Go runs going on connection "${name}", the most one viewer runs at once. Try again when one has ended.`,
      409,
      'script-limit',
    )
  }
  const all = places.connections.get(server) ?? 0
  if (all >= CONNECTION_RUNS) {
    throw new DbAdminError(
      `Connection "${name}" has ${all} Go runs going, the most it takes at once. Try again when one has ended.`,
      409,
      'script-limit',
    )
  }
  places.viewers.set(viewer, mine + 1)
  places.connections.set(server, all + 1)
  const { db } = context
  holding.set(db, (holding.get(db) ?? 0) + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    giveBack(places.viewers, viewer)
    giveBack(places.connections, server)
    giveBack(holding, db)
  }
}

/** One less of `key` in `counts`, which then forgets a key it holds none of. */
function giveBack<K>(counts: Map<K, number>, key: K): void {
  const left = (counts.get(key) ?? 1) - 1
  if (left > 0) counts.set(key, left)
  else counts.delete(key)
}

/** The statements, checked for what a Go takes, and the run's id. */
function bodyOf(body: Record<string, unknown>): { statements: string[]; scriptId: string } {
  const { statements, scriptId } = body
  if (typeof scriptId !== 'string' || !SCRIPT_ID.test(scriptId)) {
    throw bad('"scriptId" is up to 64 letters, digits, - and _.')
  }
  if (
    !Array.isArray(statements) ||
    statements.length < 1 ||
    statements.length > SCRIPT_MAX_STATEMENTS
  ) {
    throw bad(
      `A Go runs 1 to ${SCRIPT_MAX_STATEMENTS.toLocaleString('en')} statements: Import SQL runs more.`,
    )
  }
  let bytes = 0
  for (const statement of statements) {
    if (typeof statement !== 'string' || !statement.trim()) {
      throw bad('"statements" are each a statement’s text.')
    }
    bytes += Buffer.byteLength(statement, 'utf8')
  }
  if (bytes > SCRIPT_MAX_BYTES) {
    throw new DbAdminError(
      'A Go runs 4 MiB of statements at most: Import SQL runs more.',
      413,
      'too-large',
    )
  }
  return { statements: statements as string[], scriptId }
}

function bad(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'bad-request')
}

/** One Go, from its request to its connection's end. */
class Run {
  readonly owner: object
  readonly #context: ScriptContext
  readonly #id: string
  readonly #statements: readonly string[]
  /**
   * Held for as long as the run is, not only its signal. On Node 22 and 24 a request's signal
   * follows the host's through a controller only the request holds: the request collected, the
   * browser leaving would never reach the run, which goes on long after its answer began.
   */
  readonly #request: Request
  /** What Cancel aborts. */
  readonly #cancel = new AbortController()
  /** What stops the statement that runs, whatever the reason. */
  readonly #halt = new AbortController()
  /** Why the run stops early, once something has said so; the first reason is the one kept. */
  #why: Exclude<ScriptStop, 'done' | 'failed'> | null = null
  readonly #lines = new Lines(() => this.#stopFor('left'))
  #session: ScriptSession | undefined
  #over: Promise<void> | undefined
  /**
   * Whether a transaction is open after the last statement that ran, as the server said; not
   * known where it said nothing. A session begins with none.
   */
  #open: boolean | undefined = false
  /** The statement that began the transaction open, where that is known. */
  #began: number | undefined
  /** The statement that failed, with its error, once one has. */
  #failed: { sql: string; error: ScriptError } | undefined
  readonly #started = performance.now()
  /** Gives back the run's place among those a connection takes at once. */
  readonly #release: () => void

  constructor(
    context: ScriptContext,
    id: string,
    statements: readonly string[],
    request: Request,
    release: () => void,
  ) {
    this.owner = context.owner
    this.#context = context
    this.#id = id
    this.#statements = statements
    this.#request = request
    this.#release = release
    context.running.set(id, { viewer: context.viewer.id, controller: this.#cancel })
    runs.add(this)
    this.#cancel.signal.addEventListener('abort', () => this.#stopFor('canceled'), { once: true })
    if (request.signal.aborted) this.#stopFor('left')
    else request.signal.addEventListener('abort', this.#left, { once: true })
  }

  readonly #left = () => this.#stopFor('left')

  /** Opens the run's connection: refused, it is the request's answer, and nothing has run. */
  async open(): Promise<void> {
    const { db, limits } = this.#context
    this.#session = await db.script!({ maxRows: limits.maxRows, timeoutMs: limits.timeoutMs })
  }

  /** The answer, its lines written as the run goes. */
  answer(): Response {
    this.#over = this.#run()
      .catch(async (error: unknown) => {
        // Nothing of the run's own throws: this is a fault of the tool's, and the connection goes.
        console.error('otw-db: a Go failed', error)
        await this.#session?.end().catch(() => {})
        this.#lines.close()
      })
      .finally(() => this.forget())
    return this.#lines.response()
  }

  /** Stops the run, as `close()` does, and waits for its end. */
  async stop(why: 'closed'): Promise<void> {
    this.#stopFor(why)
    await this.#over
  }

  /** Lets go of everything that names the run. */
  forget(): void {
    this.#context.running.delete(this.#id)
    this.#request.signal.removeEventListener('abort', this.#left)
    runs.delete(this)
    this.#release()
  }

  #stopFor(why: Exclude<ScriptStop, 'done' | 'failed'>): void {
    if (this.#why) return
    this.#why = why
    this.#halt.abort()
  }

  async #run(): Promise<void> {
    const { limits } = this.#context
    const session = this.#session!
    const timer = setTimeout(() => this.#stopFor('time'), limits.scriptMs)
    timer.unref?.()
    let ran = 0
    let stoppedAt: number | undefined
    let why: ScriptStop = 'done'
    /** Rows kept so far, of all results. */
    let kept = 0
    let running = 0
    let since = performance.now()
    const beat = setInterval(() => {
      if (running) {
        this.#lines.beat({
          type: 'beat',
          index: running,
          ms: Math.round(performance.now() - since),
        })
      }
    }, SCRIPT_HEARTBEAT_MS)
    beat.unref?.()
    try {
      for (const [i, sql] of this.#statements.entries()) {
        const index = i + 1
        if (this.#why) {
          why = this.#why
          stoppedAt = index
          break
        }
        running = index
        since = performance.now()
        try {
          const { inTransaction, ...result } = await session.query(sql, {
            maxRows: limits.maxRows,
            timeoutMs: limits.timeoutMs,
            signal: this.#halt.signal,
          })
          ran = index
          this.#ran(index, sql, inTransaction)
          const rowCount = result.rows.length
          const keeps = kept + rowCount <= limits.maxRows * KEPT_RESULTS
          if (keeps) kept += rowCount
          this.#lines.write({
            type: 'statement',
            index,
            result: { ...result, rows: keeps ? result.rows : [], rowCount, kept: keeps },
          })
          await this.#record(sql, result.durationMs, { rows: result.affectedRows ?? rowCount })
        } catch (error) {
          ran = index
          stoppedAt = index
          const durationMs = Math.round(performance.now() - since)
          const failure = this.#failure(error)
          this.#failed = { sql, error: failure }
          this.#lines.write({ type: 'statement', index, error: failure, durationMs })
          await this.#record(sql, durationMs, { error: failure.message })
          why = this.#why ?? 'failed'
          break
        } finally {
          running = 0
        }
      }
      // Stopped as the last statement ended: they all ran, and what they left open is rolled
      // back all the same, as nobody asked for it to be kept by the time the run ended.
      if (why === 'done' && this.#why) why = this.#why
    } finally {
      clearTimeout(timer)
      clearInterval(beat)
    }
    const ending = await this.#end(why, stoppedAt)
    this.#lines.write({
      type: 'end',
      ran,
      ...(stoppedAt === undefined ? {} : { stoppedAt }),
      why,
      ...ending,
      durationMs: Math.round(performance.now() - this.#started),
    })
    this.#lines.close()
  }

  /**
   * Follows the transaction through a statement that ran: open or not after it, as the server
   * said, and the statement that began it. Where the server said nothing (MySQL's rows, from a
   * mysql2 whose end of rows isn't heard), a statement that can't commit leaves open what was.
   * One that may have ended the transaction and begun another (a CALL, COMMIT AND CHAIN, a
   * second START TRANSACTION) leaves it not known where the open one began.
   */
  #ran(index: number, sql: string, said: boolean | undefined): void {
    const was = this.#open
    const open = said ?? (was === true && keeps(sql, this.#session!.product) ? true : undefined)
    if (open !== true) this.#began = undefined
    else if (was === false) this.#began = index
    else if (was !== true || !keeps(sql, this.#session!.product)) this.#began = undefined
    this.#open = open
  }
  /**
   * Ends the session: a transaction still open is committed after the last statement ran, and
   * rolled back after a stop. One the server ended itself, as a statement failed, is said as
   * such. The audit logs a COMMIT or a ROLLBACK only when one was sent, with its error only when
   * it failed; what the server did, or a stop with nothing to end, is a comment of its own.
   */
  async #end(why: ScriptStop, stoppedAt: number | undefined): Promise<Ending> {
    const session = this.#session!
    const where = stoppedAt === undefined ? 'after the last statement' : `at statement ${stoppedAt}`
    const note = why === 'done' ? 'left open by the run' : `${STOPPED[why]} ${where}`
    const which = this.#began === undefined ? 'that was open' : `begun at statement ${this.#began}`
    try {
      let open: boolean
      try {
        open = await session.inTransaction()
      } catch (error) {
        // The connection went: nothing can be sent, and what it held open the server undoes.
        if (this.#open === false) return await this.#nothingOpen(why, note)
        const kept =
          this.#open === true
            ? `whether the transaction ${which} was kept`
            : 'whether a transaction was open, and kept,'
        await this.#comment(`-- ${note}: the connection went, and ${kept} is not known`)
        return { transaction: 'unknown', error: (error as Error).message }
      }
      if (open) return await this.#send(why, note)
      const failed = this.#failed
      if (!failed || this.#open === false) return await this.#nothingOpen(why, note)
      // Open before the statement that failed, and gone after it: it ended the transaction.
      const ended = endedBy(failed, this.#open, session.product)
      if (ended === 'rolled-back') {
        await this.#comment(`-- the server rolled back the transaction ${which}, ${where}`)
        return this.#rolledBack('server')
      }
      if (ended === 'committed') return { transaction: 'none' }
      await this.#comment(`-- ${note}: whether the transaction ${which} was kept is not known`)
      return { transaction: 'unknown' }
    } finally {
      await session.end()
    }
  }

  /** No transaction was open at the end: the audit says so of a run that was stopped. */
  async #nothingOpen(why: ScriptStop, note: string): Promise<Ending> {
    if (why !== 'done' && why !== 'failed')
      await this.#comment(`-- ${note}, with no transaction open`)
    return { transaction: 'none' }
  }

  /**
   * Sends the COMMIT or ROLLBACK that ends the transaction left open. A COMMIT the server refuses
   * (a deferred constraint, a cluster's conflict) it rolls back, which the server is asked after.
   */
  async #send(why: ScriptStop, note: string): Promise<Ending> {
    const session = this.#session!
    const commit = why === 'done'
    const ending = commit ? 'COMMIT' : 'ROLLBACK'
    const at = performance.now()
    try {
      // Not with the run's signal: whatever stopped the run, its end goes to the server.
      await session.query(ending, { maxRows: 0, timeoutMs: this.#context.limits.timeoutMs })
      await this.#record(`${ending} -- ${note}`, Math.round(performance.now() - at), {})
      return commit ? { transaction: 'committed' } : this.#rolledBack('run')
    } catch (error) {
      const message = (error as Error).message
      await this.#record(`${ending} -- ${note}`, Math.round(performance.now() - at), {
        error: message,
      })
      const refused = commit && error instanceof QueryError
      if (refused && (await session.inTransaction().catch(() => true)) === false) {
        const which =
          this.#began === undefined ? 'that was open' : `begun at statement ${this.#began}`
        await this.#comment(
          `-- the server rolled back the transaction ${which}, refusing its COMMIT`,
        )
        return { ...this.#rolledBack('server'), error: message }
      }
      return { transaction: 'unknown', error: message }
    }
  }

  /**
   * A transaction rolled back, by the run or by the server, with where it began where that is
   * known: not after a failed statement that may have ended it and begun another.
   */
  #rolledBack(by: 'run' | 'server'): Ending {
    const failed = this.#failed
    const known =
      this.#began !== undefined && (!failed || keeps(failed.sql, this.#session!.product))
    return { transaction: 'rolled-back', by, ...(known ? { since: this.#began } : {}) }
  }

  /** A line of the audit that says what became of the run's transaction, nothing sent for it. */
  #comment(statement: string): Promise<void> {
    return this.#record(statement, 0, {})
  }

  /** A statement's error as the run says it: a stop in words that say what stopped it. */
  #failure(error: unknown): ScriptError {
    const why = this.#why
    if (why && error instanceof DbAdminError && error.code === 'canceled') {
      if (why === 'time') {
        return {
          code: 'script-time',
          message: `The run reached its ${this.#context.limits.scriptMs} ms limit, so this statement was stopped and none after it ran.`,
        }
      }
      if (why === 'left') {
        return { code: 'canceled', message: 'The browser left, so the statement was stopped.' }
      }
      if (why === 'closed') {
        return { code: 'canceled', message: 'The tool was closed, so the statement was stopped.' }
      }
    }
    if (error instanceof QueryError) {
      return {
        code: error.code,
        message: error.message,
        ...(error.sqlState ? { sqlState: error.sqlState } : {}),
        ...error.details,
      }
    }
    if (error instanceof DbAdminError) return { code: error.code, message: error.message }
    console.error('otw-db: a Go’s statement failed', error)
    return { code: 'internal', message: 'Something went wrong on the server.' }
  }

  /** One audit event of the run: a statement, or what the run did at its end. */
  async #record(
    statement: string,
    durationMs: number,
    outcome: { rows?: number; error?: string },
  ): Promise<void> {
    const { viewer, connection, database, record } = this.#context
    await record({
      viewer: viewer.id,
      connection: connection.name,
      ...(database ? { database } : {}),
      action: 'query',
      statement,
      durationMs,
      ...outcome,
      run: this.#id,
    })
  }
}

/** How a run's transaction ended, as its last line says it. */
type Ending = Pick<ScriptEndLine, 'transaction' | 'by' | 'since' | 'error'>

/** Whether a statement leaves the transaction open as it was: it can't commit or roll back. */
function keeps(sql: string, product: string): boolean {
  if (product === 'PostgreSQL') return !CHAINS.test(sql)
  return STAYS_WITHIN.test(sql) || ONLY_SETS.test(sql)
}

/**
 * PostgreSQL's statements that end a transaction and begin the next in one: inside a transaction
 * block nothing else can commit (a procedure that tries is refused).
 */
const CHAINS = /\bAND\s+CHAIN\b/i

/**
 * What became of the transaction open before a statement that failed and gone after it. On
 * PostgreSQL a failed statement leaves its transaction open, failed, but for a COMMIT the server
 * refused, which it rolled back. On MySQL and MariaDB it is read as an import reads it: a plain
 * statement (an INSERT, an UPDATE, a SELECT…) can't commit, so the server rolled it back (a
 * deadlock); one that commits first (CREATE, ALTER, DROP…) committed it, if its error is one
 * known to come after that commit; after anything else (a CALL, an EXECUTE) it is not known.
 */
function endedBy(
  { sql, error }: { sql: string; error: ScriptError },
  before: boolean | undefined,
  product: string,
): 'rolled-back' | 'committed' | 'unknown' {
  if (before !== true) return 'unknown'
  if (product === 'PostgreSQL') return 'rolled-back'
  if (STAYS_WITHIN.test(sql)) return 'rolled-back'
  const numbers = { errno: error.errno ?? 0, code: error.sqlState ?? '' }
  if (COMMITS_FIRST.test(sql) && cameAfterCommit(numbers, product)) return 'committed'
  return 'unknown'
}

/** How the audit log says why a run stopped. */
const STOPPED: Record<ScriptStop, string> = {
  done: 'done',
  failed: 'stopped',
  canceled: 'canceled',
  time: 'the run reached its time limit',
  left: 'the browser left',
  closed: 'the tool was closed',
}

/**
 * The answer, as the run writes it. The run only ever writes: a reader that has gone is noted,
 * and told to whoever gave `onGone`, once.
 */
class Lines {
  readonly #encoder = new TextEncoder()
  #controller!: ReadableStreamDefaultController<Uint8Array>
  #gone = false
  readonly #stream: ReadableStream<Uint8Array>

  constructor(onGone: () => void) {
    this.#stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller
      },
      cancel: () => {
        this.#gone = true
        onGone()
      },
    })
  }

  write(line: ScriptLine): void {
    if (this.#gone) return
    try {
      this.#controller.enqueue(this.#encoder.encode(`${JSON.stringify(line)}\n`))
    } catch {
      this.#gone = true
    }
  }

  /** A line that only says the run is alive: left out when the last one is still unread. */
  beat(line: ScriptLine): void {
    if (!this.#gone && (this.#controller.desiredSize ?? 0) > 0) this.write(line)
  }

  close(): void {
    if (this.#gone) return
    this.#gone = true
    try {
      this.#controller.close()
    } catch {
      // Its reader went first.
    }
  }

  response(): Response {
    return new Response(this.#stream, {
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        // A proxy that holds lines back, to fill a buffer or to compress, hides a run that goes on.
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      },
    })
  }
}
