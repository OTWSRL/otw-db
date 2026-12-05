import type { ImportError } from '../types.ts'

/*
 * What the import endpoints and the browser say to each other, in one place so neither can drift
 * from the other. Constants and types only, nothing from Node: the browser app takes it as it
 * is, with frames.ts, as `@otwdesign/db-core/import`.
 *
 * The browser reads and splits the file; the server holds one connection for the whole import and
 * keeps the position. Statements are numbered from 1, in the file's order.
 *
 *   GET  import-options?connection=           ImportOptions
 *   GET  import-status?connection=&import=    ImportStatus
 *   POST import-start    ImportStartRequest, as JSON    ImportStarted
 *   POST import-end      ImportEndRequest, as JSON      ImportEnded
 *   POST import-run?…    ImportRunQuery in the URL, and a batch of frames as the body (see
 *                        frames.ts); answers lines of JSON, an ImportLine each
 *
 * A refusal is the API's usual `{ error: { code, message } }`. import-run refuses before its
 * first line, and nothing of a refused batch runs. Before it reads the body, from what the
 * server holds in memory:
 *
 *   404  an import it doesn't know (another viewer's is unknown too)
 *   400  a URL that isn't a batch's (see `batchNumbers` in frames.ts)
 *   409  the import has ended, or the server is ending it; or another batch of the import is
 *        running; or `start` isn't the statement after the last done; or `nbe` and `aq` aren't
 *        the session's sql_mode as it is now; or `skip` isn't a statement the server refused
 *
 * Then, of the body:
 *
 *   408  it didn't arrive whole within IMPORT_BODY_MS
 *   413  it is past IMPORT_BATCH_BYTES
 *   400  it isn't the batch the URL says (see `decodeFrames`)
 *
 * The browser never sends a batch again on its own. After a refusal, or a stream that stopped
 * without a last line, it asks import-status and goes on from what the server says there: its
 * position, and how the session reads strings.
 *
 * Where a statement ends depends on two things in the session's sql_mode (NO_BACKSLASH_ESCAPES
 * and ANSI_QUOTES), and a file can change them. Text split under one and run under the other is
 * other statements: the end of a string becomes SQL. So a batch says what it was split under
 * (`nbe`, `aq`), and the server compares that with the session before every statement, the
 * batch's first included. Before the first, a difference is the 409 above. After a statement
 * that changed it, the batch ends there with a `mode` line.
 *
 * What the browser's check showed the person depends on more of the session: those two, how its
 * character set reads the file's text (see `readsAs`), which decides what the import sends, and
 * the database selected, where statements that name none go. That is the session's reading. A
 * batch ends after a statement that changed any of it, with a `mode` line that says it whole;
 * import-start and import-status say it too. A `failed` line doesn't: a statement refused can
 * have changed it first, so the browser asks import-status before it goes on. The browser sends
 * a batch only while the reading the server says is the one the check took for each of its
 * statements: where they differ, it has the person read the rest of the file checked again
 * before anything more is sent.
 */

/** A batch's body at most, in bytes: 4 MiB, lengths included. */
export const IMPORT_BATCH_BYTES = 4_194_304

/** A batch's statements at most. */
export const IMPORT_BATCH_STATEMENTS = 1_000

/** What a frame's length takes, before its statement: four bytes, the big end first. */
export const IMPORT_LENGTH_BYTES = 4

/** One statement at most, in bytes of UTF-8: a batch to itself. A longer one can't be sent. */
export const IMPORT_STATEMENT_BYTES = IMPORT_BATCH_BYTES - IMPORT_LENGTH_BYTES

/**
 * How often import-run writes a line while one statement runs, in milliseconds. A proxy or a
 * browser that sees nothing for longer has lost the stream, not a slow statement.
 */
export const IMPORT_HEARTBEAT_MS = 10_000

/**
 * How long a batch's body has to arrive whole, in milliseconds: 2 minutes. The import is marked
 * busy while it is read, and its connection may hold locks, so a body that stops is let go. A
 * line too slow for 4 MiB in that time is too slow for the file.
 */
export const IMPORT_BODY_MS = 120_000

/** What an import may take, for the dialog to say and the browser to keep to. */
export interface ImportLimits {
  /** A batch's body at most, in bytes. */
  batchBytes: number
  /** A batch's statements at most. */
  batchStatements: number
  /** One statement at most, in bytes of UTF-8. */
  statementBytes: number
  /** How often import-run writes a line while a statement runs, in milliseconds. */
  heartbeatMs: number
  /** How long a batch's body has to arrive whole, in milliseconds. */
  bodyMs: number
  /** How long one statement may run before it is stopped, in milliseconds. */
  statementTimeoutMs: number
  /**
   * How long an import stays open with no run, status or end request for it, in milliseconds.
   * The browser asks its status more often than that for as long as its dialog is open.
   */
  idleMs: number
  /** How long the choice after a failed statement may take, in milliseconds. */
  pauseMs: number
}

/** What the Import SQL dialog shows before a file is chosen. */
export interface ImportOptions {
  /** `MySQL` or `MariaDB`. */
  product: string
  /** Such as `8.4.3`. */
  version: string
  /** The database the connection opens, offered first; null when its URL names none. */
  database: string | null
  /** The databases the login sees, empty ones too, the server's own left out. */
  databases: ImportDatabase[]
  limits: ImportLimits
  /**
   * This viewer's open or last import on the connection, null before the first. Never its id:
   * only the dialog that started an import can go on with it. Any window of the viewer's can
   * end it while it is open, with import-end and `current`.
   */
  current: ImportStatus | null
}

/** A database an import can go into. */
export interface ImportDatabase {
  name: string
  /**
   * What the login may do in it, in MySQL's own words and capitals (`CREATE`, `ALTER`, `DROP`,
   * `INSERT`, `LOCK TABLES`, `TRIGGER`…), from its grants on everything and on this database;
   * `ALL PRIVILEGES` stands for them all. Grants on single tables aren't counted. Null when the
   * grants couldn't be read: the check then says nothing about them.
   */
  privileges: string[] | null
}

/** What import-start is sent. */
export interface ImportStartRequest {
  connection: string
  /** The database to import into. */
  database: string
  /** The same name as the person typed it: checked against what the server says is selected. */
  confirm: string
  /** The file as the browser's check found it, for the audit log. */
  file: {
    name: string
    /** In bytes, as chosen: a `.sql.gz`'s compressed size. */
    size: number
    /** How many statements the check counted. */
    statements: number
  }
  /**
   * The `thread` of this browser's last import on the connection, sent when the server answered
   * that it doesn't know that import: it restarted while the import was open, and the statement
   * that ran then may still be running on the database server. For as long as it is, the new
   * import is refused (409 `import-thread`) with nothing opened, and the browser asks again.
   */
  previousThread?: number
}

/** An import, open: its connection waits for the first batch. */
export interface ImportStarted {
  /** Names the import in every later request. Random, and good for this viewer only. */
  import: string
  /** The connection's id on the server, as PROCESSLIST shows it. */
  thread: number
  /** The session's sql_mode, whole. */
  sqlMode: string
  /** sql_mode has NO_BACKSLASH_ESCAPES: split the file with a backslash as a plain character. */
  noBackslashEscapes: boolean
  /** sql_mode has ANSI_QUOTES: split the file with double quotes around names. */
  ansiQuotes: boolean
  /** The character set the session reads statements in, by its name in small letters. */
  characterSet: string
  /** The database selected: the one asked for. */
  database: string | null
  limits: ImportLimits
}

/** What import-run takes in its URL, beside the batch in its body. */
export interface ImportRunQuery {
  connection: string
  import: string
  /**
   * The number of the batch's first statement: always the one after the last done, whether it
   * is sent or left out by `skip`.
   */
  start: number
  /** How many frames the body holds: 1 to 1,000, or with `skip`, 0 to 1,000 (0 has no body). */
  count: number
  /** 1 when the batch was split with NO_BACKSLASH_ESCAPES on, 0 with it off. */
  nbe: 0 | 1
  /** 1 when the batch was split with ANSI_QUOTES on, 0 with it off. */
  aq: 0 | 1
  /**
   * The number of a refused statement to leave out, as `mysql --force` would. The batch is then
   * statements `start` to `start` + `count` less this one: its frames are the others in the
   * file's order, and it counts as done once those before it are. So it is `start` at the least
   * and `start` + `count` at the most (see `batchNumbers` in frames.ts).
   *
   * After a failure that is `uncommitted` or `committed` it is `start` itself. After one that is
   * `rolled-back`, `start` is the transaction's first statement, sent again with those after it,
   * and `skip` lies further on: in a later batch when they don't all fit in this one. When no
   * statement is left to send with it, `count` is 0.
   *
   * Taken only for a statement the server refused and that hasn't been done or left out since:
   * the server remembers each until then, also while those before it run again.
   */
  skip?: number
}

/** Which statements of the file a batch is, as its URL says. */
export type ImportBatch = Pick<ImportRunQuery, 'start' | 'count' | 'skip'>

/** One line of import-run's answer. The last is `done`, `failed`, `lost` or `stopped`. */
export type ImportLine =
  | ImportAcceptedLine
  | ImportStatementLine
  | ImportBeatLine
  | ImportModeLine
  | ImportDoneLine
  | ImportFailedLine
  | ImportLostLine
  | ImportStoppedLine

/** The first line: the batch was read whole and checked, and its first statement is next. */
export interface ImportAcceptedLine {
  type: 'accepted'
  start: number
  count: number
}

/** Statement `n` ran. The server counted it before it wrote this. */
export interface ImportStatementLine {
  type: 'statement'
  /** Its number in the file: with `skip`, the numbers step over the statement left out. */
  n: number
  /** Rows it changed. */
  affected: number
  warnings: number
  /** Rows it returned, counted and not kept. */
  rows: number
  /** How long it took, in milliseconds. */
  ms: number
}

/** Statement `n` has been running for `ms` milliseconds: written every 10 seconds while it does. */
export interface ImportBeatLine {
  type: 'beat'
  n: number
  ms: number
}

/**
 * Statement `after` changed the session's reading: how it reads strings, how its character set
 * reads the file's text (another set that reads it the same doesn't count), or the database
 * selected. So the batch ended there: the rest of it, split and checked under the old reading,
 * did not run. `done` follows. The browser splits the file again from `after` + 1 under these.
 * Written when `after` is the batch's last statement too: the next batch is sent under these
 * all the same.
 */
export interface ImportModeLine {
  type: 'mode'
  after: number
  noBackslashEscapes: boolean
  ansiQuotes: boolean
  /** The character set the session reads statements in now, by its name in small letters. */
  characterSet: string
  /** The database selected now; null with none. */
  database: string | null
}

/** The batch ended with every statement it ran done; the next batch starts at `done` + 1. */
export interface ImportDoneLine {
  type: 'done'
  /**
   * The number of the last statement done or left out: the batch's last, or after a `mode`
   * line, that line's `after`.
   */
  done: number
  /** The file has a transaction open. */
  inTransaction: boolean
  /** With `inTransaction`: where it began, as ImportStatus's `since` says. */
  since?: number
}

/**
 * Statement `n` was refused, and the batch stopped there. Unless `ended`, the import waits for a
 * choice, for as long as `pauseMs`: run again from `done` + 1, do the same and leave `n` out
 * (`skip`), or end the import.
 */
export interface ImportFailedLine {
  type: 'failed'
  n: number
  error: ImportError
  state: ImportFailureState
  /**
   * The number of the last statement that still counts as done: `n` − 1, or with `rolled-back`
   * and `unknown`, `since` − 1.
   */
  done: number
  /**
   * With `uncommitted`, `rolled-back` and `unknown`: where the file's transaction began.
   * - `uncommitted`: where the one open now began, as ImportStatus's `since` says: `n` itself
   *   when none was open before it. When one was, `since` stays where it was, whatever kind of
   *   statement `n` is (see ImportFailureState).
   * - `rolled-back`: the first statement of the one the server undid, which held every
   *   statement from there to `n`.
   * - `unknown`: the first of the statements of which it is not known whether they were kept.
   */
  since?: number
  /**
   * The import is over, closed by the server: there is no choice to make. With `rolled-back`,
   * when what was undone can't be run again as it first ran, and always with `unknown` (see
   * ImportFailureState).
   */
  ended?: true
}

/**
 * What became of the statements before a failed one, as the server said when asked after it.
 * A commit is never called a rollback, nor a rollback kept: where it can't be told, it is
 * `unknown`.
 * - `uncommitted`: a transaction is open. Either none was open before the failed statement, or
 *   that statement can't have rolled it back: it is a plain one (see below), a SET, or of a
 *   kind that commits first (but for an error a failed commit is known to give: see `unknown`);
 *   or it was never sent (`unsent`). What ran in it from `since` isn't committed yet, or that
 *   statement committed it.
 *   One of a kind that commits first was only seen to fail and leave a transaction open when
 *   the server refused it before its commit (a syntax error, a collation it doesn't know), on
 *   MySQL and on MariaDB: it committed nothing, and the transaction is the one from `since`.
 *   Nothing in the answer says so, though. So from then on nothing from `since` is called
 *   undone: the import's end leaves out ImportEnded's `since`, and a later failure that would
 *   be `rolled-back` is `unknown`.
 * - `rolled-back`: the transaction is gone after a plain statement failed (see below), and no
 *   statement from its first on may have committed on its way (see below). A plain statement
 *   can't commit, so the server rolled back the one transaction that held every statement from
 *   `since` to `n`: on a deadlock, on a lock wait that ran out where it is set to, when its lock
 *   table is full. The error's number doesn't decide it. What every statement from `since` on
 *   did to rows is undone, but for rows in tables without transactions, and what it changed in
 *   the session is not (both below). They must be sent again to be run.
 * - `committed`: no transaction is open, and what ran before is kept. Either none was open
 *   before the failed statement, and each one was committed as it ran; or the failed statement
 *   is of a kind that commits what is open before it does anything else, as CREATE, ALTER, DROP,
 *   RENAME, TRUNCATE, GRANT, REVOKE and LOCK TABLES do, and its error is one known to come from
 *   its own work after that commit: a table that exists or doesn't, a definition the server
 *   refuses, a privilege the login lacks, data an ALTER can't convert, and the like, each seen
 *   so on MySQL 8.4 or MariaDB 11.4. After any other error, see `unknown`.
 * - `unknown`: the failed statement is one that may have ended the file's transaction either
 *   way: a CALL, an EXECUTE, a SET STATEMENT … FOR or a compound statement can commit inside, or
 *   roll back in a handler and pass the error on. Either the transaction is gone after it, or
 *   one is open that may be another: a procedure can roll back and begin anew, and the server
 *   only says that one is open, not which. Whether the statements from `since` to `n` − 1 were
 *   kept is not known, so they are neither counted as done nor offered again: the import is
 *   always `ended`, which rolls back what is open, and `done` is `since` − 1. Any statement that
 *   isn't known to be unable to roll back is taken for one that may have: one behind a comment
 *   too, and a COMMIT or a ROLLBACK that failed. No error's number makes such a failure
 *   `rolled-back`: a procedure can commit and then fail with a deadlock's.
 *
 *   It is also the answer when the transaction is gone after a plain statement, and a statement
 *   from its first on may have committed on its way and begun another: a second START
 *   TRANSACTION, COMMIT AND CHAIN, ROLLBACK AND CHAIN, a CALL, an EXECUTE, whether it opened the
 *   transaction or ran inside it; or one of a kind that commits first that failed inside it, and
 *   left it open (see `uncommitted`). The server only undid the one open last, and doesn't say
 *   where that began: some of the statements from `since` may be committed, and what is
 *   committed must not run twice. Only a plain statement, a SET, and as the transaction's first
 *   BEGIN, START TRANSACTION or a statement of a kind that commits first (which commits what was
 *   before it) are known to have committed nothing in it. A SET can commit, but then no
 *   transaction is open after it.
 *
 *   And when a statement of a kind that commits first fails, the transaction is gone after it,
 *   and its error is not one known to come only after that commit (see `committed`). That
 *   commit may be what failed, and the server undid the transaction; or the commit held, and
 *   the statement's own work failed after it. The server doesn't say which, and what a failed
 *   commit is answered with has no end: the engine's 1180, a replication hook's 3100, the waits
 *   for another session's FLUSH TABLES WITH READ LOCK (1205, and 1317 or MariaDB's 1969 when
 *   that wait is cut short), a server gone read-only (1290), 1105 from MySQL's commit and from
 *   MariaDB's Galera past its write-set limit, Galera's 1235 and 1047, the binary log's 1026
 *   and 1024, a class-40 SQLSTATE (a server in a cluster refuses a commit that another
 *   server's conflicts with), and whatever a plugin or a cluster adds. With a transaction open
 *   after such a statement, the answer is `unknown` too when its error is one of these known
 *   ones: class 40, 1180, 3100, 1205, 1317, 1969 and 1290.
 *
 * A statement the import refused itself and never sent (its error says `unsent`) changed
 * nothing: its failure is `uncommitted` with the same `since` while a transaction is open, and
 * `committed` while none is, whatever kind of statement it is. Never `rolled-back` or `unknown`,
 * and the import waits for a choice.
 *
 * A rollback undoes rows and nothing of the session. When a statement it undid had changed how
 * the session reads strings, or which database is selected, the statements from `since` would
 * run a second time under what a later one set: split differently than they first ran, or into
 * another database. The server then ends the import with the failure (`ended`) instead of
 * waiting for a choice.
 *
 * It does the same when what the transaction held can't be sent again to do what it first did.
 * Only a transaction that BEGIN, START TRANSACTION or a plain statement opened, and that held
 * plain statements alone (INSERT, REPLACE, UPDATE, DELETE, SELECT, DO, USE, SAVEPOINT,
 * RELEASE), is offered again. A SET is not plain: what it changed in the session (the character
 * set, the time zone, a variable) stays changed after the rollback. Nor is a statement of a
 * kind that commits first that opened it, nor a transaction that was open before the import's
 * first statement, which nothing of the file opened.
 *
 * What a rerun still can't put back, for the dialog to say: rows the undone statements put
 * into tables that have no transactions (MyISAM, Aria), which the server kept, and a user
 * variable a statement other than SET assigned (`@n := @n + 1`, SELECT … INTO @n).
 */
export type ImportFailureState = 'uncommitted' | 'rolled-back' | 'committed' | 'unknown'

/** The connection went while the batch ran: the import is over, and what was open is undone. */
export interface ImportLostLine {
  type: 'lost'
  done: number
  /** The number of the statement that was running: whether it finished is not known. */
  doubt?: number
}

/** The import was ended while the batch ran: its statement was stopped, and no other started. */
export interface ImportStoppedLine {
  type: 'stopped'
  done: number
}

/**
 * Where an import is, from the server's memory alone: asking runs nothing on the database.
 * - `idle`: open, waiting for the next batch.
 * - `running`: a batch is running, whether or not anyone still reads its answer. With `ending`,
 *   the server is closing the import, with or without a batch: ask again for how it ended.
 * - `failed`: a statement was refused, and the import waits for a choice for `pauseLeftMs`.
 *   Never said of an import the server has begun to end: a choice would be refused.
 * - `ended`: closed, by import-end, by a limit, or on a failure it could not go on after; a
 *   transaction left open was rolled back.
 * - `lost`: the connection went.
 */
export interface ImportStatus {
  state: 'idle' | 'running' | 'failed' | 'ended' | 'lost'
  /**
   * The number of the last statement done or left out, 0 before the first: the next batch
   * starts after it.
   */
  done: number
  /** With `running`: the statement the server is waiting on, and for how long, in milliseconds. */
  running?: { n: number; ms: number }
  /**
   * The statement that was refused, as its `failed` line said: with `failed`; with `running`
   * while the batch it stopped still writes its last line, and while the import closes
   * (`ending`); and with `ended` or `lost` when the import closed before a choice was made for
   * it. Once the import has closed, the error is its numbers alone, with `ERROR 1062 (23000)`
   * as its message: the server's words quote the file, and nothing of the file is kept. Its
   * `unsent` stays.
   *
   * With `failed`, `ended` and `lost` it leaves the import where its `failed` line did, and the
   * browser holds a status to that (with `running` the batch that met it may still be ending,
   * and nothing is taken from it):
   * - `since`, when there is one, is `n` at the most;
   * - with `rolled-back` and `unknown`, `since` is there and `done` is `since` − 1;
   * - otherwise `done` is `n` − 1;
   * - `unknown` is never said with `failed`: the server has ended the import on it;
   * - a statement that was never sent (`error.unsent`) is never `unknown` or `rolled-back`.
   */
  failure?: { n: number; error: ImportError; state: ImportFailureState }
  /** The file has a transaction open. */
  inTransaction: boolean
  /**
   * Where the file's transaction began: with `inTransaction`; with a failure that is
   * `rolled-back` or `unknown`, also once the import has `ended` on it; and with `rolledBack`
   * when that is known.
   *
   * With `inTransaction` it is the statement that opened the one open now, or, when a statement
   * since may have committed on its way and begun another (a second START TRANSACTION, a CALL,
   * a CREATE that failed), the earliest that one can have begun at: some statements from there
   * may be committed. After a `rolled-back` failure it is the first of those the server undid.
   * After an `unknown` one it is where the statements begin of which it is not known whether
   * they were kept. With `rolledBack` and no such failure, it is where the transaction the end
   * rolled back began, and it is left out where that isn't known (see ImportEnded).
   */
  since?: number
  /**
   * sql_mode has NO_BACKSLASH_ESCAPES, as the server last heard from the session: what the next
   * batch is split under, and says in `nbe`. The browser takes it from here after a refusal or
   * a cut stream, where a `mode` line may never have arrived.
   */
  noBackslashEscapes: boolean
  /** The same for ANSI_QUOTES, and `aq`. */
  ansiQuotes: boolean
  /** The character set the session reads statements in, as the server last heard: see ImportModeLine. */
  characterSet: string
  /** The database selected, as the server last heard; null with none. */
  database: string | null
  /**
   * With `failed`: how long the choice still has, in milliseconds, as the server answers. The
   * browser counts down from when the answer arrives: its clock is not the server's.
   */
  pauseLeftMs?: number
  /**
   * With `running`: the server is ending the import, by import-end, by one of its limits, or on
   * a failure it could not go on after. What runs is being stopped and what is open rolled
   * back. No batch is taken from here on (409 `import-ended`) and no choice is waited for, so
   * neither `idle` nor `failed` is said any more. The next answer that isn't this one is
   * `ended` or `lost`, with how far the import got.
   */
  ending?: true
  /** With `ended`: a transaction was open at the end, and was rolled back (see `since`). */
  rolledBack?: boolean
  /** With `lost` and `ended`: the statement that was running, which may not have finished. */
  doubt?: number
}

/**
 * What import-end is sent: the import's id, from the dialog that started it; or `current`, from
 * any other window of the same viewer, for their open import on the connection. An import whose
 * dialog is gone (a tab that crashed, a page that was reloaded) is ended that way, and not left
 * to hold its connection's locks until `idleMs` is over.
 *
 * Both end it the same, and are answered the same. With `current` and no import open, the
 * answer is the 404 of an import nobody knows, also when one of the viewer's ended a moment
 * ago: how that one ended is import-options' `current` to say.
 */
export type ImportEndRequest =
  | { connection: string; import: string; current?: never }
  | {
      connection: string
      /** `true`; 1 is taken for it too. */
      current: true | 1
      import?: never
    }

/** How an import ended: what ran is kept up to `done`, less a transaction left open. */
export interface ImportEnded {
  /** The number of the last statement done. */
  done: number
  /** A transaction the file left open was rolled back, as the `mysql` client does at its end. */
  rolledBack: boolean
  /**
   * With `rolledBack`: the number of that transaction's first statement, which with all after
   * it up to `done` was undone. Left out when that isn't known: a statement in it may have
   * committed and begun the one rolled back (a second START TRANSACTION, a CALL, a CREATE that
   * failed), and then statements from where it seemed to begin may be kept.
   */
  since?: number
  /** The statement that was running and would not stop: whether it finished is not known. */
  doubt?: number
}
