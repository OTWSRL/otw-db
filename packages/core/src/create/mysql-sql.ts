import { createHash } from 'node:crypto'
import { DbAdminError } from '../errors.ts'
import { backtick } from '../drivers/mysql.ts'
import {
  allows,
  createMay,
  passesOn,
  privilegesFor,
  readingOf,
  type GrantSettings,
} from '../import/grants.ts'
import { nameLimits, privilegesOf } from './mysql-words.ts'
import type { CreateDatabase, CreateGrant, CreateNote, CreateUser } from './protocol.ts'

/*
 * The statements the New dialog's forms become, written here from their fields: a name in
 * backticks, and words (a collation, its character set) as the server's own rows spell them.
 * Pure: what the server holds comes in as facts. Loaded on the first create request.
 */

/** The longest name MySQL gives a database, a table or a column, in characters. */
export const NAME_CHARS = 64
const DATABASE_NAME_CHARS = NAME_CHARS
/** The longest user's name and host any server takes; MySQL's names are shorter, `planUser` says. */
const { user: USER_NAME_CHARS, host: HOST_CHARS } = nameLimits('MariaDB')
/** A host as the form takes one: a name, an IPv4 or IPv6 address, a netmask or CIDR, `%` and `_`. */
const HOST = /^[A-Za-z0-9._%:/-]+$/
/** The server's own logins: `mysql.sys`, `mysql.session`, `mysql.infoschema`, `mariadb.sys`. */
const SYSTEM_LOGIN = /^(?:mysql|mariadb)\./i
/** The most databases a new user is granted on in one go. */
const GRANT_ROWS = 16
/** The longest password the tool sends, in characters. */
const PASSWORD_CHARS = 128
/** What a statement shown or logged has where its password goes: both servers refuse it (1064). */
export const PASSWORD_SHOWN = '<password>'
/** The server's own databases, by their names in small letters: the tool makes none of these. */
export const SYSTEM_DATABASES: ReadonlySet<string> = new Set([
  'mysql',
  'sys',
  'information_schema',
  'performance_schema',
])
/**
 * Characters a name never holds: control characters, format characters, which change how text
 * around them reads or show as nothing (bidirectional marks and overrides, zero-width spaces and
 * joiners, the soft hyphen, the byte order mark), and the rest Unicode says to show as nothing
 * (variation selectors, Hangul fillers). Two names that look the same would be two databases.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u
/** A space of any width at either end, a no-break space too: a name that looks like another. */
const SPACE_AT_END = /^\p{Zs}|\p{Zs}$/u
/** A character beyond the Basic Multilingual Plane, or half of one: the server's names are utf8mb3. */
const BEYOND_BMP = /[\u{10000}-\u{10ffff}]|\p{Cs}/u
/** MariaDB reads a name after this as a file's name, as it was before names were encoded. */
const FILE_NAME = /^#mysql50#/i
/** A collation's or a character set's name, as the server's rows have them. */
const WORD = /^[a-z0-9_]+$/

/**
 * What a database's statement and its Review are made from: what the server says of itself, and
 * how it reads the names in its grants (partial_revokes, lower_case_table_names, active roles).
 */
export interface DatabaseFacts extends GrantSettings {
  /** The server's collations by name, each with its character set. */
  collations: ReadonlyMap<string, string>
  /** The databases the server lists by the name asked for, ignoring case. */
  schemata: readonly string[]
  /** The login's SHOW GRANTS; null when the server wouldn't say. */
  grants: readonly string[] | null
}

/**
 * The Database form's fields, checked: refuses (400) a name the tool won't send. The collation
 * is only taken as text here; `planDatabase` looks it up among the server's.
 */
export function databaseMake(make: Record<string, unknown>): CreateDatabase {
  const { name, collation } = make
  if (typeof name !== 'string') throw bad('"make.name" is the database’s name.')
  if (typeof collation !== 'string')
    throw bad('"make.collation" is one of the server’s collations.')
  refuseDatabaseName(name)
  return { kind: 'database', name, collation }
}

/** Refuses (400) a name the tool makes no database of. */
function refuseDatabaseName(name: string): void {
  refuseName(name, 'A database’s name', DATABASE_NAME_CHARS)
  if (SYSTEM_DATABASES.has(name.toLowerCase())) {
    throw bad(`"${name}" is one of the server’s own databases: the tool makes none of those.`)
  }
  if (FILE_NAME.test(name)) {
    throw bad('A name that starts with #mysql50# is a file’s name to MariaDB, not a database’s.')
  }
}

/**
 * The statement that makes the database, and what the Review says of it: where the server is
 * likely to refuse it, by its own list of databases and the login's grants. Never IF NOT EXISTS:
 * a name that is taken is the server's to refuse, and nothing of the other database changes.
 */
export function planDatabase(
  make: CreateDatabase,
  facts: DatabaseFacts,
): { statements: string[]; notes: CreateNote[] } {
  const collation = make.collation.toLowerCase()
  const characterSet = facts.collations.get(collation)
  if (characterSet === undefined || !WORD.test(collation) || !WORD.test(characterSet)) {
    throw bad(`The server has no collation "${make.collation}".`)
  }
  const statement = `CREATE DATABASE ${backtick(make.name)} CHARACTER SET ${characterSet} COLLATE ${collation}`
  return { statements: [statement], notes: databaseNotes(make.name, facts) }
}

function databaseNotes(name: string, facts: DatabaseFacts): CreateNote[] {
  const ignoreCase = facts.lowerCaseTableNames !== 0
  const same = (listed: string) =>
    ignoreCase ? listed.toLowerCase() === name.toLowerCase() : listed === name
  const taken = facts.schemata.find(same)
  const notes: CreateNote[] = []
  if (taken !== undefined) {
    notes.push({ message: `The server lists a database named "${taken}" already.`, refusal: true })
  }
  if (facts.lowerCaseTableNames === 1 && name !== name.toLowerCase()) {
    notes.push({
      message: `This server keeps databases’ names in lower case: it lists this one as "${name.toLowerCase()}".`,
    })
  }
  if (facts.grants === null) {
    notes.push({
      message: 'The login’s grants couldn’t be read: whether the server takes it isn’t known.',
    })
  } else {
    if (!allows(privilegesFor(facts.grants, name, readingOf(facts)), 'CREATE')) {
      notes.push({
        message: `By its grants, the login may not create a database named "${name}".`,
        refusal: true,
      })
    }
  }
  return notes
}

/**
 * What a user's statements and Review are made from: a database's facts, and what the server
 * and the tool's own login are.
 */
export interface UserFacts extends DatabaseFacts {
  /** `MySQL` or `MariaDB`. */
  product: string
  version: string
  /** USER(): the name the tool signed in with, `@`, the host the server sees it come from. */
  user: string
  /** CURRENT_USER(): the account the server took it for. */
  currentUser: string
  /** MariaDB's active password-validation plugins, by name: none, or none known, on MySQL. */
  validation: readonly string[]
}

/** Where a user's password goes: the statement at `at`, which is `head`, a space, and it. */
export interface Secret {
  at: number
  head: string
  /** MariaDB's mysql_native_password hash goes, and not the text. */
  hash: boolean
}

/**
 * The User form's fields, checked: refuses (400) what the tool won't send, before the server is
 * asked anything. What depends on the server (the length MySQL takes, the databases it lists, its
 * privileges, the tool's own login) `planUser` checks.
 */
export function userMake(make: Record<string, unknown>): CreateUser {
  const { name, host, database = false, grants = [] } = make
  if (typeof name !== 'string') throw bad('"make.name" is the user’s name.')
  if (typeof host !== 'string') {
    throw bad(
      '"make.host" is where the user signs in from: a host’s name, an address or a pattern.',
    )
  }
  if (typeof database !== 'boolean') throw bad('"make.database" is true or false.')
  if (!Array.isArray(grants)) throw bad('"make.grants" is a list of { database, privileges }.')
  refuseName(name, 'A user’s name', USER_NAME_CHARS)
  if (SYSTEM_DATABASES.has(name.toLowerCase())) {
    throw bad(`"${name}" is one of the server’s own names: the tool makes no login of it.`)
  }
  if (SYSTEM_LOGIN.test(name)) {
    throw bad(`"${name}" is named like the server’s own logins: the tool makes no such login.`)
  }
  refuseHost(host)
  if (database) refuseDatabaseName(name)
  if (grants.length > GRANT_ROWS) throw bad(`A user takes ${GRANT_ROWS} databases’ grants at most.`)
  const rows = grants.map(grantRow)
  const seen = new Set<string>()
  for (const row of rows) {
    if (database && row.database === name) {
      throw bad(
        `"${name}" is the new database of the user’s name, which has every privilege already.`,
      )
    }
    if (seen.has(row.database)) throw bad(`"${row.database}" is in two rows: one row a database.`)
    seen.add(row.database)
  }
  return { kind: 'user', name, host, database, grants: rows }
}

/** One row of a user's grants, its shape checked; its privileges' names `planUser` looks up. */
function grantRow(row: unknown): CreateGrant {
  const { database, privileges } = (row ?? {}) as { database?: unknown; privileges?: unknown }
  if (
    typeof database !== 'string' ||
    !Array.isArray(privileges) ||
    !privileges.every((name) => typeof name === 'string')
  ) {
    throw bad('Each row is { database, privileges }: a database’s name, and the privileges’ names.')
  }
  refuseName(database, 'A database’s name', DATABASE_NAME_CHARS)
  if (SYSTEM_DATABASES.has(database.toLowerCase())) {
    throw bad(
      `"${database}" is one of the server’s own databases: the tool grants nothing on those.`,
    )
  }
  if (!privileges.length) throw bad('Each row grants one privilege at least.')
  const named = privileges as string[]
  const twice = named.find((name, i) => named.indexOf(name) !== i)
  if (twice !== undefined) throw bad(`"${twice}" is in a row twice.`)
  return { database, privileges: [...named] }
}

/** Refuses (400) a host the form wouldn't offer: empty, too long, or with more than a host's characters. */
function refuseHost(host: string): void {
  if (!host) throw bad('A host can’t be empty.')
  if (host.length > HOST_CHARS) throw bad(`A host is ${HOST_CHARS} characters at most.`)
  if (!HOST.test(host)) {
    throw bad('A host is a name, an address or a pattern: letters, digits and . - _ % : / only.')
  }
}

/**
 * The password sent with a user's run, checked: refuses (400) one that is empty, longer than 128
 * characters, holds a control character, or isn't text a server can take (half a character).
 */
export function passwordOf(value: unknown): string {
  if (typeof value !== 'string') throw bad('"password" is the new user’s password, as text.')
  if (!value) throw bad('The password can’t be empty.')
  if (/\p{Cs}/u.test(value)) throw bad('The password isn’t text: it holds half a character.')
  if (/\p{Cc}/u.test(value)) throw bad('The password can’t hold control characters.')
  if ([...value].length > PASSWORD_CHARS) {
    throw bad(`The password is ${PASSWORD_CHARS} characters at most.`)
  }
  return value
}

/**
 * A user's statements, and what the Review says of them: CREATE USER first, so that its usual
 * refusals (the login exists, the password policy) leave nothing made; then the database of its
 * name; on MariaDB, NO_AUTO_CREATE_USER added to the session, so that a GRANT never makes a
 * login of its own; then the GRANTs. Never IF NOT EXISTS or OR REPLACE: a login or a database
 * that is there is the server's to refuse, and stays as it was.
 *
 * The password is `<password>` in what is shown: `secret` says where the run puts it.
 */
export function planUser(
  make: CreateUser,
  facts: UserFacts,
): { statements: string[]; notes: CreateNote[]; secret: Secret } {
  refuseForServer(make, facts)
  const table = new Map(privilegesOf(facts.product, facts.version).map((p, i) => [p.name, i]))
  const literal = facts.partialRevokes
  const account = `${backtick(make.name)}@${backtick(make.host)}`
  const mariadb = facts.product === 'MariaDB'
  const hash = mariadb && facts.validation.length === 0
  const head = `CREATE USER ${account} IDENTIFIED BY${hash ? ' PASSWORD' : ''}`
  const statements = [`${head} ${PASSWORD_SHOWN}`]
  if (make.database) statements.push(`CREATE DATABASE ${backtick(make.name)}`)
  const grants = [
    ...(make.database
      ? [`GRANT ALL PRIVILEGES ON ${grantName(make.name, literal)}.* TO ${account}`]
      : []),
    ...make.grants.map(
      (row) =>
        `GRANT ${privilegeList(row.privileges, table)} ON ${grantName(row.database, literal)}.* TO ${account}`,
    ),
  ]
  if (mariadb && grants.length) {
    statements.push("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER')")
  }
  statements.push(...grants)
  return { statements, notes: userNotes(make, facts, table), secret: { at: 0, head, hash } }
}

/** Refuses (400) what this server takes from no one, or what would lock the tool's own login out. */
function refuseForServer(make: CreateUser, facts: UserFacts): void {
  const most = nameLimits(facts.product).user
  if (make.name.length > most) {
    throw bad(`A user’s name is ${most} characters at most on ${facts.product}.`)
  }
  const own = [facts.user, facts.currentUser].map((account) =>
    account.slice(0, account.lastIndexOf('@')),
  )
  if (own.includes(make.name)) {
    throw bad(
      `"${make.name}" is the name this connection signs in with: a login of that name at another host would take the tool’s own connections from there, and lock it out.`,
    )
  }
  const table = new Set(privilegesOf(facts.product, facts.version).map((p) => p.name))
  for (const row of make.grants) {
    if (!facts.schemata.includes(row.database)) {
      throw bad(`The server lists no database "${row.database}" to grant on.`)
    }
    const unknown = row.privileges.find((name) => !table.has(name))
    if (unknown !== undefined) {
      throw bad(`This server grants no "${unknown}" on a database here.`)
    }
  }
}

/** The privileges' names in the table's order; ALL PRIVILEGES where they are all of it. */
function privilegeList(names: readonly string[], table: ReadonlyMap<string, number>): string {
  if (names.length === table.size) return 'ALL PRIVILEGES'
  return [...names].sort((a, b) => table.get(a)! - table.get(b)!).join(', ')
}

/**
 * A database's name as a GRANT takes it. Both servers read it as a pattern (`_` any character,
 * `%` any run, `\` the next as itself), so `\`, `_` and `%` are escaped, the backslash first:
 * unescaped, `shop_eu` grants on `shopXeu` too. MySQL with partial_revokes on reads it as a
 * name: it goes as it is, where an escaped `shop\_eu` would grant on that name, backslash and
 * all, and so on nothing.
 */
export function grantName(name: string, literal: boolean): string {
  if (literal) return backtick(name)
  return backtick(name.replaceAll('\\', '\\\\').replace(/[_%]/g, '\\$&'))
}

/**
 * The statement that holds the password, as it is sent: its head, and the password as a string
 * the session reads as written (NO_BACKSLASH_ESCAPES or not), or as MariaDB's hash. Never shown
 * and never logged.
 */
export function sentStatement(
  secret: Secret,
  password: string,
  noBackslashEscapes: boolean,
): string {
  if (secret.hash) return `${secret.head} '${nativeHash(password)}'`
  const escaped = noBackslashEscapes ? password : password.replaceAll('\\', '\\\\')
  return `${secret.head} '${escaped.replaceAll("'", "''")}'`
}

/** MariaDB's mysql_native_password hash: `*` and SHA1(SHA1(the password's UTF-8)), in capitals. */
export function nativeHash(password: string): string {
  const once = createHash('sha1').update(password, 'utf8').digest()
  return `*${createHash('sha1').update(once).digest('hex').toUpperCase()}`
}

/** What the Review says of a user's statements: where the server is likely to refuse, and why. */
function userNotes(
  make: CreateUser,
  facts: UserFacts,
  table: ReadonlyMap<string, number>,
): CreateNote[] {
  const notes: CreateNote[] = []
  if (facts.product === 'MariaDB') {
    notes.push({
      message: facts.validation.length
        ? `This MariaDB checks passwords (${facts.validation.join(', ')}), and a check refuses a hash: the password goes as text, and the server’s logs keep it (its binary log, general log and process list).`
        : 'MariaDB is sent the password’s mysql_native_password hash, not the password: its logs and replicas get the hash alone.',
    })
  }
  if (facts.grants === null) {
    notes.push({
      message: 'The login’s grants couldn’t be read: whether the server takes it isn’t known.',
    })
    return notes
  }
  const reading = readingOf(facts)
  if (!createMay(facts.grants, reading).user) {
    notes.push({
      message:
        'By its grants, the login may not make logins: that takes CREATE USER, or INSERT on everything.',
      refusal: true,
    })
  }
  if (make.database) {
    notes.push(...databaseNotes(make.name, facts))
    const there = privilegesFor(facts.grants, make.name, reading)
    if (![...table.keys()].every((name) => passesOn(there, name))) {
      notes.push({
        message: `By its grants, the login may not pass on every privilege on "${make.name}".`,
        refusal: true,
      })
    }
  }
  for (const row of make.grants) {
    const there = privilegesFor(facts.grants, row.database, reading)
    const kept = row.privileges.filter((name) => !passesOn(there, name))
    if (kept.length) {
      notes.push({
        message: `By its grants, the login may not pass on ${privilegeList(kept, table)} on "${row.database}".`,
        refusal: true,
      })
    }
  }
  const wild = [make.name, ...make.grants.map((row) => row.database)].filter(
    (name, i) => (i > 0 || make.database) && /[_%]/.test(name),
  )
  if (facts.partialRevokes && wild.length) {
    notes.push({
      message: `partial_revokes is on, so each database’s name is granted as it is. Should it be turned off, the \`_\` and \`%\` in ${wild.join(', ')} become wildcards, and these grants cover other databases too (shop_eu would cover shopXeu).`,
    })
  }
  return notes
}

/**
 * Refuses (400) a name the tool won't send, whatever the server would make of it: one that is
 * empty, longer than `most` characters or ends in a space, which MySQL refuses; one with a
 * character beyond the BMP, which its names can't hold; or one with characters nobody can see,
 * or a space of any kind at either end.
 */
export function refuseName(name: string, what: string, most: number): void {
  if (!name) throw bad(`${what} can’t be empty.`)
  if (BEYOND_BMP.test(name)) {
    throw bad(
      `${what} can’t hold a character beyond the Basic Multilingual Plane (an emoji, say): MySQL keeps names in utf8mb3.`,
    )
  }
  if (UNSEEN.test(name)) {
    throw bad(
      `${what} can’t hold control, formatting or invisible characters (bidirectional marks, zero-width spaces, soft hyphens): they can’t be told apart, or read.`,
    )
  }
  if (name.length > most) throw bad(`${what} is ${most} characters at most.`)
  if (SPACE_AT_END.test(name)) throw bad(`${what} can’t start or end with a space.`)
}

export function bad(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'bad-request')
}
