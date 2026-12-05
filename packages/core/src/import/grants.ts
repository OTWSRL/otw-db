/*
 * What a MySQL or MariaDB login may do in a database, read from the lines of its SHOW GRANTS.
 * For the import dialog's check, which is a help and not a guard: the server decides at each
 * statement. Nothing of a line is passed on but the privileges' names: MariaDB writes the
 * login's password hash into the same line.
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
  if (object.startsWith('*.* ')) return { revoke, privileges, database: null }
  const named = quotedName(object)
  if (!named || !object.startsWith('.* ', named.end)) return null
  return { revoke, privileges, database: named.name }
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
  const parts: { any?: 'one' | 'run'; char?: string }[] = []
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === '\\' && i + 1 < pattern.length) parts.push({ char: pattern[++i]! })
    else if (char === '_') parts.push({ any: 'one' })
    else if (char === '%') parts.push({ any: 'run' })
    else parts.push({ char })
  }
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
