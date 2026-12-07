import type { CreateColumnType, CreatePrivilege } from './protocol.ts'

/*
 * The fixed words the create builders write, by product and version: what a user may be granted
 * on a database, the types a table's column may have, and what the tool says for the server's
 * refusals of the statement that holds a password. Looked up in Maps, never in plain objects: a
 * name from a request is a key here.
 */

/** A database's privileges on MySQL 8.4, in phpMyAdmin's groups and order. GRANT OPTION is none. */
const MYSQL: readonly CreatePrivilege[] = [
  { name: 'SELECT', group: 'data' },
  { name: 'INSERT', group: 'data' },
  { name: 'UPDATE', group: 'data' },
  { name: 'DELETE', group: 'data' },
  { name: 'CREATE', group: 'structure' },
  { name: 'ALTER', group: 'structure' },
  { name: 'INDEX', group: 'structure' },
  { name: 'DROP', group: 'structure' },
  { name: 'CREATE TEMPORARY TABLES', group: 'structure' },
  { name: 'SHOW VIEW', group: 'structure' },
  { name: 'CREATE ROUTINE', group: 'structure' },
  { name: 'ALTER ROUTINE', group: 'structure' },
  { name: 'EXECUTE', group: 'structure' },
  { name: 'CREATE VIEW', group: 'structure' },
  { name: 'EVENT', group: 'structure' },
  { name: 'TRIGGER', group: 'structure' },
  { name: 'LOCK TABLES', group: 'administration' },
  { name: 'REFERENCES', group: 'administration' },
]

/** MariaDB's: MySQL's, DELETE HISTORY (system-versioned tables), and from 11.3 SHOW CREATE ROUTINE. */
function mariadb(version: string): CreatePrivilege[] {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  const showCreateRoutine = major > 11 || (major === 11 && minor >= 3)
  return [
    ...MYSQL.slice(0, 4),
    { name: 'DELETE HISTORY', group: 'data' },
    ...MYSQL.slice(4, 16),
    ...(showCreateRoutine ? [{ name: 'SHOW CREATE ROUTINE', group: 'structure' as const }] : []),
    ...MYSQL.slice(16),
  ]
}

/**
 * The longest user's name and host each server takes, in characters, as their grant tables have
 * them: MySQL 8.4's mysql.user has User char(32), MariaDB 11.4's mysql.global_priv char(128);
 * Host is char(255) on both. Both refuse a longer one with 1470.
 */
export function nameLimits(product: string): { user: number; host: number } {
  return { user: product === 'MariaDB' ? 128 : 32, host: 255 }
}

/** What a user may be granted on a database on this server, in the order the form shows them. */
export function privilegesOf(product: string, version: string): CreatePrivilege[] {
  return product === 'MariaDB' ? mariadb(version) : [...MYSQL]
}

/**
 * The tool's words for the server's refusals of CREATE USER, the one statement that holds a
 * password. The server's own message for some (1064 above all) quotes the statement near the
 * error, the password escaped and cut, so that no scrub can find it: it is never passed on.
 */
const PASSWORD_ERRORS: ReadonlyMap<number, string> = new Map([
  [1396, 'The server has a login of this name at this host already, or won’t make it.'],
  [1819, 'The password doesn’t meet the server’s password policy.'],
  [1044, 'Access denied: the login may not make this login.'],
  [1045, 'Access denied: the login may not make this login.'],
  [1227, 'Access denied: making a login needs CREATE USER, or INSERT on the mysql database.'],
  [
    1290,
    'The server runs with an option that stops this statement: read-only, or a strict password check, which refuses a hash.',
  ],
  [1470, 'The name or the host is longer than this server takes.'],
  [1524, 'The server hasn’t loaded the authentication plugin the password needs.'],
])

/** What the tool says of the server's refusal of a statement that holds a password, by its number. */
export function passwordError(errno: number): string {
  return PASSWORD_ERRORS.get(errno) ?? `The server refused it (error ${errno}).`
}

/** What the tool says when the statement that holds a password got no answer. */
export function passwordDoubt(errno: number): string {
  return errno === 1317
    ? 'It was stopped at the time limit: whether it ran isn’t known.'
    : 'No answer came: whether it ran isn’t known.'
}

/** A type as the Table form offers it, and where it is had: since which version of each product. */
interface TypeWord extends CreateColumnType {
  /** The first version of each product that has it; absent, a product that has none. */
  since: { MySQL?: Version; MariaDB?: Version }
}

type Version = readonly [number, number, number]

const ALWAYS = { MySQL: [5, 0, 0], MariaDB: [5, 0, 0] } as const
/** MySQL takes a default for TEXT, BLOB and JSON as an expression, `DEFAULT ('…')`, from 8.0.13. */
const EXPRESSION_DEFAULTS = { MySQL: [8, 0, 13], MariaDB: [10, 2, 1] } as const

const whole = (name: string): TypeWord => ({
  name,
  group: 'number',
  size: 'none',
  value: 'whole',
  since: ALWAYS,
})
const sized = (name: string, most: number, group: 'text' | 'binary'): TypeWord => ({
  name,
  group,
  size: 'length',
  most,
  value: 'string',
  since: ALWAYS,
})
const long = (name: string, group: 'text' | 'binary'): TypeWord => ({
  name,
  group,
  size: 'none',
  value: 'expression',
  unindexed: true,
  since: ALWAYS,
})
const time = (name: string, size: 'none' | 'fraction', now = false): TypeWord => ({
  name,
  group: 'time',
  size,
  value: 'string',
  ...(now ? { now: true as const } : {}),
  since: ALWAYS,
})

/**
 * The most bytes one column holds alone in a row: a row's 65,535, less 2 for its length and 1 for
 * its NULL. Both servers make a VARBINARY or a single-byte VARCHAR that long, and no longer: past
 * it MariaDB refuses the column (1074) and MySQL the row (1118), or, where sql_mode isn't strict,
 * both make it a TEXT or a BLOB unsaid. A VARCHAR in a character set of several bytes a character
 * holds fewer characters: the plan divides by its database's.
 */
export const COLUMN_BYTES = 65_532

/**
 * Every type the Table form offers, in its order. No BIT, whose values are no text a form can
 * take; no BOOLEAN, which is TINYINT; no spatial types; no display widths, which MySQL 8 drops.
 */
const TYPES: readonly TypeWord[] = [
  whole('TINYINT'),
  whole('SMALLINT'),
  whole('MEDIUMINT'),
  whole('INT'),
  whole('BIGINT'),
  { name: 'DECIMAL', group: 'number', size: 'precision', value: 'decimal', since: ALWAYS },
  { name: 'FLOAT', group: 'number', size: 'none', value: 'number', since: ALWAYS },
  { name: 'DOUBLE', group: 'number', size: 'none', value: 'number', since: ALWAYS },
  time('DATE', 'none'),
  time('TIME', 'fraction'),
  time('DATETIME', 'fraction', true),
  time('TIMESTAMP', 'fraction', true),
  time('YEAR', 'none'),
  sized('CHAR', 255, 'text'),
  sized('VARCHAR', COLUMN_BYTES, 'text'),
  long('TINYTEXT', 'text'),
  long('TEXT', 'text'),
  long('MEDIUMTEXT', 'text'),
  long('LONGTEXT', 'text'),
  { name: 'ENUM', group: 'text', size: 'values', value: 'member', since: ALWAYS },
  { name: 'SET', group: 'text', size: 'values', value: 'members', since: ALWAYS },
  sized('BINARY', 255, 'binary'),
  sized('VARBINARY', COLUMN_BYTES, 'binary'),
  long('TINYBLOB', 'binary'),
  long('BLOB', 'binary'),
  long('MEDIUMBLOB', 'binary'),
  long('LONGBLOB', 'binary'),
  {
    name: 'JSON',
    group: 'other',
    size: 'none',
    value: 'json',
    unindexed: true,
    since: { MySQL: [5, 7, 8], MariaDB: [10, 2, 7] },
  },
  { name: 'UUID', group: 'other', size: 'none', value: 'string', since: { MariaDB: [10, 7, 0] } },
  { name: 'INET4', group: 'other', size: 'none', value: 'string', since: { MariaDB: [10, 10, 1] } },
  { name: 'INET6', group: 'other', size: 'none', value: 'string', since: { MariaDB: [10, 5, 0] } },
]

/** Every type the tool knows, whatever the server, by name: what a request's type is checked against. */
export const COLUMN_TYPES: ReadonlyMap<string, CreateColumnType> = new Map(
  TYPES.map(({ since: _since, ...type }) => [type.name, type]),
)

/** The bits of each whole number's type: its range, signed or not. */
export const WHOLE_BITS: ReadonlyMap<string, number> = new Map([
  ['TINYINT', 8],
  ['SMALLINT', 16],
  ['MEDIUMINT', 24],
  ['INT', 32],
  ['BIGINT', 64],
])

/**
 * The types this server has, in the Table form's order, each as this version takes it: where the
 * server takes no default for TEXT, BLOB or JSON (MySQL before 8.0.13), their value is `none`.
 */
export function columnTypesOf(product: string, version: string): CreateColumnType[] {
  const at = versionOf(version)
  const key = product === 'MariaDB' ? 'MariaDB' : 'MySQL'
  const expressions = atLeast(at, EXPRESSION_DEFAULTS[key])
  return TYPES.flatMap(({ since, ...type }) => {
    const first = since[key]
    if (!first || !atLeast(at, first)) return []
    const expression = type.value === 'expression' || type.value === 'json'
    return [expression && !expressions ? { ...type, value: 'none' as const } : type]
  })
}

function versionOf(version: string): Version {
  const [major = 0, minor = 0, patch = 0] = version
    .split('.')
    .map((part) => parseInt(part, 10) || 0)
  return [major, minor, patch]
}

function atLeast(version: Version, first: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i]! !== first[i]!) return version[i]! > first[i]!
  }
  return true
}
