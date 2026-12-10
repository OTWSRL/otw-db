import type { CreateMay } from '../create/protocol.ts'

/*
 * What a MySQL or MariaDB login may do in a database, read from the lines of its SHOW GRANTS.
 * For the import dialog's check and the New dialog, which are a help and not a guard: the server
 * decides at each statement. Nothing of a line is passed on but the privileges' names: MariaDB
 * writes the login's password hash into the same line.
 */

/** A line of SHOW GRANTS that is about everything (`*.*`) or about databases by name. */
export interface Grant {
  /** A REVOKE: MySQL lists what was taken back, for one database, from a grant on everything. */
  revoke: boolean
  /** In the server's own words and capitals, such as `CREATE` and `LOCK TABLES`. */
  privileges: string[]
  /** The database as granted, which is a pattern (`_`, `%`, and `\` before either); null for `*.*`. */
  database: string | null
}

/** A privilege's name: words in capitals, one space between them. */
const PRIVILEGE = /^[A-Z_]+(?: [A-Z_]+)*$/

/** The quotes a server writes a name in: backticks, or double quotes under ANSI_QUOTES. */
const QUOTES: ReadonlySet<string> = new Set(['`', '"'])

/**
 * What one line of SHOW GRANTS grants or takes back, when it is about everything or a whole
 * database; null for any other line: a table's, a column's, a routine's, a role's, a proxy's.
 */
export function parseGrant(line: string): Grant | null {
  const read = readLine(line)
  return read && { revoke: read.revoke, privileges: read.privileges, database: read.database }
}

/** A line of SHOW GRANTS, and whom it is about. */
interface Line extends Grant {
  /** The user and host, or the role, after its TO or FROM; '' where they can't be read. */
  grantee: string
  /** Its grantee has no host: a role, as MariaDB lists one. */
  role: boolean
  /** It ends WITH GRANT OPTION: what it grants may be passed on. */
  grantOption: boolean
}

function readLine(line: string): Line | null {
  const revoke = line.startsWith('REVOKE ')
  if (!revoke && !line.startsWith('GRANT ')) return null
  const from = revoke ? 'REVOKE '.length : 'GRANT '.length
  const on = line.indexOf(' ON ', from)
  if (on === -1) return null
  // Names only. A list with a bracket or a quote in it is about columns, and what looks like
  // its ` ON ` may be inside a column's name: such a line is about one table, and not counted.
  const privileges = line
    .slice(from, on)
    .split(',')
    .map((name) => name.trim())
  if (!privileges.every((name) => PRIVILEGE.test(name))) return null
  const object = line.slice(on + ' ON '.length)
  if (object.startsWith('*.* ')) {
    return { revoke, privileges, database: null, ...granteeIn(object.slice('*.* '.length)) }
  }
  const named = quotedName(object)
  if (!named || !object.startsWith('.* ', named.end)) return null
  const grantee = granteeIn(object.slice(named.end + '.* '.length))
  return { revoke, privileges, database: named.name, ...grantee }
}

/**
 * Whom the rest of a line, `TO \`ana\`@\`%\`…` or `TO \`role\``, is about, as one string, and
 * whether it goes on WITH GRANT OPTION.
 */
function granteeIn(text: string): Pick<Line, 'grantee' | 'role' | 'grantOption'> {
  const to = /^(?:TO|FROM) /.exec(text)?.[0]
  if (!to) return { grantee: '', role: false, grantOption: false }
  const user = quotedName(text.slice(to.length))
  if (!user) return { grantee: '', role: false, grantOption: false }
  let after = text.slice(to.length + user.end)
  const host = after.startsWith('@') ? quotedName(after.slice(1)) : null
  if (host) after = after.slice(1 + host.end)
  return {
    grantee: JSON.stringify([user.name, host?.name ?? null]),
    role: host === null,
    grantOption: withGrantOption(wordsOf(after)),
  }
}

/** A line of SHOW GRANTS about one table or view, and what it grants on it as a whole. */
export interface TableGrant {
  /** Its privileges on the table, not those on some of its columns. */
  privileges: string[]
  /** The database's name as it is: a table's row has no pattern. */
  database: string
  table: string
}

/**
 * What a line grants on one table or view: its privileges there as a whole, as the server writes
 * them before those on columns or beside them (`SELECT (\`id\`), DROP`); null for any other line.
 * A column's name is read as a name, whatever it holds: a bracket, a comma, or ` ON `.
 */
export function parseTableGrant(line: string): TableGrant | null {
  if (!line.startsWith('GRANT ')) return null
  const privileges: string[] = []
  let at = 'GRANT '.length
  for (;;) {
    const name = /^[A-Z_]+(?: (?!ON )[A-Z_]+)*/.exec(line.slice(at))?.[0]
    if (!name) return null
    at += name.length
    if (line.startsWith(' (', at)) {
      // Some columns' privilege: not the table's.
      at = columnsEnd(line, at + ' ('.length)
      if (at === -1) return null
    } else privileges.push(name)
    if (line.startsWith(', ', at)) at += ', '.length
    else if (line.startsWith(' ON ', at)) break
    else return null
  }
  const object = line.slice(at + ' ON '.length)
  const database = quotedName(object)
  if (!database || object[database.end] !== '.') return null
  const table = quotedName(object.slice(database.end + 1))
  if (!table || !object.startsWith(' TO ', database.end + 1 + table.end)) return null
  return { privileges, database: database.name, table: table.name }
}

/** Where a list of columns' names in backticks that starts at `at` ends: after its `)`; -1 if it doesn't. */
function columnsEnd(line: string, at: number): number {
  for (let i = at; i < line.length; i++) {
    if (line[i] === ')') return i + 1
    if (line[i] === '`') {
      const name = quotedName(line.slice(i))
      if (!name) return -1
      i += name.end - 1
    }
  }
  return -1
}

/**
 * What the login holds on one table or view by the lines about that table alone, its own and its
 * roles', the grants read once for every table asked about. Names are compared as the server does:
 * exactly, or ignoring case where lower_case_table_names isn't 0.
 */
export function tableGrantsReader(
  grants: readonly string[],
  reading: GrantReading,
): (database: string, table: string) => ReadonlySet<string> {
  const fold = (name: string) => (reading.ignoreCase ? name.toLowerCase() : name)
  const key = (database: string, table: string) => JSON.stringify([fold(database), fold(table)])
  const held = new Map<string, Set<string>>()
  for (const line of grants) {
    const grant = parseTableGrant(line)
    if (!grant) continue
    const at = key(grant.database, grant.table)
    const privileges = held.get(at) ?? new Set<string>()
    for (const privilege of grant.privileges) privileges.add(privilege)
    held.set(at, privileges)
  }
  const none: ReadonlySet<string> = new Set()
  return (database, table) => held.get(key(database, table)) ?? none
}

/** Whether a table's privileges hold `privilege`, by its name or as ALL PRIVILEGES. */
export function tableAllows(privileges: ReadonlySet<string>, privilege: string): boolean {
  return privileges.has(privilege) || privileges.has(ALL)
}

/** Whether the words have WITH GRANT OPTION among them, as three of their own. */
function withGrantOption(words: readonly string[]): boolean {
  return words.some(
    (word, i) => word === 'WITH' && words[i + 1] === 'GRANT' && words[i + 2] === 'OPTION',
  )
}

/**
 * The words of what follows a line's grantee, its quoted strings and names left out: MariaDB
 * writes the password's hash, REQUIRE with a certificate's subject, and limits around WITH
 * GRANT OPTION, and a subject may hold those words.
 */
function wordsOf(text: string): string[] {
  const words: string[] = []
  let word = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char === "'" || char === '"' || char === '`') {
      if (word) words.push(word)
      word = ''
      i = quoteEnd(text, i)
    } else if (/\s/.test(char)) {
      if (word) words.push(word)
      word = ''
    } else word += char
  }
  if (word) words.push(word)
  return words
}

/** Where the quoted string or name that starts at `at` ends: its closing quote, or the end. */
function quoteEnd(text: string, at: number): number {
  const quote = text[at]
  for (let i = at + 1; i < text.length; i++) {
    if (quote !== '`' && text[i] === '\\') i += 1
    else if (text[i] === quote) {
      if (text[i + 1] !== quote) return i
      i += 1
    }
  }
  return text.length
}

/** The quoted name `text` starts with, and where it ends; null when it starts with none. */
function quotedName(text: string): { name: string; end: number } | null {
  const quote = text[0]
  if (quote === undefined || !QUOTES.has(quote)) return null
  let name = ''
  let at = 1
  for (;;) {
    const next = text.indexOf(quote, at)
    if (next === -1) return null
    name += text.slice(at, next)
    // A quote written twice is one quote of the name.
    if (text[next + 1] !== quote) return { name, end: next + 1 }
    name += quote
    at = next + 2
  }
}

/**
 * Whether a database's name fits the pattern a grant names: `_` is any one character, `%` any
 * run of them, and a backslash makes the next character itself. Names are compared as written.
 */
export function grantCovers(pattern: string, database: string): boolean {
  return fitsParts(partsOf(pattern), database)
}

/** One character of a grant's pattern: `_` any one, `%` any run, or the character itself. */
type Part = { any?: 'one' | 'run'; char?: string }

/** A grant's pattern, read once: `\\` makes the next character itself. */
function partsOf(pattern: string): Part[] {
  const parts: Part[] = []
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === '\\' && i + 1 < pattern.length) parts.push({ char: pattern[++i]! })
    else if (char === '_') parts.push({ any: 'one' })
    else if (char === '%') parts.push({ any: 'run' })
    else parts.push({ char })
  }
  return parts
}

/** Whether a database's name fits a pattern read by `partsOf`. */
function fitsParts(parts: readonly Part[], database: string): boolean {
  let p = 0
  let d = 0
  /** Where to go back to when the match fails after a `%`: it then takes one character more. */
  let run: { p: number; d: number } | null = null
  while (d < database.length) {
    const part = parts[p]
    if (part?.any === 'run') {
      run = { p: p + 1, d }
      p += 1
    } else if (part && (part.any === 'one' || part.char === database[d])) {
      p += 1
      d += 1
    } else if (run) {
      run = { p: run.p, d: run.d + 1 }
      p = run.p
      d = run.d
    } else return false
  }
  while (parts[p]?.any === 'run') p += 1
  return p === parts.length
}

/**
 * What the login may do in `database`, from the lines of its SHOW GRANTS: its privileges on
 * everything and on every pattern the name fits, less what a REVOKE for the database takes back.
 * `ALL PRIVILEGES` stands for them all, and stays whatever was taken back from it; `USAGE` is
 * no privilege, and is left out. Sorted.
 */
export function privilegesIn(grants: readonly string[], database: string): string[] {
  const may = new Set<string>()
  const taken = new Set<string>()
  for (const line of grants) {
    const grant = parseGrant(line)
    if (!grant) continue
    if (grant.database !== null && !grantCovers(grant.database, database)) continue
    for (const privilege of grant.privileges) (grant.revoke ? taken : may).add(privilege)
  }
  may.delete('USAGE')
  return [...may].filter((privilege) => !taken.has(privilege)).sort()
}

/** How the server reads the databases' names in its grants. */
export interface GrantReading {
  /**
   * MySQL's partial_revokes is on: a name in a grant is a database's name, with `_`, `%` and `\`
   * as they are, and no pattern.
   */
  literal: boolean
  /** lower_case_table_names isn't 0: the server compares names ignoring case. */
  ignoreCase: boolean
  /**
   * MySQL has a role active for the login. It then reads the privileges of the login and its
   * roles together, as SHOW GRANTS lists them under the login's name: a line whose name is the
   * database's own, else every pattern the name fits.
   */
  activeRoles: boolean
}

/** What the server says of itself that decides how it reads the names in its grants. */
export interface GrantSettings {
  partialRevokes: boolean
  /** 0: names as made, compared as written; 1: kept in small letters; 2: compared ignoring case. */
  lowerCaseTableNames: number
  /** MySQL has a role active for the login (CURRENT_ROLE() isn't NONE). */
  activeRoles: boolean
}

/** How the server reads the names in its grants, from what it says of itself. */
export function readingOf(settings: GrantSettings): GrantReading {
  return {
    literal: settings.partialRevokes,
    ignoreCase: settings.lowerCaseTableNames !== 0,
    activeRoles: settings.activeRoles,
  }
}

/** What a login has in one database: what is granted, and what a partial revoke took back there. */
export interface Privileges {
  granted: ReadonlySet<string>
  revoked: ReadonlySet<string>
}

const ALL = 'ALL PRIVILEGES'
/** Passing privileges on: held WITH GRANT OPTION, and never as a part of ALL PRIVILEGES. */
const GRANT_OPTION = 'GRANT OPTION'

/** Whether `privilege` is granted, by its name or as ALL PRIVILEGES, and not taken back. */
export function allows({ granted, revoked }: Privileges, privilege: string): boolean {
  const has = (set: ReadonlySet<string>) => set.has(privilege) || set.has(ALL)
  return has(granted) && !has(revoked)
}

/** Whether the login may pass `privilege` on: it holds it, and the grant option, there. */
export function passesOn(privileges: Privileges, privilege: string): boolean {
  return (
    privileges.granted.has(GRANT_OPTION) &&
    !privileges.revoked.has(GRANT_OPTION) &&
    allows(privileges, privilege)
  )
}

/**
 * What the login may do in `database`, as the server decides it: its privileges on everything,
 * and, of the lines about databases that fit the name, one for each grantee, the most specific
 * (see `specificity`), all grantees' together; less what a REVOKE for it takes back. Both servers
 * keep one row a grantee for a database and take the first that fits; MariaDB then adds the
 * active role's to the user's, and lists the role's lines under the role's name. MySQL with a
 * role active reads otherwise: see `activeRoles`.
 */
export function privilegesFor(
  grants: readonly string[],
  database: string,
  reading: GrantReading,
): Privileges {
  return grantsReader(grants, reading)(database)
}

/**
 * `privilegesFor` for one database after another, the grants read once: the lines that name one
 * database are found by that name, and only the patterns are tried on each. A login granted on
 * each of thousands of databases is read in that many steps, not that many squared.
 */
export function grantsReader(
  grants: readonly string[],
  reading: GrantReading,
): (database: string) => Privileges {
  const fold = (name: string) => (reading.ignoreCase ? name.toLowerCase() : name)
  const lines = grants.flatMap((line) => readLine(line) ?? [])
  const global = lines.filter((grant) => !grant.revoke && grant.database === null)
  /** The lines that name one database, by that name; the others, with their patterns read. */
  const named = new Map<string, number[]>()
  const patterns: { at: number; parts: Part[] }[] = []
  lines.forEach(({ database }, at) => {
    if (database === null) return
    const name = reading.literal ? database : onlyName(database)
    if (name === null) patterns.push({ at, parts: partsOf(fold(database)) })
    else named.set(fold(name), [...(named.get(fold(name)) ?? []), at])
  })
  return (database) => {
    const asked = fold(database)
    const fitting = [
      ...(named.get(asked) ?? []),
      ...patterns.filter(({ parts }) => fitsParts(parts, asked)).map(({ at }) => at),
    ]
      // In the order they are listed: of two as specific, the first is taken.
      .sort((a, b) => a - b)
      .map((at) => lines[at]!)
    const granted = fitting.filter((grant) => !grant.revoke)
    const chosen = [
      ...global,
      ...(reading.activeRoles ? namedElsePatterns(granted) : mostSpecific(granted, reading)),
    ]
    const may = new Set(chosen.flatMap((grant) => grant.privileges))
    may.delete('USAGE')
    if (chosen.some((grant) => grant.grantOption)) may.add(GRANT_OPTION)
    const taken = fitting.filter((grant) => grant.revoke)
    return { granted: may, revoked: new Set(taken.flatMap((grant) => grant.privileges)) }
  }
}

/**
 * The most the login may do in a database the server doesn't list, whatever its name: its
 * privileges on everything, and those of every line that may fit such a name (a pattern, or a
 * name none of `listed` has), all together, with nothing taken back. What one such database
 * gets by its name is never more, so what this can't pass on, no GRANT on a new database can.
 */
export function unlistedPrivileges(
  grants: readonly string[],
  listed: readonly string[],
  reading: GrantReading,
): Privileges {
  const fold = (name: string) => (reading.ignoreCase ? name.toLowerCase() : name)
  const there = new Set(listed.map(fold))
  const fitting = grants
    .flatMap((line) => readLine(line) ?? [])
    .filter(({ revoke, database }) => {
      if (revoke) return false
      if (database === null) return true
      const name = reading.literal ? database : onlyName(database)
      return name === null || !there.has(fold(name))
    })
  const may = new Set(fitting.flatMap((grant) => grant.privileges))
  may.delete('USAGE')
  if (fitting.some((grant) => grant.grantOption)) may.add(GRANT_OPTION)
  return { granted: may, revoked: new Set() }
}

/** The one name a grant's pattern fits, where it has no wildcard: `shop\\_eu` is `shop_eu`. */
function onlyName(pattern: string): string | null {
  const parts = partsOf(pattern)
  return parts.every((part) => part.char !== undefined)
    ? parts.map((part) => part.char).join('')
    : null
}

/**
 * Each grantee's most specific line of `fitting`; of two as specific, the one listed first. The
 * roles are one grantee: MariaDB merges a role granted inside the active role into it before it
 * takes the most specific line.
 */
function mostSpecific(fitting: readonly Line[], reading: GrantReading): Line[] {
  const chosen = new Map<string, Line>()
  for (const line of fitting) {
    const grantee = line.role ? ROLES : line.grantee
    const held = chosen.get(grantee)
    if (!held || specificity(line.database!, reading) > specificity(held.database!, reading)) {
      chosen.set(grantee, line)
    }
  }
  return [...chosen.values()]
}

/** Where every role's lines are taken together: no user's grantee is this. */
const ROLES = 'roles'

/**
 * MySQL with a role active: the lines whose name is the database's own, with no wildcard and no
 * backslash in it, where there are any; else every line of `fitting`.
 */
function namedElsePatterns(fitting: readonly Line[]): Line[] {
  const named = fitting.filter((line) => !/[_%\\]/.test(line.database!))
  return named.length ? named : [...fitting]
}

/** What a name with no wildcard counts as: above every pattern, as the server's sort has it. */
const NAMED = 128
/** The most a pattern counts as, however long it is before its first wildcard. */
const LONGEST = 127
/** What a lone `%` counts as: below every other pattern. */
const ANY = 1
const UTF8 = new TextEncoder()

/**
 * How specific a grant's name is, as both servers sort a grantee's lines (`get_sort`): a name
 * with no wildcard first; then patterns by how many bytes come before their first wildcard, a
 * backslash counted, and 2, the longest first; a lone `%` last, at 1. So `%\_xy` and `_b` (2)
 * come before `%`.
 */
function specificity(name: string, reading: GrantReading): number {
  if (reading.literal) return NAMED
  if (name === '%') return ANY
  for (let i = 0; i < name.length; i++) {
    if (name[i] === '\\') i += 1
    else if (name[i] === '_' || name[i] === '%') {
      return Math.min(UTF8.encode(name.slice(0, i)).length + 2, LONGEST)
    }
  }
  return NAMED
}

/**
 * What the login may make, from its SHOW GRANTS: a database with CREATE on everything, on a
 * pattern of names, or on a name exactly that none of `listed` (the databases the server lists)
 * is yet, which it may create by that name; a user with CREATE USER, or INSERT on everything,
 * which writes the server's grant tables; a table with CREATE anywhere.
 */
export function createMay(
  grants: readonly string[],
  reading: GrantReading,
  listed: readonly string[] = [],
): CreateMay {
  const lines = grants.flatMap((line) => parseGrant(line) ?? [])
  const global = globalOf(lines)
  const names = creatableNames(grants, reading)
  return {
    database: names === null || unlistedOf(names, listed, reading).length > 0,
    user: allows(global, 'CREATE USER') || allows(global, 'INSERT'),
    table: allows(global, 'CREATE') || createsIn(lines).length > 0,
  }
}

/**
 * The databases' names the login may create by its grants, where its CREATE is on names exactly
 * and on no pattern or everything: each such name, as the server reads it (`shop\_eu` is
 * `shop_eu`, unless partial_revokes is on), once. The server lets a login create a database it
 * holds CREATE on. Null where it may create others: CREATE on everything, or on a pattern.
 */
export function creatableNames(grants: readonly string[], reading: GrantReading): string[] | null {
  const lines = grants.flatMap((line) => parseGrant(line) ?? [])
  if (allows(globalOf(lines), 'CREATE')) return null
  const names: string[] = []
  for (const { database } of createsIn(lines)) {
    const name = reading.literal ? database! : onlyName(database!)
    if (name === null) return null
    // The server's own: the tool makes none of those, whatever the grants.
    if (SERVER_OWN.has(name.toLowerCase()) || names.includes(name)) continue
    names.push(name)
  }
  return names
}

/** The server's own databases, by their names in small letters: the tool makes and drops none of them. */
export const SERVER_OWN: ReadonlySet<string> = new Set([
  'mysql',
  'sys',
  'information_schema',
  'performance_schema',
])

/** Of `names`, those none of `listed` is, as the server compares names. */
export function unlistedOf(
  names: readonly string[],
  listed: readonly string[],
  reading: GrantReading,
): string[] {
  const fold = (name: string) => (reading.ignoreCase ? name.toLowerCase() : name)
  const there = new Set(listed.map(fold))
  return names.filter((name) => !there.has(fold(name)))
}

/** What the login holds on everything. */
function globalOf(lines: readonly Grant[]): Privileges {
  return {
    granted: new Set(
      lines.filter((g) => !g.revoke && g.database === null).flatMap((g) => g.privileges),
    ),
    revoked: new Set(),
  }
}

/** The lines that grant CREATE, or ALL PRIVILEGES, on databases by name or pattern. */
function createsIn(lines: readonly Grant[]): Grant[] {
  return lines.filter(
    (g) =>
      !g.revoke &&
      g.database !== null &&
      (g.privileges.includes('CREATE') || g.privileges.includes(ALL)),
  )
}
