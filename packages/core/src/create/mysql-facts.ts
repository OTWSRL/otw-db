import { hexLiteral, serverOf } from '../drivers/mysql.ts'
import { DbAdminError, QueryError } from '../errors.ts'
import type { GrantSettings } from '../import/grants.ts'
import type { Driver } from '../types.ts'
import type { UserFacts } from './mysql-sql.ts'
import type { CreateCollation } from './protocol.ts'

/*
 * What a create is built from, read from the server: through the driver's own `query` with read
 * access, since an import's connection drops the rows of what it runs. Each build reads them
 * afresh, so a run is built from what the server says then, not from what the dialog was shown.
 */

/** Rows read at most: the collations, the databases, the lines of the grants. */
const MOST_ROWS = 10_000
/** The server has no such setting: MariaDB, and MySQL before 8.0.16, have no partial_revokes. */
const UNKNOWN_VARIABLE = 1193
/** The table has no such column: MariaDB before 10.10 has no FULL_COLLATION_NAME. */
const UNKNOWN_COLUMN = 1054
/** How the server's settings are read, on MySQL 8.0.16 and later. */
const SETTINGS = 'SELECT @@GLOBAL.lower_case_table_names, @@GLOBAL.partial_revokes, CURRENT_ROLE()'
/** The server's own databases, which no list of the tool's holds. */
const SYSTEM = "('mysql', 'information_schema', 'performance_schema', 'sys')"
/** A database's own character set, with the most bytes a character of it takes (MAXLEN). */
const CHARACTER_SETS =
  'SELECT s.SCHEMA_NAME, s.DEFAULT_CHARACTER_SET_NAME, c.MAXLEN FROM information_schema.SCHEMATA s LEFT JOIN information_schema.CHARACTER_SETS c ON c.CHARACTER_SET_NAME = s.DEFAULT_CHARACTER_SET_NAME'
/** MariaDB's password checks that are on: each refuses a password sent as a hash. */
const VALIDATION =
  "SELECT PLUGIN_NAME FROM information_schema.PLUGINS WHERE PLUGIN_TYPE = 'PASSWORD VALIDATION' AND PLUGIN_STATUS = 'ACTIVE'"

/** What the server says of itself, for a create. */
export interface CreateFacts extends UserFacts {
  /** The server's own character set and collation, which a database takes unless told. */
  characterSet: string
  collation: string
  /** skip_name_resolve: `localhost` is a socket's alone. */
  skipNameResolve: boolean
  /**
   * explicit_defaults_for_timestamp, as a new session has it. Off, the server gives a TIMESTAMP
   * that takes no NULL, and has no default, one of its own.
   */
  explicitDefaults: boolean
  /** The SQL editor's session reads `\` as itself in a string: its sql_mode has NO_BACKSLASH_ESCAPES. */
  noBackslashEscapes: boolean
  /** The server's sql_mode, as a new session has it: a run's own. */
  sqlMode: string
  /**
   * sql_require_primary_key, as a new session has it: on, MySQL (8.0.13 and later) refuses a
   * table without a primary key. MariaDB has none.
   */
  requirePrimaryKey: boolean
  /**
   * sql_generate_invisible_primary_key, as a new session has it: on, MySQL (8.0.30 and later)
   * gives a table without a primary key one of its own, `my_row_id`. MariaDB has none.
   */
  invisiblePrimaryKey: boolean
  /**
   * Each database's own character set, by its name, where every one is listed: what a new
   * table's text takes there.
   */
  characterSets: ReadonlyMap<string, CharacterSet>
  /** Why the grants are null: what SHOW GRANTS was refused with. */
  unreadable?: string
}

/** A character set, and the most bytes one of its characters takes: utf8mb4's 4, latin1's 1. */
export interface CharacterSet {
  name: string
  bytes: number
}

/** Which databases a create's facts list: those of some names, ignoring case, or every one. */
export type Listed = { names: readonly string[] } | 'every'

/** The login's SHOW GRANTS, or why the server wouldn't say. */
export type GrantLines = { lines: string[]; why?: undefined } | { lines: null; why: string }

/**
 * Reads everything a create is built from, the grants with the rest: the databases the server
 * lists by the names asked, ignoring case, or every one but its own; who the tool's login is; and
 * on MariaDB, the password checks that are on.
 */
export async function readFacts(
  db: Driver,
  timeoutMs: number,
  listed: Listed = { names: [] },
): Promise<CreateFacts> {
  const ask = asker(db, timeoutMs)
  const [[version, characterSet, collation, user, currentUser, skip, explicit, mode, global] = []] =
    await ask(
      'SELECT VERSION(), @@character_set_server, @@collation_server, USER(), CURRENT_USER(), @@GLOBAL.skip_name_resolve, @@GLOBAL.explicit_defaults_for_timestamp, @@SESSION.sql_mode, @@GLOBAL.sql_mode',
    )
  const server = serverOf(version ?? '')
  const [
    settings,
    { schemata, characterSets },
    grants,
    collations,
    validation,
    requireKey,
    invisibleKey,
  ] = await Promise.all([
    settingsOf(ask),
    listed === 'every'
      ? everyIn(ask)
      : namedIn(ask, listed.names).then((schemata) => ({ schemata, characterSets: new Map() })),
    readGrants(db, timeoutMs),
    collationsOf(ask, server.product),
    server.product === 'MariaDB' ? validationOf(ask) : [],
    server.product === 'MariaDB' ? false : switchOf(ask, 'sql_require_primary_key'),
    server.product === 'MariaDB' ? false : switchOf(ask, 'sql_generate_invisible_primary_key'),
  ])
  return {
    ...server,
    characterSet: characterSet ?? '',
    collation: collation ?? '',
    user: user ?? '',
    currentUser: currentUser ?? '',
    skipNameResolve: skip === '1',
    explicitDefaults: explicit !== '0',
    noBackslashEscapes: (mode ?? '').split(',').includes('NO_BACKSLASH_ESCAPES'),
    sqlMode: global ?? '',
    requirePrimaryKey: requireKey,
    invisiblePrimaryKey: invisibleKey,
    validation,
    ...settings,
    schemata,
    characterSets,
    grants: grants.lines,
    ...(grants.why === undefined ? {} : { unreadable: grants.why }),
    collations,
  }
}

/**
 * What decides how the server reads the names in its grants, in one SELECT where it can: the
 * toolbar's New and the dialog read the grants with the same.
 */
export async function readSettings(db: Driver, timeoutMs: number): Promise<GrantSettings> {
  return settingsOf(asker(db, timeoutMs))
}

/**
 * The lines of the login's SHOW GRANTS. A refusal is not a failure here: what the grants would
 * have said is a help, and the dialog says why it can't give it.
 */
export async function readGrants(db: Driver, timeoutMs: number): Promise<GrantLines> {
  try {
    const rows = await asker(db, timeoutMs)('SHOW GRANTS')
    return { lines: rows.flatMap(([line]) => (line ? [line] : [])) }
  } catch (error) {
    if (!(error instanceof DbAdminError)) throw error
    return { lines: null, why: error.message }
  }
}

/** The databases the server lists by `name`, or by any of `names`, ignoring case, as it lists them. */
export async function readSchemata(
  db: Driver,
  timeoutMs: number,
  names: string | readonly string[],
): Promise<string[]> {
  return namedIn(asker(db, timeoutMs), typeof names === 'string' ? [names] : names)
}

/**
 * The tables and views `database` lists by `name`, ignoring case, as it lists them: a new table's
 * name taken, or the one made, read back. The names go as UTF-8 bytes, as the databases' do.
 */
export async function readTables(
  db: Driver,
  timeoutMs: number,
  database: string,
  name: string,
): Promise<string[]> {
  return namesOf(
    await asker(
      db,
      timeoutMs,
    )(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${hexLiteral(database)} AND LOWER(TABLE_NAME) = LOWER(${hexLiteral(name)})`,
    ),
  )
}

/**
 * `database`'s own character set, which a new table's text takes there; null where the server
 * doesn't say. Asked by its exact name, as it is listed.
 */
export async function readCharacterSet(
  db: Driver,
  timeoutMs: number,
  database: string,
): Promise<CharacterSet | null> {
  const rows = await asker(
    db,
    timeoutMs,
  )(`${CHARACTER_SETS} WHERE s.SCHEMA_NAME = ${hexLiteral(database)}`)
  // The catalog may compare names ignoring case: the row of this name exactly, where it is there.
  const [, name, bytes] = rows.find(([listed]) => listed === database) ?? rows[0] ?? []
  return characterSetOf(name, bytes)
}

/**
 * The server's collations in the order the Database form offers them: the server's own first,
 * then the others of its character set, then the rest by character set; each set's by name.
 */
export function collationsInOrder(facts: CreateFacts): CreateCollation[] {
  const rank = ({ name, characterSet }: CreateCollation) =>
    name === facts.collation ? 0 : characterSet === facts.characterSet ? 1 : 2
  // By code point, as the server's own names are ASCII: the same order whatever the locale.
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return [...facts.collations]
    .map(([name, characterSet]) => ({ name, characterSet }))
    .sort(
      (a, b) =>
        rank(a) - rank(b) || compare(a.characterSet, b.characterSet) || compare(a.name, b.name),
    )
}

/**
 * `name` as the server lists it: the one listed that is exactly it, else, where the server
 * compares names ignoring case (lower_case_table_names isn't 0), the one that is it so, which
 * the server keeps in its own way.
 */
export function asListed(
  listed: readonly string[],
  name: string,
  ignoreCase: boolean,
): string | undefined {
  const exact = listed.find((s) => s === name)
  if (exact !== undefined || !ignoreCase) return exact
  return listed.find((s) => s.toLowerCase() === name.toLowerCase())
}

type Ask = (sql: string) => Promise<(string | null)[][]>

function asker(db: Driver, timeoutMs: number): Ask {
  return async (sql) =>
    (await db.query(sql, { access: 'read', maxRows: MOST_ROWS, timeoutMs })).rows
}

/**
 * lower_case_table_names, partial_revokes and whether a role is active (MySQL reads grants
 * otherwise then). A server without partial_revokes, MariaDB or MySQL before 8.0.16, is asked
 * again without it: it reads names in grants as patterns, and its roles as MariaDB does.
 */
async function settingsOf(ask: Ask): Promise<GrantSettings> {
  try {
    const [[lowerCase, partialRevokes, role] = []] = await ask(SETTINGS)
    return {
      lowerCaseTableNames: Number(lowerCase ?? 0),
      partialRevokes: partialRevokes === '1',
      activeRoles: role !== null && role !== undefined && role !== 'NONE',
    }
  } catch (error) {
    if (!(error instanceof QueryError && error.details.errno === UNKNOWN_VARIABLE)) throw error
    const [[lowerCase] = []] = await ask('SELECT @@GLOBAL.lower_case_table_names')
    return {
      lowerCaseTableNames: Number(lowerCase ?? 0),
      partialRevokes: false,
      activeRoles: false,
    }
  }
}

/**
 * The databases listed by `names`, ignoring case: those rows alone, so that none is missed
 * however many the server has. The names go as UTF-8 bytes, whatever the session's quoting.
 */
async function namedIn(ask: Ask, names: readonly string[]): Promise<string[]> {
  if (!names.length) return []
  const lower = names.map((name) => `LOWER(${hexLiteral(name)})`)
  const where = lower.length === 1 ? `= ${lower[0]}` : `IN (${lower.join(', ')})`
  return namesOf(
    await ask(
      `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE LOWER(SCHEMA_NAME) ${where}`,
    ),
  )
}

/**
 * Every database the server lists but its own, in order: what a user's rows may grant on, and
 * a table be made in; and each one's character set.
 */
async function everyIn(
  ask: Ask,
): Promise<{ schemata: string[]; characterSets: Map<string, CharacterSet> }> {
  const rows = await ask(`${CHARACTER_SETS} WHERE s.SCHEMA_NAME NOT IN ${SYSTEM}`)
  const characterSets = new Map<string, CharacterSet>()
  for (const [name, set, bytes] of rows) {
    const found = characterSetOf(set, bytes)
    if (name !== null && name !== undefined && found !== null) characterSets.set(name, found)
  }
  // Sorted here, as the sidebar sorts them: the catalog's collation ignores case.
  return { schemata: namesOf(rows).sort(), characterSets }
}

/** A character set as the catalog lists it, or null where it says nothing of one. */
function characterSetOf(
  name: string | null | undefined,
  bytes: string | null | undefined,
): CharacterSet | null {
  const most = Number(bytes)
  return name && Number.isSafeInteger(most) && most >= 1 ? { name, bytes: most } : null
}

/**
 * One of MySQL's settings of what it makes of a table without a primary key, as a new session
 * takes it. A MySQL older than the setting (8.0.13 for the first, 8.0.30 for the second) is asked
 * in vain: it has it off.
 */
async function switchOf(
  ask: Ask,
  name: 'sql_require_primary_key' | 'sql_generate_invisible_primary_key',
): Promise<boolean> {
  try {
    const [[on] = []] = await ask(`SELECT @@GLOBAL.${name}`)
    return on === '1'
  } catch (error) {
    if (error instanceof QueryError && error.details.errno === UNKNOWN_VARIABLE) return false
    throw error
  }
}

function namesOf(rows: (string | null)[][]): string[] {
  return rows.flatMap(([listed]) => (listed === null || listed === undefined ? [] : [listed]))
}

/** MariaDB's password-validation plugins that are on, by name. */
async function validationOf(ask: Ask): Promise<string[]> {
  return namesOf(await ask(VALIDATION))
}

/**
 * The server's collations by name, each with its character set. MariaDB 10.10 and later list the
 * full name of one shared by several sets (`utf8mb4_uca1400_ai_ci`, of `uca1400_ai_ci`) in the
 * applicability table alone; before 10.10 that table has no full names (MDEV-27009), and every
 * collation is in COLLATIONS by its full name, as on MySQL.
 */
async function collationsOf(ask: Ask, product: string): Promise<Map<string, string>> {
  const everyName = 'SELECT COLLATION_NAME, CHARACTER_SET_NAME FROM information_schema.COLLATIONS'
  const rows =
    product === 'MariaDB'
      ? await ask(
          'SELECT FULL_COLLATION_NAME, CHARACTER_SET_NAME FROM information_schema.COLLATION_CHARACTER_SET_APPLICABILITY',
        ).catch((error: unknown) => {
          if (error instanceof QueryError && error.details.errno === UNKNOWN_COLUMN) {
            return ask(everyName)
          }
          throw error
        })
      : await ask(everyName)
  return new Map(
    rows.flatMap(([name, characterSet]) => (name && characterSet ? [[name, characterSet]] : [])),
  )
}
