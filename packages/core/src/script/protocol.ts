import type { QueryResult } from '../types.ts'

/*
 * What the SQL editor's Go and the server say to each other: types and constants, nothing from
 * Node, so the browser app's build reads them as they are.
 *
 *   POST script?connection=…&database=…   ScriptRequest, as JSON; answers lines of JSON, a
 *                                          ScriptLine each
 *
 * The browser splits the editor's text into statements and sends them all. The server runs them
 * in order on one connection of its own, its session theirs alone from the first to the last, and
 * stops at the first that fails. A transaction still open after the last is committed; after a
 * failure, a Cancel, the run's time limit or the browser leaving, it is rolled back. Then the
 * connection is closed: nothing the statements set or left open reaches another request.
 *
 * The connection and the database come in the address, as an import's batch's do: a run takes
 * a place before its body is read. A viewer has 2 runs at once on a connection, and a connection
 * 6, of all its viewers, in the whole process: each holds a connection to the server of its own.
 *
 * A refusal before the first line is the API's usual `{ error: { code, message } }`, and nothing
 * of a refused run is sent to the database:
 *
 *   400  not a list of 1 to SCRIPT_MAX_STATEMENTS statements of SCRIPT_MAX_BYTES at most; or a
 *        connection whose driver runs statements one at a time (SQLite, PGlite)
 *   403  the viewer may only read: read access runs each statement on a session of its own,
 *        through `query`, with the Go's id as its `run`
 *   409  a run or a query with the same id is running; or the viewer's or the connection's runs
 *        at once are as many as it takes (`script-limit`), refused before the body is read
 *
 * Cancel is `cancel` with the run's id as `queryId`, as for one statement.
 */

/** A Go's statements at most. More is an import's: Import SQL runs files of any length. */
export const SCRIPT_MAX_STATEMENTS = 1_000

/** A Go's statements at most, in bytes of UTF-8, all of them together: 4 MiB. */
export const SCRIPT_MAX_BYTES = 4_194_304

/** How often a run writes a line while a statement runs, in milliseconds. */
export const SCRIPT_HEARTBEAT_MS = 10_000

/**
 * What `script` takes as its body. `connection`, and `database` (one of the server's other
 * databases, as every endpoint takes it), come in the address.
 */
export interface ScriptRequest {
  /** In the order they run, each one statement as the editor split it. */
  statements: string[]
  /** The run's id, for Cancel: as a query's, up to 64 letters, digits, `-` and `_`. */
  scriptId: string
}

/** One statement's result in a run. */
export interface ScriptResult extends QueryResult {
  /**
   * Rows the statement returned, as far as they were read: up to the row limit, with `truncated`
   * where there were more. The same as `rows.length` unless `kept` is false.
   */
  rowCount: number
  /**
   * False when the run had already kept as many rows as a run keeps (ten times the row limit)
   * and these would take it past that: they were counted, and `rows` is empty.
   */
  kept: boolean
}

/** Why a statement failed, as the API says it of a refused request. */
export interface ScriptError {
  code: string
  message: string
  sqlState?: string
  /** Where in the statement, counting characters from 1. */
  position?: number
  detail?: string
  hint?: string
  /** The server's own number for the error, such as MySQL's 1064. */
  errno?: number
}

/** A statement's outcome, numbered from 1 in the order sent. */
export type ScriptStatementLine =
  | { type: 'statement'; index: number; result: ScriptResult; error?: undefined }
  | { type: 'statement'; index: number; error: ScriptError; durationMs: number; result?: undefined }

/** Said every SCRIPT_HEARTBEAT_MS while statement `index` runs, for `ms` so far. */
export interface ScriptBeatLine {
  type: 'beat'
  index: number
  ms: number
}

/**
 * Why a run ended: every statement ran; one failed; Cancel stopped it; the run reached its time
 * limit; the browser left (nobody reads this line then, but the audit log says it); the host
 * closed the tool.
 */
export type ScriptStop = 'done' | 'failed' | 'canceled' | 'time' | 'left' | 'closed'

/**
 * What became of a transaction the statements left open:
 * - `none`: none was open at the end. A statement that commits first (MySQL's CREATE, ALTER,
 *   DROP…) and failed after its commit held kept what was open before it.
 * - `committed`: every statement ran and one was open: the server took the COMMIT.
 * - `rolled-back`: it is undone, and `by` says who undid it. The run, with the ROLLBACK it sent
 *   after a stop. Or the server, on its own: at a statement that failed (a deadlock, on MySQL and
 *   MariaDB), or at the run's COMMIT, which it refused (PostgreSQL's deferred constraints, a
 *   cluster's conflict); `error` says why then.
 * - `unknown`: whether it was kept is not known. The connection went with it open (the
 *   connection is closed then, and a server rolls back what a connection that goes leaves open,
 *   but for an XA transaction already prepared); or a statement that may commit or roll back
 *   ended it as it failed (a CALL, an EXECUTE); or the server refused the ROLLBACK.
 */
export type ScriptTransaction = 'none' | 'committed' | 'rolled-back' | 'unknown'

/** The run's last line. */
export interface ScriptEndLine {
  type: 'end'
  /** Statements sent: those that ran, and the one that failed. */
  ran: number
  /**
   * The number of the statement it stopped at: the one that failed or was stopped, or the next,
   * never sent, when it stopped between two. Absent when every statement ran.
   */
  stoppedAt?: number
  why: ScriptStop
  transaction: ScriptTransaction
  /** With `rolled-back`: the run's ROLLBACK undid it, or the server did on its own. */
  by?: 'run' | 'server'
  /**
   * With `rolled-back`, where it is known: the statement that began the transaction undone. It
   * and those after it that ran are not kept.
   */
  since?: number
  /**
   * Why the COMMIT or ROLLBACK at the end was refused, or why the connection went: with
   * `unknown`, and with `rolled-back` by the server at the run's COMMIT.
   */
  error?: string
  durationMs: number
}

export type ScriptLine = ScriptStatementLine | ScriptBeatLine | ScriptEndLine
