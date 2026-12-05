import type * as MySqlModule from 'mysql2/promise'
import type { Connection, ConnectionOptions } from 'mysql2/promise'
import { DbAdminError, QueryError } from '../errors.ts'
import { whole } from './sql.ts'

/*
 * What the driver and an import's connection share that is written in mysql2's own types: the
 * package itself, a connection's settings, the kill and the watch on a running statement.
 *
 * A file of its own, which the package's entries never name. The driver's file is one of the
 * package's exports, so a host's type checker reads its declarations; with these in it they
 * named mysql2, and a host without mysql2 (PostgreSQL or SQLite alone) no longer compiled.
 */

export type MySql = typeof MySqlModule

let module: Promise<MySql> | undefined

/** mysql2, imported on the first MySQL connection, so other hosts never load it. */
export function loadMySql(): Promise<MySql> {
  // Imported where the host runs, not bundled (see postgres.ts).
  module ??= import(/* webpackIgnore: true */ /* turbopackIgnore: true */ 'mysql2/promise').then(
    // CommonJS: its exports arrive as the default.
    (m) => (m as unknown as { default?: MySql }).default ?? (m as unknown as MySql),
    (error: unknown) => {
      module = undefined
      throw new DbAdminError(
        `MySQL and MariaDB connections need the mysql2 package: npm install mysql2 (${(error as Error).message})`,
        500,
        'driver-missing',
      )
    },
  )
  return module
}

/** How long a KILL QUERY gets to connect, be answered and say goodbye, unless its caller says. */
const KILL_ANSWER_MS = 10_000
const KILL_FAILED = 'otw-db: could not stop a MySQL query'
/** "Unknown thread id": the server has no connection with the id a kill names. */
const NO_SUCH_THREAD = 1094

/**
 * One connection's settings for `url`, as the driver's own connections open: the pool's, and the
 * one that carries KILL QUERY, an import's kill included. New each time, because mysql2 writes
 * the URL's options into the object it is given.
 *
 * An import's own connection is not opened with these. The URL's options all pass through here,
 * its character set and time zone among them, and a file's text must reach the server as the
 * bytes it holds: that connection takes an allow-list of the URL's options and flags of its own.
 */
export function connectionOptions(url: string): ConnectionOptions {
  return {
    // mysql2 reads mysql:// addresses; mariadb:// is the same thing.
    uri: url.replace(/^mariadb:/i, 'mysql:'),
    // One statement a query: `COMMIT; DROP …` is a syntax error. Said as a flag taken away,
    // which mysql2 drops whoever asked for it: `multipleStatements: false` here would lose to
    // the URL's ?multipleStatements=true, while the URL's own `flags` lose to these.
    // FOUND_ROWS is rows matched, not rows changed: an update to the same value still counts
    // its row.
    flags: ['-MULTI_STATEMENTS', 'FOUND_ROWS', '-LOCAL_FILES'],
    connectAttributes: { program_name: 'otw-db' },
  }
}

/**
 * What became of a KILL QUERY:
 * - `taken`: the server answered that it took it.
 * - `failed`: it could not be sent, or the server refused it, as it does for a connection it no
 *   longer has. Nothing is on its way.
 * - `unanswered`: it was sent and no answer came back in its time. It may still land, on
 *   whatever its connection runs then.
 */
export type KillOutcome = 'taken' | 'failed' | 'unanswered'

/**
 * KILL QUERY on a connection of its own: the busy one can't take it. You may kill your own.
 *
 * It never rejects and never waits longer than `withinMs`: a proxy or a network that stalls
 * answers nothing, for as long as the system lets a silent connection live, and whoever waits
 * on the kill may hold locks meanwhile. Past that the kill's connection is cut. What goes wrong
 * is reported here, but for the server's answer that it has no connection of that id (1094).
 * Mostly that connection has gone, and its statement with it, which is what the kill was for.
 * Behind a proxy that spreads connections over several servers, the kill can reach another
 * server than the statement's, which answers the same: the statement runs on, and is ended by
 * the grace its watch gives it (see `watchStatement`), which closes its connection.
 */
export async function killQuery(
  mysql: MySql,
  options: ConnectionOptions,
  threadId: number,
  withinMs = KILL_ANSWER_MS,
): Promise<KillOutcome> {
  let killer: Connection | undefined
  let outcome: KillOutcome = 'failed'
  /** The server has said yes or no: only the goodbye is left. */
  let answered = false
  let over = false
  const send = async (): Promise<void> => {
    const sql = `KILL QUERY ${whole(threadId)}`
    // A copy: mysql2 would write the URL's options into the caller's.
    killer = await mysql.createConnection({ ...options })
    // Its time was up while it connected: nothing is sent now, for nobody waits to hear of it.
    if (over) return killer.destroy()
    outcome = 'unanswered'
    try {
      await killer.query(sql)
      outcome = 'taken'
    } catch (error) {
      // Only the server's own no, such as for a thread that has gone, says nothing will land.
      if (!isRefusal(error)) throw error
      outcome = 'failed'
      if (error.errno !== NO_SUCH_THREAD) console.error(KILL_FAILED, error)
    }
    answered = true
    await killer.end()
  }
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`It had no answer within ${withinMs} ms.`)), withinMs)
  })
  try {
    // A `send` the time limit leaves behind ends later with nobody waiting on it: the race
    // has heard it by then, so its failure goes nowhere.
    await Promise.race([send(), late])
  } catch (error) {
    if (!answered) console.error(KILL_FAILED, error)
    killer?.destroy()
  } finally {
    over = true
    clearTimeout(timer)
  }
  return outcome
}

/** Why a statement was stopped: it ran past its time limit, or whoever ran it asked. */
export type StopReason = 'timeout' | 'cancel'

/** The watch kept on one running statement, from `watchStatement`. */
export interface StatementWatch {
  /** Why the statement was stopped; null while nothing has stopped it. */
  readonly stopped: StopReason | null
  /**
   * Answers with why, once the statement's connection has been closed under it: its kill's grace
   * passed and the statement still hadn't answered. Never, when the statement answers first.
   */
  readonly abandoned: Promise<StopReason>
  /**
   * Stops the statement now, unless something already has, and answers with what became of the
   * kill: null when none was sent, which is so once the statement has answered. It waits for
   * the kill's answer no longer than the grace, and then answers `unanswered`.
   */
  stop(why: StopReason): Promise<KillOutcome | null>
  /**
   * Answers as `stop()` does, without stopping anything: at once, with null, if no kill was sent.
   * After `taken`, `failed` or null no kill is on its way.
   */
  settled(): Promise<KillOutcome | null>
  /**
   * The statement has answered: no listener is left, no kill will be sent, and no timer is left
   * but the one that ends the wait for a kill still unanswered.
   */
  end(): void
}

/**
 * Watches the statement about to run on `connection`, the pool's or a caller's own: past
 * `timeoutMs`, on `signal`'s abort or at a `stop()`, it sends one KILL QUERY with `kill`.
 * Whoever runs the statement calls `end()` when it answers. A `signal` that has already aborted
 * is refused as canceled, with nothing left behind: the statement must not be sent.
 *
 * KILL QUERY needs a connection of its own, which a server at its limit refuses, and some
 * proxies never pass it on: the statement would run on, and its caller wait with it. So
 * `graceMs` after the kill was sent, the statement's connection is closed under it, which ends
 * the wait whatever the server does; and the wait for the kill's own answer ends then too,
 * whatever `kill` does.
 *
 * With `graceFrom: 'answer'` the grace is counted from the kill's answer instead, whatever that
 * answer is: a statement that was told to stop then has all of it to stop in. Nothing here ends
 * the wait for the kill itself in that case, so `kill` must end its own, as `killQuery` does.
 *
 * A kill names the connection, not a statement. One still on its way when the statement answers
 * lands on whatever runs there next: await `settled()` before the connection is used again, and
 * close it instead if the kill was left `unanswered`.
 */
export function watchStatement(
  connection: Pick<Connection, 'threadId' | 'destroy'>,
  {
    timeoutMs,
    graceMs,
    graceFrom = 'kill',
    signal,
    kill,
  }: {
    timeoutMs: number
    graceMs: number
    graceFrom?: 'kill' | 'answer'
    signal?: AbortSignal
    kill(threadId: number): Promise<KillOutcome>
  },
): StatementWatch {
  // A listener added now would never be called.
  if (signal?.aborted) throw interrupted('cancel', timeoutMs)
  let stopped: StopReason | null = null
  let ended = false
  let answered = false
  let killed: Promise<KillOutcome | null> = Promise.resolve(null)
  let giveUp: NodeJS.Timeout | undefined
  let abandon!: (why: StopReason) => void
  const abandoned = new Promise<StopReason>((resolve) => (abandon = resolve))
  const stop = (why: StopReason): Promise<KillOutcome | null> => {
    if (stopped || ended) return killed
    stopped = why
    killed = new Promise((resolve) => {
      const allow = () => {
        giveUp = setTimeout(() => {
          resolve('unanswered')
          if (ended) return
          connection.destroy()
          abandon(why)
        }, graceMs)
      }
      void heard(kill, connection.threadId).then((outcome) => {
        answered = true
        if (ended) clearTimeout(giveUp)
        resolve(outcome)
        // A statement that has answered by now needs no more time.
        if (graceFrom === 'answer' && !ended) allow()
      })
      if (graceFrom === 'kill') allow()
    })
    return killed
  }
  const timer = setTimeout(() => void stop('timeout'), timeoutMs)
  const abort = () => void stop('cancel')
  signal?.addEventListener('abort', abort, { once: true })
  return {
    get stopped() {
      return stopped
    },
    abandoned,
    stop,
    settled: () => killed,
    end() {
      ended = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      // While its kill is unanswered, the grace still ends the wait for that answer.
      if (answered) clearTimeout(giveUp)
    },
  }
}

/**
 * A caller's kill, sent and heard so that nothing it does gets out: it is called from a timer
 * and from a signal, where an error let out would take the process down. One that throws or
 * rejects is reported, and may have sent its kill all the same.
 */
function heard(
  kill: (threadId: number) => Promise<KillOutcome>,
  threadId: number,
): Promise<KillOutcome> {
  return new Promise<KillOutcome>((resolve) => resolve(kill(threadId))).catch((error: unknown) => {
    console.error(KILL_FAILED, error)
    return 'unanswered'
  })
}

/** What whoever ran a stopped statement is told, by why it was stopped. */
export function interrupted(why: StopReason, timeoutMs: number): DbAdminError {
  return why === 'cancel'
    ? new DbAdminError('The query was canceled.', 409, 'canceled')
    : new QueryError(`The statement ran past its ${timeoutMs} ms limit and was stopped.`, '70100')
}

/** The server's own no to a statement: an answer, which leaves the connection as it was. */
export function isRefusal(
  error: unknown,
): error is { sqlMessage: string; sqlState?: string; errno?: number } {
  const e = error as { sqlMessage?: string; fatal?: boolean } | null
  return Boolean(e?.sqlMessage) && !e?.fatal
}
