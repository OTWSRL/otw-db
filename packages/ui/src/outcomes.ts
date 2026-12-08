import type { ApiError, QueryResult, ScriptEndLine, ScriptResult, ScriptStop } from './api.ts'
import type { Statement } from './sql.ts'

/** What became of one statement of a run: its result, its error, or nothing, as it never ran. */
export type Outcome =
  | { state: 'ran'; statement: Statement; result: ScriptResult }
  | { state: 'failed'; statement: Statement; error: ApiError }
  | { state: 'not-run'; statement: Statement }

/**
 * What one Go takes, as the server does: more is an import's, which runs files of any length.
 * The server's own figures are in the core, which the app takes types alone from.
 */
export const GO_LIMITS = { statements: 1_000, bytes: 4_194_304 }

/** Why `statements` are too many for one Go, or null when they aren't. */
export function tooBig(statements: readonly Statement[]): string | null {
  if (statements.length > GO_LIMITS.statements) {
    return `A Go runs ${GO_LIMITS.statements.toLocaleString('en')} statements at most: Import SQL runs more.`
  }
  const encoder = new TextEncoder()
  let bytes = 0
  for (const { text } of statements) bytes += encoder.encode(text).length
  return bytes > GO_LIMITS.bytes
    ? 'A Go runs 4 MiB of statements at most: Import SQL runs more.'
    : null
}

/** The rows a run keeps, of all its results: ten times the row limit, as the server's do. */
const KEPT_RESULTS = 10

/**
 * Keeps a run's results' rows as a Go on one session keeps them on the server: each result's up
 * to ten times the row limit in all; past that, a result keeps its count and not its rows.
 */
export function rowBudget(maxRows: number): (result: QueryResult) => ScriptResult {
  let left = maxRows * KEPT_RESULTS
  return (result) => {
    const rowCount = result.rows.length
    const kept = rowCount <= left
    if (kept) left -= rowCount
    return { ...result, rows: kept ? result.rows : [], rowCount, kept }
  }
}

/** Commands whose count of rows changed is worth saying, none included. */
const CHANGES_ROWS = /^(?:INSERT|UPDATE|DELETE|REPLACE|MERGE|COPY)$/

/**
 * A result tab's name: the statement's number, its first word, and how it went, as "1 SELECT ·
 * 20 rows", "2 UPDATE · 3 affected", "⚠ 3 failed", "4 not run".
 */
export function outcomeLabel(outcome: Outcome, index: number): string {
  const n = index + 1
  if (outcome.state === 'not-run') return `${n} not run`
  if (outcome.state === 'failed') {
    return `⚠ ${n} ${outcome.error.code === 'canceled' ? 'canceled' : 'failed'}`
  }
  const { result } = outcome
  const command = commandOf(outcome)
  if (result.columns.length > 0) {
    const count = `${result.rowCount.toLocaleString('en')}${result.truncated ? '+' : ''}`
    return `${n} ${command} · ${count} ${result.rowCount === 1 && !result.truncated ? 'row' : 'rows'}`
  }
  const affected = result.affectedRows
  // MySQL answers 0 rows changed for a CREATE, PostgreSQL nothing: worth saying of a write only.
  if (affected !== null && (affected > 0 || CHANGES_ROWS.test(command))) {
    return `${n} ${command} · ${affected.toLocaleString('en')} affected`
  }
  return `${n} ${command}`
}

/** The line under a run's tabs: "3 of 5 ran · 120 ms · stopped at 3". */
export function runSummary(outcomes: readonly Outcome[], durationMs: number): string {
  const ran = outcomes.filter((o) => o.state !== 'not-run').length
  const parts = [`${ran} of ${outcomes.length} ran`, `${durationMs.toLocaleString('en')} ms`]
  const stopped = outcomes.findIndex((o) => o.state !== 'ran')
  if (stopped !== -1) parts.push(`stopped at ${stopped + 1}`)
  return parts.join(' · ')
}

/** The result to show when a run ends: the failure, or else the last statement that ran. */
export function shownAfter(outcomes: readonly Outcome[]): number {
  const failed = outcomes.findIndex((o) => o.state === 'failed')
  if (failed !== -1) return failed
  const last = outcomes.findLastIndex((o) => o.state === 'ran')
  return Math.max(last, 0)
}

/** The command a statement that ran is named by: the database's word, or its own first word. */
export function commandOf({ result, statement }: Extract<Outcome, { state: 'ran' }>): string {
  return result.command || firstWord(statement.text)
}

/**
 * What the run says of a transaction its statements left open, from its last line; null when
 * none was. Where the server rolled it back itself, it says so; where it is known, which
 * statements that ran are not kept.
 */
export function transactionNote(
  end: Pick<ScriptEndLine, 'why' | 'ran' | 'stoppedAt' | 'transaction' | 'by' | 'since' | 'error'>,
): string | null {
  const why = end.error ? ` (${end.error})` : ''
  switch (end.transaction) {
    case 'committed':
      return 'The statements left a transaction open: committed.'
    case 'rolled-back': {
      // Those that ran after it began, up to the one the run stopped at.
      const last = end.stoppedAt === undefined ? end.ran : end.stoppedAt - 1
      const since = end.since
      const lost =
        since === undefined || since > last
          ? ''
          : since === last
            ? `statement ${since} is not kept`
            : `statements ${since} to ${last} are not kept`
      if (end.by === 'server') {
        const said =
          end.why === 'done' || end.stoppedAt === undefined
            ? 'The server refused the COMMIT at the end and rolled the transaction back'
            : `The server rolled back the transaction when statement ${end.stoppedAt} failed`
        return `${said}${lost ? `: ${lost}` : ''}.${why}`
      }
      const said = 'The statements left a transaction open: rolled back, since they didn’t all run.'
      return lost ? `${said} ${lost[0]!.toUpperCase()}${lost.slice(1)}.` : said
    }
    case 'unknown':
      return `Whether the transaction the statements left open was kept is not known.${why}`
    case 'none':
      return null
  }
}

/** What a run that stopped between two statements says of why, before statement `before`. */
export function stopNote(why: Exclude<ScriptStop, 'done' | 'failed'>, before: number): string {
  switch (why) {
    case 'canceled':
      return `Canceled before statement ${before}.`
    case 'time':
      return `Stopped before statement ${before}: the Go reached its time limit.`
    case 'closed':
      return `Stopped before statement ${before}: the tool was closed.`
    case 'left':
      return `Stopped before statement ${before}: the page let go of the run.`
  }
}

/**
 * The statement's first word in capitals, past spaces and comments, for one the database named
 * no command of. Read a character at a time: a pattern for any number of comments can take
 * hours over one that never closes.
 */
function firstWord(text: string): string {
  let at = 0
  for (;;) {
    while (/\s/.test(text[at] ?? '')) at += 1
    // A comment for versions (/*!40101 …, MariaDB's /*M! …) is code: its mark is passed over and
    // what it holds read, and an empty one's end passed over too.
    const mark = /^\/\*M?!\d*/.exec(text.slice(at, at + 24))
    if (mark) at += mark[0].length
    else if (text.startsWith('*/', at)) at += 2
    else if (text.startsWith('--', at) || text.startsWith('#', at)) {
      const end = text.indexOf('\n', at)
      if (end === -1) return ''
      at = end + 1
    } else if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2)
      if (end === -1) return ''
      at = end + 2
    } else break
  }
  return (/^[A-Za-z_]+/.exec(text.slice(at, at + 64))?.[0] ?? '').toUpperCase()
}
