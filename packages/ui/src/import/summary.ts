import {
  READ_ALIKE_IN_ASCII,
  readsAs,
  type CharacterSetReading,
  type ImportEnded,
  type ImportFailedLine,
} from '@otwdesign/db-core/import'
import type { ImportCheck, Listed, SessionReading, TableCount, Unsent } from './check.ts'
import { shown } from '../clean.ts'
import type { StatementKind } from './head.ts'
import type { SplitMode } from './lex.ts'
import type {
  FailedStatement,
  Reread,
  RunFailure,
  RunOutcome,
  RunResult,
  ServerReading,
} from './run.ts'

/*
 * What the Import SQL dialog works out from a file's check and an import's answers, and the
 * sentences it says them in: here, away from the dialog, so that each can be tested without a
 * browser. Nothing here asks the server anything.
 */

/** How many of anything is listed, as the check lists. */
const LISTED = 100

/** How many statements a sentence names by number: the rest it counts. */
const NAMED = 10

/** The longest name of a table, in characters: as the check cuts the file's names to show them. */
const NAME = 64

/** The importer's number for a statement longer than the session takes, which it doesn't send. */
const PACKET_TOO_LARGE = 1153
/** Its number for a statement the server would read otherwise than it was checked. */
const MISREAD = 1235

type ImportError = ImportFailedLine['error']

/**
 * What a table of the chosen database has to do with the file:
 * - `exists`: the file makes it and doesn't drop it first, so its CREATE fails unless it says
 *   IF NOT EXISTS;
 * - `dropped`: the file drops it, rows and all;
 * - `replaced`: the file drops it and makes it again.
 */
export interface Clash {
  /** The table's name, fit to show. */
  name: string
  what: 'exists' | 'dropped' | 'replaced'
}

/**
 * The tables and views the file makes or drops that the chosen database holds already, in the
 * file's order. `existing` are their names as the server gives them: each is compared as the
 * check shows the file's, which is the only form the check keeps.
 */
export function clashes(tables: readonly TableCount[], existing: readonly string[]): Listed<Clash> {
  const there = new Set(existing.map((name) => shown(name, NAME)))
  const found: Listed<Clash> = { total: 0, first: [] }
  for (const table of tables) {
    const what = clashOf(table)
    if (table.database !== null || !what || !there.has(table.name)) continue
    found.total += 1
    if (found.first.length < LISTED) found.first.push({ name: table.name, what })
  }
  return found
}

function clashOf(table: TableCount): Clash['what'] | null {
  if (table.drops > 0) return table.creates > 0 ? 'replaced' : 'dropped'
  return table.creates > 0 ? 'exists' : null
}

/** A privilege the file's statements need and the login doesn't have in the chosen database. */
export interface MissingPrivilege {
  /** In the server's own words: `CREATE`, `LOCK TABLES`. */
  privilege: string
  /** How many of the file's statements need it. */
  statements: number
}

/**
 * The privileges each kind of statement needs on the database it is in, as far as its first
 * words tell. The kinds left out need none there, or one that depends on more than their kind.
 */
const NEEDS = new Map<StatementKind, readonly string[]>([
  ['create-table', ['CREATE']],
  ['drop-table', ['DROP']],
  ['truncate', ['DROP']],
  ['alter-table', ['ALTER']],
  ['create-index', ['INDEX']],
  ['drop-index', ['INDEX']],
  ['insert', ['INSERT']],
  ['replace', ['INSERT', 'DELETE']],
  ['update', ['UPDATE']],
  ['delete', ['DELETE']],
  ['create-view', ['CREATE VIEW']],
  ['drop-view', ['DROP']],
  ['lock-tables', ['LOCK TABLES']],
  ['create-trigger', ['TRIGGER']],
  ['create-procedure', ['CREATE ROUTINE']],
  ['create-function', ['CREATE ROUTINE']],
  ['create-event', ['EVENT']],
])

/**
 * What the login may not run of the file, in the order the kinds are listed above: null when
 * its grants couldn't be read. `privileges` is import-options' list for the chosen database. A
 * help, as the check is: grants on single tables aren't counted, and the server decides.
 */
export function missingPrivileges(
  kinds: Readonly<Record<StatementKind, number>>,
  privileges: readonly string[] | null,
): MissingPrivilege[] | null {
  if (privileges === null) return null
  if (privileges.includes('ALL PRIVILEGES')) return []
  const needed = new Map<string, number>()
  for (const [kind, names] of NEEDS) {
    if (kinds[kind] === 0) continue
    for (const name of names) needed.set(name, (needed.get(name) ?? 0) + kinds[kind])
  }
  return [...needed]
    .filter(([privilege]) => !privileges.includes(privilege))
    .map(([privilege, statements]) => ({ privilege, statements }))
}

/**
 * Whether the import may go on with the rest of the file as it was checked again: read whole to
 * its end, none of it a statement an import doesn't run, and agreed to where it leaves the
 * chosen database or the session is in another (`elsewhere`).
 */
export function mayGoOn(rest: ImportCheck, agreed: boolean, elsewhere: boolean): boolean {
  if (rest.stopped !== null || rest.refused.total > 0) return false
  return (rest.leaves.total === 0 && !elsewhere) || agreed
}

/**
 * Why the rest of the file was checked again, the first sentence the dialog says of it: the
 * statement left out that the check had read on after as if it ran, or the server's session
 * reading statement `from` otherwise than the check took it to; and how.
 */
export function rereadLine({ from, session, assumed, skipped }: Reread): string {
  const why =
    skipped === undefined
      ? `The server’s session reads the file from statement ${number(from)} on otherwise than the check took it to`
      : `Statement ${number(skipped)} was skipped, and the check had read the statements after it as if it had run: the server’s session reads them otherwise`
  return `${why}. ${readingDifference(session, assumed)} So nothing more was sent, and the rest of the file, from statement ${number(from)}, was checked again as that session reads it. Read what it holds now: the import goes on only when you choose to go on.`
}

/** What the server's reading has that the check's didn't, part by part. */
function readingDifference(session: ServerReading, assumed: SessionReading): string {
  const parts: string[] = []
  if (!sameSplit(session, assumed)) {
    parts.push(`its sql_mode has ${modeWords(session)}, where the check took ${modeWords(assumed)}`)
  }
  const reads = readsAs(session.characterSet)
  if (reads !== assumed.reads) {
    parts.push(
      `it reads statements as ${session.characterSet}, ${READS[reads]}, where the check took a character set ${READS[assumed.reads]}`,
    )
  }
  if (session.database !== assumed.database) {
    const now = session.database === null ? 'no database' : shown(session.database, NAME)
    const then = assumed.database === null ? 'none' : shown(assumed.database, NAME)
    parts.push(`it has ${now} selected, where the check took ${then}`)
  }
  return parts.length > 0 ? `Now ${parts.join('; ')}.` : ''
}

/** What a character set does with the file's text, as a sentence says it. */
const READS: Record<CharacterSetReading, string> = {
  alike: 'which reads the file’s text as it was checked',
  ascii: 'in which the import sends only statements that are all ASCII',
  otherwise: 'in which the import sends no statement',
}

/** The two bits of sql_mode that decide where a statement ends, in words. */
export function modeWords(mode: SplitMode): string {
  const words = [
    mode.noBackslashEscapes && 'NO_BACKSLASH_ESCAPES',
    mode.ansiQuotes && 'ANSI_QUOTES',
  ].filter((word) => word !== false)
  return words.length > 0 ? words.join(' and ') : 'neither NO_BACKSLASH_ESCAPES nor ANSI_QUOTES'
}

/**
 * Whether the import may be started: the file was read whole and holds statements, none of
 * them one an import doesn't run, those that leave the database were agreed to, and the
 * database's name was typed as it is.
 */
export function mayImport(given: {
  check: ImportCheck
  /** The tick for the statements that leave the chosen database. */
  agreed: boolean
  typed: string
  database: string
}): boolean {
  const { check, agreed, typed, database } = given
  if (check.stopped !== null || check.refused.total > 0 || check.statements === 0) return false
  return (check.leaves.total === 0 || agreed) && typed === database
}

/**
 * The two things in a sql_mode's value, as the server writes it, that change where a statement
 * ends. The server writes a mode that brings others (ANSI, ORACLE) with those it brings.
 */
export function splitModeOf(sqlMode: string): SplitMode {
  const modes = new Set(sqlMode.toUpperCase().split(','))
  return {
    noBackslashEscapes: modes.has('NO_BACKSLASH_ESCAPES'),
    ansiQuotes: modes.has('ANSI_QUOTES'),
  }
}

/** Whether text split under one mode is split as under the other. */
export function sameSplit(a: SplitMode, b: SplitMode): boolean {
  return a.noBackslashEscapes === b.noBackslashEscapes && a.ansiQuotes === b.ansiQuotes
}

/** The server's error as the `mysql` client prints it. */
export function errorLine({ errno, code, message }: ImportFailedLine['error']): string {
  const numbers = `ERROR ${errno} (${code})`
  // Of an import that has closed, the server keeps the numbers alone, written the same way.
  return message === numbers ? numbers : `${numbers}: ${message}`
}

/**
 * The first line said of a refused statement: that it failed, or that it was not sent.
 */
export function refusedLine({
  n,
  line,
  error,
}: Pick<FailedStatement, 'n' | 'line' | 'error'>): string {
  const where = line === undefined ? '' : `, on line ${number(line)} of the file,`
  return `Statement ${number(n)}${where} ${error.unsent ? 'was not sent' : 'failed'}.`
}

/**
 * Why a statement was not sent, after its error, which says it in the importer's words: by the
 * error's number, what that means and what can be done. Retrying sends the same statement to
 * the same session, which refuses it the same way: a new import is what reads a larger
 * max_allowed_packet, or a file that sets another character set.
 */
export function unsentLine({ errno }: ImportError): string {
  const nothing =
    'nothing of it reached the server, and nothing changed. Trying it again is refused the same way.'
  switch (errno) {
    case PACKET_TOO_LARGE:
      return `It is longer than the server takes in one statement, so ${nothing} To import it, raise the server’s max_allowed_packet and import the file again, or split the statement in the file.`
    case MISREAD:
      return `The file set a character set in which the server would read this statement otherwise than this import checked it, so ${nothing} To import it, have the file set utf8mb4 (SET NAMES utf8mb4) in place of that set, and import the file again.`
    default:
      return 'Nothing of it reached the server, and nothing changed.'
  }
}

/**
 * What the check says, before anything runs, of the statements the import will refuse unsent
 * for the character set the file set: the first, how many more, and what to do.
 */
export function unsentWarning({ total, first }: Listed<Unsent>): string {
  const { n, line, set, setBy } = first[0]!
  const more = total > 1 ? ` and ${number(total - 1)} more` : ''
  const why = READ_ALIKE_IN_ASCII.has(set)
    ? `in which the server would read text beyond ASCII otherwise than this check did, and statement ${number(n)} holds such text`
    : 'in which the server would read even ASCII otherwise than this check did, so the import sends no statement after it'
  const sets =
    setBy === undefined
      ? `the session reads statements in the character set ${set} already`
      : `statement ${number(setBy)} sets the character set ${set}`
  return `Statement ${number(n)}, on line ${number(line)},${more} will be refused and not sent: ${sets}, ${why}. Have the file set utf8mb4 (SET NAMES utf8mb4) instead.`
}

/**
 * What became of the statements before a refused one. A rollback is never called kept, and a
 * second try is spoken of only where one can be chosen (`canGoOn`).
 */
export function keptAfter({
  n,
  state,
  since,
  canGoOn,
  mayCommit,
  error,
}: Pick<RunFailure, 'n' | 'state' | 'since' | 'canGoOn' | 'mayCommit' | 'error'>): string {
  if (state === 'unknown') return unknownAtFailure(n, since)
  if (state === 'committed' || since === undefined) {
    return state === 'rolled-back'
      ? 'The server rolled the file’s transaction back: what ran in it is undone.'
      : `What ran before statement ${number(n)} is kept.`
  }
  const from = `statement ${number(since)}`
  if (state === 'uncommitted') {
    // A statement of a kind that commits first can have committed it before it failed; one that
    // was not sent did nothing at all.
    const unless =
      mayCommit && !error.unsent
        ? `, unless statement ${number(n)} committed it before it failed`
        : ''
    return `What ran from ${from} on isn’t undone: it is in the file’s open transaction, not yet committed${unless}. What ran before ${from} is kept.`
  }
  const undone = `The server rolled the file’s transaction back: what ran from ${from} on is undone, and what ran before it is kept.`
  const rows =
    'rows those statements put into tables without transactions (MyISAM, Aria), which the server kept'
  if (!canGoOn) return `${undone} Not undone with it: ${rows}.`
  return `${undone} Trying again runs the file again from ${from}. Two things that can’t be put back that way: ${rows}, and user variables they set other than with SET.`
}

/**
 * What there is to choose after a failure, and how long the server waits for it. Where only a
 * stop is left, the notice beside it says why.
 */
export function choiceLine({ canGoOn }: Pick<RunFailure, 'canGoOn'>, leftMs: number): string {
  const locks = 'its connection may hold locks on a live database.'
  return canGoOn
    ? `Try it again, skip it and go on, or stop. The server waits ${clock(leftMs)} for the choice, then closes the import: ${locks}`
    : `The server waits ${clock(leftMs)}, then closes the import itself: ${locks}`
}

/**
 * The statements left out before that going on sends again, said before the choice: the server
 * rolled back the transaction they were left out of (`RunFailure.resends`).
 */
export function resendsLine(resends: readonly number[]): string {
  const one = resends.length === 1
  return `${named(resends)} ${one ? 'was' : 'were'} skipped before. The server rolled back the transaction ${one ? 'it was' : 'they were'} in, and no longer takes ${one ? 'it as one' : 'them as ones'} to skip: trying again, or skipping this one, sends ${one ? 'it' : 'them'} again.`
}

/**
 * The statements left out that ran after all, sent again with a transaction the server rolled
 * back (`RunSkips.sentAgain`).
 */
export function sentAgainLine(sentAgain: readonly number[]): string {
  const one = sentAgain.length === 1
  return `${named(sentAgain)} ${one ? 'was' : 'were'} skipped at first, and ran after all: ${one ? 'it was' : 'they were'} sent again with the transaction the server rolled back.`
}

/** `Statement 4`, `Statements 4 and 6`, `Statements 4, 6 and 9`: the first ten, then a count. */
function named(numbers: readonly number[]): string {
  if (numbers.length === 1) return `Statement ${number(numbers[0]!)}`
  const shown = numbers.slice(0, NAMED).map(number)
  const more = numbers.length - shown.length
  const last = more > 0 ? `${number(more)} more` : shown.pop()!
  return `Statements ${shown.join(', ')} and ${last}`
}

/** What the dialog knows of an import that is over. */
export interface Over {
  /** With what the runner says of the statements left out: how many, and which ran after all. */
  outcome: RunResult
  /** How many statements the file's check counted. */
  total: number
  /** The rows the statements said they changed, and their warnings. */
  affected: number
  warnings: number
  tookMs: number
  /** Nobody chose in time after a failure, so the import was stopped from here. */
  expired: boolean
  /** The failure the import was waiting on when it was stopped, with nothing run since. */
  waited: RunFailure | null
}

/**
 * How an import that is over ended, a sentence at a time; the first says how far it got. What a
 * rollback undid is never among what is said to stay, whoever rolled back: the server at a
 * failure, or the import's end with the file's transaction still open.
 */
export function overSentences(over: Over): string[] {
  const { sentAgain } = over.outcome
  const again = sentAgain === undefined ? [] : [sentAgainLine(sentAgain)]
  return [...howItEnded(over), ...again]
}

function howItEnded(over: Over): string[] {
  const { outcome } = over
  switch (outcome.type) {
    case 'finished':
      return [...finished(over, outcome.ended), ...doubted(outcome.ended)]
    case 'stopped':
      return [...stopped(over, outcome.ended), ...doubted(outcome.ended)]
    case 'closed':
      return closedSentences(outcome)
    case 'unreadable':
      return unreadable(outcome)
    default:
      return []
  }
}

/** How an end is shown: as done, as something to read, or as something that went wrong. */
export function overTone(outcome: RunOutcome): 'success' | 'warning' | 'error' {
  if (outcome.type === 'stopped') return 'warning'
  if (outcome.type !== 'finished') return 'error'
  // A file that ran to its end and left less than it ran is not the green of one that is all there.
  return outcome.ended.rolledBack || outcome.ended.doubt !== undefined ? 'warning' : 'success'
}

function finished({ outcome, affected, warnings, tookMs }: Over, ended: ImportEnded): string[] {
  // What the server left out, and counts as done all the same: not a statement that ran.
  const skipped = outcome.leftOut
  const ran = `${count(ended.done - skipped, 'statement')} in ${took(tookMs)}`
  const left = skipped > 0 ? `, ${count(skipped, 'statement')} skipped` : ''
  if (!ended.rolledBack) {
    return [
      `Imported ${ran}: ${count(affected, 'row')} changed, ${count(warnings, 'warning')}${left}.`,
    ]
  }
  // The rows are as the statements said them, the undone ones too: they are not called changed.
  const rows =
    affected > 0
      ? [`The statements reported ${count(affected, 'row')} changed, those undone among them.`]
      : []
  return [
    `Ran ${ran}: ${count(warnings, 'warning')}${left}. Not all of what they did is kept.`,
    ...rolledBackAtEnd(ended, true),
    ...rows,
  ]
}

function stopped({ total, expired, waited }: Over, ended: ImportEnded): string[] {
  const late = expired ? `${ranOut(waited)} ` : ''
  const where =
    ended.done === 0
      ? `${late}Stopped before statement 1 of ${number(total)} was done.`
      : `${late}Stopped after statement ${number(ended.done)} of ${number(total)}.`
  if (ended.rolledBack) return [where, ...rolledBackAtEnd(ended, false)]
  // The server is back before the transaction it undid, and nothing has run since.
  if (waited?.state === 'rolled-back') return [where, undoneAtFailure(waited.n, waited.since)]
  return [ended.done === 0 ? where : `${where} What ran stays.`]
}

/** Why an import was closed that waited too long at a failure: nobody chose, or there was nothing to choose. */
function ranOut(waited: RunFailure | null): string {
  // Stop was all that was offered: it is not said that no choice was made.
  return waited?.canGoOn === false
    ? 'The import was closed when the time for it ran out.'
    : 'No choice was made in time, so the import was closed.'
}

function unreadable(outcome: RunOutcome & { type: 'unreadable' }): string[] {
  const { statement, line, message, ended } = outcome
  const at = statement === undefined ? '' : ` at statement ${number(statement)}`
  const on = line === undefined ? '' : `, line ${number(line)}`
  const said = [`The file can’t be read on${at}${on}: ${message}`]
  if (!ended) return said
  const closed =
    ended.done === 0
      ? 'The import was closed before statement 1 was done.'
      : `The import was closed after statement ${number(ended.done)}.`
  if (ended.rolledBack) said.push(closed, ...rolledBackAtEnd(ended, false))
  else said.push(ended.done === 0 ? closed : `${closed} What ran stays.`)
  return [...said, ...doubted(ended)]
}

/**
 * What the rollback at an import's end undid, and what stays. `atFileEnd` when the file ran to
 * its end with the transaction open, where the `mysql` client rolls back too: a stop is no such
 * end.
 */
function rolledBackAtEnd(ended: Pick<ImportEnded, 'done' | 'since'>, atFileEnd: boolean): string[] {
  const { done, since } = ended
  const open = atFileEnd ? 'The file left a transaction open' : 'The file had a transaction open'
  const how = atFileEnd
    ? 'it was rolled back, as the mysql client does at the end of a file'
    : 'it was rolled back'
  if (since === undefined) return [`${open}: ${how}, and what ran in it is undone.`]
  const from = `${open} from statement ${number(since)}: ${how}`
  // Open, with nothing of the file done in it yet.
  const undone =
    since > done ? `${from}.` : `${from}, and what ${span(since, done)} did in it is undone.`
  // Nothing ran before the file's first statement.
  return since > 1 ? [`What ran before statement ${number(since)} stays.`, undone] : [undone]
}

function span(first: number, last: number): string {
  return first === last
    ? `statement ${number(first)}`
    : `statements ${number(first)} to ${number(last)}`
}

/**
 * What the server undid when statement `n` failed, said once the import is over. `since` is
 * where the transaction began as far as the server could tell: one that committed and began
 * anew on the way was open from a later statement, so no statement is named as undone.
 */
function undoneAtFailure(n: number, since: number | undefined): string {
  const undone = `When statement ${number(n)} failed, the server rolled the file’s open transaction back: what ran in it is undone.`
  if (since === undefined) return undone
  const kept = since > 1 ? ', and what ran before that stays' : ''
  return `${undone} It was open from statement ${number(since)} at the earliest${kept}.`
}

/**
 * What is known when statement `n` failed in a way that may have committed the file's
 * transaction or rolled it back: a procedure can commit inside, or roll back and pass its error
 * on, and a statement that commits first can fail on that commit. The transaction may be gone
 * after it, or one may be open that the import's end then rolled back, which may be another:
 * nothing is called kept or undone, and nothing is offered to run a second time. `since` is
 * the transaction's first statement.
 */
function unknownAtFailure(n: number, since: number | undefined): string {
  const opened = since === undefined ? '' : ` at statement ${number(since)}`
  const inIt =
    since === undefined || since >= n
      ? 'what ran in it was'
      : `${span(since, n - 1)} ${since === n - 1 ? 'was' : 'were'}`
  return `Statement ${number(n)} failed inside a transaction the file had opened${opened}, and the server can’t tell what became of that transaction. Whether ${inIt} kept is not known: look at the tables before importing again.`
}

/** The statement import-end could not stop, if there is one. */
function doubted({ doubt }: ImportEnded): string[] {
  if (doubt === undefined) return []
  return [
    `Statement ${number(doubt)} was running and would not stop: whether it finished isn’t known.`,
  ]
}

/** How an import ended that nobody here ended: the server closed it, or lost its connection. */
export function closedSentences(outcome: RunOutcome & { type: 'closed' }): string[] {
  const { state, done, failure, rolledBack, since, doubt } = outcome
  const lost = state === 'lost'
  const unknown = failure?.state === 'unknown'
  // After a failure that leaves the transaction's statements in doubt, or that undid them,
  // `done` is the one before the transaction: "after" it would say that nothing ran since. A
  // server that closes the import on a rollback may not know where that transaction began, and
  // gives the earliest place it can have: statements after it may be committed.
  const where = unknown
    ? `when statement ${number(failure.n)} failed`
    : failure?.state === 'rolled-back'
      ? `after statement ${number(failure.n)} failed`
      : done === 0
        ? 'before any statement was done'
        : `after statement ${number(done)}`
  const said = [
    lost
      ? `The server lost the import’s connection to the database ${where}. What a transaction held open is undone.`
      : `The server closed the import ${where}.`,
  ]
  if (failure) said.push(failedLine(failure))
  // Rolled back by the server at the failure, or by the import's end with it still open.
  if (failure?.state === 'rolled-back') said.push(undoneAtFailure(failure.n, since))
  else if (unknown) said.push(unknownAtFailure(failure.n, since))
  else if (rolledBack) said.push(...rolledBackAtEnd({ done, since }, false))
  if (doubt !== undefined) {
    said.push(`Statement ${number(doubt)} was running then: whether it finished isn’t known.`)
  }
  return said
}

function failedLine({ n, error }: FailedStatement): string {
  return `Statement ${number(n)} ${error.unsent ? 'was not sent' : 'failed'}: ${errorLine(error)}`
}

/** A length in bytes, in the unit that fits it: megabytes to one place. */
export function size(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`
  if (bytes < 1_048_576) return `${Math.round(bytes / 1_024)} KB`
  return `${(bytes / 1_048_576).toLocaleString('en', { maximumFractionDigits: 1 })} MB`
}

/** Time left, as minutes and seconds: a second that has begun still shows. */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1_000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** How long something took: seconds to one place, then minutes and seconds, then hours. */
export function took(ms: number): string {
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toLocaleString('en')} s`
  const seconds = Math.floor(ms / 1_000)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/** A whole number as the dialog writes them. */
export function number(value: number): string {
  return value.toLocaleString('en')
}

/** So many of something: `1 statement`, `1,204 statements`. */
export function count(n: number, noun: string): string {
  return `${number(n)} ${noun}${n === 1 ? '' : 's'}`
}
