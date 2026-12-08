import type { Connection as CallbackConnection } from 'mysql2'
import type {
  Connection,
  ConnectionOptions,
  FieldPacket,
  Pool,
  PoolConnection,
  PoolOptions,
} from 'mysql2/promise'
import { ConnectionError, DbAdminError, QueryError } from '../errors.ts'
// What is written in mysql2's types and shared with an import's connection is kept there: this
// file's exports are the package's, and their declarations must not name mysql2.
import {
  connectionOptions,
  interrupted,
  isRefusal,
  killQuery,
  loadMySql,
  watchStatement,
  type KillOutcome,
  type MySql,
} from './mysql-connection.ts'
import { refuseBeyondReadingMysql } from './read-only.ts'
import type {
  ApplyResult,
  Capabilities,
  Change,
  Column,
  Driver,
  ExportColumn,
  Importer,
  QueryOptions,
  QueryResult,
  ResultSet,
  RowsRequest,
  ScriptAnswer,
  ScriptSession,
  ServerInfo,
  SqlDialect,
  TableDetail,
  TableKind,
  TableSummary,
} from '../types.ts'
import {
  changeStatement,
  orderBy,
  Parameters,
  refuseChanged,
  where,
  whole,
  type Dialect,
} from './sql.ts'

/** A name in backticks, so any name is taken as a name and never as SQL. */
export function backtick(identifier: string): string {
  if (typeof identifier !== 'string' || !identifier || identifier.includes('\0')) {
    throw new DbAdminError(`"${identifier}" isn't a name.`, 400, 'bad-request')
  }
  return `\`${identifier.replaceAll('`', '``')}\``
}

/** A value as a MySQL literal to show: backslashes and quotes escaped, as the default sql_mode reads. */
export function mysqlLiteral(value: string | null): string {
  if (value === null) return 'NULL'
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/**
 * A value written into the statement as utf8mb4 bytes in hex. Nothing in it can end a string, so
 * it's safe whatever sql_mode says about backslashes; a coercible literal, it takes the column's
 * collation in comparisons.
 */
export function hexLiteral(value: string | null): string {
  if (value === null) return 'NULL'
  return value === '' ? "''" : `_utf8mb4 X'${Buffer.from(value, 'utf8').toString('hex')}'`
}

/**
 * Bytes as the grid shows them, `0x1F`, as the literal that is those bytes; null for anything
 * else. A binary column compared with the letters "0x1F" matches nothing, and set to them holds
 * those letters.
 */
export function mysqlBytes(shown: string): string | null {
  const hex = /^0x((?:[0-9A-Fa-f]{2})*)$/.exec(shown)?.[1]
  return hex === undefined ? null : `X'${hex.toUpperCase()}'`
}

/**
 * How MySQL's SQL is written for people and for exports. An export's strings escape a backslash
 * with another, which a session in NO_BACKSLASH_ESCAPES mode would read as two: the file takes
 * that mode off for itself, and puts the session's back at its end.
 */
const sqlDialect: SqlDialect = {
  identifier: backtick,
  literal: mysqlLiteral,
  bytes: mysqlBytes,
  insertDefaults: '() VALUES ()',
  exportHeader:
    "SET @otw_db_sql_mode = @@sql_mode, sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','));\n",
  exportFooter: 'SET sql_mode = @otw_db_sql_mode;\n',
}

/** The types whose values are bytes, as information_schema names them. */
const BYTE_TYPES = new Set([
  'binary',
  'varbinary',
  'tinyblob',
  'blob',
  'mediumblob',
  'longblob',
  'bit',
  'geometry',
  'point',
  'linestring',
  'polygon',
  'multipoint',
  'multilinestring',
  'multipolygon',
  'geometrycollection',
  'geomcollection',
])

const dialect: Dialect = {
  identifier: backtick,
  literal: mysqlLiteral,
  placeholder: () => '?',
  inline: hexLiteral,
  bytes: mysqlBytes,
  forUpdate: ' FOR UPDATE',
  text: (expression) => `CAST(${expression} AS CHAR)`,
  // LIKE follows the column's collation; the default ones ignore case.
  ilike: 'LIKE',
  // Not \, which the server's sql_mode may or may not take as an escape in string literals.
  likeEscapeChar: '|',
  likeEscape: " ESCAPE '|'",
  inList: (expression, values, parameter) =>
    `${expression} IN (${values.map(parameter).join(', ')})`,
  insertDefaults: '() VALUES ()',
}

const SYSTEM_SCHEMAS = "('mysql', 'information_schema', 'performance_schema', 'sys')"
const EXPORT_BATCH = 1_000
/** "Query execution was interrupted": KILL QUERY's answer. */
const INTERRUPTED = 1317
/** How long KILL QUERY gets to end a statement before its connection is closed under it. */
const KILL_GRACE_MS = 2_000
/** The server's status with every OK: a transaction is open. */
const IN_TRANSACTION = 0x0001
/** The time limit of a Go's own questions to its session, which ask and change nothing. */
const OWN_MS = 30_000
/** How long the server has to hang up after a Go's goodbye. */
const GOODBYE_MS = 5_000

/** MySQL's column types by number, as the protocol sends them. */
const TYPES: Record<number, string> = {
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  6: 'null',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  14: 'date',
  15: 'varchar',
  16: 'bit',
  242: 'vector',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  249: 'tinyblob',
  250: 'mediumblob',
  251: 'longblob',
  252: 'blob',
  253: 'varchar',
  254: 'char',
  255: 'geometry',
}
const STRINGS = new Set([15, 249, 250, 251, 252, 253, 254])
/** The binary character set: a string column holding bytes, not text. */
const BINARY = 63

/**
 * A MySQL or MariaDB driver for `url`. It connects on first use, with a pool of up to three
 * connections, each closed after 10 s unused.
 */
export function mysqlDriver(url: string): Driver {
  return new MySqlDriver(url)
}

/** The product and its version, from what VERSION() says: `11.4.2-MariaDB-ubu2404` is MariaDB 11.4.2. */
export function serverOf(version: string): Pick<ServerInfo, 'product' | 'version'> {
  return {
    product: /mariadb/i.test(version) ? 'MariaDB' : 'MySQL',
    version: /^\d+(\.\d+)*/.exec(version)?.[0] ?? version,
  }
}

class MySqlDriver implements Driver {
  readonly kind = 'mysql'
  readonly capabilities: Capabilities = { schemas: true, transactionalDdl: false, cancel: true }
  readonly sql = sqlDialect
  /** As given: an import's connection takes its own choice of the URL's options. */
  readonly #url: string
  /** One connection's settings: the pool's, and the one that carries KILL QUERY. */
  readonly #single: ConnectionOptions
  readonly #config: PoolOptions
  #pool: Promise<{ pool: Pool; mysql: MySql }> | undefined
  /** The imports whose connections are open: nobody else would end them at `close()`. */
  readonly #importers = new Set<Importer>()
  /** Those still opening: `close()` waits for each, and ends it with the others once it is open. */
  readonly #opening = new Set<Promise<unknown>>()
  /** The SQL editor's Go runs whose connections are open. */
  readonly #scripts = new Set<ScriptSession>()
  #closed = false

  constructor(url: string) {
    this.#url = url
    this.#single = connectionOptions(url)
    this.#config = { ...this.#single, connectionLimit: 3, maxIdle: 3, idleTimeout: 10_000 }
  }

  #open(): Promise<{ pool: Pool; mysql: MySql }> {
    this.#pool ??= loadMySql().then((mysql) => {
      const pool = mysql.createPool(this.#config)
      // A connection the server drops while idle would otherwise take the process with it.
      pool.pool.on('connection', (connection: CallbackConnection) =>
        connection.on('error', (error: Error) =>
          console.error('otw-db: a MySQL connection failed', error),
        ),
      )
      return { pool, mysql }
    })
    return this.#pool
  }

  async #connect(): Promise<{ connection: PoolConnection; mysql: MySql }> {
    const { pool, mysql } = await this.#open()
    try {
      return { connection: await pool.getConnection(), mysql }
    } catch (error) {
      throw new ConnectionError(`Could not connect to MySQL: ${(error as Error).message}`)
    }
  }

  /** Runs `sql` on a connection, stopping it with KILL QUERY at the timeout or on abort. */
  async #run(
    connection: PoolConnection,
    mysql: MySql,
    sql: string,
    { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<{ rows: (string | null)[][]; fields: FieldPacket[]; affected: number | null }> {
    // Refused here, with nothing sent, if `signal` has already aborted.
    const watch = watchStatement(connection, {
      timeoutMs,
      graceMs: KILL_GRACE_MS,
      kill: (threadId) => killQuery(mysql, this.#single, threadId),
      ...(signal ? { signal } : {}),
    })
    try {
      const running = connection.query({ sql, rowsAsArray: true, typeCast: asBytes })
      // Abandoned, it fails later with its connection gone: nobody is left to hear that.
      running.catch(() => {})
      const abandoned = watch.abandoned.then((why) => {
        throw interrupted(why, timeoutMs)
      })
      const [result, fields] = await Promise.race([running, abandoned])
      if (watch.stopped) throw interrupted(watch.stopped, timeoutMs)
      if (!Array.isArray(result)) {
        return { rows: [], fields: [], affected: (result as { affectedRows: number }).affectedRows }
      }
      const list = fields as FieldPacket[]
      return {
        rows: (result as unknown[][]).map((row) => toText(row, list)),
        fields: list,
        affected: null,
      }
    } catch (error) {
      if (watch.stopped && !(error instanceof DbAdminError)) {
        throw interrupted(watch.stopped, timeoutMs)
      }
      throw error
    } finally {
      watch.end()
    }
  }

  async #catalog(sql: string): Promise<(string | null)[][]> {
    return (await this.#pooled(sql, { timeoutMs: 30_000 })).rows
  }

  async tables(): Promise<TableSummary[]> {
    const rows = await this.#catalog(
      `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
        ORDER BY TABLE_SCHEMA, TABLE_NAME`,
    )
    return rows.map(summary)
  }

  async schemas(): Promise<string[]> {
    const rows = await this.#catalog(
      `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ${SYSTEM_SCHEMAS}`,
    )
    // Sorted here: the catalog's collation ignores case and puts `_` after the letters.
    return rows.flatMap(([name]) => (name == null ? [] : [name])).sort()
  }

  async sqlMode(): Promise<string> {
    const [row] = await this.#catalog('SELECT @@SESSION.sql_mode')
    return row?.[0] ?? ''
  }

  async table(schema: string, name: string): Promise<TableDetail | null> {
    const at = `TABLE_SCHEMA = ${hexLiteral(schema)} AND TABLE_NAME = ${hexLiteral(name)}`
    const [table] = await this.#catalog(
      `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH, TABLE_COMMENT
         FROM information_schema.TABLES WHERE ${at}`,
    )
    if (!table) return null
    const columns = await this.#catalog(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT,
              GENERATION_EXPRESSION
         FROM information_schema.COLUMNS WHERE ${at} ORDER BY ORDINAL_POSITION`,
    )
    const indexes = await this.#catalog(
      `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS
        WHERE ${at} ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
    )
    const keys = await this.#catalog(
      `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME,
              REFERENCED_COLUMN_NAME
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE ${at} AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
    )
    const checks = await this.#catalog(
      `SELECT c.CONSTRAINT_NAME, c.CHECK_CLAUSE
         FROM information_schema.TABLE_CONSTRAINTS t
         JOIN information_schema.CHECK_CONSTRAINTS c
           ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
        WHERE t.TABLE_SCHEMA = ${hexLiteral(schema)} AND t.TABLE_NAME = ${hexLiteral(name)}
          AND t.CONSTRAINT_TYPE = 'CHECK'
        ORDER BY c.CONSTRAINT_NAME`,
      // MySQL before 8.0.16 has no CHECK_CONSTRAINTS (and enforced no checks).
    ).catch(() => [] as (string | null)[][])

    const grouped = <T>(
      rows: (string | null)[][],
      by: (row: (string | null)[]) => string,
      make: (rows: (string | null)[][]) => T,
    ) => {
      const groups = new Map<string, (string | null)[][]>()
      for (const row of rows) groups.set(by(row), [...(groups.get(by(row)) ?? []), row])
      return [...groups.entries()].map(([name, group]) => ({ name, value: make(group) }))
    }
    const target = `${backtick(schema)}.${backtick(name)}`
    return {
      ...summary(table),
      comment: table[5] || null,
      columns: columns.map(column),
      primaryKey: indexes.filter((i) => i[0] === 'PRIMARY').map((i) => i[2]!),
      indexes: grouped(
        indexes,
        (i) => i[0]!,
        (group) => group,
      ).map(({ name: index, value }) => ({
        name: index,
        definition:
          index === 'PRIMARY'
            ? `PRIMARY KEY (${value.map((i) => backtick(i[2]!)).join(', ')})`
            : `CREATE ${value[0]![1] === '0' ? 'UNIQUE ' : ''}INDEX ${backtick(index)} ON ${target} (${value.map((i) => backtick(i[2]!)).join(', ')})`,
      })),
      foreignKeys: grouped(
        keys,
        (k) => k[0]!,
        (group) => group,
      ).map(({ name: key, value }) => ({
        name: key,
        definition: `FOREIGN KEY (${value.map((k) => backtick(k[1]!)).join(', ')}) REFERENCES ${backtick(value[0]![2]!)}.${backtick(value[0]![3]!)}(${value.map((k) => backtick(k[4]!)).join(', ')})`,
      })),
      checks: checks.map((c) => ({ name: c[0]!, definition: `CHECK (${c[1]})` })),
    }
  }

  /**
   * What a statement must know of the table's columns that their values don't say: which hold
   * bytes (shown as hex, and written back as bytes), and which the server computes itself.
   */
  async #columns(schema: string, table: string): Promise<Map<string, ExportColumn>> {
    const rows = await this.#catalog(
      `SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_SET_NAME, EXTRA FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ${hexLiteral(schema)} AND TABLE_NAME = ${hexLiteral(table)}`,
    )
    return new Map(
      rows.map(([name, type, charset, extra]) => [
        name!,
        {
          name: name!,
          ...(BYTE_TYPES.has(type!.toLowerCase()) || charset === 'binary' ? { bytes: true } : {}),
          ...(/\bGENERATED\b/i.test(extra ?? '') ? { generated: true } : {}),
        },
      ]),
    )
  }

  /** The table's columns that hold bytes; not looked up where nothing is compared with a column. */
  async #bytes(schema: string, table: string, needed = true): Promise<ReadonlySet<string>> {
    if (!needed) return new Set()
    const columns = await this.#columns(schema, table)
    return new Set([...columns.values()].filter((c) => c.bytes).map((c) => c.name))
  }

  async rows(
    { schema, table, limit, offset, order = [], filters = [] }: RowsRequest,
    options: Omit<QueryOptions, 'access' | 'maxRows'>,
  ): Promise<ResultSet> {
    const parameters = new Parameters(dialect, await this.#bytes(schema, table, filters.length > 0))
    const sql = `SELECT * FROM ${backtick(schema)}.${backtick(table)}${where(dialect, filters, parameters)}${orderBy(dialect, order)} LIMIT ${whole(limit) + 1} OFFSET ${whole(offset)}`
    const started = performance.now()
    const { rows, fields } = await this.#pooled(sql, options)
    const truncated = rows.length > limit
    return {
      columns: fields.map(named),
      rows: truncated ? rows.slice(0, limit) : rows,
      truncated,
      durationMs: Math.round(performance.now() - started),
    }
  }

  async count(
    { schema, table, filters = [] }: Pick<RowsRequest, 'schema' | 'table' | 'filters'>,
    options: Omit<QueryOptions, 'access' | 'maxRows'>,
  ): Promise<number> {
    const parameters = new Parameters(dialect, await this.#bytes(schema, table, filters.length > 0))
    const sql = `SELECT COUNT(*) FROM ${backtick(schema)}.${backtick(table)}${where(dialect, filters, parameters)}`
    return Number((await this.#pooled(sql, options)).rows[0]![0])
  }

  /** One of this driver's own statements, on a pooled connection it hands back after. */
  async #pooled(sql: string, options: { timeoutMs: number; signal?: AbortSignal }) {
    const { connection, mysql } = await this.#connect()
    let broken = false
    try {
      return await this.#run(connection, mysql, sql, options)
    } catch (error) {
      // A statement stopped at its limit or by its viewer: its KILL QUERY may still be on the
      // way, and would stop whatever ran next on this connection. So the connection goes.
      const stoppedHere =
        error instanceof DbAdminError &&
        (error.code === 'canceled' || (error as QueryError).sqlState === '70100')
      broken =
        stoppedHere ||
        (!(error instanceof DbAdminError) && !(error as { sqlMessage?: string }).sqlMessage)
      throw toError(error)
    } finally {
      if (broken) connection.destroy()
      else connection.release()
    }
  }

  async info(): Promise<ServerInfo> {
    const [[version, database, user]] = (await this.#catalog(
      'SELECT VERSION(), DATABASE(), CURRENT_USER()',
    )) as [[string, string | null, string]]
    return { ...serverOf(version), database: database ?? '', user }
  }

  /**
   * One statement of the viewer's, on a connection closed after it: a statement may leave
   * anything on its session (variables, user locks, temporary tables). Read access makes the
   * session read-only, which outlasts the implicit commit MySQL makes before DDL, so `DROP` is
   * refused too; and caps what a SELECT returns at the row limit, plus one to tell it was cut.
   */
  async query(sql: string, options: QueryOptions): Promise<QueryResult> {
    if (options.access === 'read') refuseBeyondReadingMysql(sql)
    const { connection, mysql } = await this.#connect()
    const started = performance.now()
    try {
      if (options.access === 'read') await connection.query('SET SESSION TRANSACTION READ ONLY')
      await connection.query(`SET SESSION sql_select_limit = ${whole(options.maxRows) + 1}`)
      const { rows, fields, affected } = await this.#run(connection, mysql, sql, options)
      const truncated = rows.length > options.maxRows
      return {
        columns: fields.map(named),
        rows: truncated ? rows.slice(0, options.maxRows) : rows,
        truncated,
        command: (/^\s*(\w+)/.exec(stripComments(sql))?.[1] ?? '').toUpperCase(),
        affectedRows: affected ?? (truncated ? null : rows.length),
        durationMs: Math.round(performance.now() - started),
      }
    } catch (error) {
      throw toError(error)
    } finally {
      connection.destroy()
    }
  }

  async apply(
    { schema, table }: { schema: string; table: string },
    changes: readonly Change[],
    { timeoutMs, dryRun = false }: { timeoutMs: number; dryRun?: boolean },
  ): Promise<ApplyResult> {
    const target = `${backtick(schema)}.${backtick(table)}`
    const bytes = await this.#bytes(schema, table)
    const statements = changes.map((change) => changeStatement(dialect, target, change, bytes))
    const shown = statements.map((s) => s.shown)
    if (dryRun) return { statements: shown, applied: false }
    const { connection, mysql } = await this.#connect()
    try {
      await connection.query('START TRANSACTION')
      for (const statement of statements) {
        if (statement.check) {
          // Through #run, so each value reads as the grid read it.
          const { rows } = await this.#run(connection, mysql, statement.check.text, { timeoutMs })
          refuseChanged(dialect, statement, rows[0])
        }
        const { affected } = await this.#run(connection, mysql, statement.text, { timeoutMs })
        if (statement.oneRow && affected !== 1) {
          const why =
            affected === 0
              ? 'its row is gone or its key changed'
              : `its key matched ${affected} rows`
          throw new DbAdminError(`Nothing was saved: ${why}.\n${statement.shown}`, 409, 'conflict')
        }
      }
      await connection.query('COMMIT')
      return { statements: shown, applied: true }
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {})
      throw toError(error)
    } finally {
      connection.destroy()
    }
  }

  async *export(
    {
      schema,
      table,
      filters = [],
      order = [],
    }: Pick<RowsRequest, 'schema' | 'table' | 'filters' | 'order'>,
    { timeoutMs }: { timeoutMs: number },
  ): AsyncGenerator<{ columns: ExportColumn[]; rows: (string | null)[][] }> {
    const known = await this.#columns(schema, table)
    const bytes = new Set([...known.values()].filter((c) => c.bytes).map((c) => c.name))
    const parameters = new Parameters(dialect, bytes)
    const sql = `SELECT * FROM ${backtick(schema)}.${backtick(table)}${where(dialect, filters, parameters)}${orderBy(dialect, order)}`
    const columns = (fields: FieldPacket[]) =>
      fields.map((f) => known.get(f.name) ?? { name: f.name })
    const { connection, mysql } = await this.#connect()
    // Rows come as the server sends them; a stop on the way leaves the connection mid-result.
    let finished = false
    // The time limit is on the server saying nothing: a statement that sends no row for that long
    // is stopped, while a big table that keeps coming may take as long as it takes. It's kept
    // here, not set on the session (max_execution_time would stay on a connection the pool hands
    // to the next statement, and MariaDB has no such setting), and it rests while the reader has
    // a batch in hand: that wait is the reader's.
    let heard = performance.now()
    let listening = true
    let silent = false
    const watch = setInterval(
      () => {
        if (!listening || silent || performance.now() - heard <= timeoutMs) return
        silent = true
        void killQuery(mysql, this.#single, connection.threadId)
        // Where KILL QUERY can't reach it, its connection goes instead.
        setTimeout(() => connection.destroy(), KILL_GRACE_MS).unref()
      },
      Math.max(20, Math.min(1_000, timeoutMs / 4)),
    )
    watch.unref()
    try {
      // The callback connection underneath streams; the promise one doesn't.
      const stream = (connection.connection as unknown as CallbackConnection)
        .query({ sql, rowsAsArray: true, typeCast: asBytes })
        .stream({ highWaterMark: EXPORT_BATCH })
      let fields: FieldPacket[] = []
      stream.on('fields', (f: FieldPacket[]) => (fields = f))
      let batch: (string | null)[][] = []
      let first = true
      for await (const row of stream as AsyncIterable<unknown[]>) {
        heard = performance.now()
        batch.push(toText(row, fields))
        if (batch.length === EXPORT_BATCH) {
          listening = false
          yield { columns: columns(fields), rows: batch }
          heard = performance.now()
          listening = true
          batch = []
          first = false
        }
      }
      listening = false
      if (silent) throw interrupted('timeout', timeoutMs)
      if (batch.length || first) yield { columns: columns(fields), rows: batch }
      finished = true
    } catch (error) {
      throw silent ? interrupted('timeout', timeoutMs) : toError(error)
    } finally {
      clearInterval(watch)
      if (finished) connection.release()
      else connection.destroy()
    }
  }

  /**
   * A connection of its own for one Go of the SQL editor, with the pool's settings: one statement
   * a query, whatever the URL asks. It never goes back to the pool: what the statements set,
   * lock or leave open ends with it. SELECTs are capped at the row limit as it opens, once: set
   * before each statement, that would be a statement of the tool's between two of the viewer's,
   * and ROW_COUNT() and SHOW WARNINGS would read of it. Rows past the limit are counted and let
   * go as they arrive, so a session that sets its own cap holds no more of them.
   */
  async script({ maxRows }: { maxRows: number; timeoutMs: number }): Promise<ScriptSession> {
    this.#refuseClosed()
    const mysql = await loadMySql()
    let connection: Connection
    try {
      // Settings of its own: mysql2 writes the URL's options into the object it is given.
      connection = await mysql.createConnection(connectionOptions(this.#url))
    } catch (error) {
      throw new ConnectionError(`Could not connect to MySQL: ${(error as Error).message}`)
    }
    const session: MySqlScript = new MySqlScript(connection, mysql, this.#single, () =>
      this.#scripts.delete(session),
    )
    this.#scripts.add(session)
    try {
      const { rows } = await session.query('SELECT VERSION()', { maxRows: 1, timeoutMs: OWN_MS })
      session.product = serverOf(rows[0]?.[0] ?? '').product
      await session.query(`SET SESSION sql_select_limit = ${whole(maxRows) + 1}`, {
        maxRows: 0,
        timeoutMs: OWN_MS,
      })
    } catch (error) {
      await session.end()
      throw error
    }
    return session
  }

  /**
   * A connection for one import, open until its `end()`, or this driver's `close()`. The code
   * for it is loaded with the first.
   */
  importer(options: { idleMs?: number } = {}): Promise<Importer> {
    const opening = this.#import(options)
    // What it fails of is its caller's to hear; `close()` only waits for it to be over.
    const over: Promise<unknown> = opening.catch(() => {}).finally(() => this.#opening.delete(over))
    this.#opening.add(over)
    return opening
  }

  async #import(options: { idleMs?: number }): Promise<Importer> {
    this.#refuseClosed()
    const mysql = await loadMySql()
    const { openImporter } = await import('./mysql-import.ts')
    // Forgotten when its connection has gone, which it may before it has opened.
    const open: { importer?: Importer } = {}
    const forget = () => void (open.importer && this.#importers.delete(open.importer))
    const importer = await openImporter(mysql, this.#url, { ...options, closed: forget })
    open.importer = importer
    this.#importers.add(importer)
    // Closed while this one opened: `close()` is waiting for it, and ends it with the others.
    this.#refuseClosed()
    return importer
  }

  /** An import holds its connection for as long as it likes: none opens on a driver let go. */
  #refuseClosed(): void {
    if (this.#closed) throw new ConnectionError('This connection to MySQL was closed. Try again.')
  }

  async close(): Promise<void> {
    this.#closed = true
    const opened = this.#pool
    this.#pool = undefined
    try {
      // One that is still opening has a connection nobody here knows of yet: it is waited
      // for, and ended with the others. Until then this driver is not closed.
      await Promise.all([...this.#opening])
      await Promise.all([
        ...[...this.#importers].map((importer) => importer.end()),
        ...[...this.#scripts].map((script) => script.end()),
      ])
    } finally {
      if (opened) await (await opened).pool.end()
    }
  }
}

/** What a Go's statement answered, as far as the session reads it. */
interface Answer {
  rows: (string | null)[][]
  /** The columns of the result whose rows were read: the first, where there are several. */
  fields: FieldPacket[]
  /** Rows the last OK says were changed; null where a result has rows. */
  affected: number | null
  /** More rows came than were kept. */
  truncated: boolean
  /**
   * The status the answer ended with, an OK's or the end of rows', which says whether a
   * transaction is open; none where it wasn't heard.
   */
  status?: number
}

const STUCK =
  'The statement did not stop when it was asked to, so the connection was closed under it. Whether it finished is not known.'
const KILL_UNANSWERED =
  'A request to stop a statement got no answer and could still stop a later one, so the connection was closed.'

/**
 * One Go's connection to MySQL or MariaDB. A statement is watched as the driver watches its own:
 * past its time limit, or at a Cancel, it is sent KILL QUERY from a connection of its own, and
 * nothing more is sent until that kill has been answered, since a kill names the connection and
 * would stop whatever came next. One left unanswered costs the connection.
 */
class MySqlScript implements ScriptSession {
  /** MySQL or MariaDB, as the server said as the session opened. */
  product = 'MySQL'
  readonly #connection: Connection
  readonly #core: CallbackConnection
  readonly #kill: (threadId: number) => Promise<KillOutcome>
  readonly #forget: () => void
  /** Why the connection is of no more use, once it is. */
  #gone: Error | null = null
  /** Told when the connection goes while a statement waits for its answer. */
  #waiting: ((error: Error) => void) | null = null
  #ended = false

  constructor(
    connection: Connection,
    mysql: MySql,
    options: ConnectionOptions,
    forget: () => void,
  ) {
    this.#connection = connection
    // The connection underneath takes a statement without a callback, and hands its rows over
    // one by one; the promise one keeps them all.
    this.#core = (connection as unknown as { connection: CallbackConnection }).connection
    this.#kill = (threadId) => killQuery(mysql, options, threadId)
    this.#forget = forget
    // With no listener, the connection's own error would end the process.
    this.#core.on('error', (error: Error) =>
      this.#lose(new ConnectionError(`The MySQL connection failed: ${error.message}`)),
    )
  }

  async query(
    sql: string,
    { maxRows, timeoutMs, signal }: { maxRows: number; timeoutMs: number; signal?: AbortSignal },
  ): Promise<ScriptAnswer> {
    const started = performance.now()
    const { rows, fields, affected, truncated, status } = await this.#statement(sql, {
      maxRows,
      timeoutMs,
      ...(signal ? { signal } : {}),
    })
    return {
      columns: fields.map(named),
      rows,
      truncated,
      command: (/^\s*(\w+)/.exec(stripComments(sql))?.[1] ?? '').toUpperCase(),
      affectedRows: affected ?? (truncated ? null : rows.length),
      durationMs: Math.round(performance.now() - started),
      ...(status === undefined ? {} : { inTransaction: (status & IN_TRANSACTION) !== 0 }),
    }
  }

  async inTransaction(): Promise<boolean> {
    // A statement that does nothing, for the status its OK carries: after rows there is none.
    const { status } = await this.#statement('DO 0', { maxRows: 0, timeoutMs: OWN_MS })
    if (status === undefined)
      throw new ConnectionError('MySQL did not say whether a transaction is open.')
    return (status & IN_TRANSACTION) !== 0
  }

  async end(): Promise<void> {
    if (this.#ended) return
    this.#ended = true
    this.#forget()
    if (!this.#gone) {
      let late: NodeJS.Timeout | undefined
      // The goodbye, waited for a while: a server that doesn't answer it is hung up on.
      await Promise.race([
        this.#connection.end().catch(() => {}),
        new Promise((resolve) => (late = setTimeout(resolve, GOODBYE_MS))),
      ])
      clearTimeout(late)
    }
    this.#lose(new ConnectionError('The Go has ended.'))
  }

  /** One statement, sent and watched; it answers once any kill sent for it has been answered too. */
  async #statement(
    sql: string,
    { maxRows, timeoutMs, signal }: { maxRows: number; timeoutMs: number; signal?: AbortSignal },
  ): Promise<Answer> {
    if (this.#gone) throw this.#gone
    // Refused here, with nothing sent, if `signal` has already aborted.
    const watch = watchStatement(
      { threadId: this.#core.threadId, destroy: () => this.#lose(new ConnectionError(STUCK)) },
      { timeoutMs, graceMs: KILL_GRACE_MS, kill: this.#kill, ...(signal ? { signal } : {}) },
    )
    try {
      const answer = this.#send(sql, maxRows)
      // Abandoned, it fails later with its connection gone: nobody is left to hear that.
      answer.catch(() => {})
      const abandoned = watch.abandoned.then((why) => {
        throw interrupted(why, timeoutMs)
      })
      const got = await Promise.race([answer, abandoned])
      // Stopped, it may still answer as if it had finished: a SLEEP that was killed answers 1.
      if (watch.stopped) throw interrupted(watch.stopped, timeoutMs)
      return got
    } catch (error) {
      if (watch.stopped && !(error instanceof DbAdminError)) {
        throw interrupted(watch.stopped, timeoutMs)
      }
      const failed = toError(error)
      if (
        !(failed instanceof QueryError) &&
        !(failed instanceof DbAdminError && failed.code === 'canceled')
      ) {
        this.#lose(failed)
      }
      throw failed
    } finally {
      watch.end()
      // A kill still on its way would stop the next statement: the COMMIT or ROLLBACK at the end
      // among them. One that got no answer may still come, so the connection goes.
      if ((await watch.settled()) === 'unanswered') this.#lose(new ConnectionError(KILL_UNANSWERED))
    }
  }

  /**
   * Sends `sql` as one query and reads its answer as it arrives: the first result's rows up to
   * `maxRows`, the rest counted and let go, and the last OK's count and status.
   */
  #send(sql: string, maxRows: number): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      this.#waiting = reject
      const rows: (string | null)[][] = []
      let fields: FieldPacket[] | undefined
      /** Which of the statement's results has its rows kept, and how many results have begun. */
      let kept = -1
      let results = 0
      let truncated = false
      let affected: number | null = null
      let status: number | undefined
      let failure: unknown
      const query = this.#core.query({ sql, rowsAsArray: true, typeCast: asBytes })
      hearRowsEnd(query, (heard) => (status = heard))
      query.on('fields', (given?: FieldPacket[]) => {
        if (given && fields === undefined) {
          fields = given
          kept = results
        }
        // A result's rows end with a status of their own, which comes after them.
        if (given) status = undefined
        results += 1
      })
      query.on('result', (row: unknown, index?: number) => {
        if (Array.isArray(row)) {
          if (index !== kept) return
          if (rows.length < maxRows) rows.push(toText(row, fields!))
          else truncated = true
          return
        }
        const ok = row as { affectedRows: number; serverStatus: number }
        affected = ok.affectedRows
        status = ok.serverStatus
      })
      query.on('error', (error: unknown) => (failure = error))
      query.on('end', () => {
        this.#waiting = null
        if (failure) reject(failure)
        else
          resolve({
            rows,
            fields: fields ?? [],
            affected: fields ? null : affected,
            truncated,
            ...(status === undefined ? {} : { status }),
          })
      })
    })
  }

  /** The connection is of no more use: it is closed, and a statement waiting on it is told. */
  #lose(error: Error): void {
    if (this.#gone) return
    this.#gone = error
    this.#core.destroy()
    this.#waiting?.(error)
    this.#waiting = null
  }
}

/** How mysql2 reads one packet of a result's rows; it answers with what reads the next. */
type RowReader = (
  this: unknown,
  packet: { isEOF(): boolean; eofStatusFlags(): number },
  connection: unknown,
) => unknown

/**
 * Hears the status the server sends where a result's rows end, as it does with an OK: whether a
 * transaction is open after a SELECT. mysql2 reads it and passes it on to nobody, so its reader
 * of rows is wrapped, for this one query. A mysql2 that reads rows otherwise leaves the status
 * after rows unheard, and the Go then knows less, as it did before.
 */
function hearRowsEnd(query: unknown, heard: (status: number) => void): void {
  const row = (Object.getPrototypeOf(query) as { row?: RowReader } | null)?.row
  if (typeof row !== 'function') return
  const reader: RowReader = function (packet, connection) {
    if (packet.isEOF()) heard(packet.eofStatusFlags())
    const next = row.call(this, packet, connection)
    // The next packet is read by what this one answers: this reader again, while rows come.
    return next === row ? reader : next
  }
  ;(query as { row: RowReader }).row = reader
}

/** Every value as the server's bytes; `toText` reads them as text, or bytes as hex. */
function asBytes(field: { buffer(): Buffer | null }): Buffer | null {
  return field.buffer()
}

function toText(row: unknown[], fields: readonly FieldPacket[]): (string | null)[] {
  return row.map((value, i) => {
    if (value === null || value === undefined) return null
    const field = fields[i]
    const type = field?.columnType ?? 0
    const bytes = value as Buffer
    // Bytes, not text: binary strings, BIT and geometry, shown as hex as MySQL writes them.
    if ((STRINGS.has(type) && field?.characterSet === BINARY) || type === 16 || type === 255) {
      return `0x${bytes.toString('hex').toUpperCase()}`
    }
    return bytes.toString('utf8')
  })
}

function named(field: FieldPacket): { name: string; type: string } {
  const type = TYPES[field.columnType ?? -1] ?? 'unknown'
  const binary = field.characterSet === BINARY && STRINGS.has(field.columnType ?? -1)
  return { name: field.name, type: binary ? type.replace(/char|text/, 'binary') : type }
}

function summary(row: (string | null)[]): TableSummary {
  const view = row[2] === 'VIEW' || row[2] === 'SYSTEM VIEW'
  return {
    schema: row[0]!,
    name: row[1]!,
    kind: (view ? 'view' : 'table') as TableKind,
    estimatedRows: view || row[3] === null ? null : Number(row[3]),
    bytes: view || row[4] === null ? null : Number(row[4]),
  }
}

function column(row: (string | null)[]): Column {
  const extra = (row[4] ?? '').toLowerCase()
  const generated = extra.includes('stored generated')
    ? 'stored'
    : extra.includes('virtual generated')
      ? 'virtual'
      : extra.includes('auto_increment')
        ? 'by default'
        : null
  return {
    name: row[0]!,
    type: row[1]!,
    nullable: row[2] === 'YES',
    default:
      generated === 'stored' || generated === 'virtual' ? (row[6] ?? null) : (row[3] ?? null),
    generated,
    comment: row[5] || null,
  }
}

function stripComments(sql: string): string {
  return sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/|#[^\n]*\n)*/, '')
}

/** mysql2's errors as the API's: the server's refusals are the statement's, the rest the connection's. */
export function toError(error: unknown): Error {
  if (error instanceof DbAdminError) return error
  if (isRefusal(error)) {
    const { sqlMessage, sqlState, errno } = error
    const code = errno === INTERRUPTED ? '70100' : sqlState
    return new QueryError(sqlMessage, code, Number.isInteger(errno) ? { errno } : {})
  }
  const message = (error as { message?: string } | null)?.message
  return new ConnectionError(`The MySQL connection failed: ${message ?? String(error)}`)
}
