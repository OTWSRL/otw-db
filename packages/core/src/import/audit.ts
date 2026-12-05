import { createHash } from 'node:crypto'

/*
 * How an import's statements are written to the audit log. Every statement is logged whole,
 * with one exception that keeps a dump's data out of the log: a long INSERT or REPLACE of
 * nothing but rows of plain values is logged as its two ends, its length and its SHA-256, which
 * is enough to find it in the file.
 *
 * What is left out is only ever such rows. The statement is read as the server reads it, from
 * its first word to its last character: the words up to the table's name, the columns' names,
 * VALUES, and rows of numbers, strings, NULL and the like. Anything else in it (a SELECT, a
 * function, a variable, ON DUPLICATE KEY UPDATE, a comment) is something it reads or does
 * beyond storing what the file holds, and a statement with any of that is logged whole.
 */

/**
 * About how long one event's statements are, in bytes of UTF-8, before the rest go in the next:
 * 32 KiB. A statement is never cut, so one longer than that is an event as long as it is.
 */
export const AUDIT_EVENT_BYTES = 32_768

/** How much of each end of a shortened statement is logged, in characters. */
const END_CHARS = 256

/** A statement no longer than this is logged whole, whatever it is: its ends would be most of it. */
const WHOLE_CHARS = 4 * END_CHARS

/** The statements that are shortened, by their first word. */
const VERB = /^(?:INSERT|REPLACE)$/i

/** The words the server takes between that word and the table's name. None can be a table's name. */
const BEFORE_NAME = /^(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE|INTO)$/i

/** The word the rows follow. */
const BEFORE_ROWS = /^VALUES?$/i

/** The words that are a value by themselves. None reads anything. */
const VALUE_WORD = /^(?:NULL|TRUE|FALSE|DEFAULT)$/i

/** `_binary`, `_utf8mb4`: before a string or a hex value, the character set it is written in. */
const INTRODUCER = /^_[A-Za-z0-9]+$/

const BACKTICK = 0x60
const DOUBLE_QUOTE = 0x22
const QUOTE = 0x27
const BACKSLASH = 0x5c
const DOT = 0x2e
const OPEN = 0x28
const CLOSE = 0x29
const COMMA = 0x2c
const PLUS = 0x2b
const MINUS = 0x2d
const ZERO = 0x30
const LOWER_B = 0x62
const LOWER_E = 0x65
const LOWER_X = 0x78
/** Added to a capital letter's code, it gives the small one's. */
const SMALL = 0x20
/** The first code beyond ASCII. */
const BEYOND_ASCII = 0x80

/** Some of a batch's statements, as one audit event holds them. */
export interface AuditPart {
  /** The place in the batch of its first statement, from 0. */
  from: number
  /** How many statements it holds. */
  count: number
  /** Each as `logged` writes it, ended with `;` and a new line. */
  statement: string
}

/**
 * How the session reads strings when the statements run. It is the batch's own word for how it
 * was split, which the import holds against the server's before each statement.
 */
export interface AuditReading {
  /** A backslash in a string is a character like any other (sql_mode NO_BACKSLASH_ESCAPES). */
  noBackslashEscapes: boolean
}

/**
 * A statement as the audit log keeps it: whole, unless it is a long INSERT or REPLACE of plain
 * rows, which is its start, its length and its SHA-256 as the UTF-8 it was sent as, and its end.
 *
 * Its start is 256 characters from its first word, with its words up to the table's name one
 * space apart, however much white space the file has before and between them: the server skips
 * that, and it must not take the place of the name. Its end is the last 256 characters before
 * any white space the statement ends on.
 *
 * It is whole all the same:
 * - when that is no more than 1,024 characters of it;
 * - when its start doesn't read as INSERT or REPLACE, the words that may follow, and a table's
 *   name that ends within what is logged, with a character to show what comes after it;
 * - when anything but the columns' names, VALUES and rows of plain values follows that name
 *   (see `onlyRows`): what is left out of the log is rows of the file's own data, never
 *   something the statement reads or does.
 */
export function logged(statement: string, reading: AuditReading): string {
  if (statement.length <= WHOLE_CHARS) return statement
  const start = opening(statement)
  if (!start || start.words.length >= END_CHARS) return statement
  const end = gapBefore(statement, statement.length)
  // White space around it and between its first words is not length that hides anything.
  if (start.words.length + end - start.rest <= WHOLE_CHARS) return statement
  if (!onlyRows(statement, start.rest, !reading.noBackslashEscapes)) return statement
  const cut = start.rest + END_CHARS - start.words.length
  const bytes = Buffer.from(statement, 'utf8')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const head = start.words + statement.slice(start.rest, cut)
  const tail = statement.slice(end - END_CHARS, end)
  return `${wholeEnd(head)} … [${bytes.byteLength} bytes, sha256 ${sha256}] … ${wholeStart(tail)}`
}

/** How an INSERT or REPLACE begins. */
interface Opening {
  /**
   * Its words up to the table's name and that name, one space apart, as they were written; then
   * a space, when white space follows the name.
   */
  words: string
  /** Where the statement goes on after them. */
  rest: number
}

/**
 * The start of a statement the server would read as INSERT or REPLACE into a table, up to the
 * end of the table's name: null for anything else, a comment before the end of that name
 * included. White space is what the server skips between words, and a name is read as the
 * server reads one: bare, or in backticks or double quotes with the quote doubled inside, and
 * with its database before a dot.
 *
 * Whether double quotes hold a name is the session's sql_mode to say, which this does not know.
 * Where they hold a string instead, no reading of it makes a statement the server runs: a table
 * is never named by a string.
 */
function opening(statement: string): Opening | null {
  const from = gapAfter(statement, 0)
  let at = wordEnd(statement, from)
  if (!VERB.test(statement.slice(from, at))) return null
  const words = [statement.slice(from, at)]
  for (;;) {
    const next = gapAfter(statement, at)
    const end = wordEnd(statement, next)
    // A word needs white space before it. A quoted name needs none, and is no such word.
    if (next === at || !BEFORE_NAME.test(statement.slice(next, end))) break
    words.push(statement.slice(next, end))
    at = end
  }
  const name = nameAt(statement, at)
  if (!name) return null
  const rest = gapAfter(statement, name.end)
  return {
    words: `${words.join(' ')} ${name.text}${rest > name.end ? ' ' : ''}`,
    rest,
  }
}

/**
 * The table's name that follows the white space at `at`, with a database's before it when it
 * has one: its parts as they were written, a dot between them. Null when no name is there, or
 * when no white space parts a bare name from the word before it.
 */
function nameAt(statement: string, at: number): { text: string; end: number } | null {
  const parts: string[] = []
  let end = at
  for (;;) {
    const from = gapAfter(statement, end)
    const partEnd = quoted(statement, from) ?? wordEnd(statement, from)
    if (partEnd === from) return null
    if (!parts.length && from === at && !isQuote(statement.charCodeAt(from))) return null
    parts.push(statement.slice(from, partEnd))
    end = partEnd
    const dot = gapAfter(statement, end)
    if (statement.charCodeAt(dot) !== DOT) return { text: parts.join('.'), end }
    end = dot + 1
  }
}

function isQuote(code: number): boolean {
  return code === BACKTICK || code === DOUBLE_QUOTE
}

/**
 * Where the quoted name that starts at `at` ends, its last quote included: undefined when none
 * starts there, and `at` itself when it never ends. Two of its quotes inside it are one, in the
 * name.
 *
 * A name in backticks is taken for never ending, too, when one of its backticks follows a
 * character beyond ASCII. A file can have the session read its statements in a character set
 * whose characters of two bytes may end on the byte of a backtick or a backslash (SET NAMES
 * gbk, big5, sjis). The server then takes the last byte of the character before and that byte
 * for one character, and the name goes on where it ends here: what follows would be read as
 * other than it is. No such character ends on the byte of a double quote, or of a single one.
 * The import sends no statement with text beyond ASCII under those sets (errno 1235): this
 * holds the log to what a statement read should one ever go, at the cost of a longer log.
 */
function quoted(statement: string, at: number): number | undefined {
  const quote = statement.charCodeAt(at)
  if (!isQuote(quote)) return undefined
  for (let i = at + 1; i < statement.length; i += 1) {
    if (statement.charCodeAt(i) !== quote) continue
    if (quote === BACKTICK && statement.charCodeAt(i - 1) >= BEYOND_ASCII) return at
    if (statement.charCodeAt(i + 1) !== quote) return i + 1
    i += 1
  }
  return at
}

/**
 * Whether what follows the table's name, from `at` to the statement's end, is nothing but the
 * columns' names in brackets, if any, then VALUES and rows of plain values:
 *
 *     (`id`, `name`) VALUES (1,'a',NULL),(2,_binary 'b',0x00)
 *
 * It is read as the server reads it, and everything has to be accounted for: a row is values
 * with a comma between them, in brackets, and a value is a number, a string in single quotes,
 * NULL, TRUE, FALSE, DEFAULT, or a hex or bit value. Nothing else is: no name, no word, no
 * operator, no bracket inside a row, no string in double quotes (a column's name, under
 * ANSI_QUOTES), no comment anywhere, and nothing after the last row. So a statement that
 * passes names no function, no variable and no other table, in any place.
 *
 * `escapes` says whether a backslash in a string takes the next character with it.
 */
function onlyRows(statement: string, at: number, escapes: boolean): boolean {
  let i = at
  if (statement.charCodeAt(i) === OPEN) {
    i = listEnd(statement, i + 1, columnEnd)
    if (i < 0) return false
    i = gapAfter(statement, i)
  }
  const word = wordEnd(statement, i)
  if (!BEFORE_ROWS.test(statement.slice(i, word))) return false
  i = word
  for (;;) {
    i = gapAfter(statement, i)
    if (statement.charCodeAt(i) !== OPEN) return false
    i = listEnd(statement, i + 1, (text, from) => valueEnd(text, from, escapes))
    if (i < 0) return false
    i = gapAfter(statement, i)
    if (i === statement.length) return true
    if (statement.charCodeAt(i) !== COMMA) return false
    i += 1
  }
}

/**
 * Where the list ends whose `(` is just before `at`, its `)` included: items with a comma
 * between them, or none, each ending where `itemEnd` says. -1 when it isn't that.
 */
function listEnd(
  statement: string,
  at: number,
  itemEnd: (statement: string, at: number) => number,
): number {
  let i = gapAfter(statement, at)
  if (statement.charCodeAt(i) === CLOSE) return i + 1
  for (;;) {
    i = itemEnd(statement, i)
    if (i < 0) return -1
    i = gapAfter(statement, i)
    const code = statement.charCodeAt(i)
    if (code === CLOSE) return i + 1
    if (code !== COMMA) return -1
    i = gapAfter(statement, i + 1)
  }
}

/** Where the column's name at `at` ends, bare or quoted: -1 when none is there. */
function columnEnd(statement: string, at: number): number {
  const end = quoted(statement, at) ?? wordEnd(statement, at)
  return end === at ? -1 : end
}

/** Where the plain value at `at` ends: -1 when what is there is anything else. */
function valueEnd(statement: string, at: number, escapes: boolean): number {
  const text = textEnd(statement, at, escapes)
  if (text !== undefined) return text
  const code = statement.charCodeAt(at)
  if (isDigit(code) || code === DOT || code === PLUS || code === MINUS) {
    return numberEnd(statement, at)
  }
  const end = wordEnd(statement, at)
  const word = statement.slice(at, end)
  if (VALUE_WORD.test(word)) return end
  if (INTRODUCER.test(word)) return textEnd(statement, gapAfter(statement, end), escapes) ?? -1
  return -1
}

/**
 * Where the string, or the hex or bit value, at `at` ends: `'…'`, `X'…'`, `0x…`, `b'…'`, `0b…`.
 * Undefined when none starts there, -1 when one starts and isn't one.
 */
function textEnd(statement: string, at: number, escapes: boolean): number | undefined {
  const code = statement.charCodeAt(at)
  if (code === QUOTE) return stringEnd(statement, at, escapes)
  const next = statement.charCodeAt(at + 1)
  const quotedDigit = next === QUOTE ? digitAfter(code | SMALL) : undefined
  if (quotedDigit) {
    const end = runEnd(statement, at + 2, quotedDigit)
    return statement.charCodeAt(end) === QUOTE ? end + 1 : -1
  }
  // After a 0 only the small letter makes a value: the server reads `0XFF` as a name.
  const digit = code === ZERO ? digitAfter(next) : undefined
  if (!digit) return undefined
  const end = runEnd(statement, at + 2, digit)
  // With no digit, or with more of a word behind its digits, the server reads a name too.
  return end > at + 2 && !isWordPart(statement.charCodeAt(end)) ? end : -1
}

/** What the digits are of the value that a small x or b begins: undefined for any other. */
function digitAfter(letter: number): ((code: number) => boolean) | undefined {
  return letter === LOWER_X ? isHexDigit : letter === LOWER_B ? isBit : undefined
}

/**
 * Where the string in single quotes that starts at `at` ends, its last quote included: -1 when
 * it never ends. Two quotes inside it are one, and with `escapes` a backslash takes the next
 * character with it.
 *
 * -1 too for backslashes that follow a character beyond ASCII and come before a quote. In a
 * character set whose characters of two bytes may end on a backslash's byte (see `quoted`), the
 * server takes the first of them for the end of the character before, and whether the quote
 * ends the string turns around. Before any other character that changes nothing: the string
 * ends where it ends here.
 */
function stringEnd(statement: string, at: number, escapes: boolean): number {
  let i = at + 1
  while (i < statement.length) {
    const code = statement.charCodeAt(i)
    if (code === QUOTE) {
      if (statement.charCodeAt(i + 1) !== QUOTE) return i + 1
      i += 2
    } else if (code === BACKSLASH && escapes) {
      const end = runEnd(statement, i, isBackslash)
      if (statement.charCodeAt(end) === QUOTE && statement.charCodeAt(i - 1) >= BEYOND_ASCII) {
        return -1
      }
      // Two by two they are backslashes: one left over takes the character after them.
      i = end + ((end - i) % 2)
    } else i += 1
  }
  return -1
}

/**
 * Where the number at `at` ends: a sign, digits with a point among them, an exponent. -1 when
 * it isn't one, or when more of a word follows it: the server reads `1st` as a name.
 */
function numberEnd(statement: string, at: number): number {
  const first = signEnd(statement, at)
  const whole = runEnd(statement, first, isDigit)
  const point = statement.charCodeAt(whole) === DOT
  let end = point ? runEnd(statement, whole + 1, isDigit) : whole
  if (end - first === (point ? 1 : 0)) return -1
  if ((statement.charCodeAt(end) | SMALL) === LOWER_E) {
    const exponent = signEnd(statement, end + 1)
    end = runEnd(statement, exponent, isDigit)
    if (end === exponent) return -1
  }
  return isWordPart(statement.charCodeAt(end)) ? -1 : end
}

/** Where a number's digits start: after the sign at `at`, when one is there. */
function signEnd(statement: string, at: number): number {
  const code = statement.charCodeAt(at)
  return code === PLUS || code === MINUS ? at + 1 : at
}

/** Where the characters that `is` one of, from `at` on, end. */
function runEnd(statement: string, at: number, is: (code: number) => boolean): number {
  let i = at
  while (i < statement.length && is(statement.charCodeAt(i))) i += 1
  return i
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39
}

function isHexDigit(code: number): boolean {
  const small = code | SMALL
  return isDigit(code) || (small >= 0x61 && small <= 0x66)
}

function isBit(code: number): boolean {
  return code === ZERO || code === ZERO + 1
}

function isBackslash(code: number): boolean {
  return code === BACKSLASH
}

/** White space as the server skips it between words: a space, and the five from tab to return. */
function isGap(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d)
}

/** What a bare word is made of, to the server: letters, digits, _ and $, and all beyond ASCII. */
function isWordPart(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x24 ||
    code >= 0x80
  )
}

/** Where the white space that starts at `at` ends. */
function gapAfter(statement: string, at: number): number {
  let i = at
  while (i < statement.length && isGap(statement.charCodeAt(i))) i += 1
  return i
}

/** Where the white space that ends at `at` starts. */
function gapBefore(statement: string, at: number): number {
  let i = at
  while (i > 0 && isGap(statement.charCodeAt(i - 1))) i -= 1
  return i
}

/** Where the bare word that starts at `at` ends: `at` itself when none starts there. */
function wordEnd(statement: string, at: number): number {
  let i = at
  while (i < statement.length && isWordPart(statement.charCodeAt(i))) i += 1
  return i
}

/** `text` without the first half of a character cut in two at its end. */
function wholeEnd(text: string): string {
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

/** `text` without the second half of a character cut in two at its start. */
function wholeStart(text: string): string {
  const first = text.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text
}

/**
 * A batch's statements spread over audit events of about 32 KiB each, in their order, measured
 * as the UTF-8 they are written as. A statement is never cut, so one longer than that has an
 * event to itself: whole, as every statement but an INSERT or REPLACE of plain rows is logged, and
 * so as long as the statement. A batch of no statements is one part with none.
 */
export function auditParts(statements: readonly string[], reading: AuditReading): AuditPart[] {
  const parts: AuditPart[] = []
  let part: AuditPart = { from: 0, count: 0, statement: '' }
  let bytes = 0
  statements.forEach((statement, i) => {
    const text = `${logged(statement, reading)};\n`
    const more = Buffer.byteLength(text, 'utf8')
    if (part.count && bytes + more > AUDIT_EVENT_BYTES) {
      parts.push(part)
      part = { from: i, count: 0, statement: '' }
      bytes = 0
    }
    part.statement += text
    part.count += 1
    bytes += more
  })
  parts.push(part)
  return parts
}
