import type { SplitMode } from './lex.ts'

/*
 * What a statement of an import file is, by its first words: its kind, and the table or the
 * database those words name. For the summary a person reads before the import starts.
 *
 * A help, never a guard. It knows the common forms and no more, and of a statement only what
 * it makes, changes, drops, renames, locks or calls, where the statement's own words name that:
 * - the one table of an INSERT, a REPLACE, a TRUNCATE, a LOAD DATA, a CREATE or DROP INDEX;
 * - every table of a DROP TABLE, a DROP VIEW, a RENAME TABLE, a LOCK TABLES, an OPTIMIZE,
 *   ANALYZE or REPAIR TABLE, and those an UPDATE or a DELETE joins;
 * - the table of an ALTER TABLE, with the one it is renamed to or swaps a partition with;
 * - the view, trigger, routine, event or sequence a CREATE, an ALTER or a DROP is about, and the
 *   routine a CALL runs;
 * - the database of a USE, and of a CREATE, DROP or ALTER DATABASE.
 * Of MariaDB's SET STATEMENT … FOR, it reads the statement after FOR, which is what runs; of a
 * statement after WITH and its common table expressions, that statement.
 * It doesn't look at what a statement only reads or points at (a SELECT anywhere, the table a
 * foreign key or a LIKE names, what a GRANT is on), nor into the body of a trigger, a routine
 * or an event, nor into a block of statements (BEGIN NOT ATOMIC, IF), nor into text that a
 * PREPARE or an EXECUTE runs. So it can miss a table, and call a statement by a kind the server
 * won't run it as. Nothing may be allowed or refused on its word: the server runs the file as
 * the connection's login, whatever this says of it.
 *
 * Spaces, comments and the marks of executable comments are read as lex.ts reads them, which is
 * as the server does: a statement here is one that the splitter cut. A comment that runs by the
 * server's version is read as the server of that version reads it: left out when its version is
 * above the server's, and so that the statement is what stands after it.
 */

/**
 * Every kind a statement can be read as, `other` for all it doesn't know. Two are about the
 * whole server and no database: `account` (users, roles, grants and passwords) and `set-global`
 * (a SET whose first variable is the server's own, GLOBAL or PERSIST).
 */
export const STATEMENT_KINDS = [
  'create-table',
  'drop-table',
  'alter-table',
  'truncate',
  'insert',
  'replace',
  'update',
  'delete',
  'create-view',
  'drop-view',
  'create-trigger',
  'create-procedure',
  'create-function',
  'create-event',
  'lock-tables',
  'unlock-tables',
  'start-transaction',
  'commit',
  'set',
  'set-global',
  'use',
  'create-database',
  'drop-database',
  'alter-database',
  'create-index',
  'drop-index',
  'xa',
  'account',
  'other',
] as const

export type StatementKind = (typeof STATEMENT_KINDS)[number]

/** What a statement's first words say it is. */
export interface StatementHead {
  kind: StatementKind
  /**
   * The database it names: the one USE selects, the one CREATE, DROP or ALTER DATABASE is
   * about, or the one written before the dot in the first name it gives of a table, a view, a
   * trigger, a routine, an event or a sequence. As the file has it, quotes off.
   */
  database?: string
  /**
   * The table or view it names, as the file has it, quotes off: the first, when it names
   * several.
   */
  table?: string
  /**
   * The other databases it names, each once, in the order it names them, and none of them
   * `database`: before the dot of a table further on in its list, of the name a table is
   * renamed to, of a table it joins. Absent when it names none. The first eight: two are
   * enough to know that one of them is not the database an import goes into.
   */
  others?: string[]
  /**
   * Where the statement that runs starts in the text, when another stands before it: right
   * after the FOR of MariaDB's SET STATEMENT … FOR, which runs the statement after FOR, and is
   * read as that one. Absent otherwise.
   */
  at?: number
}

/**
 * How a statement's text is read: under which sql_mode, and for which of the two servers, of
 * which version.
 */
export interface Reading {
  mode: SplitMode
  /** The server is MariaDB and not MySQL: only there is /*M! … *\/ code. */
  mariadb: boolean
  /**
   * The server's version as `versionNumber` gives it. A comment that this server doesn't run,
   * by the version the comment has, is then left out. Absent when the version isn't known: every
   * such comment is then read as code.
   */
  version?: number
}

/** One piece of a statement's code: a bare word, text in quotes, or any other character. */
export interface Token {
  type: 'word' | 'quoted' | 'symbol'
  /** Where it starts in the statement's text. */
  start: number
  /** Where what follows it starts. */
  end: number
}

/**
 * A statement's code a piece at a time, from its start: spaces and comments left out, and of an
 * executable comment its mark, its version and its end. It reads no further than it is asked.
 */
export class Words {
  readonly text: string
  readonly #reading: Reading
  #at = 0
  /** Inside an executable comment, whose star and slash are one mark. */
  #executable = false
  /** The piece that comes next, once looked at; undefined before. */
  #ahead: Token | null | undefined

  constructor(text: string, reading: Reading) {
    this.text = text
    this.#reading = reading
  }

  /** The piece that comes next, without taking it; null at the statement's end. */
  peek(): Token | null {
    if (this.#ahead === undefined) this.#ahead = this.#read()
    return this.#ahead
  }

  /** Takes the piece that comes next. */
  next(): Token | null {
    const token = this.peek()
    this.#ahead = undefined
    return token
  }

  /**
   * The bare word that comes next, in capitals, without taking it. Empty when something else
   * comes next, or a word that is no keyword because it has a letter past ASCII.
   */
  keyword(): string {
    const token = this.peek()
    if (!token || token.type !== 'word') return ''
    const word = this.text.slice(token.start, token.end)
    // Capitals as JavaScript makes them would turn a long s into S; the server's don't.
    return isAscii(word) ? word.toUpperCase() : ''
  }

  /** Takes the next piece if it is this keyword. */
  takes(keyword: string): boolean {
    if (this.keyword() !== keyword) return false
    this.next()
    return true
  }

  /** Takes the next piece if it is this character, outside quotes. */
  symbol(code: number): boolean {
    const token = this.peek()
    if (!token || token.type !== 'symbol' || this.text.charCodeAt(token.start) !== code) {
      return false
    }
    this.next()
    return true
  }

  /** Takes the pieces up to the next comma outside brackets, and it; false when there is none. */
  pastComma(): boolean {
    let depth = 0
    for (let token = this.next(); token; token = this.next()) {
      if (token.type !== 'symbol') continue
      const c = this.text.charCodeAt(token.start)
      if (c === LEFT_PARENTHESIS) depth += 1
      else if (c === RIGHT_PARENTHESIS) depth -= 1
      else if (c === COMMA && depth <= 0) return true
    }
    return false
  }

  /** Whether text in quotes is a string, as the session reads it; otherwise it is a name. */
  isString(token: Token): boolean {
    const quote = this.text.charCodeAt(token.start)
    return quote === SINGLE_QUOTE || (quote === DOUBLE_QUOTE && !this.#reading.mode.ansiQuotes)
  }

  /**
   * Takes the name that comes next: a bare word, or text in backticks, or in double quotes
   * under ANSI_QUOTES. Undefined when no name comes next, and when one does that no server
   * takes for a database or a table, empty or longer than 64 characters: that one is taken all
   * the same.
   */
  name(): string | undefined {
    const token = this.peek()
    if (!token || token.type === 'symbol') return undefined
    if (token.type === 'quoted' && this.isString(token)) return undefined
    this.next()
    return token.type === 'word' ? this.#bare(token) : this.unquoted(token)
  }

  /** A name, or two with a dot between: a table with its database, when it says one. */
  qualified(): { database?: string; name?: string } {
    const first = this.name()
    if (!this.symbol(DOT)) return { name: first }
    return { database: first, name: this.name() }
  }

  /**
   * What text in quotes says, where two quotes are one: a name's whole reading, and a string's
   * when it holds no backslash to read. Undefined when it is empty, or longer than a name can be.
   */
  unquoted(token: Token): string | undefined {
    // Every character doubled, a name is twice as long as written: past that it is none, and
    // megabytes of it are not copied to find that out.
    if (token.end - token.start - 2 > 2 * LONGEST_NAME) return undefined
    const quote = this.text.charAt(token.start)
    const value = this.text
      .slice(token.start + 1, token.end - 1)
      .split(quote + quote)
      .join(quote)
    return value.length >= 1 && value.length <= LONGEST_NAME ? value : undefined
  }

  #bare(token: Token): string | undefined {
    if (token.end - token.start > LONGEST_NAME) return undefined
    return this.text.slice(token.start, token.end)
  }

  #read(): Token | null {
    this.#skip()
    const text = this.text
    const start = this.#at
    if (start >= text.length) return null
    const c = text.charCodeAt(start)
    if (c === SINGLE_QUOTE || c === DOUBLE_QUOTE || c === BACKTICK) {
      this.#at = this.#closing(start, c)
      return { type: 'quoted', start, end: this.#at }
    }
    if (!isWordCharacter(c)) {
      this.#at = start + 1
      return { type: 'symbol', start, end: this.#at }
    }
    let end = start + 1
    while (end < text.length && isWordCharacter(text.charCodeAt(end))) end += 1
    this.#at = end
    return { type: 'word', start, end }
  }

  /** Where the text in quotes that opens at `start` is over: after its closing quote. */
  #closing(start: number, quote: number): number {
    const text = this.text
    const { mode } = this.#reading
    const string = quote === SINGLE_QUOTE || (quote === DOUBLE_QUOTE && !mode.ansiQuotes)
    const escapes = string && !mode.noBackslashEscapes
    let at = start + 1
    while (at < text.length) {
      const c = text.charCodeAt(at)
      if (c === BACKSLASH && escapes) at += 2
      else if (c !== quote) at += 1
      else if (text.charCodeAt(at + 1) === quote) at += 2
      else return at + 1
    }
    // The splitter gives no statement that ends inside quotes; one from elsewhere ends here.
    return text.length
  }

  /** Moves past spaces, comments, and the marks that open and close an executable comment. */
  #skip(): void {
    const text = this.text
    const n = text.length
    let at = this.#at
    while (at < n) {
      const c = text.charCodeAt(at)
      if (isSpace(c)) at += 1
      else if (c === HASH || (c === DASH && dashesComment(text, at))) at = lineEnd(text, at)
      else if (c === SLASH && text.charCodeAt(at + 1) === STAR) at = this.#slashStar(at)
      else if (c === STAR && this.#executable && text.charCodeAt(at + 1) === SLASH) {
        this.#executable = false
        at += 2
      } else break
    }
    this.#at = at
  }

  /**
   * Past the comment that opens at `at`. Of an executable one, past its mark and version: what
   * it holds is code. Unless the server leaves it out by its version: then past all of it.
   */
  #slashStar(at: number): number {
    const text = this.text
    const mark = executableMark(text, at, this.#reading.mariadb)
    if (mark === 0) {
      // From after the star: /*/ only opens it.
      const end = text.indexOf('*/', at + 2)
      return end === -1 ? text.length : end + 2
    }
    const from = at + mark
    const digits = versionDigits(text, from)
    // One with no version is version 0 here: code to every server.
    const version = Number(text.slice(from, from + digits))
    if (!this.#runs(version, mark === OWN_MARK)) return leftOutEnd(text, from + digits)
    this.#executable = true
    return from + digits
  }

  /**
   * Whether the server runs what a comment of this version holds. MariaDB leaves out what
   * MySQL 5.7 and later mark as theirs, whatever its own version, unless the mark is its own.
   */
  #runs(version: number, own: boolean): boolean {
    const { version: server, mariadb } = this.#reading
    if (server === undefined) return true
    if (version > server) return false
    return !mariadb || own || version < MYSQL_5_7 || version > LAST_OF_FIVE_DIGITS
  }
}

/**
 * What the statement is, by its first words, with the table or database they name. A help for
 * a summary and never a guard: see the top of this file.
 */
export function statementHead(text: string, reading: Reading): StatementHead {
  const words = new Words(text, reading)
  let first = words.keyword()
  words.next()
  let at: number | undefined
  // MariaDB runs the statement after FOR, for good, and only sets the variables for that long.
  // MySQL has no SET STATEMENT and refuses it, and it is a SET there like any other.
  while (first === 'SET' && reading.mariadb && words.takes('STATEMENT')) {
    at = pastFor(words)
    if (at === undefined) return OTHER
    first = words.keyword()
    words.next()
  }
  const head = headOf(first, words)
  return at === undefined ? head : { ...head, at }
}

/** What the statement is, by its first word, taken, and the words after it. */
function headOf(first: string, words: Words): StatementHead {
  switch (first) {
    case 'INSERT':
      return onTable('insert', words, INSERT_OPTIONS, 'INTO')
    case 'REPLACE':
      return onTable('replace', words, REPLACE_OPTIONS, 'INTO')
    case 'UPDATE':
      return joined(onTable('update', words, UPDATE_OPTIONS), words, UPDATE_ENDS)
    case 'DELETE':
      return deleted(words)
    case 'TRUNCATE':
      return onTable('truncate', words, NO_OPTIONS, 'TABLE')
    case 'CREATE':
      return created(words)
    case 'DROP':
      return dropped(words)
    case 'ALTER':
      return altered(words)
    case 'RENAME':
      return renamed(words)
    case 'LOCK':
      return tables(words) ? locked(words) : OTHER
    case 'UNLOCK':
      return tables(words) ? { kind: 'unlock-tables' } : OTHER
    case 'START':
      return words.takes('TRANSACTION') ? { kind: 'start-transaction' } : OTHER
    case 'BEGIN':
      // With anything else after it, it opens a block of statements, not a transaction.
      return words.peek() === null || words.takes('WORK') ? { kind: 'start-transaction' } : OTHER
    case 'COMMIT':
      return { kind: 'commit' }
    case 'SET':
      return set(words)
    case 'USE':
      return { kind: 'use', database: words.name() }
    case 'XA':
      return { kind: 'xa' }
    case 'CALL':
      return inDatabase('other', words)
    case 'ANALYZE':
    case 'OPTIMIZE':
    case 'REPAIR':
      return maintained(words)
    case 'LOAD':
      return loaded(words)
    case 'GRANT':
    case 'REVOKE':
      return { kind: 'account' }
    case 'WITH':
      return withed(words)
    default:
      return OTHER
  }
}

/**
 * A statement after WITH and its common table expressions, each a name, its columns in
 * brackets or none, AS and its query in brackets, with commas between: read as the statement
 * that follows them, an UPDATE or a DELETE on MySQL, a SELECT on either server. Other for what
 * isn't that, and for a second WITH: such a statement is read no further.
 */
function withed(words: Words): StatementHead {
  words.takes('RECURSIVE')
  do {
    if (words.name() === undefined) return OTHER
    if (words.symbol(LEFT_PARENTHESIS) && !pastBracket(words)) return OTHER
    if (!words.takes('AS') || !words.symbol(LEFT_PARENTHESIS) || !pastBracket(words)) return OTHER
  } while (words.symbol(COMMA))
  const first = words.keyword()
  words.next()
  return first === 'WITH' ? OTHER : headOf(first, words)
}

/** Past what stands in a bracket just taken, and the one that closes it; false when the statement ends first. */
function pastBracket(words: Words): boolean {
  let depth = 1
  for (let token = words.next(); token; token = words.next()) {
    if (token.type !== 'symbol') continue
    const c = words.text.charCodeAt(token.start)
    if (c === LEFT_PARENTHESIS) depth += 1
    else if (c === RIGHT_PARENTHESIS && --depth === 0) return true
  }
  return false
}

/**
 * A server's version as a number, as the server compares it with the version in an executable
 * comment: 80403 for `8.4.3`, 110402 for MariaDB's `11.4.2-MariaDB`. Undefined when the text
 * doesn't start with three numbers that can be one.
 */
export function versionNumber(version: string): number | undefined {
  // An older MariaDB puts this before its own version, for clients that knew only MySQL's.
  const text = version.startsWith(MARIADB_PREFIX) ? version.slice(MARIADB_PREFIX.length) : version
  const numbers = VERSION.exec(text)
  if (!numbers) return undefined
  return Number(numbers[1]) * 10_000 + Number(numbers[2]) * 100 + Number(numbers[3])
}

/**
 * Whether a statement may change sql_mode: whether its text names it anywhere, in any case, in
 * a string or a comment too. Not only in a SET: a block, or a statement that runs text, can
 * hold one. So an import ends a batch after such a statement, and splits what follows under
 * the mode the server then says it has.
 *
 * A help too, and no guard: a routine the statement calls can set sql_mode with no word of it
 * here. The server compares the session's mode with the batch's before every statement.
 */
export function readsSqlMode(text: string): boolean {
  for (let at = text.indexOf('_'); at !== -1; at = text.indexOf('_', at + 1)) {
    if (sqlModeAt(text, at - UNDERSCORE_AT) !== 'no') return true
  }
  return false
}

/**
 * Whether a variable's name is sql_mode. `maybe` when a Latin letter past ASCII stands where
 * one of its letters would: the servers compare the names of their variables by a collation
 * that takes an accented letter for the plain one.
 */
export function namesSqlMode(name: string): 'yes' | 'maybe' | 'no' {
  return name.length === SQL_MODE.length ? sqlModeAt(name, 0) : 'no'
}

const OTHER: StatementHead = { kind: 'other' }

/** The longest name of a database or a table, in characters. */
const LONGEST_NAME = 64
/** How many databases a statement is said to name beside its first. */
const OTHERS = 8

const MARIADB_PREFIX = '5.5.5-'
/** One or two digits, three times, with dots between, and no digit after: read from the start. */
const VERSION = /^(\d{1,2})\.(\d{1,2})\.(\d{1,2})(?!\d)/
/** How long the mark of MariaDB's own executable comment is: slash, star, M and `!`. */
const OWN_MARK = 4
/** A version from this one on, in five digits, MariaDB takes for MySQL's own: 5.7 and later. */
const MYSQL_5_7 = 50_700
const LAST_OF_FIVE_DIGITS = 99_999

const TAB = 9
const CR = 13
const SPACE = 32
const BANG = 33
const DOUBLE_QUOTE = 34
const HASH = 35
const DOLLAR = 36
const SINGLE_QUOTE = 39
const LEFT_PARENTHESIS = 40
const RIGHT_PARENTHESIS = 41
const STAR = 42
const COMMA = 44
const DASH = 45
const DOT = 46
const SLASH = 47
const EQUALS = 61
const AT = 64
const LETTER_M = 77
const BACKSLASH = 92
const UNDERSCORE = 95
const BACKTICK = 96
const DEL = 127

const SQL_MODE = 'sql_mode'
const UNDERSCORE_AT = SQL_MODE.indexOf('_')

const NO_OPTIONS: ReadonlySet<string> = new Set()
const INSERT_OPTIONS: ReadonlySet<string> = new Set([
  'LOW_PRIORITY',
  'DELAYED',
  'HIGH_PRIORITY',
  'IGNORE',
])
const REPLACE_OPTIONS: ReadonlySet<string> = new Set(['LOW_PRIORITY', 'DELAYED'])
const UPDATE_OPTIONS: ReadonlySet<string> = new Set(['LOW_PRIORITY', 'IGNORE'])
const DELETE_OPTIONS: ReadonlySet<string> = new Set(['LOW_PRIORITY', 'QUICK', 'IGNORE'])
const MAINTENANCE_OPTIONS: ReadonlySet<string> = new Set(['NO_WRITE_TO_BINLOG', 'LOCAL'])
/** Where the tables of an UPDATE are over, and those of a DELETE. */
const UPDATE_ENDS: ReadonlySet<string> = new Set(['SET'])
const DELETE_ENDS: ReadonlySet<string> = new Set(['WHERE', 'ORDER', 'RETURNING'])
/** The words a table's name comes after, among the tables of an UPDATE or a DELETE. */
const JOINS: ReadonlySet<string> = new Set(['JOIN', 'STRAIGHT_JOIN'])
const FROMS: ReadonlySet<string> = new Set(['FROM', 'USING'])
/** The scopes of a variable that is the server's own, not the session's. */
export const GLOBAL_SCOPES: ReadonlySet<string> = new Set(['GLOBAL', 'PERSIST', 'PERSIST_ONLY'])
/** What ALTER DATABASE goes on with when it names no database: the one in use is meant. */
const DATABASE_OPTIONS: ReadonlySet<string> = new Set([
  'CHARACTER',
  'CHARSET',
  'COLLATE',
  'DEFAULT',
  'ENCRYPTION',
  'READ',
  'COMMENT',
  'UPGRADE',
])

/**
 * A statement on one table: past the options it may have before the name, and past the word
 * that may stand right before it.
 */
function onTable(
  kind: StatementKind,
  words: Words,
  options: ReadonlySet<string>,
  before?: string,
): StatementHead {
  while (options.has(words.keyword())) words.next()
  if (before) words.takes(before)
  return named(kind, words)
}

/** The statement, with the table its next words name. */
function named(kind: StatementKind, words: Words): StatementHead {
  const { database, name } = words.qualified()
  return { kind, database, table: name }
}

/** A name with its database, as a statement has it; undefined what it doesn't say. */
interface Qualified {
  database?: string
  name?: string
}

/**
 * Notes a database the statement names beside its first: each once, and a few at the most.
 */
function also(head: StatementHead, database: string | undefined): void {
  if (database === undefined || database === head.database) return
  const others = (head.others ??= [])
  if (others.length < OTHERS && !others.includes(database)) others.push(database)
}

/** TABLES, or TABLE: after LOCK, UNLOCK and RENAME they are the same. */
function tables(words: Words): boolean {
  return words.takes('TABLES') || words.takes('TABLE')
}

/**
 * Past the FOR that ends the variables of a SET STATEMENT, and where that FOR ends; undefined
 * when there is none. Not a FOR in brackets, which is the value's own (a SUBSTRING, a FOR
 * UPDATE), nor that of NEXT VALUE FOR.
 */
function pastFor(words: Words): number | undefined {
  let depth = 0
  let value = false
  for (;;) {
    const word = words.keyword()
    const token = words.next()
    if (!token) return undefined
    if (token.type === 'symbol') {
      const c = words.text.charCodeAt(token.start)
      if (c === LEFT_PARENTHESIS) depth += 1
      else if (c === RIGHT_PARENTHESIS) depth -= 1
    } else if (word === 'FOR' && depth <= 0 && !value) return token.end
    value = word === 'VALUE'
  }
}

/** Past IF EXISTS and IF NOT EXISTS. */
function ifExists(words: Words): void {
  if (!words.takes('IF')) return
  words.takes('NOT')
  words.takes('EXISTS')
}

/** Takes the pieces up to this keyword, and it; false when the statement ends first. */
function upTo(words: Words, keyword: string): boolean {
  for (;;) {
    const found = words.keyword() === keyword
    if (!words.next()) return false
    if (found) return true
  }
}

/**
 * Past what may stand between CREATE, ALTER or DROP and the word that says what it is about,
 * and that word.
 */
function about(words: Words): string {
  for (;;) {
    const word = words.keyword()
    words.next()
    switch (word) {
      case 'OR':
      case 'REPLACE':
      case 'TEMPORARY':
      case 'AGGREGATE':
      case 'ONLINE':
      case 'OFFLINE':
      case 'IGNORE':
      case 'UNIQUE':
      case 'FULLTEXT':
      case 'SPATIAL':
        break
      case 'DEFINER':
        account(words)
        break
      case 'ALGORITHM':
        words.symbol(EQUALS)
        words.next()
        break
      case 'SQL':
        // SECURITY, then DEFINER or INVOKER: not the DEFINER that names an account.
        words.next()
        words.next()
        break
      default:
        return word
    }
  }
}

function created(words: Words): StatementHead {
  switch (about(words)) {
    case 'TABLE':
      ifExists(words)
      return named('create-table', words)
    case 'VIEW':
      ifExists(words)
      return named('create-view', words)
    case 'DATABASE':
    case 'SCHEMA':
      ifExists(words)
      return { kind: 'create-database', database: words.name() }
    case 'TRIGGER':
      return inDatabase('create-trigger', words)
    case 'PROCEDURE':
      return inDatabase('create-procedure', words)
    case 'FUNCTION':
      return inDatabase('create-function', words)
    case 'EVENT':
      return inDatabase('create-event', words)
    case 'SEQUENCE':
      return inDatabase('other', words)
    case 'INDEX':
      return onIndexed('create-index', words)
    case 'USER':
    case 'ROLE':
      return { kind: 'account' }
    default:
      return OTHER
  }
}

/**
 * What a statement is about when that is no table to count: its own name is left out, the
 * database before it counts.
 */
function inDatabase(kind: StatementKind, words: Words): StatementHead {
  ifExists(words)
  return { kind, database: words.qualified().database }
}

/** The same for a list of them, with commas between. */
function inDatabases(kind: StatementKind, words: Words): StatementHead {
  return listed(inDatabase(kind, words), words)
}

/** The databases of the names after the first of a list, each right after a comma. */
function listed(head: StatementHead, words: Words): StatementHead {
  while (words.symbol(COMMA)) also(head, words.qualified().database)
  return head
}

/** CREATE INDEX and DROP INDEX: the table comes after the index's name, and ON. */
function onIndexed(kind: 'create-index' | 'drop-index', words: Words): StatementHead {
  ifExists(words)
  return upTo(words, 'ON') ? named(kind, words) : { kind }
}

/**
 * Past `= user@host` after DEFINER, however the account is written: in quotes or bare, with
 * dots in a bare host, or CURRENT_USER with or without brackets.
 */
function account(words: Words): void {
  words.symbol(EQUALS)
  words.next()
  if (words.symbol(LEFT_PARENTHESIS)) words.symbol(RIGHT_PARENTHESIS)
  if (!words.symbol(AT)) return
  // The host is all that touches the @: a space ends it.
  let end = words.next()?.end
  while (end !== undefined && words.peek()?.start === end) end = words.next()?.end
}

function dropped(words: Words): StatementHead {
  switch (about(words)) {
    case 'TABLE':
    case 'TABLES':
      ifExists(words)
      return listed(named('drop-table', words), words)
    case 'VIEW':
      ifExists(words)
      return listed(named('drop-view', words), words)
    case 'DATABASE':
    case 'SCHEMA':
      ifExists(words)
      return { kind: 'drop-database', database: words.name() }
    case 'SEQUENCE':
      return inDatabases('other', words)
    case 'TRIGGER':
    case 'PROCEDURE':
    case 'FUNCTION':
    case 'EVENT':
      return inDatabase('other', words)
    case 'INDEX':
      return onIndexed('drop-index', words)
    case 'USER':
    case 'ROLE':
      return { kind: 'account' }
    default:
      return OTHER
  }
}

function altered(words: Words): StatementHead {
  switch (about(words)) {
    case 'TABLE':
      ifExists(words)
      return moved(named('alter-table', words), words)
    case 'DATABASE':
    case 'SCHEMA':
      if (DATABASE_OPTIONS.has(words.keyword())) return { kind: 'alter-database' }
      return { kind: 'alter-database', database: words.name() }
    case 'VIEW':
    case 'PROCEDURE':
    case 'FUNCTION':
    case 'SEQUENCE':
      return inDatabase('other', words)
    case 'EVENT':
      // What the event does is not read: a statement of its own, run another day.
      return moved(inDatabase('other', words), words, 'DO')
    case 'USER':
      return { kind: 'account' }
    default:
      return OTHER
  }
}

/**
 * Where an ALTER moves what it changes, anywhere among its words up to `body`: the name after
 * RENAME, and the table after WITH TABLE that a partition is swapped with. A column or an index
 * that is renamed has no database before it, and so adds none.
 */
function moved(head: StatementHead, words: Words, body?: string): StatementHead {
  for (;;) {
    const word = words.keyword()
    if (!words.next() || word === body) return head
    if (word === 'RENAME') {
      if (!words.takes('TO') && !words.takes('AS')) words.symbol(EQUALS)
      also(head, words.qualified().database)
    } else if (word === 'WITH' && words.takes('TABLE')) also(head, words.qualified().database)
  }
}

/** RENAME TABLE: both names of every pair. RENAME USER is about an account. */
function renamed(words: Words): StatementHead {
  if (words.takes('USER')) return { kind: 'account' }
  if (!tables(words)) return OTHER
  const head = inDatabase('other', words)
  // Between a name and its TO, MariaDB takes how long to wait for the table.
  while (upTo(words, 'TO')) {
    also(head, words.qualified().database)
    if (!words.symbol(COMMA)) break
    also(head, words.qualified().database)
  }
  return head
}

/** LOCK TABLES: after each table comes how it is locked, then a comma and the next. */
function locked(words: Words): StatementHead {
  const head = named('lock-tables', words)
  while (words.pastComma()) also(head, words.qualified().database)
  return head
}

/** OPTIMIZE, ANALYZE and REPAIR TABLE: a list of tables. */
function maintained(words: Words): StatementHead {
  while (MAINTENANCE_OPTIONS.has(words.keyword())) words.next()
  return tables(words) ? inDatabases('other', words) : OTHER
}

/** LOAD DATA and LOAD XML: the table comes after the file, and INTO TABLE. */
function loaded(words: Words): StatementHead {
  if (!upTo(words, 'INTO')) return OTHER
  words.takes('TABLE')
  return inDatabase('other', words)
}

/** DELETE: its tables stand before FROM, after it, or both. */
function deleted(words: Words): StatementHead {
  while (DELETE_OPTIONS.has(words.keyword())) words.next()
  words.takes('FROM')
  const { database, name } = starred(words)
  return joined({ kind: 'delete', database, table: name }, words, DELETE_ENDS)
}

/**
 * A table among those of a DELETE, where `.*` may follow its name: `t.*` is the table t, and
 * names no database.
 */
function starred(words: Words): Qualified {
  const { database, name } = words.qualified()
  return name === undefined && words.symbol(STAR) ? { name: database } : { database, name }
}

/**
 * The databases of the other tables an UPDATE or a DELETE names, up to the word that ends its
 * tables: the table after each comma outside brackets, after FROM and USING there, and after
 * every JOIN. What follows that word names columns, which read the same as tables do.
 */
function joined(head: StatementHead, words: Words, ends: ReadonlySet<string>): StatementHead {
  let depth = 0
  for (;;) {
    const word = words.keyword()
    const token = words.next()
    if (!token || (depth <= 0 && ends.has(word))) return head
    if (token.type === 'symbol') {
      const c = words.text.charCodeAt(token.start)
      if (c === LEFT_PARENTHESIS) depth += 1
      else if (c === RIGHT_PARENTHESIS) depth -= 1
      else if (c === COMMA && depth <= 0) also(head, starred(words).database)
    } else if (JOINS.has(word) || (depth <= 0 && FROMS.has(word))) {
      also(head, starred(words).database)
    }
  }
}

/**
 * A SET, by its first words: of an account's password or roles, of a variable of the server's
 * own, or any other.
 */
function set(words: Words): StatementHead {
  const word = words.keyword()
  if (word === 'PASSWORD') return { kind: 'account' }
  if (GLOBAL_SCOPES.has(word)) return { kind: 'set-global' }
  if (words.takes('DEFAULT')) return { kind: words.keyword() === 'ROLE' ? 'account' : 'set' }
  if (!words.symbol(AT) || !words.symbol(AT)) return { kind: 'set' }
  const scope = words.keyword()
  words.next()
  return { kind: GLOBAL_SCOPES.has(scope) && words.symbol(DOT) ? 'set-global' : 'set' }
}

/** What the server takes as a space: these six, and nothing past ASCII. */
function isSpace(c: number): boolean {
  return c === SPACE || (c >= TAB && c <= CR)
}

/** A character of a bare word: a letter, a digit, _ or $ of ASCII, or anything past it. */
function isWordCharacter(c: number): boolean {
  if (c >= 0x80 || c === UNDERSCORE || c === DOLLAR) return true
  return isDigit(c) || ((c | 32) >= 97 && (c | 32) <= 122)
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57
}

export function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) >= 0x80) return false
  }
  return true
}

/**
 * Whether the dash at `at` starts a comment: a second dash, then a space, a control character
 * or the end of the text, as the server has it.
 */
function dashesComment(text: string, at: number): boolean {
  if (text.charCodeAt(at + 1) !== DASH) return false
  if (at + 2 >= text.length) return true
  const after = text.charCodeAt(at + 2)
  return after <= SPACE || after === DEL
}

/** Where the line that `at` is on ends: after its line feed, which alone ends a comment. */
function lineEnd(text: string, at: number): number {
  const end = text.indexOf('\n', at)
  return end === -1 ? text.length : end + 1
}

/**
 * How long the mark of an executable comment is that the slash and star at `at` open: three
 * characters with `!`, four with MariaDB's `M!`, and 0 when it is a plain comment.
 */
function executableMark(text: string, at: number, mariadb: boolean): number {
  const after = text.charCodeAt(at + 2)
  if (after === BANG) return 3
  return mariadb && after === LETTER_M && text.charCodeAt(at + 3) === BANG ? 4 : 0
}

/**
 * How many digits after an executable comment's mark are its version: five, or six. Fewer are
 * code, as the server reads them.
 */
function versionDigits(text: string, at: number): number {
  for (let i = 0; i < 5; i += 1) {
    if (!isDigit(text.charCodeAt(at + i))) return 0
  }
  return isDigit(text.charCodeAt(at + 5)) ? 6 : 5
}

/**
 * Where a comment ends that the server leaves out by its version, read from after the version:
 * at the first star and slash, as any comment. But one comment may stand inside it, which ends
 * at a star and slash of its own; and a quote opens nothing, in text that isn't read.
 */
function leftOutEnd(text: string, from: number): number {
  let at = from
  for (;;) {
    const close = text.indexOf('*/', at)
    if (close === -1) return text.length
    const open = slashStarBefore(text, at, close)
    if (open === -1) return close + 2
    // From after its star: /*/ only opens it.
    const inner = text.indexOf('*/', open + 2)
    if (inner === -1) return text.length
    at = inner + 2
  }
}

/**
 * Where a slash and star stand from `from` on, the slash before `to`; -1 when nowhere. It looks
 * no further than `to`: what follows a comment can be megabytes.
 */
function slashStarBefore(text: string, from: number, to: number): number {
  for (let at = from; at < to; at += 1) {
    if (text.charCodeAt(at) === SLASH && text.charCodeAt(at + 1) === STAR) return at
  }
  return -1
}

/** Whether the eight characters from `from` are sql_mode, in any case: past the text's ends, none is. */
function sqlModeAt(text: string, from: number): 'yes' | 'maybe' | 'no' {
  let answer: 'yes' | 'maybe' = 'yes'
  for (let i = 0; i < SQL_MODE.length; i += 1) {
    const c = text.charCodeAt(from + i)
    const letter = SQL_MODE.charCodeAt(i)
    if (c === letter) continue
    if (letter === UNDERSCORE) return 'no'
    // Setting this bit makes a capital letter small, and no other character a letter.
    if ((c | 32) === letter) continue
    if (!isLatinPastAscii(c)) return 'no'
    answer = 'maybe'
  }
  return answer
}

/**
 * A letter the servers' collation for names may take as a plain one of ASCII: those of Latin-1,
 * Latin Extended-A and B, and Latin Extended Additional.
 */
function isLatinPastAscii(c: number): boolean {
  return (c >= 0xc0 && c < 0x250) || (c >= 0x1e00 && c < 0x1f00)
}
