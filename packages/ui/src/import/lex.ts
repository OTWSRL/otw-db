/*
 * A MySQL or MariaDB SQL file cut into statements as its text streams in: where the `mysql`
 * client would end each one, read the way the server reads what it is then sent. An import sends
 * each statement as one query, so a cut in the wrong place runs a string's text as SQL.
 *
 * The rules, each the server's or the client's:
 * - '…' ends at the next quote. Two quotes are one quote inside it, and a backslash takes the
 *   next character with it, unless sql_mode has NO_BACKSLASH_ESCAPES.
 * - "…" is the same, unless sql_mode has ANSI_QUOTES: then it is a name, as `…` is, where two
 *   quotes are one and a backslash is itself.
 * - # starts a comment that runs to the line feed. So does --, but only before a space, a
 *   control character or the end of the text: `5 --1` is two minus signs.
 * - A comment from /* runs to the first star and slash after it, and doesn't nest.
 * - /*! … *\/ is code: strings are read inside it, and the delimiter ends a statement there
 *   too. So is /*M! … *\/ on MariaDB, and only there: MySQL and its client read that one as a
 *   comment, so the splitter is told which of the two the file is for.
 * - The delimiter is ; until a DELIMITER line names another. That is the client's command, not
 *   SQL: the first word of a line, in any case, while no statement is being read. It is never
 *   given out as a statement. While one is being read, the word is text of that statement, as
 *   in both clients: a column can have that name, first on its line.
 * - A statement runs from its first character of code to before its delimiter. Comments and
 *   spaces before it are dropped, those inside it are kept, and text with no code is nothing.
 *
 * Where the client and the server differ, the server's reading is taken: a -- before a control
 * character is a comment, and a star and slash that close an executable comment are one mark.
 * Of the client's commands only DELIMITER is known: `\g`, a `use db` line with no delimiter and
 * the others are sent as SQL, which the server refuses. So is MySQL 9's $$ … $$.
 *
 * A carriage return is sent as the file has it, in a string too: what the clients send with
 * --binary-mode. Without that option they send CR LF as a line feed alone.
 *
 * No patterns: every character is looked at a fixed number of times, whatever the text.
 */

/** The two things in a session's sql_mode that change where a string, and so a statement, ends. */
export interface SplitMode {
  /** NO_BACKSLASH_ESCAPES: a backslash in a string is a plain character. */
  noBackslashEscapes: boolean
  /** ANSI_QUOTES: "…" is a name, not a string. */
  ansiQuotes: boolean
}

/** One statement of the file. */
export interface SplitStatement {
  /** Its number in the file, from 1: the number an import calls it by. */
  index: number
  /** From its first character of code to before its delimiter, less the spaces at its end. */
  text: string
  /** The line its first character is on, from 1. */
  line: number
  /** How long `text` is as UTF-8, in bytes. */
  bytes: number
}

/**
 * Where a statement starts in the text, for another splitter to read it again from there: under
 * another mode, when it turns out the session had one by then.
 */
export interface SplitPoint {
  /** How many statements come before it. */
  statements: number
  /** How many characters of the text come before it, in UTF-16 units. */
  offset: number
  /** The line it is on, from 1. */
  line: number
  /** What ends statements there. */
  delimiter: string
}

/** Why a file can't be split, to say to the person who chose it, with where. */
export class SplitError extends Error {
  constructor(
    message: string,
    /** The number of the statement it is in, or that would have come next. */
    readonly statement: number,
    /** The line it is on; for text that ends too soon, the line that opened what never closed. */
    readonly line: number,
  ) {
    super(message)
    this.name = 'SplitError'
  }
}

/**
 * Cuts text into statements, one at a time: `push` the text as it arrives, take statements with
 * `next` until it answers null, and `end` when no more text is coming, then `next` again for
 * what is left. After any statement the mode can be changed, and nothing after that statement
 * has been read under the old one for good.
 *
 * `push`, `next` and `end` each throw a SplitError for a file that can't be split. One that ends
 * inside a string, a quoted name or a comment is refused by whichever of `end` and the `next`
 * calls after it reads that far: `end` looks no further than the next statement, because the
 * mode may change after it. Once it has thrown, the splitter is done.
 *
 * It holds the statement being read and the text pushed since, never more. A statement is
 * measured in bytes of UTF-8 from its first character to its delimiter, the spaces before the
 * delimiter included, and refused at the piece of text that takes it past `maxStatement`.
 */
export class MySqlSplitter {
  #mode: SplitMode
  readonly #max: number
  readonly #mariadb: boolean
  #text = ''
  /** What has been pushed since the text was last added to. */
  #waiting: string[] = []
  /** How many bytes of it must be waiting before the text is added to: see `#held`. */
  #hold = 0
  /** How many are, counted only while there is such a number to reach. */
  #waitingBytes = 0
  /** How many characters of the text came before what `#text` still holds. */
  #behind = 0
  #final = false
  #r: Reading = {
    at: 0,
    start: -1,
    state: 'code',
    line: 1,
    startLine: 1,
    openLine: 1,
    fresh: true,
    executable: false,
    delimiter: ';',
    count: 0,
    measured: 0,
    bytes: 0,
    given: null,
  }

  /**
   * `maxStatement` is in bytes of UTF-8: the longest statement an import can send. `mariadb`
   * says the server is MariaDB and not MySQL: only there is /*M! … *\/ code. With `from`, the
   * text pushed is the file's from that statement's start on, and is counted on from there.
   */
  constructor(options: {
    mode: SplitMode
    maxStatement: number
    mariadb: boolean
    from?: SplitPoint
  }) {
    this.#mode = copyOf(options.mode)
    this.#max = options.maxStatement
    this.#mariadb = options.mariadb
    if (!options.from) return
    const { statements, offset, line, delimiter } = options.from
    this.#behind = offset
    Object.assign(this.#r, { count: statements, line, delimiter })
  }

  /** Adds text to read: the next piece of the file, cut anywhere. */
  push(text: string): void {
    if (this.#final) throw new Error('MySqlSplitter.push() was called after end().')
    this.#waiting.push(text)
    // Half a pair at a piece's end counts for more here than it is: the text is then looked at
    // a piece sooner, never later.
    if (this.#hold > 0) this.#waitingBytes += utf8Length(text, 0, text.length)
  }

  /**
   * The next statement, or null when the text so far holds no more whole ones. After `end`, the
   * last statement needs no delimiter, and null means the file is done.
   *
   * It throws a SplitError for a statement longer than `maxStatement`, a DELIMITER line it can't
   * follow as the mysql client would, and after `end`, a file that ends inside a string, a
   * quoted name or a comment: the same error `end` throws when it is the one to read that far.
   */
  next(): SplitStatement | null {
    if (this.#waiting.length > 0 && this.#waitingBytes >= this.#hold) this.#take()
    const statement = this.#read()
    this.#hold = statement ? 0 : this.#held()
    return statement
  }

  /**
   * Has `next` read all the text pushed so far, also what waits behind a long statement until
   * as much again has come: for when the text broke off and no more will come. Unlike `end`,
   * what is unfinished stays so: a statement with no delimiter yet is not given out.
   */
  readPushed(): void {
    this.#hold = 0
  }

  /** Where the statement `next` last gave starts; null before the first. */
  get given(): SplitPoint | null {
    return this.#r.given
  }

  /**
   * How many characters of the text pushed are behind it for good: all of them part of no
   * statement still to be given. Whoever keeps the text to read it again can let those go.
   */
  get behind(): number {
    const r = this.#r
    return this.#behind + (r.start >= 0 ? r.start : r.at)
  }

  /**
   * How a session reads strings from here on: for every statement after the last one `next`
   * gave. What had been read of the following one is read again.
   */
  setMode(mode: SplitMode): void {
    this.#mode = copyOf(mode)
    const r = this.#r
    if (r.start < 0) return
    // Before a statement's first character there are only comments and spaces, which read the
    // same under any mode. From it on, back to it: it wasn't DELIMITER, so `fresh` is spent.
    r.at = r.start
    r.line = r.startLine
    r.start = -1
    r.state = 'code'
    r.executable = false
    r.fresh = false
  }

  /**
   * No more text is coming. It throws a SplitError if the file ends inside a string, a quoted
   * name or a comment, or with a statement that is too long, when that shows before another
   * statement does; otherwise the `next` that reads that far throws it. Further on, a statement
   * still to be given may change the mode,
   * and under the new one the text may end where it should: so `end` reads nothing for good,
   * and whoever calls it must take a SplitError from the `next` calls after it as well.
   */
  end(): void {
    this.#final = true
    if (this.#waiting.length > 0) this.#take()
    const kept = { ...this.#r }
    this.#read()
    this.#r = kept
  }

  /** Adds what was pushed to the text, less what earlier statements took of it. */
  #take(): void {
    const r = this.#r
    const from = r.start >= 0 ? r.start : r.at
    const pushed = this.#waiting.length === 1 ? this.#waiting[0]! : this.#waiting.join('')
    this.#text = this.#text.slice(from) + pushed
    this.#behind += from
    r.at -= from
    if (r.start >= 0) {
      r.start = 0
      r.measured -= from
    }
    this.#waiting = []
    this.#waitingBytes = 0
  }

  /**
   * How many bytes of text must be pushed before they are added to an unfinished statement.
   * Each time, the statement so far is copied into one string. Once per piece, a statement of
   * megabytes that comes in kilobytes is copied thousands of times; added to only when as much
   * again has come, twice in all. Never further than the limit: the piece that takes the
   * statement past it is the one it is refused at.
   */
  #held(): number {
    const r = this.#r
    if (r.start < 0) return 0
    const bytes = this.#measure(r.at, false)
    if (bytes > this.#max) throw this.#tooLong()
    if (bytes < LONG) return 0
    // A few characters may be there and not yet read, until what follows them has come: they
    // can be the statement's too.
    const unread = utf8Length(this.#text, r.measured, this.#text.length)
    return Math.min(bytes, this.#max - bytes - unread + 1)
  }

  /**
   * How long the statement being read is up to `to`, in bytes of UTF-8: counted on from where
   * it was last counted to, so each character once. `ended` says nothing follows `to` in the
   * statement; until then, half a pair there is left for when its other half has come.
   */
  #measure(to: number, ended: boolean): number {
    const r = this.#r
    const waits = !ended && isHighSurrogate(this.#text.charCodeAt(to - 1))
    const stop = waits ? to - 1 : to
    r.bytes += utf8Length(this.#text, r.measured, stop)
    r.measured = stop
    return r.bytes
  }

  /** Reads on until a statement is whole; null when the text runs out first. */
  #read(): SplitStatement | null {
    const r = this.#r
    while (r.at < this.#text.length) {
      const found = this.#step()
      if (found === 'more') break
      if (found !== 'on') return found
    }
    return this.#final ? this.#last() : null
  }

  /** Reads what the state it is in reads: `on` to go on, `more` when it needs text to come. */
  #step(): SplitStatement | 'on' | 'more' {
    switch (this.#r.state) {
      case 'code':
        return this.#code()
      case 'single':
      case 'double':
      case 'backtick':
        return this.#quoted()
      case 'line':
        return this.#lineComment()
      case 'block':
        return this.#blockComment()
      case 'gap':
        return this.#gap()
      case 'argument':
        return this.#argument()
    }
  }

  /** What the file ends with, once all of it has been read. */
  #last(): SplitStatement | null {
    const r = this.#r
    if (r.state === 'gap') throw this.#noDelimiter()
    // Too long comes before how it ends, as it does when the text is read on the way.
    if (r.start >= 0 && this.#measure(this.#text.length, true) > this.#max) throw this.#tooLong()
    const unfinished = UNFINISHED[this.#kind()]
    if (unfinished) {
      throw new SplitError(
        `The file ends inside ${unfinished} that starts on line ${r.openLine}.`,
        r.count + 1,
        r.openLine,
      )
    }
    if (r.start < 0) return null
    const statement = this.#statement(this.#text.length)
    r.at = this.#text.length
    r.start = -1
    return statement
  }

  /** The state by what it reads: text in double quotes is a string or a name, by the mode. */
  #kind(): Kind {
    const state = this.#r.state
    if (state === 'single') return 'string'
    if (state === 'double') return this.#mode.ansiQuotes ? 'name' : 'string'
    if (state === 'backtick') return 'name'
    return state === 'block' ? 'comment' : 'other'
  }

  /** Code: up to a statement's end, or to what opens a string, a name or a comment. */
  #code(): SplitStatement | 'on' | 'more' {
    const s = this.#text
    const n = s.length
    const r = this.#r
    const final = this.#final
    const first = r.delimiter.charCodeAt(0)
    let at = r.at
    /** Leaves off at `at`, to read on from there. */
    const leave = <T>(answer: T): T => {
      r.at = at
      return answer
    }
    while (at < n) {
      const c = s.charCodeAt(at)
      if (c === LF) {
        r.line += 1
        r.fresh = true
        at += 1
        continue
      }
      if (isSpace(c)) {
        at += 1
        continue
      }
      // The client looks for its command first, then for the delimiter, then for anything else.
      if (r.start < 0 && (c | 32) === LETTER_D) {
        const command = delimiterCommand(s, at, final)
        if (command === 'more') return leave('more')
        if (command !== 'no') {
          if (!r.fresh) throw this.#misplacedDelimiter()
          if (command === 'bare') throw this.#noDelimiter()
          at += DELIMITER.length + 1
          r.state = 'gap'
          return leave('on')
        }
      }
      if (c === first) {
        const ends = startsWith(s, at, r.delimiter, final)
        if (ends === 'more') return leave('more')
        if (ends === 'yes') {
          const statement = r.start >= 0 ? this.#statement(at) : null
          at += r.delimiter.length
          r.start = -1
          r.executable = false
          r.fresh = false
          if (statement) return leave(statement)
          continue
        }
      }
      if (c === HASH) {
        at += 1
        r.state = 'line'
        return leave('on')
      }
      if (c === DASH) {
        const comment = dashesComment(s, at, final)
        if (comment === 'more') return leave('more')
        if (comment === 'yes') {
          at += 2
          r.state = 'line'
          return leave('on')
        }
      } else if (c === SLASH) {
        const opens = slashOpens(s, at, final, this.#mariadb)
        if (opens === 'more') return leave('more')
        if (opens === 'comment') {
          r.openLine = r.line
          r.fresh = false
          at += 2
          r.state = 'block'
          return leave('on')
        }
        // The mark of an executable comment is read whole, so its star closes nothing.
        if (opens !== 'no') {
          this.#begin(at)
          r.executable = true
          at += opens
          continue
        }
      } else if (c === STAR && r.executable) {
        if (at + 1 >= n && !final) return leave('more')
        if (s.charCodeAt(at + 1) === SLASH) {
          // The server takes these two as one mark: the slash can't open a comment with a
          // star after it.
          r.executable = false
          at += 2
          continue
        }
      }
      this.#begin(at)
      at += 1
      const quoted = QUOTED[c]
      if (quoted) {
        r.openLine = r.line
        r.state = quoted
        return leave('on')
      }
    }
    return leave('more')
  }

  /** Notes where a statement starts, at its first character of code. */
  #begin(at: number): void {
    const r = this.#r
    if (r.start >= 0) return
    r.start = at
    r.startLine = r.line
    r.measured = at
    r.bytes = 0
  }

  /**
   * The statement that ends before `end`, counted. The limit is on all of it up to there: with
   * the spaces at its end left out, a statement would be refused or not by where the text
   * happened to be cut, since those are held with it until its delimiter comes.
   */
  #statement(end: number): SplitStatement {
    const r = this.#r
    const measured = this.#measure(end, true)
    if (measured > this.#max) throw this.#tooLong()
    let stop = end
    // Only what the server takes as a space: a no-break space can be the end of a name.
    while (stop > r.start && isSpace(this.#text.charCodeAt(stop - 1))) stop -= 1
    r.given = {
      statements: r.count,
      offset: this.#behind + r.start,
      line: r.startLine,
      delimiter: r.delimiter,
    }
    r.count += 1
    return {
      index: r.count,
      text: this.#text.slice(r.start, stop),
      line: r.startLine,
      // Each of those spaces is a byte.
      bytes: measured - (end - stop),
    }
  }

  /** A string or a quoted name, to the quote that closes it. */
  #quoted(): 'on' | 'more' {
    const s = this.#text
    const n = s.length
    const r = this.#r
    const quote = QUOTE[r.state as Quoted]
    const escapes = this.#kind() === 'string' && !this.#mode.noBackslashEscapes
    let at = r.at
    while (at < n) {
      const c = s.charCodeAt(at)
      if (c === quote) {
        // A second quote right after makes the two a quote inside: wait to see what follows.
        if (at + 1 >= n && !this.#final) break
        if (s.charCodeAt(at + 1) === quote) {
          at += 2
          continue
        }
        r.at = at + 1
        r.state = 'code'
        return 'on'
      }
      if (c === BACKSLASH && escapes) {
        if (at + 1 >= n) {
          // With no more to come, the backslash is the last of a string that never closed.
          if (this.#final) at = n
          break
        }
        if (s.charCodeAt(at + 1) === LF) r.line += 1
        at += 2
        continue
      }
      if (c === LF) r.line += 1
      at += 1
    }
    r.at = at
    return 'more'
  }

  /** A # or -- comment, and what is left of a DELIMITER line: to the line feed. */
  #lineComment(): 'on' | 'more' {
    const r = this.#r
    const end = this.#text.indexOf('\n', r.at)
    if (end === -1) {
      r.at = this.#text.length
      return 'more'
    }
    r.at = end + 1
    r.line += 1
    r.fresh = true
    r.state = 'code'
    return 'on'
  }

  /** A comment from slash and star, to the first star and slash. */
  #blockComment(): 'on' | 'more' {
    const s = this.#text
    const n = s.length
    const r = this.#r
    let at = r.at
    while (at < n) {
      const c = s.charCodeAt(at)
      if (c === STAR) {
        // The slash may be the next character to come.
        if (at + 1 >= n) break
        if (s.charCodeAt(at + 1) === SLASH) {
          r.at = at + 2
          r.state = 'code'
          return 'on'
        }
      } else if (c === LF) r.line += 1
      at += 1
    }
    r.at = at
    return 'more'
  }

  /** The spaces between DELIMITER and what it names. */
  #gap(): 'on' | 'more' {
    const s = this.#text
    const r = this.#r
    let at = r.at
    while (at < s.length) {
      const c = s.charCodeAt(at)
      if (c === LF) throw this.#noDelimiter()
      if (!isSpace(c)) {
        r.at = at
        r.state = 'argument'
        return 'on'
      }
      at += 1
    }
    r.at = at
    return 'more'
  }

  /**
   * What a DELIMITER line names: the characters up to a space or the line's end. The mysql
   * client takes more than that (a quoted one without its quotes, the first 15 characters of a
   * longer one, a tab as part of one) and takes no backslash. Read another way here, every
   * statement after it would end somewhere else, so anything but 1 to 15 plain characters is
   * refused.
   */
  #argument(): 'on' | 'more' {
    const s = this.#text
    const n = s.length
    const r = this.#r
    let end = r.at
    while (end < n && !endsDelimiter(s.charCodeAt(end))) {
      if (end - r.at >= LONGEST_DELIMITER) throw this.#badDelimiter()
      end += 1
    }
    if (end >= n && !this.#final) return 'more'
    if (s.charCodeAt(end) === CR) {
      // A carriage return ends the line only with a line feed after it.
      if (end + 1 >= n && !this.#final) return 'more'
      if (s.charCodeAt(end + 1) !== LF) throw this.#badDelimiter()
    }
    const delimiter = s.slice(r.at, end)
    if (!plainDelimiter(delimiter)) throw this.#badDelimiter()
    r.delimiter = delimiter
    r.at = end
    r.state = 'line'
    return 'on'
  }

  #tooLong(): SplitError {
    const r = this.#r
    return new SplitError(
      `Statement ${r.count + 1}, which starts on line ${r.startLine}, is longer than ${this.#max.toLocaleString('en')} bytes.`,
      r.count + 1,
      r.startLine,
    )
  }

  #noDelimiter(): SplitError {
    const r = this.#r
    return new SplitError(
      `Line ${r.line}: DELIMITER has nothing after it to end statements with.`,
      r.count + 1,
      r.line,
    )
  }

  /**
   * DELIMITER where a statement would start, but not as the first word of its line: after a
   * statement or a comment on that line. The mysql and mariadb clients each take some of these
   * as the command and some as SQL, and not the same ones. As SQL the server refuses it, and
   * every statement after it would be cut at the old delimiter.
   */
  #misplacedDelimiter(): SplitError {
    const r = this.#r
    return new SplitError(
      `Line ${r.line}: DELIMITER is the mysql client’s command only as the first word of its line.`,
      r.count + 1,
      r.line,
    )
  }

  #badDelimiter(): SplitError {
    const r = this.#r
    return new SplitError(
      `Line ${r.line}: a DELIMITER is 1 to 15 plain characters, with no backslash and no quote first.`,
      r.count + 1,
      r.line,
    )
  }
}

/** Where the reading is: copied whole when `end` looks ahead and puts it back. */
interface Reading {
  /** How far the text has been read. */
  at: number
  /** Where the statement being read starts in the text; -1 before its first character of code. */
  start: number
  state: State
  /** The line `at` is on, from 1. */
  line: number
  /** The line the statement being read starts on. */
  startLine: number
  /** The line that opened the string, name or comment being read. */
  openLine: number
  /**
   * Nothing but spaces has come since the line began: DELIMITER can be its first word. Kept
   * right only while no statement is being read, which is when it is asked.
   */
  fresh: boolean
  /** Inside an executable comment, whose star and slash are one mark. */
  executable: boolean
  delimiter: string
  /** Statements given so far. */
  count: number
  /** How far the statement being read has been measured, and how many bytes it is up to there. */
  measured: number
  bytes: number
  /** Where the statement last given starts. */
  given: SplitPoint | null
}

/**
 * `gap` and `argument` are the two parts of a DELIMITER line after its word; `line` is a comment
 * to the line's end, and the rest of a DELIMITER line.
 */
type State = 'code' | Quoted | 'line' | 'block' | 'gap' | 'argument'
type Quoted = 'single' | 'double' | 'backtick'
type Kind = 'string' | 'name' | 'comment' | 'other'

/** From this many bytes on, an unfinished statement waits to double before it's read on. */
const LONG = 65_536
/** The mysql client keeps 15 characters of a delimiter. */
const LONGEST_DELIMITER = 15
const DELIMITER = 'delimiter'
const LETTER_D = 100

const TAB = 9
const LF = 10
const CR = 13
const SPACE = 32
const BANG = 33
const DOUBLE_QUOTE = 34
const HASH = 35
const SINGLE_QUOTE = 39
const STAR = 42
const DASH = 45
const SLASH = 47
const LETTER_M = 77
const BACKSLASH = 92
const BACKTICK = 96
const DEL = 127

const QUOTE: Record<Quoted, number> = {
  single: SINGLE_QUOTE,
  double: DOUBLE_QUOTE,
  backtick: BACKTICK,
}

/** The state each quote character opens. */
const QUOTED: Record<number, Quoted | undefined> = {
  [SINGLE_QUOTE]: 'single',
  [DOUBLE_QUOTE]: 'double',
  [BACKTICK]: 'backtick',
}

/** What a file may not end inside, as it is said. */
const UNFINISHED: Record<Kind, string | null> = {
  string: 'a string',
  name: 'a quoted name',
  comment: 'a comment',
  other: null,
}

function copyOf(mode: SplitMode): SplitMode {
  return { noBackslashEscapes: mode.noBackslashEscapes, ansiQuotes: mode.ansiQuotes }
}

/** What the server and the client take as a space: these six, and nothing past ASCII. */
function isSpace(c: number): boolean {
  return c === SPACE || (c >= TAB && c <= CR)
}

/**
 * Whether the word at `at`, the first of its line, is the client's DELIMITER command: the word
 * in any case, then a space or a tab. `bare` when the line ends right after it, which the client
 * takes as the command with nothing named. `more` when the text stops before it can tell.
 */
function delimiterCommand(s: string, at: number, final: boolean): 'yes' | 'no' | 'bare' | 'more' {
  const end = at + DELIMITER.length
  for (let i = at; i < end; i += 1) {
    if (i >= s.length) return final ? 'no' : 'more'
    // Setting this bit makes a capital letter small, and no other character a letter.
    if ((s.charCodeAt(i) | 32) !== DELIMITER.charCodeAt(i - at)) return 'no'
  }
  if (end >= s.length) return final ? 'bare' : 'more'
  const after = s.charCodeAt(end)
  if (after === SPACE || after === TAB) return 'yes'
  if (after === LF) return 'bare'
  if (after !== CR) return 'no'
  if (end + 1 >= s.length) return final ? 'no' : 'more'
  return s.charCodeAt(end + 1) === LF ? 'bare' : 'no'
}

/** Whether `word`, whose first character is at `at`, is all there. */
function startsWith(s: string, at: number, word: string, final: boolean): 'yes' | 'no' | 'more' {
  for (let i = 1; i < word.length; i += 1) {
    if (at + i >= s.length) return final ? 'no' : 'more'
    if (s.charCodeAt(at + i) !== word.charCodeAt(i)) return 'no'
  }
  return 'yes'
}

/**
 * Whether the dash at `at` starts a comment: a second dash, then a space, a control character
 * or the end of the text, as the server has it.
 */
function dashesComment(s: string, at: number, final: boolean): 'yes' | 'no' | 'more' {
  if (at + 1 >= s.length) return final ? 'no' : 'more'
  if (s.charCodeAt(at + 1) !== DASH) return 'no'
  if (at + 2 >= s.length) return final ? 'yes' : 'more'
  const after = s.charCodeAt(at + 2)
  return after <= SPACE || after === DEL ? 'yes' : 'no'
}

/**
 * What the slash at `at` opens: a comment, or the mark of an executable comment, given as its
 * length (slash, star and `!`, or on MariaDB `M!`), or nothing.
 */
function slashOpens(
  s: string,
  at: number,
  final: boolean,
  mariadb: boolean,
): 'comment' | 'no' | 'more' | 3 | 4 {
  const n = s.length
  if (at + 1 >= n) return final ? 'no' : 'more'
  if (s.charCodeAt(at + 1) !== STAR) return 'no'
  if (at + 2 >= n) return final ? 'comment' : 'more'
  const after = s.charCodeAt(at + 2)
  if (after === BANG) return 3
  // MySQL and its client know no M! mark: there it is the start of a comment's text.
  if (!mariadb || after !== LETTER_M) return 'comment'
  if (at + 3 >= n) return final ? 'comment' : 'more'
  return s.charCodeAt(at + 3) === BANG ? 4 : 'comment'
}

/** A space or a line's end: where what a DELIMITER line names stops. */
function endsDelimiter(c: number): boolean {
  return c === SPACE || c === LF || c === CR
}

/** Whether a delimiter is one the mysql client reads as it is written. */
function plainDelimiter(delimiter: string): boolean {
  if (delimiter.length < 1 || delimiter.length > LONGEST_DELIMITER) return false
  if (QUOTED[delimiter.charCodeAt(0)]) return false
  for (let i = 0; i < delimiter.length; i += 1) {
    const c = delimiter.charCodeAt(i)
    if (c <= SPACE || c >= DEL || c === BACKSLASH) return false
  }
  return true
}

/**
 * How many bytes the text from `from` to before `to` is as UTF-8, half a surrogate pair counted
 * as what stands in for it. A pair is counted whole from its first half: whoever asks ends at
 * `to` only where no second half follows, or counts for a moment too many.
 */
function utf8Length(text: string, from: number, to: number): number {
  let bytes = to - from
  for (let i = from; i < to; i += 1) {
    const c = text.charCodeAt(i)
    if (c < 0x80) continue
    if (c < 0x800) bytes += 1
    else if (isHighSurrogate(c) && isLowSurrogate(text.charCodeAt(i + 1))) {
      // Two units, four bytes.
      bytes += 2
      i += 1
    } else bytes += 2
  }
  return bytes
}

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff
}

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff
}
