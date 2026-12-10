import {
  READ_ALIKE,
  READ_ALIKE_IN_ASCII,
  readsAs,
  type CharacterSetReading,
  type ImportLimits,
} from '@otwdesign/db-core/import'
import { shown } from '../clean.ts'
import {
  GLOBAL_SCOPES,
  isAscii,
  namesSqlMode,
  readsSqlMode,
  statementHead,
  STATEMENT_KINDS,
  versionNumber,
  Words,
  type Reading,
  type StatementHead,
  type StatementKind,
  type Token,
} from './head.ts'
import {
  MySqlSplitter,
  SplitError,
  type SplitMode,
  type SplitPoint,
  type SplitStatement,
} from './lex.ts'
import { SourceError } from './source.ts'

/*
 * The check of an import file: the pass that runs nothing. It reads the file's text once, cuts
 * it into statements as the import will, and sums up what they are, for a person to read before
 * anything is sent.
 *
 * It keeps totals only, never a statement: a file of any length takes the same memory. What it
 * lists (tables, statements to tick, refusals) it lists up to a fixed number and counts beyond.
 *
 * A help, not a guard: it says what the first words of each statement say (see head.ts, which
 * lists what it reads of a statement and what it doesn't), and what the file sets sql_mode to as
 * far as the text of its SETs tells. The import itself asks the server how its session reads
 * strings, and the server runs what it is sent.
 *
 * What it does guard is that it is a summary of what runs: it records the session's reading it
 * took for each statement (`readings`), and the import sends a statement only while the server
 * says its session has that reading. Where they differ, the rest of the file is checked again
 * from there, under the server's reading, before anything more is sent.
 */

/** What a check is given. */
export interface CheckOptions {
  /**
   * How the import's session reads strings before the file's first statement: the check reads
   * on from there by what the file's own SETs say.
   */
  mode: SplitMode
  /** The server is MariaDB and not MySQL: import-options' `product` says which. */
  mariadb: boolean
  /**
   * The server's version, as import-options gives it: `8.4.3`, `11.4.2-MariaDB`. By it the
   * check knows which of a file's executable comments this server runs. One that can't be read
   * as a version leaves them all read as code.
   */
  version: string
  /** The database the import goes into, as the server names it. */
  database: string
  /** `statementBytes` of import-options' limits: a longer statement can't be sent. */
  limits: Pick<ImportLimits, 'statementBytes'>
  /**
   * For a check of the rest of a file, where the session has been already: the statement to
   * read from, whose place the text given starts at, and the character set and the database
   * its session has there (`mode` is its sql_mode). Without it, the check reads the file from
   * its top, as a session opens: utf8mb4, and the database the import goes into.
   */
  rest?: { from: SplitPoint; characterSet: string; database: string | null }
  /**
   * Called after every piece of text, with how many bytes the text read so far is as UTF-8: of
   * the file, or of what a .gz unpacks to.
   */
  onProgress?: (bytes: number) => void
  /** Cancels the check: it reads no further, and is refused with the signal's reason. */
  signal?: AbortSignal
}

/** Some of many: how many there are, and the first 100 of them. */
export interface Listed<T> {
  total: number
  first: T[]
}

/** A statement of the file, to point at. */
export interface Place {
  /** Its number in the file, from 1: the number the import calls it by. */
  n: number
  /** The line it starts on, from 1. */
  line: number
  /** Its first 80 characters, fit to show. */
  head: string
}

/** A statement that reaches outside the chosen database. */
export interface Leaving extends Place {
  kind: StatementKind
  /**
   * The database it leaves for, fit to show: the first it names that isn't the chosen one. Of
   * a USE and a CREATE, DROP or ALTER DATABASE, the one it names, whichever that is. Absent
   * when it names none that can be one.
   */
  database?: string
}

/** Why the file can't be imported as it is, to say to the person who chose it. */
export interface Refusal {
  /**
   * The number of the statement it is about, or that it is in. For text that isn't UTF-8 and
   * for a damaged .gz, of the statement that was being read when the text broke off, or that
   * would have come next.
   */
  n: number
  /**
   * The line it is on: for text that isn't UTF-8, the line its first such byte is on. Absent
   * for a damaged .gz, which is damaged nowhere in its text.
   */
  line?: number
  /** For text that isn't UTF-8: the byte it is at, from 0, as `SourceError` has it. */
  offset?: number
  message: string
}

/** What a file does to one table, as the first words of its statements say. */
export interface TableCount {
  /**
   * Null for the chosen database. Otherwise the database the statements named before the
   * table, or the one a USE before them selected: fit to show.
   */
  database: string | null
  /** The table's or view's name, fit to show: never compare it with one that isn't. */
  name: string
  /** CREATE TABLE and CREATE VIEW. */
  creates: number
  /** DROP TABLE and DROP VIEW. */
  drops: number
  /** INSERT and REPLACE. */
  fills: number
  /** ALTER TABLE, CREATE INDEX, DROP INDEX, TRUNCATE, UPDATE and DELETE. */
  changes: number
}

/**
 * A statement the import will refuse without sending it, for the character set the file had
 * the session read statements in by then (see `READ_ALIKE`).
 */
export interface Unsent extends Place {
  /** That character set, by its name in small letters. */
  set: string
  /** The number of the statement that set it; absent when it was set before the check began. */
  setBy?: number
}

/**
 * How the import's session reads the file's statements, and where they go: what decides where
 * the check cuts them and what it lists.
 */
export interface SessionReading extends SplitMode {
  /** How its character set reads the file's text, as `readsAs` sorts it. */
  reads: CharacterSetReading
  /** The database selected; null with none. */
  database: string | null
}

/** The reading the check took for statement `from` and those after it, up to the next one's. */
export interface ReadingFrom extends SessionReading {
  from: number
}

/** What a check found: totals, and nothing of any statement but what is listed here. */
export interface ImportCheck {
  /** The number of the first statement read: 1, or where a check of the rest began. */
  from: number
  /**
   * The number of the last statement read: all the file holds, unless `stopped`. From the top
   * of the file, also how many there are.
   */
  statements: number
  /** How many bytes of text were read, as UTF-8. */
  bytes: number
  /** How many statements there are of each kind. */
  kinds: Record<StatementKind, number>
  /** The first 10,000 tables named, in the order the file names them. */
  tables: TableCount[]
  /** How many times a statement named a table past those: it is counted in `kinds` alone. */
  tablesUnlisted: number
  /**
   * The statements that leave the chosen database, each to be agreed to before the import
   * starts: every USE and every CREATE, DROP and ALTER DATABASE, whichever database it names,
   * and every statement that names another database before the dot of what it makes, changes,
   * drops, renames, locks or calls, as far as head.ts reads that. Not listed: a statement
   * after a USE, for that USE; one that only reads from another database, or points at it
   * from a foreign key; and what the body of a trigger, a routine or an event does there.
   */
  leaves: Listed<Leaving>
  /** The statements an import doesn't run: XA transactions. */
  refused: Listed<Refusal>
  /**
   * The statements that may set sql_mode to what the check can't read from their text: a SET
   * of it to a number, an expression, a variable it didn't see set or a mode this server
   * doesn't know, and a statement that is no SET and names sql_mode, when it may run text or
   * is a block. After one, the file is read on under the mode before it, so the totals from
   * there may be off; the import itself asks the server.
   */
  modeUnread: Listed<Place>
  /**
   * The statements the import will refuse and not send, after a SET of the file's has the
   * session read statements in a character set other than UTF-8 that the server could read the
   * file's text in otherwise: under gbk and its kind each one with text beyond ASCII, under
   * swe7 every one. As far as the file's SET NAMES, SET CHARACTER SET and SET
   * character_set_client say, and the user variables they save it in and take it back from. A
   * help: the import itself refuses them, and the person can skip each.
   */
  unsent: Listed<Unsent>
  /**
   * The session's reading the check took for each statement: one entry from the first
   * statement read, and one more where a statement changes it, in the file's order. The import
   * holds the server to it (see the top of this file).
   */
  readings: ReadingFrom[]
  /**
   * Where the reading stopped before the file's end, and why: a statement over the size
   * limit, text that ends inside a string, a quoted name or a comment, a DELIMITER line that
   * can't be followed, text that isn't UTF-8, a damaged .gz. The totals are of the file up to
   * there. Null when the whole file was read.
   */
  stopped: Refusal | null
}

/** How many of anything a check lists. */
const LISTED = 100
/**
 * How many times the reading may change in a file: past that, the check reads no further, and
 * nothing of the file can be imported. A dump changes it a few times, and once a database.
 */
const READINGS = 100_000
/** How many tables it counts by name. */
const TABLES = 10_000
/** How many variables it remembers the sql_mode of. */
const KEPT = 16
/** How much of a statement it shows, in characters. */
const HEAD = 80
/** The longest name of a database, a table or a user variable, in characters. */
const NAME = 64
/** No value of sql_mode with every mode in it is as long, in characters. */
const LONGEST_MODE = 512

const COMMA = 44
const DOT = 46
const COLON = 58
const EQUALS = 61
const AT = 64

/** Between a database and its table in the key they are counted under: in no name once shown. */
const BETWEEN = '\0'

const ENCODER = new TextEncoder()

/** Checks a file's text, given a piece at a time as `fileText` gives it. */
export function checkImport(
  text: AsyncIterable<string>,
  options: CheckOptions,
): Promise<ImportCheck> {
  return new Checker(options).read(text)
}

/**
 * One check of one file. All it holds on to is in its fields, which are plain ones and not #
 * ones so that a test can count them: the totals, the tables by name, the modes of a few
 * variables, the database in use, the line it has read to, and the splitter with the one
 * statement it is reading.
 */
export class Checker {
  /** The totals so far, and when the reading is done, what `read` answers. */
  readonly result: ImportCheck = {
    from: 1,
    statements: 0,
    bytes: 0,
    kinds: noneOfEach(),
    tables: [],
    tablesUnlisted: 0,
    leaves: { total: 0, first: [] },
    refused: { total: 0, first: [] },
    modeUnread: { total: 0, first: [] },
    unsent: { total: 0, first: [] },
    readings: [],
    stopped: null,
  }
  private readonly options: CheckOptions
  private readonly splitter: MySqlSplitter
  /** How statements are read now: the mode changes when the file sets it. */
  private reading: Reading
  /** The tables in `result.tables`, by database and name. */
  private readonly counted = new Map<string, TableCount>()
  /** The sql_mode that user variables were given, by their names in small letters. */
  private readonly kept = new Map<string, SplitMode>()
  /**
   * The character set the session reads statements in, as far as the file's SETs say: what the
   * import refuses statements under, with the statement that set it; null for one it sends
   * every statement under, the one the session opens with among them.
   */
  private client: ClientSet | null = null
  /** The character sets user variables were given, by their names in small letters. */
  private readonly keptSets = new Map<string, SetGiven>()
  /** The database selected: the chosen one, until a USE selects another. */
  private selected: string | null
  /** The line the text read so far ends on, from 1: counted as the splitter counts them. */
  private line = 1

  constructor(options: CheckOptions) {
    this.options = options
    this.reading = {
      mode: options.mode,
      mariadb: options.mariadb,
      version: versionNumber(options.version),
    }
    const { rest } = options
    this.splitter = new MySqlSplitter({
      mode: options.mode,
      maxStatement: options.limits.statementBytes,
      mariadb: options.mariadb,
      ...(rest ? { from: rest.from } : {}),
    })
    this.selected = rest ? rest.database : options.database
    if (!rest) return
    this.result.from = rest.from.statements + 1
    this.line = rest.from.line
    const set = rest.characterSet
    if (readsAs(set) !== 'alike') this.client = { set }
  }

  /**
   * Reads the text to its end, or to where it can't be read on, and answers the totals. It
   * rejects when cancelled, with the signal's reason, and with any error of the text's source
   * that isn't about what the file holds.
   */
  async read(text: AsyncIterable<string>): Promise<ImportCheck> {
    const { signal } = this.options
    try {
      signal?.throwIfAborted()
      for await (const piece of text) {
        this.take(piece)
        // Before the next piece is asked for: leaving the loop lets go of the file.
        signal?.throwIfAborted()
      }
      signal?.throwIfAborted()
      this.splitter.end()
      this.drain()
    } catch (error) {
      this.result.stopped = this.stoppedBy(error)
    }
    return this.result
  }

  /** What stopped the reading, as a refusal; anything that isn't about the file is thrown on. */
  private stoppedBy(error: unknown): Refusal {
    if (error instanceof SplitError) return splitRefusal(error)
    if (!(error instanceof SourceError)) throw error
    try {
      // The text so far is all there will be. What waits behind a long statement is read too:
      // the statement after the last one counted is then the one the text broke off in.
      this.splitter.readPushed()
      this.drain()
    } catch (unreadable) {
      // What that text can't be read on for comes first in the file, and is what is said.
      if (unreadable instanceof SplitError) return splitRefusal(unreadable)
      throw unreadable
    }
    return sourceRefusal(error, this.result.statements + 1, this.line)
  }

  private take(piece: string): void {
    this.result.bytes += ENCODER.encode(piece).byteLength
    this.line += lineFeeds(piece)
    this.splitter.push(piece)
    this.drain()
    this.options.onProgress?.(this.result.bytes)
  }

  /** Counts every statement that is whole so far. */
  private drain(): void {
    for (let found = this.splitter.next(); found; found = this.splitter.next()) this.note(found)
  }

  private note(statement: SplitStatement): void {
    const { result } = this
    this.record(statement)
    const head = statementHead(statement.text, this.reading)
    result.statements = statement.index
    result.kinds[head.kind] += 1
    this.count(head)
    const other = elsewhere(head, this.options.database)
    if (other !== undefined || ALWAYS_LEAVES.has(head.kind)) {
      list(result.leaves, () => leaving(statement, head.kind, other ?? head.database))
    }
    if (head.kind === 'xa') list(result.refused, () => xaRefusal(statement))
    // What the import refuses unsent changes nothing of the session, whatever it says.
    if (!this.sent(statement)) return
    if (head.kind === 'use') this.select(head.database)
    if (head.kind === 'drop-database') this.dropped(head.database)
    // Of a SET STATEMENT … FOR, what runs is the statement after FOR, and what it sets stays.
    const runs = head.at === undefined ? statement.text : statement.text.slice(head.at)
    if (SETS.has(head.kind)) this.set(statement, runs)
    else if (maySetMode(runs, head.kind, this.reading)) {
      list(result.modeUnread, () => place(statement))
    }
  }

  /** Notes the reading the statement is read under, where it is another than the last one's. */
  private record(statement: SplitStatement): void {
    const { readings } = this.result
    const now: ReadingFrom = {
      from: statement.index,
      ...this.reading.mode,
      reads: this.client ? readsAs(this.client.set) : 'alike',
      database: this.selected,
    }
    const last = readings.at(-1)
    if (last && sameReading(last, now)) return
    if (readings.length >= READINGS) {
      throw new SplitError(
        `The file changes how its statements are read (sql_mode, the character set, the database) more than ${READINGS.toLocaleString('en')} times, and the check follows it no further.`,
        statement.index,
        statement.line,
      )
    }
    readings.push(now)
  }

  /**
   * Whether the import sends the statement, by the character set the session reads statements
   * in: listed in `unsent` when it doesn't.
   */
  private sent(statement: SplitStatement): boolean {
    const { client } = this
    if (!client || (READ_ALIKE_IN_ASCII.has(client.set) && isAscii(statement.text))) return true
    list(this.result.unsent, () => ({ ...place(statement), ...client }))
    return false
  }

  /** Adds the statement to its table's counts. */
  private count(head: StatementHead): void {
    const what = COUNTED[head.kind]
    if (!what || head.table === undefined) return
    const database = this.inDatabase(head.database)
    const name = shown(head.table, NAME)
    const key = database === null ? name : database + BETWEEN + name
    let table = this.counted.get(key)
    if (!table) {
      if (this.result.tables.length >= TABLES) {
        this.result.tablesUnlisted += 1
        return
      }
      table = { database, name, creates: 0, drops: 0, fills: 0, changes: 0 }
      this.counted.set(key, table)
      this.result.tables.push(table)
    }
    table[what] += 1
  }

  /**
   * The database a table is in, fit to show: the one named before it, or the one in use. Null
   * for the chosen one, and where none is selected: there no such statement runs.
   */
  private inDatabase(named: string | undefined): string | null {
    const database = named ?? this.selected
    return database === null || database === this.options.database ? null : shown(database, NAME)
  }

  /** A USE: from here on, tables with no database before them are in this one. */
  private select(database: string | undefined): void {
    // One that names nothing a server takes is refused there, and changes nothing.
    if (database === undefined) return
    this.selected = database
  }

  /**
   * A DROP DATABASE: of the one selected, the server has none selected after it, as a dump
   * that makes its database again does to the one it is imported into. Compared as written, as
   * `elsewhere` does: where the server takes it otherwise, the import pauses and says so.
   */
  private dropped(database: string | undefined): void {
    if (database !== undefined && database === this.selected) this.selected = null
  }

  /**
   * A SET, whose text that runs is `runs`: what follows is split under the sql_mode it sets,
   * where its text says which; and read in the character set it sets.
   */
  private set(statement: SplitStatement, runs: string): void {
    this.client = clientAfter(runs, statement.index, this.reading, this.client, this.keptSets)
    const after = modeAfter(runs, this.reading, this.kept)
    if (after === 'unknown') list(this.result.modeUnread, () => place(statement))
    else if (after && !sameMode(after, this.reading.mode)) {
      this.reading = { ...this.reading, mode: after }
      this.splitter.setMode(after)
    }
  }
}

/** Which of a table's counts a statement of each kind adds to; the others add to none. */
const COUNTED: Partial<Record<StatementKind, 'creates' | 'drops' | 'fills' | 'changes'>> = {
  'create-table': 'creates',
  'create-view': 'creates',
  'drop-table': 'drops',
  'drop-view': 'drops',
  insert: 'fills',
  replace: 'fills',
  'alter-table': 'changes',
  'create-index': 'changes',
  'drop-index': 'changes',
  truncate: 'changes',
  update: 'changes',
  delete: 'changes',
}

/**
 * The set the servers take for statements that is in neither list: the import sends no
 * statement under it. A SET to any other name is refused by the server, and changes nothing.
 */
export const READ_OTHERWISE: ReadonlySet<string> = new Set(['swe7'])

/** A character set the import refuses statements under, and the statement that set it. */
type ClientSet = Pick<Unsent, 'set' | 'setBy'>

/** The kinds that are listed as leaving the database whichever database they name. */
const ALWAYS_LEAVES: ReadonlySet<StatementKind> = new Set([
  'use',
  'create-database',
  'drop-database',
  'alter-database',
])

/** The kinds that are a SET, whose text is read for what it sets sql_mode to. */
const SETS: ReadonlySet<StatementKind> = new Set(['set', 'set-global'])
/**
 * The kinds whose statement may set the session's sql_mode: a SET, and one that is read no
 * further than to know it is none of the others, which may run text or be a block.
 */
const MAY_SET_MODE: ReadonlySet<StatementKind> = new Set([...SETS, 'other'])

function noneOfEach(): Record<StatementKind, number> {
  return Object.fromEntries(STATEMENT_KINDS.map((kind) => [kind, 0])) as Record<
    StatementKind,
    number
  >
}

/** Counts one more, and keeps it if it is among the first: made only then. */
function list<T>(listed: Listed<T>, make: () => T): void {
  listed.total += 1
  if (listed.first.length < LISTED) listed.first.push(make())
}

function place(statement: SplitStatement): Place {
  return { n: statement.index, line: statement.line, head: shown(statement.text, HEAD) }
}

/**
 * The first database a statement names that isn't the chosen one; undefined when it names
 * none. Compared as written: a name that differs only in case is another database on a server
 * that tells them apart, and one tick too many on a server that doesn't.
 */
function elsewhere(head: StatementHead, chosen: string): string | undefined {
  if (head.database !== undefined && head.database !== chosen) return head.database
  return head.others?.find((database) => database !== chosen)
}

function leaving(statement: SplitStatement, kind: StatementKind, database?: string): Leaving {
  const entry: Leaving = { ...place(statement), kind }
  if (database !== undefined) entry.database = shown(database, NAME)
  return entry
}

/** How many lines end in the text. */
function lineFeeds(text: string): number {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count += 1
  return count
}

/**
 * Whether a statement that isn't read as a SET may set sql_mode all the same: it names it, has
 * code that runs, and is of a kind that may. A statement that fills or changes a table sets
 * nothing, whatever its data says.
 */
function maySetMode(text: string, kind: StatementKind, reading: Reading): boolean {
  if (!MAY_SET_MODE.has(kind) || !readsSqlMode(text)) return false
  return new Words(text, reading).peek() !== null
}

/**
 * An XA transaction that is prepared outlives its connection, locks and all, until someone
 * commits it by name: an import can't leave that behind when it stops.
 */
function xaRefusal(statement: SplitStatement): Refusal {
  return {
    n: statement.index,
    line: statement.line,
    message: `Statement ${statement.index}, which starts on line ${statement.line}, is an XA statement: an import doesn’t run XA transactions.`,
  }
}

function splitRefusal(error: SplitError): Refusal {
  return { n: error.statement, line: error.line, message: error.message }
}

/**
 * A file whose text broke off, at the statement and the line it had been read to. Text that
 * isn't UTF-8 has been given out up to its first such byte, so that is where the byte is; a
 * .gz that isn't whole stops where its unpacking did, which says nothing of where the damage is.
 */
function sourceRefusal(error: SourceError, n: number, line: number): Refusal {
  if (error.offset === undefined) return { n, message: error.message }
  return {
    n,
    line,
    offset: error.offset,
    message: `${error.message} It is on line ${line}, in or just before statement ${n}.`,
  }
}

function sameMode(a: SplitMode, b: SplitMode): boolean {
  return a.noBackslashEscapes === b.noBackslashEscapes && a.ansiQuotes === b.ansiQuotes
}

/** Whether two readings cut the same statements, send the same of them, into one database. */
export function sameReading(a: SessionReading, b: SessionReading): boolean {
  return sameMode(a, b) && a.reads === b.reads && a.database === b.database
}

/** What a SET assigns to: the session's sql_mode, a name that may be it, a user variable. */
type Target = { what: 'mode' | 'maybe' | 'other' } | { what: 'variable'; name: string | undefined }

/**
 * What a SET assigns: a string as written, the session's sql_mode as it is, a user variable,
 * or anything else.
 */
type Assigned = { literal: string } | { variable: string | undefined } | 'session' | 'other'

const OTHER: Target = { what: 'other' }
const SESSION_SCOPES: ReadonlySet<string> = new Set(['SESSION', 'LOCAL'])
/**
 * The modes of sql_mode that MySQL 8 and MariaDB 10.3 and later both know. A SET of any other
 * fails on the server and leaves the mode as it was, so a name is taken only from these lists.
 */
const MODES: ReadonlySet<string> = new Set([
  'ALLOW_INVALID_DATES',
  'ANSI',
  'ANSI_QUOTES',
  'ERROR_FOR_DIVISION_BY_ZERO',
  'HIGH_NOT_PRECEDENCE',
  'IGNORE_SPACE',
  'NO_AUTO_VALUE_ON_ZERO',
  'NO_BACKSLASH_ESCAPES',
  'NO_DIR_IN_CREATE',
  'NO_ENGINE_SUBSTITUTION',
  'NO_UNSIGNED_SUBTRACTION',
  'NO_ZERO_DATE',
  'NO_ZERO_IN_DATE',
  'ONLY_FULL_GROUP_BY',
  'PAD_CHAR_TO_FULL_LENGTH',
  'PIPES_AS_CONCAT',
  'REAL_AS_FLOAT',
  'STRICT_ALL_TABLES',
  'STRICT_TRANS_TABLES',
  'TRADITIONAL',
])
/** Those that only MySQL knows. */
const MYSQL_MODES: ReadonlySet<string> = new Set(['TIME_TRUNCATE_FRACTIONAL'])
/** Those that only MariaDB knows: its own, and the ones MySQL 8 removed. */
const MARIADB_MODES: ReadonlySet<string> = new Set([
  'DB2',
  'EMPTY_STRING_IS_NULL',
  'IGNORE_BAD_TABLE_OPTIONS',
  'MAXDB',
  'MSSQL',
  'MYSQL323',
  'MYSQL40',
  'NO_AUTO_CREATE_USER',
  'NO_FIELD_OPTIONS',
  'NO_KEY_OPTIONS',
  'NO_TABLE_OPTIONS',
  'ORACLE',
  'POSTGRESQL',
  'SIMULTANEOUS_ASSIGNMENT',
  'TIME_ROUND_FRACTIONAL',
])
/** The modes that stand for several, ANSI_QUOTES among them. */
const WITH_ANSI_QUOTES: ReadonlySet<string> = new Set([
  'ANSI_QUOTES',
  'ANSI',
  'DB2',
  'MAXDB',
  'MSSQL',
  'ORACLE',
  'POSTGRESQL',
])

/**
 * How the session reads strings after a SET, as far as its text says: the mode, null when the
 * statement leaves the session's sql_mode alone, or `unknown` when it sets it to something
 * that isn't read here. It also notes in `kept` which user variables the statement gives the
 * session's mode, and forgets those it gives anything else.
 *
 * The server works out every value of a SET before it assigns any, so `@@sql_mode` in it is
 * the mode before the statement, wherever it stands.
 */
function modeAfter(
  text: string,
  reading: Reading,
  kept: Map<string, SplitMode>,
): SplitMode | 'unknown' | null {
  const words = new Words(text, reading)
  words.next()
  if (words.takes('STATEMENT')) return afterFor(words, reading)
  const scope = { session: true }
  const variables: [string, SplitMode | undefined][] = []
  let after: SplitMode | 'unknown' | null = null
  do {
    // SET NAMES, SET CHARACTER SET and the like are read as if they were assignments too: to
    // nothing that is looked at.
    const target = targetOf(words, scope)
    pastEquals(words)
    const assigned = assignedOf(words)
    if (target.what === 'variable') {
      const mode = assigned === 'session' ? reading.mode : undefined
      if (target.name !== undefined) variables.push([target.name, mode])
    } else if (target.what === 'maybe') after = 'unknown'
    else if (target.what === 'mode') after = modeOf(assigned, reading, kept)
  } while (words.pastComma())
  for (const [name, mode] of variables) keep(kept, name, mode)
  return after
}

/**
 * SET STATEMENT … FOR, where it is read as a SET: on MySQL, which refuses it (on MariaDB the
 * check reads the statement after FOR, see statementHead). What it sets would last as long as
 * the statement after FOR, so it changes nothing here, unless that statement may set sql_mode
 * itself, and for good.
 */
function afterFor(words: Words, reading: Reading): 'unknown' | null {
  for (let word = words.keyword(); word !== 'FOR'; word = words.keyword()) {
    if (!words.next()) return null
  }
  words.next()
  const first = words.peek()
  if (!first) return null
  const statement = words.text.slice(first.start)
  return maySetMode(statement, statementHead(statement, reading).kind, reading) ? 'unknown' : null
}

/**
 * What the next assignment of a SET is to. GLOBAL and the like before a name count for the
 * names after it too, until another says otherwise; after @@ they count for that name alone.
 */
function targetOf(words: Words, scope: { session: boolean }): Target {
  if (words.symbol(AT)) {
    if (!words.symbol(AT)) return { what: 'variable', name: variableName(words) }
    const { database: prefix, name } = words.qualified()
    return systemVariable(name, prefix === undefined || isSessionScope(prefix))
  }
  const word = words.keyword()
  if (SESSION_SCOPES.has(word) || GLOBAL_SCOPES.has(word)) {
    scope.session = SESSION_SCOPES.has(word)
    words.next()
  }
  const { database: prefix, name } = words.qualified()
  // A name with a dot in it is a variable of a component or a key cache, never sql_mode.
  return prefix === undefined ? systemVariable(name, scope.session) : OTHER
}

function isSessionScope(prefix: string): boolean {
  return SESSION_SCOPES.has(prefix.toUpperCase())
}

function systemVariable(name: string | undefined, session: boolean): Target {
  const named = name === undefined ? 'no' : namesSqlMode(name)
  if (named === 'no' || !session) return OTHER
  return { what: named === 'yes' ? 'mode' : 'maybe' }
}

/**
 * The name of the user variable after an @, in small letters, as the server compares them:
 * in quotes of any kind, or bare, where it goes on through dots. Undefined when it is longer
 * than a variable's name can be: that one is not remembered.
 */
function variableName(words: Words): string | undefined {
  const first = words.next()
  if (!first || first.type === 'symbol') return undefined
  if (first.type === 'quoted') return words.unquoted(first)?.toLowerCase()
  let end = first.end
  for (let next = words.peek(); next && touches(words, next, end); next = words.peek()) {
    end = next.end
    words.next()
  }
  return end - first.start > NAME ? undefined : words.text.slice(first.start, end).toLowerCase()
}

/** Whether the piece goes on a bare variable's name that ends at `end`: a dot or a word, no space between. */
function touches(words: Words, token: Token, end: number): boolean {
  if (token.start !== end || token.type === 'quoted') return false
  return token.type === 'word' || words.text.charCodeAt(token.start) === DOT
}

/** Past `=` or `:=`. */
function pastEquals(words: Words): void {
  words.symbol(COLON)
  words.symbol(EQUALS)
}

/** What stands after the `=`: read only when it is one thing and nothing more. */
function assignedOf(words: Words): Assigned {
  const first = words.peek()
  let assigned: Assigned = 'other'
  if (first?.type === 'quoted' || first?.type === 'word') {
    words.next()
    assigned = textOf(words, first)
  } else if (words.symbol(AT)) {
    assigned = words.symbol(AT) ? sessionMode(words) : { variable: variableName(words) }
  }
  // Anything after it makes it part of something larger: two strings joined, a sum, a COLLATE.
  const after = words.peek()
  return after === null || isSymbol(words, after, COMMA) ? assigned : 'other'
}

/**
 * A string as written between its quotes, or a name, bare or in quotes: both servers give a
 * variable of their own a name's text, so `SET sql_mode = ANSI`, and under ANSI_QUOTES
 * `SET sql_mode = "ANSI"`, set it as the string would, an empty name too. What the text names
 * is read by `modeNamed`, which takes a quote, a backslash or a word that is no mode (DEFAULT)
 * for what it can't read.
 */
function textOf(words: Words, token: Token): Assigned {
  const quotes = token.type === 'quoted' ? 1 : 0
  if (token.end - token.start - 2 * quotes > LONGEST_MODE) return 'other'
  return { literal: words.text.slice(token.start + quotes, token.end - quotes) }
}

/** After @@: `session` when what is read is the session's own sql_mode. */
function sessionMode(words: Words): Assigned {
  const { database: prefix, name } = words.qualified()
  const session = prefix === undefined || isSessionScope(prefix)
  return session && name !== undefined && namesSqlMode(name) === 'yes' ? 'session' : 'other'
}

function isSymbol(words: Words, token: Token, code: number): boolean {
  return token.type === 'symbol' && words.text.charCodeAt(token.start) === code
}

/** The mode that sql_mode is set to by what is assigned to it. */
function modeOf(
  assigned: Assigned,
  reading: Reading,
  kept: ReadonlyMap<string, SplitMode>,
): SplitMode | 'unknown' {
  if (assigned === 'session') return reading.mode
  if (assigned === 'other') return 'unknown'
  if ('literal' in assigned) return modeNamed(assigned.literal, reading.mariadb)
  return (assigned.variable !== undefined && kept.get(assigned.variable)) || 'unknown'
}

/**
 * The mode a value of sql_mode names: names of modes this server knows, with commas between,
 * in any case. Anything else in it (a name it doesn't know, a space, a quote, a backslash, a
 * number that stands for bits) is `unknown`: the server refuses most of that and keeps its
 * mode, and what it makes of the rest is not for a guess here.
 */
function modeNamed(value: string, mariadb: boolean): SplitMode | 'unknown' {
  const mode = { noBackslashEscapes: false, ansiQuotes: false }
  if (value === '') return mode
  for (const name of value.split(',')) {
    const known = knownMode(name, mariadb)
    if (known === undefined) return 'unknown'
    if (known === 'NO_BACKSLASH_ESCAPES') mode.noBackslashEscapes = true
    else if (WITH_ANSI_QUOTES.has(known)) mode.ansiQuotes = true
  }
  return mode
}

/** A mode's name in capitals, when this server knows it; undefined when it doesn't. */
function knownMode(name: string, mariadb: boolean): string | undefined {
  // Capitals as JavaScript makes them would turn a long s into S; the server's don't.
  if (!isAscii(name)) return undefined
  const mode = name.toUpperCase()
  return MODES.has(mode) || (mariadb ? MARIADB_MODES : MYSQL_MODES).has(mode) ? mode : undefined
}

/** Remembers the mode a variable was given, or forgets the variable: of a fixed number of them. */
function keep(kept: Map<string, SplitMode>, name: string, mode: SplitMode | undefined): void {
  if (mode === undefined) kept.delete(name)
  else if (kept.has(name) || kept.size < KEPT) kept.set(name, mode)
}

/**
 * What a SET assigns, as far as the session's character set goes: that set (with SET NAMES,
 * SET CHARACTER SET or character_set_client), a user variable, or nothing of it.
 */
type ClientTarget = 'names' | 'client' | { variable: string | undefined } | null

/**
 * What one assignment gives the session's character set or a variable: the name of a set the
 * import refuses statements under, null for one it sends them all under, undefined for what
 * isn't read here or changes nothing.
 */
type SetGiven = string | null | undefined

/**
 * The character set the session reads statements in after a SET of text `text`, as far as that
 * says: one the import refuses statements under, with statement `n` as the one that set it; null for
 * one it sends them all under; `now` when the statement leaves it as it was, or sets it to what
 * isn't read here. It also notes in `kept` which user variables the statement gives a character
 * set, and forgets those it gives anything else.
 *
 * As for sql_mode, every value is worked out before anything is assigned. A variable's name
 * written with an accented letter, which the servers take for the plain one, is not followed.
 */
function clientAfter(
  text: string,
  n: number,
  reading: Reading,
  now: ClientSet | null,
  kept: Map<string, SetGiven>,
): ClientSet | null {
  const words = new Words(text, reading)
  words.next()
  // SET STATEMENT … FOR, read as itself only on MySQL, which refuses it (see statementHead).
  if (words.takes('STATEMENT')) return now
  const scope = { session: true }
  const variables: [string, SetGiven][] = []
  let given: SetGiven
  do {
    const target = clientTarget(words, scope)
    if (target !== null && typeof target === 'object') {
      pastEquals(words)
      if (target.variable !== undefined) variables.push([target.variable, keptGiven(words, now)])
    } else if (target !== null) {
      if (target === 'client') pastEquals(words)
      const set = clientGiven(words, target, kept)
      // Null is a set too: one the import sends every statement under.
      if (set !== undefined) given = set
    }
  } while (words.pastComma())
  for (const [name, set] of variables) keepSet(kept, name, set)
  if (given === undefined) return now
  return given === null ? null : { set: given, setBy: n }
}

/**
 * What the next assignment of a SET is to, for the session's character set. GLOBAL and the like
 * before a name count for the names after it too, as in `targetOf`.
 */
function clientTarget(words: Words, scope: { session: boolean }): ClientTarget {
  if (words.symbol(AT)) {
    if (!words.symbol(AT)) return { variable: variableName(words) }
    return sessionClient(words) ? 'client' : null
  }
  const word = words.keyword()
  if (SESSION_SCOPES.has(word) || GLOBAL_SCOPES.has(word)) {
    scope.session = SESSION_SCOPES.has(word)
    words.next()
  }
  if (words.takes('NAMES') || words.takes('CHARSET')) return 'names'
  if (words.takes('CHARACTER')) return words.takes('SET') ? 'names' : null
  const { database: prefix, name } = words.qualified()
  return prefix === undefined && scope.session && namesClientSet(name) ? 'client' : null
}

/**
 * The set an assignment to the session's character set gives: a set's name, bare or in quotes,
 * or DEFAULT, the server's own, which is taken for one that reads as UTF-8 does. After
 * character_set_client also a user variable, for the set it was given. After SET NAMES a
 * COLLATE may follow. Anything more makes it something else: an expression, not read here.
 */
function clientGiven(
  words: Words,
  target: 'names' | 'client',
  kept: Map<string, SetGiven>,
): SetGiven {
  let given: SetGiven
  if (words.takes('DEFAULT')) given = null
  else if (target === 'client' && words.symbol(AT)) {
    // @@character_set_client is itself, and changes nothing.
    const name = words.symbol(AT) ? undefined : variableName(words)
    given = name === undefined ? undefined : kept.get(name)
  } else given = setNamed(setName(words))
  if (target === 'names' && words.takes('COLLATE')) words.next()
  return endsHere(words) ? given : undefined
}

/** What a user variable is given that a SET can give the session's character set from. */
function keptGiven(words: Words, now: ClientSet | null): SetGiven {
  const first = words.peek()
  let given: SetGiven
  if (first?.type === 'quoted' && words.isString(first)) {
    words.next()
    given = setNamed(words.unquoted(first))
  } else if (words.symbol(AT) && words.symbol(AT) && sessionClient(words)) {
    given = now?.set ?? null
  }
  return endsHere(words) ? given : undefined
}

/** Remembers the set a variable was given, or forgets the variable: of a fixed number of them. */
function keepSet(kept: Map<string, SetGiven>, name: string, set: SetGiven): void {
  if (set === undefined) kept.delete(name)
  else if (kept.has(name) || kept.size < KEPT) kept.set(name, set)
}

/** After @@: whether what is read is the session's own character_set_client. */
function sessionClient(words: Words): boolean {
  const { database: prefix, name } = words.qualified()
  return (prefix === undefined || isSessionScope(prefix)) && namesClientSet(name)
}

function namesClientSet(name: string | undefined): boolean {
  return name !== undefined && isAscii(name) && name.toLowerCase() === 'character_set_client'
}

/** A character set's name as the next piece has it, bare or in quotes. */
function setName(words: Words): string | undefined {
  const token = words.peek()
  if (!token || token.type === 'symbol') return undefined
  words.next()
  if (token.type === 'quoted') return words.unquoted(token)
  return token.end - token.start > NAME ? undefined : words.text.slice(token.start, token.end)
}

/**
 * What the import does under the character set of this name, as `SetGiven` says; undefined for
 * a name the servers take for no set of statements, which they refuse.
 */
function setNamed(name: string | undefined): SetGiven {
  if (name === undefined || !isAscii(name)) return undefined
  const set = name.toLowerCase()
  if (READ_ALIKE.has(set)) return null
  return READ_ALIKE_IN_ASCII.has(set) || READ_OTHERWISE.has(set) ? set : undefined
}

/** Whether what was read is all the assignment holds: the statement ends, or a comma comes. */
function endsHere(words: Words): boolean {
  const after = words.peek()
  return after === null || isSymbol(words, after, COMMA)
}
