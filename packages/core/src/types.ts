import type { CreateMake, CreateState } from './create/protocol.ts'
import type { DropKind, DropState } from './drop/protocol.ts'

/** The databases a connection can be, chosen by its URL's scheme. */
export type DriverKind = 'postgres' | 'mysql' | 'sqlite'

/**
 * What a connection may do. `read` runs every query in a read-only transaction; `write` runs
 * anything the database role may. The role is the real boundary: give read connections a role
 * that may only SELECT.
 */
export type Access = 'read' | 'write'

/** A database the tool may open. Its URL stays on the server; the browser knows its name only. */
export interface ConnectionConfig {
  /** Lowercase letters, digits and hyphens: how the API and the browser name it. */
  name: string
  url: string
  access: Access
  /** Shown instead of the name. */
  label?: string
  /** Which environment it is, shown as the connection's color; `production` asks before writes. */
  tag?: ConnectionTag
  /** Shown wherever people run SQL on it, such as what a heavy statement does to the host. */
  warning?: string
  /**
   * Which of its server's databases it opens, where a connection opens one database at a time
   * (PostgreSQL): `all`, the default, every one its login may connect to, the URL's first; `one`,
   * the URL's only, for a login with more privileges than the tool should show.
   */
  databases?: 'all' | 'one'
}

/** A connection's environment, as a color: production red, staging orange, and so on. */
export type ConnectionTag = 'local' | 'development' | 'testing' | 'staging' | 'production'

/** What a driver can do, so the UI offers only that. */
export interface Capabilities {
  /** Tables live in schemas (PostgreSQL), not straight in the database (SQLite). */
  schemas: boolean
  /** Schema changes roll back with their transaction. */
  transactionalDdl: boolean
  /**
   * A running statement can be stopped: by Cancel, and at the time limit. Not in PGlite, which
   * runs on the host's own thread.
   */
  cancel: boolean
  /**
   * The server's other databases open from the connection, by name. The API sets it: a driver
   * offers them with `databases()` and `withDatabase()`, and a connection may be pinned to its own.
   */
  databases?: boolean
  /**
   * Whole-database backups and restores: PostgreSQL and PGlite. The API sets it: a driver offers
   * them with `session()`.
   */
  backup?: boolean
  /**
   * SQL files imported a statement at a time, as the `mysql` client runs them: MySQL and MariaDB.
   * The API sets it: a driver offers them with `importer()`.
   */
  import?: boolean
  /**
   * Databases made from a form, the server writing every statement: MySQL and MariaDB. The API
   * sets it, with no query: a driver offers it with `importer()`, which runs the statements. What
   * the login may make, the New dialog asks the server when it opens.
   */
  create?: boolean
  /**
   * Tables, views and databases dropped, and tables emptied, from the sidebar's menus, the server
   * writing the statement: MySQL and MariaDB. The API sets it, with no query: a driver offers it
   * with `importer()`, which runs the statement. What the login's grants allow, the menus ask the
   * server.
   */
  drop?: boolean
  /**
   * The SQL editor's Go runs all its statements on one session of their own, for a write viewer:
   * MySQL, MariaDB and PostgreSQL. The API sets it: a driver offers it with `script()`. Elsewhere,
   * and for a read viewer, each statement runs on a session of its own.
   */
  script?: boolean
}

/** What a schema-tree entry is: SQLite and MySQL have tables and views, PostgreSQL the rest too. */
export type TableKind =
  'table' | 'view' | 'materialized-view' | 'foreign-table' | 'partitioned-table'

/** A table or view in the schema tree. */
export interface TableSummary {
  schema: string
  name: string
  kind: TableKind
  /** The planner's estimate, null when the database has none yet (never analyzed). */
  estimatedRows: number | null
  /** On disk, with indexes and TOAST; null for views. */
  bytes: number | null
}

/** One column of a table, as Structure shows it. */
export interface Column {
  name: string
  /** As the database spells it, such as `numeric(10,2)` or `timestamp with time zone`. */
  type: string
  nullable: boolean
  /** The default's SQL, such as `now()`. */
  default: string | null
  /**
   * `always` or `by default` for identity columns; `stored` or `virtual` (PostgreSQL 18) for
   * generated ones, whose expression is then the default.
   */
  generated: 'always' | 'by default' | 'stored' | 'virtual' | null
  comment: string | null
}

/** An index, a foreign key or a check, with the SQL that defines it. */
export interface Definition {
  name: string
  definition: string
}

/** A table whole, as Structure shows it: its columns, keys, indexes and checks. */
export interface TableDetail extends TableSummary {
  columns: Column[]
  /** The primary key's columns, in order; empty without one. */
  primaryKey: string[]
  indexes: Definition[]
  foreignKeys: Definition[]
  checks: Definition[]
  comment: string | null
}

/** One column of a result: its name, and the type the database gave it. */
export interface ResultColumn {
  name: string
  /** The column's type as the database names it, such as `bigint` or `jsonb`. */
  type: string
}

/**
 * Rows as arrays beside one column list. Values are the database's own text, so nothing is lost
 * on the way: a timestamp keeps its zone, a numeric or int8 its digits, JSON its spelling.
 */
export interface ResultSet {
  columns: ResultColumn[]
  rows: (string | null)[][]
  /** More rows were left than the limit allowed. */
  truncated: boolean
  durationMs: number
}

/** What one statement returned: its rows, and what the database says it did. */
export interface QueryResult extends ResultSet {
  /** The statement's command, the first word of its tag: `SELECT`, `UPDATE`, `CREATE`. */
  command: string
  /** Rows the statement changed or returned, as the database counts them; null if it doesn't say. */
  affectedRows: number | null
}

/** How a filter compares a column with its value, as TablePlus's filter bar offers. */
export type FilterOperator =
  | '='
  | '<>'
  | '<'
  | '>'
  | '<='
  | '>='
  | 'in'
  | 'not in'
  | 'between'
  | 'not between'
  | 'is null'
  | 'is not null'
  | 'like'
  | 'not like'
  | 'contains'
  | 'not contains'
  | 'starts with'
  | 'ends with'

/**
 * One condition of the filter bar; a page's filters must all hold. `in` and `not in` take a list,
 * `between` two values, `is null` none, the rest one. Values go to the database as parameters,
 * never into the SQL, and it reads them as the column's type.
 */
export interface Filter {
  column: string
  operator: FilterOperator
  value?: string | readonly string[]
}

/** One page of a table, filtered and in the order given. */
export interface RowsRequest {
  schema: string
  table: string
  limit: number
  offset: number
  order?: readonly { column: string; descending?: boolean }[]
  filters?: readonly Filter[]
}

/**
 * One edit staged in the grid. Values are text, as the grid shows them; the database reads each
 * as its column's type. An update or delete names its row by `key`, the primary key's values.
 */
export type Change =
  | { type: 'insert'; values: Readonly<Record<string, string | null>> }
  | {
      type: 'update'
      key: Readonly<Record<string, string>>
      values: Readonly<Record<string, string | null>>
      /**
       * What the edited cells held when the person edited them, as the grid showed them. With
       * it, nothing is saved if one holds something else by now: someone changed it meanwhile.
       * Without it, the update goes by the key alone, and the last to save wins.
       */
      original?: Readonly<Record<string, string | null>>
    }
  | { type: 'delete'; key: Readonly<Record<string, string>> }

/** The staged changes as the SQL that commits them, and whether it ran. */
export interface ApplyResult {
  /** Each change's statement, its values written in, for the review before ⌘S commits. */
  statements: string[]
  /** False for a dry run. */
  applied: boolean
}

/** An export's file: CSV, a JSON array of objects, or SQL with an INSERT a row. */
export type ExportFormat = 'csv' | 'json' | 'sql'

/** How a database's SQL quotes names and values, for statements shown to people and exports. */
export interface SqlDialect {
  identifier(name: string): string
  literal(value: string | null): string
  /**
   * Bytes as the grid shows them (MySQL's `0x1F`, SQLite's `X'1F'`), as a literal that is those
   * bytes; null when `shown` isn't in that form. Absent where the shown form is text the
   * database reads as bytes itself (PostgreSQL's `\x1f`).
   */
  bytes?(shown: string): string | null
  /** What an INSERT says before VALUES to bring its own values for a column numbered always. */
  overriding?: string
  /** An INSERT of nothing but defaults, where it isn't `DEFAULT VALUES`. */
  insertDefaults?: string
  /** What an SQL export starts with, so its literals are read as written whatever the session. */
  exportHeader?: string
  /** What it ends with, putting back what the header changed. */
  exportFooter?: string
}

/** A column of an export, with what an SQL export must know to put its values back. */
export interface ExportColumn {
  name: string
  /** Its values are bytes, in the database's own hex form. */
  bytes?: boolean
  /** The database computes it from other columns: an INSERT leaves it out. */
  generated?: boolean
  /** The database numbers it always: an INSERT says it brings its own values. */
  identity?: boolean
}

/** The server a connection reaches, for the toolbar. */
export interface ServerInfo {
  /** Such as `PostgreSQL`. */
  product: string
  /** Such as `17.11`. */
  version: string
  database: string
  user: string
}

/** The databases a connection's login may open on its server, for the database picker. */
export interface DatabaseList {
  /** The one the driver opened. */
  current: string
  /** By name, the current one among them. */
  databases: string[]
}

/** How many rows one statement may send back, how long it may run, and how long a Go may run. */
export interface Limits {
  /** Rows sent back at most; the rest are cut, and the result says so. */
  maxRows: number
  /** How long one statement may run, in milliseconds. */
  timeoutMs: number
  /**
   * How long one Go of the SQL editor may run, its statements together, in milliseconds: 5
   * minutes when left out. The statement running then is stopped, and none after it runs.
   * Optional, so that a host's own `Limits` written before Go had a time limit still fits.
   */
  scriptMs?: number
}

/** How a driver runs one statement: with the connection's access, inside the limits. */
export interface QueryOptions extends Omit<Limits, 'scriptMs'> {
  access: Access
  /** Aborting it stops the query on the server. */
  signal?: AbortSignal
}

/** One database's engine. Drivers open their connections on first use. */
export interface Driver {
  readonly kind: DriverKind
  readonly capabilities: Capabilities
  tables(): Promise<TableSummary[]>
  /** Null when there's no such table. */
  table(schema: string, name: string): Promise<TableDetail | null>
  rows(request: RowsRequest, options: Omit<QueryOptions, 'access' | 'maxRows'>): Promise<ResultSet>
  /** How many rows match the filters: an exact count, which can take a while on a big table. */
  count(
    request: Pick<RowsRequest, 'schema' | 'table' | 'filters'>,
    options: Omit<QueryOptions, 'access' | 'maxRows'>,
  ): Promise<number>
  info(): Promise<ServerInfo>
  /**
   * The changes in one transaction: all of them or none. Each update and delete must change
   * exactly one row, or nothing is saved (someone else changed it, or its key isn't unique).
   * `dryRun` only returns the statements.
   */
  apply(
    target: { schema: string; table: string },
    changes: readonly Change[],
    options: { timeoutMs: number; dryRun?: boolean },
  ): Promise<ApplyResult>
  /** Every row that matches, a batch at a time, in a read-only transaction. */
  export(
    request: Pick<RowsRequest, 'schema' | 'table' | 'filters' | 'order'>,
    options: { timeoutMs: number },
  ): AsyncGenerator<{ columns: ExportColumn[]; rows: (string | null)[][] }>
  readonly sql: SqlDialect
  /** One statement. */
  query(sql: string, options: QueryOptions): Promise<QueryResult>
  /**
   * The server's databases its login may open, where a connection opens one at a time
   * (PostgreSQL). Absent where it has one (SQLite) or shows the rest as schemas (MySQL).
   */
  databases?(): Promise<DatabaseList>
  /**
   * Every schema its login sees, empty ones too, without the server's own, in order: where the
   * server's databases are the connection's schemas (MySQL), and one with no table yet is still
   * one to show and fill. The tables alone list only schemas that have one.
   */
  schemas?(): Promise<string[]>
  /**
   * The sql_mode a session starts with, as the server lists it (MySQL): where the SQL editor's
   * statements end depends on two things in it, ANSI_QUOTES and NO_BACKSLASH_ESCAPES.
   */
  sqlMode?(): Promise<string>
  /**
   * A driver for another of the server's databases, with the same login and settings. It connects
   * on first use; whoever asked for it closes it.
   */
  withDatabase?(name: string): Driver
  /**
   * One transaction on a connection of its own, for a backup (`snapshot`: read-only, all of it as
   * of one moment) or a restore (`write`: all of it or none). PostgreSQL and PGlite.
   */
  session?(mode: 'snapshot' | 'write'): Promise<Session>
  /**
   * The URL pg_dump and pg_restore may connect with: a server's driver has one, PGlite's (a
   * database in the host's own process) doesn't.
   */
  readonly pgUrl?: string
  /**
   * A connection of its own for one Go of the SQL editor, open until its `end()`: its statements
   * run on it in order, and what one sets, selects, locks or leaves open reaches those after it.
   * It never goes back to a pool, and runs one statement a query whatever the URL asks. A write
   * viewer's: it is not read-only. MySQL, MariaDB and PostgreSQL.
   *
   * `maxRows` caps what the server sends of a SELECT, and `timeoutMs` is the server's own limit
   * on a statement where it has one, a backstop for the one `query()` keeps itself.
   */
  script?(options: { maxRows: number; timeoutMs: number }): Promise<ScriptSession>
  /**
   * A connection of its own for one import of an SQL file, open until its `end()`: what the file
   * sets, locks and leaves uncommitted stays on it from one statement to the next. MySQL and
   * MariaDB.
   *
   * `idleMs` is the longest the import may sit unused between two statements, in milliseconds
   * (5 minutes, given none): the server is asked to keep the connection that long and a minute
   * more, where its own setting would drop it sooner.
   */
  importer?(options?: { idleMs?: number }): Promise<Importer>
  close(): Promise<void>
}

/** A backup's or a restore's transaction. Values come back as the server's text. */
export interface Session {
  /** One statement, its values as $1, $2… (a Uint8Array as bytea). */
  query(sql: string, values?: unknown[]): Promise<{ rows: (string | null)[][] }>
  /** Commits (a restore) or rolls back (a backup), then lets the connection go. */
  end(commit: boolean): Promise<void>
  /**
   * It holds the host while open: PGlite runs in the host's process, one transaction at a time.
   * Finish quickly, without waiting on a slow download.
   */
  readonly exclusive: boolean
  /**
   * Whether the transaction it opened is still open: false once a statement has ended it, by a
   * COMMIT or a ROLLBACK of its own. A restore asks after each statement of its file, so one
   * that ends the transaction is the last to run. A driver that can't tell leaves it out.
   */
  inTransaction?(): boolean
}

/** One Go's connection, from `Driver.script()`. */
export interface ScriptSession {
  /**
   * The server's product, as `ServerInfo.product` names it: `PostgreSQL`, `MySQL`, `MariaDB`. What
   * a statement that fails can have done to the transaction it ran in depends on it.
   */
  readonly product: string
  /**
   * One statement, sent as written, its rows read up to `maxRows` (and one more, to say they were
   * cut). Past `timeoutMs`, or when `signal` aborts, it is stopped on the server: it rejects as
   * stopped then, even when the server says it finished (a SLEEP that was killed answers 1).
   * Nothing is sent once `signal` has aborted. A statement the server refused rejects with a
   * QueryError, and leaves the session as it was; the connection failing, with a ConnectionError,
   * after which the session can do nothing more.
   */
  query(
    sql: string,
    options: { maxRows: number; timeoutMs: number; signal?: AbortSignal },
  ): Promise<ScriptAnswer>
  /**
   * Whether a transaction is open, as the server says now: a COMMIT or ROLLBACK at the end is sent
   * only then. It rejects when the server can't be asked, the connection gone.
   */
  inTransaction(): Promise<boolean>
  /** Closes the connection; what is still open on it, the server undoes. A second call does nothing. */
  end(): Promise<void>
}

/** A statement's result in a Go, with what the server said of the session with its answer. */
export interface ScriptAnswer extends QueryResult {
  /**
   * Whether a transaction is open after the statement, as the server said with its answer, which
   * costs nothing to hear: absent where it said nothing of it.
   */
  inTransaction?: boolean
}

/**
 * One import's connection. It is the file's alone: no other request runs on it, and it never goes
 * back to a pool. It can't run two statements in one query, whatever the connection's URL says,
 * and it proved that to itself when it opened.
 *
 * A kill names the connection, not a statement: it stops whatever runs there when it arrives. So
 * while one is on its way, from `stop()` or from a statement's own time limit, nothing else is
 * sent on the connection: `use()`, `run()` and `state()` reject, their errors saying `unsent`,
 * as they do once the connection has gone or the import has ended; and `end()` waits for the
 * kill to be answered before its rollback. A kill the server takes after the statement has
 * already ended stops nothing later.
 */
export interface Importer {
  /** The server it reached, and its session as it opened. */
  readonly target: ImportTarget
  /**
   * Selects `database`. The answer's `database` is what the server then says is selected, to
   * compare with the name the person typed.
   */
  use(database: string): Promise<ImportSession>
  /**
   * One statement of the file, sent as written and as one query: never split, never prepared (a
   * `?` or a `:name` is the file's own), and as UTF-8 whatever character set the file has set.
   * It answers when the server has: with what the statement did, or with the error the server
   * refused it with, which is an answer and not a rejection. Past `timeoutMs` the statement is
   * stopped as `stop()` stops it, and answers as refused.
   *
   * A statement longer than the server takes in one packet (its `max_allowed_packet`), or than
   * 16,777,208 bytes, is answered as refused too, with errno 1153, and is not sent: sent, it
   * would cost the connection. So is a statement the server would read otherwise than the
   * browser cut it, with errno 1235: one with text beyond ASCII while the file has the session
   * read statements in gbk, big5, sjis or another set of several bytes a character but UTF-8's,
   * and any statement at all under swe7 or a set the import doesn't know. Both errors say
   * `unsent`.
   *
   * It answers only once every kill sent while it ran has been answered too, its own time
   * limit's included: a statement that ends just as it is stopped answers as it ended, and by
   * then no kill is left on its way to land on the next statement.
   *
   * Whatever the server answered for the statement is what `run()` answers, even when the
   * connection is gone by then: a statement that ran is answered for as run, with `lost` in the
   * place of the session it could no longer tell (see `ImportRanLast`). Count that statement.
   *
   * It rejects only when the server gave the statement no answer. Where nothing of it was sent,
   * the error says `unsent`, as an ImportError does, and the server changed nothing: the
   * connection had gone before it (a ConnectionError with the error `onLost` listeners were told
   * as its `cause`, and its words), a statement is already running on the connection, a kill is
   * on its way, the import has ended, or `timeoutMs` isn't a time a timer can keep. Otherwise the
   * connection went under it (a ConnectionError), and whether it ran is in doubt, unless `end()`
   * says otherwise.
   */
  run(sql: string, options: { timeoutMs: number }): Promise<ImportResult>
  /**
   * Asks the server what state the session is in, with a statement that does nothing. For after
   * a refused statement: an error says nothing of whether the transaction it ran in is still
   * open, and a deadlock or a lock timeout has rolled it back.
   */
  state(): Promise<ImportSession>
  /**
   * Stops the statement that is running, with KILL QUERY from a connection of its own, and
   * answers when the server has taken the kill: the statement's own `run()` then answers, as
   * refused unless it had already ended. With nothing running it sends nothing, and a second
   * call while one is on its way waits for that one.
   */
  stop(): Promise<void>
  /**
   * Rolls back a transaction left open, as the `mysql` client does at the end of a file, and
   * closes the connection. If a statement is still running, one `stop()` could not end, the
   * connection is cut under it instead. After it, nothing runs; a second call answers as the
   * first did.
   *
   * It can take long: a statement that runs is stopped first, with ten seconds for the kill's
   * answer and then two minutes for the statement's own, and the rollback has two minutes.
   */
  end(): Promise<ImportClosed>
  /**
   * `listener` is told, once, when the connection is gone other than by `end()`: the server
   * dropped it, or the network did. Straight away if it already is.
   *
   * It is told before a `run()` that was waiting answers. That `run()` still answers, or
   * rejects, and what it answers still counts: a statement the server had answered for is
   * answered for as it ran, with the same error as its `lost`.
   */
  onLost(listener: (error: Error) => void): void
}

/** The server an import's connection reached. */
export interface ImportTarget {
  /** `MySQL` or `MariaDB`. */
  product: string
  /** Such as `8.4.3` or `11.4.2`. */
  version: string
  /**
   * The connection's id on the server, CONNECTION_ID(): what PROCESSLIST shows and KILL names.
   * After a restart, a new import can wait until this one has gone from the server.
   */
  thread: number
  /** The session's sql_mode as it opened, whole. */
  sqlMode: string
}

/**
 * An import's session after a statement, as the server reports it with the statement's result:
 * never worked out from the statements' text.
 */
export interface ImportSession {
  /** A transaction is open. */
  inTransaction: boolean
  /** sql_mode has NO_BACKSLASH_ESCAPES: a backslash in a string is a backslash. */
  noBackslashEscapes: boolean
  /** sql_mode has ANSI_QUOTES: double quotes hold a name, not a string. */
  ansiQuotes: boolean
  /** The database selected, which a `USE` in the file changes; null with none. */
  database: string | null
  /**
   * The character set the session reads statements in (character_set_client), by its name in
   * small letters, which a `SET NAMES` in the file changes.
   */
  characterSet: string
}

/**
 * What one statement of an import did, or the error the server refused it with. Tell them apart
 * by `error`, and then by `lost`.
 */
export type ImportResult = ImportRan | ImportRanLast | ImportRefused

/** What a statement that ran did, as the server answered for it. */
export interface ImportDone {
  /** Rows it changed, as the server counts them; 0 for a statement that changes none. */
  affected: number
  /**
   * How many warnings the server raised. Always 0 for a statement that returned rows: mysql2
   * does not pass on the count that ends them.
   */
  warnings: number
  /**
   * Rows it returned, counted and dropped as they arrived: an import shows no results. A
   * statement that is nothing on this server, such as a versioned comment for another (errno
   * 1065), ran with nothing changed and nothing returned.
   */
  rows: number
}

/** A statement that ran, and the session after it. */
export interface ImportRan extends ImportDone, ImportSession {
  error?: undefined
  lost?: undefined
}

/**
 * A statement that ran, and the last one this connection will: the connection went after the
 * server had answered for it, before it could say what its session then was. The statement is
 * done, as much as any that ran, and counts; nothing after it can be split or sent.
 *
 * Whether it is kept is the server's to say, as after any lost connection: outside a
 * transaction it is, and inside one it went with the transaction.
 */
export interface ImportRanLast extends ImportDone {
  error?: undefined
  /**
   * Why the connection is gone: the error `onLost` listeners were told. Later calls reject with
   * an error of their own that says `unsent`, with this one as its `cause`.
   */
  lost: Error
}

/** A statement the server refused, or one that was stopped. `state()` tells the session after it. */
export interface ImportRefused {
  error: ImportError
}

/** The server's error, as the `mysql` client prints it: `ERROR 1062 (23000): Duplicate entry`. */
export interface ImportError {
  /** The server's error number, such as 1062; 1317 for a statement that was stopped. */
  errno: number
  /** Its SQLSTATE, such as `23000`. */
  code: string
  message: string
  /**
   * The import refused the statement itself and never sent it, with the server's number for
   * such a refusal (1153, too long; 1235, a character set that would read it otherwise): the
   * server changed nothing. Absent on every error the server gave. A call `run()` rejects
   * without sending anything says the same on its error (see `run()`).
   */
  unsent?: true
}

/** How an import's connection closed. */
export interface ImportClosed {
  /**
   * What became of a transaction the file left open, as far as the server said:
   * - `none`: none was open when the server was asked, at the end.
   * - `rolled-back`: one was open, and the server took the rollback.
   * - `abandoned`: the connection went, or was closed, with no rollback taken: it was lost
   *   before the server could be asked, or the server refused, as it does inside an XA
   *   transaction. Whether one was still open by then is not known here. A server undoes what
   *   is open on a connection that goes, with one exception: an XA transaction already
   *   prepared stays, locks and all, until an `XA COMMIT` or `XA ROLLBACK` names it (`XA
   *   RECOVER` lists those).
   *
   * MySQL takes a transaction off its connection at `XA PREPARE` (8.0.29 on, unless
   * `xa_detach_on_prepare` is off): from then on none is open here, and it is the server's.
   */
  transaction: 'none' | 'rolled-back' | 'abandoned'
  /**
   * A statement of the file's was still unanswered when the connection went, or was cut under
   * it: whether that statement finished is not known. False when every statement sent was
   * answered, a last one `run()` answered for with `lost` included.
   */
  inDoubt: boolean
}

/** Who is asking, as the host's `authorize()` says. */
export interface Viewer {
  /** Recorded in the audit log, such as a user id or an email. */
  id: string
  /**
   * This viewer's access to a connection, at most the connection's own; null hides it. Without
   * it, every connection at its own access.
   */
  access?(connection: ConnectionConfig): Access | null
}

/** A statement run, for the audit log. */
export interface AuditEvent {
  at: string
  viewer: string
  connection: string
  /** The database it ran on, when it wasn't the connection's own. */
  database?: string
  action:
    | 'query'
    | 'rows'
    | 'count'
    | 'apply'
    | 'export'
    | 'cancel'
    | 'backup'
    | 'restore'
    | 'import'
    | 'create'
    | 'drop'
  /**
   * The SQL run, or for `rows`, the table read. For `import`, a batch's statements, each ended
   * with `;` and a new line, logged before the first is sent. The other events of an import say
   * in words what they are about.
   *
   * An import's statements are each whole, a `CREATE USER` with its password included. One kind
   * is shortened, to keep a dump's rows out of the log: an INSERT or REPLACE of more than 1,024
   * characters, not counting white space around it and between its first words, that is nothing
   * but rows of plain values. It is logged as its start,
   * `… [its length in bytes, sha256 its SHA-256] …`, and its end:
   * - its start is 256 characters from its first word, with the words up to the table's name
   *   one space apart, whatever white space the file has before and between them, so it always
   *   says which table;
   * - its end is the last 256 characters before any white space it ends on.
   *
   * Nothing but rows means: after the table's name, the columns' names in brackets or none,
   * `VALUES`, and rows of numbers, strings in single quotes, `NULL`, `TRUE`, `FALSE`, `DEFAULT`
   * and hex or bit values, as mysqldump writes them, to the statement's last character. An
   * INSERT or REPLACE with anything else in it is whole: a `SELECT`, a function, a variable or
   * another column in a row, `SET`, `ON DUPLICATE KEY UPDATE`, `RETURNING`, a comment anywhere.
   * So what is left out of the log is data the file holds, never something the statement read
   * from the server. It is whole, too:
   * - when the table's name can't be read, or doesn't end within what is logged of the start;
   * - when a string or a name in backticks could end elsewhere in a character set the file
   *   chose (`SET NAMES gbk`): a backtick, or backslashes before a quote, right after a
   *   character beyond ASCII. A table or a column named so has all its rows in the log.
   */
  statement: string
  durationMs: number
  /** Rows returned or changed. */
  rows?: number
  error?: string
  /** For `import`: which import, and which part of it. */
  import?: ImportAudit
  /** For `create`: which part of it. */
  create?: CreateAudit
  /** For `drop`: which part of it. */
  drop?: DropAudit
  /**
   * For `query`: the Go of the SQL editor the statement was one of, by the id its browser gave
   * it. Every statement of a Go has it, a read viewer's and SQLite's too (which run a statement
   * a request, through `/api/query` with its `run`), and so does what the Go did at its end:
   * `COMMIT -- left open by the run`, or `ROLLBACK -- stopped at statement 3` (or canceled, the
   * browser left, the run's time limit, the tool closed), with an error only when it failed. What
   * ended with nothing sent for it is a comment alone: `-- the browser left at statement 3, with
   * no transaction open`; `-- the server rolled back the transaction begun at statement 1, at
   * statement 4`; or that the connection went and what was kept is not known.
   */
  run?: string
}

/**
 * What an audit event says of a create from the New dialog. It is logged twice: before its first
 * statement is sent, with every statement it will send as the event's `statement`, each ended
 * with `;` and a new line; and after, with each statement's outcome after its `;` (`-- ran`), the
 * first refusal as the event's `error`.
 *
 * Each statement is logged as it was sent: its strings quoted as the run's own session reads them
 * (with NO_BACKSLASH_ESCAPES or without), which may differ from the Review's, quoted as the SQL
 * editor's session reads them. A new user's password is the one thing logged otherwise than it
 * ran: its statement is logged as shown, `<password>` in the password's place, and a refusal of it
 * in the tool's own words. What a table's run sets in its own session first (STRICT_ALL_TABLES
 * added to its sql_mode) is no statement of the create, and isn't logged.
 */
export interface CreateAudit {
  step: 'start' | 'end'
  /** What it makes. */
  make: CreateMake['kind']
  /** With `end`, each statement's, in order. */
  outcomes?: CreateState[]
}

/**
 * What an audit event says of a drop or an emptying from the sidebar's menus. It is logged twice:
 * before its one statement is sent, with that statement as the event's `statement`, ended with `;`
 * and a new line; and after, with its outcome after its `;` (`-- ran`), a refusal as the event's
 * `error`. What its run sets in its own session first (autocommit on, for a DELETE; a short
 * lock_wait_timeout, for the others) is no statement of the drop, and isn't logged.
 *
 * After an emptying that ran on MySQL 8.0.24 or later, each ANALYZE TABLE that refreshes MySQL's
 * cached count of rows, the table's and those of the tables its cascade reached, is logged the
 * same way, twice, with `analyze`: it changes no rows.
 */
export interface DropAudit {
  step: 'start' | 'end'
  /** What goes: a table, a view, a database, or a table's rows (`empty`). */
  kind: DropKind
  /** For `empty`: by TRUNCATE or by DELETE. */
  how?: 'truncate' | 'delete'
  /** With `end`: what became of the statement. */
  outcome?: DropState
  /** The ANALYZE TABLE sent after an emptying that ran, on MySQL: not the emptying itself. */
  analyze?: true
}

/**
 * What an audit event says of an import. Every event of one import has its `thread`, and the
 * event's `database` is the one the import started in.
 */
export type ImportAudit = ImportAuditStart | ImportAuditBatch | ImportAuditEnd

/** An import was opened: its connection is made, and nothing of the file has run. */
export interface ImportAuditStart {
  step: 'start'
  /** The import's connection on the server, CONNECTION_ID(). */
  thread: number
  /** The file as the browser said it is: the server never sees it whole. */
  file: {
    name: string
    /** In bytes, as chosen: a `.sql.gz`'s compressed size. */
    size: number
    /** How many statements the browser's check counted. */
    statements: number
  }
}

/**
 * A batch of an import. It is logged twice: before its first statement is sent, with its
 * statements as the event's `statement`, and when it ends, with `ended`, `done` and the rows it
 * changed.
 */
export interface ImportAuditBatch {
  step: 'batch'
  thread: number
  /** The number of the batch's first statement in the file, counting from 1. */
  start: number
  /** How many statements the batch holds. */
  count: number
  /**
   * The number of a refused statement the batch leaves out, when the person chose to skip it:
   * it is in none of the batch's statements, and counts as done with those before it.
   */
  skip?: number
  /**
   * Absent before the batch runs. Then how it ended: `done`, nothing in it failed; `failed`, a
   * statement was refused (the event's `error`); `lost`, the connection went; `stopped`, the
   * import was ended while it ran.
   */
  ended?: 'done' | 'failed' | 'lost' | 'stopped'
  /** With `ended`: the number of the last statement done, which the next batch starts after. */
  done?: number
}

/** An import was closed, and its connection with it. */
export interface ImportAuditEnd {
  step: 'end'
  thread: number
  /**
   * Why: `asked`, by import-end; `failed`, a statement was refused and the import could not go
   * on after it; `pause`, nobody chose in time after a refused statement; `idle`, no request
   * came for it in time; `unheard`, the request that opened it had gone before it could be
   * answered, so nobody could have named it; `closed`, the host closed the tool; `lost`, the
   * connection went.
   */
  why: 'asked' | 'failed' | 'pause' | 'idle' | 'unheard' | 'closed' | 'lost'
  /** The number of the last statement done. */
  done: number
  /** A transaction the file left open was rolled back. */
  rolledBack: boolean
  /** The statement that was running and would not stop: whether it finished is not known. */
  doubt?: number
}
