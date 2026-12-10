import { asListed, readGrants, readSettings } from '../create/mysql-facts.ts'
import { backtick, hexLiteral, serverOf } from '../drivers/mysql.ts'
import { QueryError } from '../errors.ts'
import type { GrantSettings } from '../import/grants.ts'
import type { Driver } from '../types.ts'
import type { DropName, DropRows } from './protocol.ts'

/*
 * What a drop is built from and what its dialog shows, read from the server through the driver's
 * own `query` with read access. Each build reads them afresh, so a run is built from what the
 * server lists then, not from what the dialog was shown.
 *
 * information_schema compares names ignoring case on MariaDB, whatever lower_case_table_names
 * says, so every row asked for by a name is held to it here as the server compares names:
 * exactly, or ignoring case where lower_case_table_names isn't 0.
 */

/** Rows read at most: the tables of a database, the lines of the grants, the keys. */
const MOST_ROWS = 10_000
/** How long a table's rows are counted for, and the most counted, before they are "about". */
export const COUNT_MS = 5_000
export const COUNT_MOST = 100_000
/** "Unknown table" in information_schema: MySQL before 8.0.13 has no VIEW_TABLE_USAGE. */
const UNKNOWN_TABLE = 1109

/** What the server says of itself that a drop reads by. */
export interface DropServer extends GrantSettings {
  product: string
  version: string
  /** The login as the server knows it, CURRENT_USER(): `user@host`. */
  user: string
  /**
   * The databases the server takes for the one the connection's URL names, as it lists them:
   * folded as the server folds names, which JavaScript doesn't always do alike (`Σ`, `İ`).
   */
  own: string[]
  /** The login's SHOW GRANTS; null when the server wouldn't say. */
  grants: string[] | null
  /** Why the grants are null: what SHOW GRANTS was refused with. */
  unreadable?: string
}

/** A table or view as the server lists it in its database. */
export interface Item {
  name: string
  /** `table`, `view`, or `other`: a MariaDB sequence, which the tool doesn't drop. */
  kind: 'table' | 'view' | 'other'
  /** TABLE_TYPE, as the server writes it. */
  type: string
  /** The server's guess at its rows, TABLE_ROWS; null for a view. */
  rows: number | null
  bytes: number | null
  /** Its storage engine, as the server names it: `InnoDB`, `MyISAM`; null for a view. */
  engine: string | null
  /** When the table was made, CREATE_TIME, as the server writes it; null where it has none. */
  created: string | null
  /** A MariaDB table WITH SYSTEM VERSIONING: it keeps the rows a DELETE removes in its history. */
  versioned: boolean
}

/** A foreign key that refers to a table, from the table it is on. */
export interface Key {
  database: string
  table: string
  constraint: string
  /** The table it refers to, and its database. */
  to: string
  toDatabase: string
  /** What a DELETE of a row it refers to does: CASCADE, SET NULL, RESTRICT or NO ACTION. */
  onDelete: string
}

type Ask = (sql: string, timeoutMs?: number) => Promise<(string | null)[][]>

export function asker(db: Driver, timeoutMs: number): Ask {
  return async (sql, ms = timeoutMs) =>
    (await db.query(sql, { access: 'read', maxRows: MOST_ROWS, timeoutMs: ms })).rows
}

/**
 * The server's product and version, the login, the connection's own database as the server lists
 * it, how it reads names in grants, and the login's grants. `named` is the database the
 * connection's URL names.
 */
export async function readServer(
  db: Driver,
  timeoutMs: number,
  named: string,
): Promise<DropServer> {
  const ask = asker(db, timeoutMs)
  const [[[version, selected, user] = []], own, settings, grants] = await Promise.all([
    ask('SELECT VERSION(), DATABASE(), CURRENT_USER()'),
    readOwn(ask, named),
    readSettings(db, timeoutMs),
    readGrants(db, timeoutMs),
  ])
  // MySQL with lower_case_table_names set ends DATABASE() with a NUL where folding a name made it
  // shorter (`İ` to `i`): the name it lists has none.
  const current = selected?.replace(/\0+$/, '')
  return {
    ...serverOf(version ?? ''),
    user: user ?? '',
    own: [...new Set([...own, ...(current ? [current] : [])])],
    ...settings,
    grants: grants.lines,
    ...(grants.why === undefined ? {} : { unreadable: grants.why }),
  }
}

/**
 * The databases the server lists as the connection's own: the one each of its sessions selects,
 * which the server has folded as it folds names, and the one the URL names, each compared byte
 * for byte. MariaDB compares names in its list ignoring accents as well as case, whatever
 * lower_case_table_names says: there `vown_höme` is `vown_home`, though it is another database.
 */
async function readOwn(ask: Ask, named: string): Promise<string[]> {
  const exactly = (name: string) => `CAST(SCHEMA_NAME AS BINARY) = CAST(${name} AS BINARY)`
  const url = named === '' ? '' : ` OR ${exactly(hexLiteral(named))}`
  return namesOf(
    await ask(
      `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE ${exactly('DATABASE()')}${url}`,
    ),
  )
}

/** `name` as the server lists it among its databases; undefined where it doesn't. */
export async function readDatabase(
  db: Driver,
  timeoutMs: number,
  name: string,
  ignoreCase: boolean,
): Promise<string | undefined> {
  const rows = await asker(
    db,
    timeoutMs,
  )(
    `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE LOWER(SCHEMA_NAME) = LOWER(${hexLiteral(name)})`,
  )
  return asListed(namesOf(rows), name, ignoreCase)
}

/**
 * The tables and views of `database`, named as the server lists it: every one, or those by
 * `name` as the server compares names.
 */
export async function readItems(
  db: Driver,
  timeoutMs: number,
  database: string,
  name?: string,
): Promise<Item[]> {
  const where = name === undefined ? '' : ` AND LOWER(TABLE_NAME) = LOWER(${hexLiteral(name)})`
  const rows = await asker(
    db,
    timeoutMs,
  )(
    `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH, ENGINE, CREATE_TIME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${hexLiteral(database)}${where} ORDER BY TABLE_NAME`,
  )
  return rows.flatMap(([schema, table, type, rows, bytes, engine, created]) => {
    if (schema !== database || table === null || table === undefined) return []
    const kind =
      type === 'VIEW'
        ? 'view'
        : type === 'BASE TABLE' || type === 'SYSTEM VERSIONED'
          ? 'table'
          : 'other'
    return [
      {
        name: table,
        kind,
        type: type ?? '',
        rows: kind === 'view' ? null : numberOf(rows),
        bytes: kind === 'view' ? null : numberOf(bytes),
        engine: kind === 'view' ? null : (engine ?? null),
        created: created ?? null,
        versioned: type === 'SYSTEM VERSIONED',
      } satisfies Item,
    ]
  })
}

/**
 * The foreign keys that refer to tables of `database`, or to its `table` alone, wherever they
 * are: as far as the login sees them, since the server lists a key only to a login with some
 * privilege on its table.
 */
export async function readKeysTo(
  db: Driver,
  timeoutMs: number,
  database: string,
  table: string | undefined,
  ignoreCase: boolean,
): Promise<Key[]> {
  const where =
    table === undefined ? '' : ` AND LOWER(REFERENCED_TABLE_NAME) = LOWER(${hexLiteral(table)})`
  const rows = await asker(
    db,
    timeoutMs,
  )(
    `SELECT CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, UNIQUE_CONSTRAINT_SCHEMA, REFERENCED_TABLE_NAME, DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE LOWER(UNIQUE_CONSTRAINT_SCHEMA) = LOWER(${hexLiteral(database)})${where} ORDER BY CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME`,
  )
  const same = sameName(ignoreCase)
  return keysOf(rows).filter(
    (key) => same(key.toDatabase, database) && (table === undefined || same(key.to, table)),
  )
}

/**
 * The foreign keys that refer to any of `tables`, wherever they are, as far as the login sees
 * them: a level of a cascade, read at once.
 */
export async function readKeysToTables(
  db: Driver,
  timeoutMs: number,
  tables: readonly DropName[],
  ignoreCase: boolean,
): Promise<Key[]> {
  if (!tables.length) return []
  const pairs = tables
    .map(({ database, name }) => `(LOWER(${hexLiteral(database)}), LOWER(${hexLiteral(name)}))`)
    .join(', ')
  const rows = await asker(
    db,
    timeoutMs,
  )(
    `SELECT CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, UNIQUE_CONSTRAINT_SCHEMA, REFERENCED_TABLE_NAME, DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE (LOWER(UNIQUE_CONSTRAINT_SCHEMA), LOWER(REFERENCED_TABLE_NAME)) IN (${pairs}) ORDER BY CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME`,
  )
  const same = sameName(ignoreCase)
  return keysOf(rows).filter((key) =>
    tables.some(({ database, name }) => same(key.toDatabase, database) && same(key.to, name)),
  )
}

function keysOf(rows: (string | null)[][]): Key[] {
  return rows.flatMap(([from, fromTable, constraint, schema, to, onDelete]) =>
    from && fromTable && constraint && schema && to
      ? [
          {
            database: from,
            table: fromTable,
            constraint,
            to,
            toDatabase: schema,
            onDelete: onDelete ?? 'RESTRICT',
          },
        ]
      : [],
  )
}

/** The triggers on `database`'s `table`, or on any of its tables, with the event each fires on. */
export async function readTriggers(
  db: Driver,
  timeoutMs: number,
  database: string,
  table?: string,
): Promise<{ name: string; event: string; table: string }[]> {
  const where =
    table === undefined ? '' : ` AND LOWER(EVENT_OBJECT_TABLE) = LOWER(${hexLiteral(table)})`
  const rows = await asker(
    db,
    timeoutMs,
  )(
    `SELECT EVENT_OBJECT_SCHEMA, EVENT_OBJECT_TABLE, TRIGGER_NAME, EVENT_MANIPULATION FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ${hexLiteral(database)}${where} ORDER BY TRIGGER_NAME`,
  )
  return rows.flatMap(([schema, on, name, event]) =>
    schema === database && on && name && (table === undefined || on === table)
      ? [{ name, event: event ?? '', table: on }]
      : [],
  )
}

/**
 * The views that read `database`'s `name`. MySQL lists them (VIEW_TABLE_USAGE); MariaDB doesn't,
 * and its views' definitions name every table in full, `db`.`table`: those that name it there.
 * `byName` says which was asked.
 */
export async function readViewsOf(
  db: Driver,
  timeoutMs: number,
  product: string,
  database: string,
  name: string,
): Promise<{ views: DropName[]; byName: boolean }> {
  const ask = asker(db, timeoutMs)
  if (product !== 'MariaDB') {
    try {
      const rows = await ask(
        `SELECT VIEW_SCHEMA, VIEW_NAME, TABLE_SCHEMA, TABLE_NAME FROM information_schema.VIEW_TABLE_USAGE WHERE TABLE_SCHEMA = ${hexLiteral(database)} AND TABLE_NAME = ${hexLiteral(name)} ORDER BY VIEW_SCHEMA, VIEW_NAME`,
      )
      return {
        views: rows.flatMap(([schema, view, from, table]) =>
          schema && view && from === database && table === name
            ? [{ database: schema, name: view }]
            : [],
        ),
        byName: false,
      }
    } catch (error) {
      if (!(error instanceof QueryError && error.details.errno === UNKNOWN_TABLE)) throw error
    }
  }
  const needle = `${backtick(database)}.${backtick(name)}`
  const rows = await ask(
    `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.VIEWS WHERE LOCATE(${hexLiteral(needle)}, VIEW_DEFINITION) > 0 ORDER BY TABLE_SCHEMA, TABLE_NAME`,
  )
  return {
    views: rows.flatMap(([schema, view]) =>
      schema && view && !(schema === database && view === name)
        ? [{ database: schema, name: view }]
        : [],
    ),
    byName: true,
  }
}

/** How many routines, events and triggers `database` has, as far as the login sees. */
export async function readCounts(
  db: Driver,
  timeoutMs: number,
  database: string,
): Promise<{ routines: number; events: number; triggers: number }> {
  const ask = asker(db, timeoutMs)
  const count = async (table: string, column: string) =>
    namesOf(
      await ask(
        `SELECT ${column} FROM information_schema.${table} WHERE ${column} = ${hexLiteral(database)}`,
      ),
    ).filter((schema) => schema === database).length
  const [routines, events, triggers] = await Promise.all([
    count('ROUTINES', 'ROUTINE_SCHEMA'),
    count('EVENTS', 'EVENT_SCHEMA'),
    count('TRIGGERS', 'TRIGGER_SCHEMA'),
  ])
  return { routines, events, triggers }
}

/**
 * A table's rows: counted, up to 100,000 and within 5 seconds, else the server's guess. A count
 * the login may not make (no SELECT), or that takes longer, is the guess too.
 */
export async function countRows(
  db: Driver,
  database: string,
  table: string,
  guess: number | null,
): Promise<DropRows | null> {
  const about = guess === null ? null : { count: guess, exact: false }
  try {
    const [[counted] = []] = await asker(
      db,
      COUNT_MS,
    )(
      `SELECT COUNT(*) FROM (SELECT 1 FROM ${backtick(database)}.${backtick(table)} LIMIT ${COUNT_MOST + 1}) AS counted`,
    )
    const count = numberOf(counted ?? null)
    if (count === null || count > COUNT_MOST) return about
    return { count, exact: true }
  } catch {
    return about
  }
}

/** Whether a table has a row, as far as the login may read it; null where it can't tell. */
export async function hasRows(
  db: Driver,
  timeoutMs: number,
  database: string,
  table: string,
): Promise<boolean | null> {
  try {
    const rows = await asker(
      db,
      Math.min(timeoutMs, COUNT_MS),
    )(`SELECT 1 FROM ${backtick(database)}.${backtick(table)} LIMIT 1`)
    return rows.length > 0
  } catch {
    return null
  }
}

/** What a view is, as the server lists it: its definer, `user@host`, and its definition. */
export interface View {
  definer: string | null
  /** Empty, or null, where the login may not see it: MySQL shows it to its definer alone. */
  definition: string | null
  security: string | null
}

/** `database`'s view `name`, as the server lists it; null where it doesn't. */
export async function readView(
  db: Driver,
  timeoutMs: number,
  database: string,
  name: string,
): Promise<View | null> {
  const rows = await asker(
    db,
    timeoutMs,
  )(
    `SELECT TABLE_SCHEMA, TABLE_NAME, DEFINER, VIEW_DEFINITION, SECURITY_TYPE FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ${hexLiteral(database)} AND TABLE_NAME = ${hexLiteral(name)}`,
  )
  const row = rows.find(([schema, view]) => schema === database && view === name)
  return row
    ? { definer: row[2] ?? null, definition: row[3] ?? null, security: row[4] ?? null }
    : null
}

/**
 * What a drop names, as the server has it now, for its plan to be held to: what changes when
 * another takes its name, and not with its rows. A table's CREATE_TIME, which MySQL keeps across
 * a RENAME and MariaDB changes with it, and both when it is made again, with its columns; a
 * view's definition and columns; a database's tables, views, routines, events and triggers.
 */
export async function readIdentity(
  db: Driver,
  timeoutMs: number,
  kind: 'table' | 'view' | 'database',
  database: string,
  name?: string,
): Promise<string> {
  const ask = asker(db, timeoutMs)
  if (kind === 'database') {
    const [items, routines, events, triggers] = await Promise.all([
      readItems(db, timeoutMs, database),
      ask(
        `SELECT ROUTINE_SCHEMA, ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${hexLiteral(database)} ORDER BY ROUTINE_TYPE, ROUTINE_NAME`,
      ),
      ask(
        `SELECT EVENT_SCHEMA, EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${hexLiteral(database)} ORDER BY EVENT_NAME`,
      ),
      ask(
        `SELECT TRIGGER_SCHEMA, TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${hexLiteral(database)} ORDER BY TRIGGER_NAME`,
      ),
    ])
    const inIt = (rows: (string | null)[][]) =>
      rows.filter(([schema]) => schema === database).map(([, ...rest]) => rest)
    return JSON.stringify([
      items.map((item) => [item.type, item.name]),
      inIt(routines),
      inIt(events),
      inIt(triggers),
    ])
  }
  const [what, columns] = await Promise.all([
    kind === 'view'
      ? readView(db, timeoutMs, database, name!)
      : readItems(db, timeoutMs, database, name).then(
          (items) => items.find((item) => item.name === name)?.created ?? null,
        ),
    ask(
      `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${hexLiteral(database)} AND TABLE_NAME = ${hexLiteral(name!)} ORDER BY ORDINAL_POSITION`,
    ),
  ])
  return JSON.stringify([
    what,
    columns
      .filter(([schema, table]) => schema === database && table === name)
      .map(([, , ...rest]) => rest),
  ])
}

/** A table's or view's CREATE statement, as the server writes it; null where it won't. */
export async function readCreate(
  db: Driver,
  timeoutMs: number,
  kind: 'table' | 'view',
  database: string,
  name: string,
): Promise<string | null> {
  try {
    const [[, create] = []] = await asker(
      db,
      timeoutMs,
    )(`SHOW CREATE ${kind === 'view' ? 'VIEW' : 'TABLE'} ${backtick(database)}.${backtick(name)}`)
    return create ?? null
  } catch {
    return null
  }
}

/** Two names compared as the server compares them. */
export function sameName(ignoreCase: boolean): (a: string, b: string) => boolean {
  return ignoreCase ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b
}

function namesOf(rows: (string | null)[][]): string[] {
  return rows.flatMap(([listed]) => (listed === null || listed === undefined ? [] : [listed]))
}

function numberOf(value: string | null | undefined): number | null {
  const number = Number(value)
  return value === null || value === undefined || !Number.isSafeInteger(number) ? null : number
}
