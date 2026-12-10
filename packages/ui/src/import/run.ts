import {
  batchLast,
  batchNumbers,
  encodeFrames,
  IMPORT_BATCH_BYTES,
  IMPORT_BATCH_STATEMENTS,
  IMPORT_BODY_MS,
  IMPORT_LENGTH_BYTES,
  IMPORT_STATEMENT_BYTES,
  readsAs,
  type ImportEnded,
  type ImportFailedLine,
  type ImportFailureState,
  type ImportLine,
  type ImportModeLine,
  type ImportRunQuery,
  type ImportStarted,
  type ImportStatus,
} from '@otwdesign/db-core/import'
import { ApiError, type Api } from '../api.ts'
import { sameReading, type ReadingFrom, type SessionReading } from './check.ts'
import { shown } from '../clean.ts'
import { readsSqlMode, statementHead, Words, type Reading, type StatementKind } from './head.ts'
import { MySqlSplitter, SplitError, type SplitMode, type SplitPoint } from './lex.ts'

/*
 * Sends a file's statements to an open import, a batch at a time, and follows what the server
 * says of each. The server keeps the position and this side never guesses it:
 *
 * - A batch is sent once. When its answer is lost (30 seconds with no line, the network, a
 *   server error, an answer that isn't the import's lines), nothing more is sent: import-status
 *   is asked until the batch is over, and the import goes on from the position it gives. A page
 *   from a proxy is never read as a statement's failure, nor its 4xx as the server's refusal.
 * - The file is split under the two sql_mode bits the session has. When the server says they
 *   changed, the text after the statement that changed them is split again. So the text is kept
 *   from the first statement the server hasn't called done, and never the file.
 * - A transaction the server rolls back is sent again from its first statement, so the text is
 *   also kept from where the server said a transaction opened: up to KEPT_CHARS. Past that,
 *   such a transaction can't be run again here, and the failure says so.
 * - What is counted is what the server counts. The rows and bytes of a transaction's statements
 *   come off again when it rolls that back, also where they can't be sent again, and when it
 *   ends the import because it can't tell whether the transaction was kept.
 * - The rows counted are those of statements that change rows. For an ALTER TABLE, a CREATE
 *   INDEX and a DROP INDEX the server reports the rows of a table it copied, as the `mysql`
 *   client prints them too: a file's rows would be counted once for its INSERTs and again for
 *   an ALTER after them.
 * - A statement is left out only by the last choice made for it, and only while the server
 *   remembers it as refused: once the server waits on a failure, what was chosen before for
 *   that statement or an earlier one stands no more.
 * - What is said to be left out is what the server left out, and never what was chosen: a
 *   statement named to it in a batch counts once the server has gone past it, and no more once
 *   the server is back before it. Rolled back with its transaction, it is sent again like any
 *   other, and that is said.
 * - A proxy in front of the server that calls a batch too large a request (413) passed none
 *   of it on: batches are half that size from then on, down to one statement.
 * - Once the import was asked to end (by `stop`, at the file's end, for a file that can't be
 *   read on), no statement is sent again, whatever came of the request: the import can only be
 *   asked to end once more.
 * - A statement is sent only while the session's reading the server last said (how it reads
 *   strings, how its character set reads the file, the database selected) is the one the
 *   file's check took for it, which is what the person read. After a refusal the server is
 *   asked first. Where they differ, nothing more is sent: the run pauses (`reread`), and goes
 *   on only with the rest of the file checked again under the server's reading, once the
 *   person has read it (`goOn`). So a batch never holds statements the check took two readings
 *   for, and the server ends one where the session's reading changes.
 */

/** How long the runner waits, and how often it asks, in milliseconds. */
export interface RunTiming {
  /** No line of a batch's answer for this long, and the answer counts as lost. */
  silenceMs: number
  /** How often import-status is asked while a batch whose answer was lost still runs. */
  pollMs: number
  /** How long import-status may go unanswered before the runner says it can't tell. */
  giveUpMs: number
  /**
   * How often import-status is asked while a batch's answer is followed, at the most: the
   * server closes an import nothing has asked about for `idleMs`, and one batch can run for
   * longer. Less, when a third of the server's `idleMs` is less.
   */
  touchMs: number
  /** How long the end of an answer is waited for after its last line. */
  drainMs: number
  /**
   * How long import-end has to answer, and import-status after it to say the import ended. The
   * server waits up to 2 minutes for the reply of the statement it stops and as long for the
   * rollback after it: less than both would call an end lost that is under way.
   */
  endMs: number
}

export const RUN_TIMING: RunTiming = {
  silenceMs: 30_000,
  pollMs: 3_000,
  giveUpMs: 120_000,
  touchMs: 45_000,
  drainMs: 2_000,
  endMs: 270_000,
}

/**
 * The most text kept to split again or send again, in characters (UTF-16 units): 33,554,432,
 * which is 32 times 1,048,576. A batch's own text is a few million at the most; the rest is
 * for a transaction the file holds open across batches.
 */
export const KEPT_CHARS = 33_554_432

/** Batches sent from the same statement with none of them done, before the runner stops. */
const TRIES = 3

/** How much of a failed statement is given to show, in characters. */
const HEAD_CHARS = 256

/** How much of anything the server said is given to show, in characters. */
const MESSAGE_CHARS = 1_024

/** How long the server waits for the choice after a failure, when it gives no time for that. */
const PAUSE_MS = 120_000

/** How long the server keeps an import nothing asks about, when it gives no time for that. */
const IDLE_MS = 300_000

/** What nginx takes as a request's body unless it is set to take more, in bytes. */
const NGINX_BODY_BYTES = 1_048_576

export interface RunOptions {
  api: Pick<Api, 'importRun' | 'importStatus' | 'importEnd'>
  connection: string
  /** What import-start answered: the import's id, how its session reads strings, the limits. */
  started: ImportStarted
  /** The server is MariaDB and not MySQL, as the file's check was told. */
  mariadb: boolean
  /** The file's text, a piece at a time, as `fileText` gives it. */
  text: AsyncIterable<string>
  /** The session's readings the file's check took for its statements: its `readings`. */
  readings: readonly ReadingFrom[]
  /** Told how far the import is, each time that changes. It must not throw. */
  onProgress?: (progress: RunProgress) => void
  timing?: Partial<RunTiming>
  /** In place of KEPT_CHARS. */
  keepChars?: number
}

/** How far an import is, each time that changes. */
export interface RunProgress {
  /** The number of the last statement done or left out. */
  done: number
  /** The bytes of the statements done or left out, as UTF-8. */
  bytes: number
  /**
   * The rows the statements done said they changed, of these kinds as head.ts reads them alone
   * (see `CHANGES_ROWS`): INSERT, REPLACE, UPDATE, DELETE and CREATE TABLE (a plain one says
   * none, one with a SELECT the rows it wrote), and every statement head.ts has no kind for
   * (`other`: CALL, LOAD DATA, a block of statements). Never of ALTER TABLE, CREATE INDEX, DROP
   * INDEX or any other kind: for those the server says the rows of a table it copied, or none.
   *
   * The rows of a transaction come off again when the server rolled it back at a failure, or
   * ended the import there without knowing whether it was kept. They stay when the import's end
   * rolled back a transaction the file left open (`rolledBack` of how it ended): the rows of
   * what was undone are then among them.
   */
  affected: number
  warnings: number
  /** How many statements the server left out, and still counts as left out: see `RunSkips`. */
  leftOut: number
  /** The statement the server said it is still running, and for how long, in milliseconds. */
  running: { n: number; ms: number } | null
  /** A batch's answer was lost, and the server is being asked where the import is. */
  asking: boolean
}

/** A statement the server refused, as it is shown. */
export interface FailedStatement {
  n: number
  /** The line of the file it starts on, and its first characters, fit to show: when still known. */
  line?: number
  head?: string
  /** With `unsent` when the importer refused it without sending it: the server changed nothing. */
  error: ImportFailedLine['error']
  state: ImportFailureState
  /**
   * It may have committed the transaction it failed in: it is of a kind that commits first, by
   * its first words as head.ts reads them, or of one head.ts doesn't know (see `CANT_COMMIT`), or
   * its text is no longer known. Absent for one that can't (an INSERT, a SET), and for one that
   * was not sent.
   */
  mayCommit?: true
}

/** A refused statement the import waits on, for a choice: `retry`, `skip` or `stop`. */
export interface RunFailure extends FailedStatement {
  /** The number of the last statement that still counts as done. */
  done: number
  /** The number of the transaction's first statement, when one is open or was rolled back. */
  since?: number
  /** How long the server waits for the choice from now, in milliseconds; then it closes the import. */
  pauseMs: number
  /** Whether `retry` and `skip` can be chosen. If not, `whyNot` says why, and only `stop` is left. */
  canGoOn: boolean
  whyNot?: string
  /**
   * The statements left out before that `retry` and `skip` send again, in the file's order: the
   * server rolled back the transaction they were left out of, and remembers none of them as
   * refused, so none can be named to it to leave out. One that failed the first time on what
   * has passed since (a deadlock) now runs. Absent when there is none, and when the import
   * can't go on. Never the statement the failure is about: that one has its own choice.
   */
  resends?: number[]
}

/**
 * What became of the statements `skip` was chosen for, as the server's lines and status have
 * it. A choice alone counts for nothing here: the batch that carries it may never arrive.
 */
export interface RunSkips {
  /**
   * How many statements the server left out and still counts as left out: each was named to it
   * in a batch, and the server has gone past it since and is not back before it.
   */
  leftOut: number
  /**
   * The statements that were left out and have run since, in the file's order: the server
   * rolled back the transaction they were left out of, and they were sent again with it.
   * Absent when there is none.
   */
  sentAgain?: number[]
}

/** How the server says its session reads the file's statements, and where they go. */
export interface ServerReading extends SplitMode {
  /** The character set it reads them in, by its name in small letters. */
  characterSet: string
  /** The database selected; null with none. */
  database: string | null
}

/**
 * The run paused before statement `from`: the server's session reads it otherwise than the
 * file's check took it to, so what the check showed is not what would run. Nothing more is sent
 * until the rest of the file, from `point` on, has been checked again under `session` and the
 * person has read that (`goOn`), or the import is stopped.
 */
export interface Reread {
  /** The next statement to be sent: the rest starts there. */
  from: number
  /** Where it starts in the file's text, for the check of the rest to read from. */
  point: SplitPoint
  /** The session's reading, as the server says it now. */
  session: ServerReading
  /** The reading the check took for statement `from`. */
  assumed: SessionReading
  /**
   * The statement the server left out right before `from`, when one was: the check had read
   * on as if it ran.
   */
  skipped?: number
  /**
   * How long the import waits from now, in milliseconds. Then it is stopped: from here, or by
   * the server when it still waits for the choice after a failure.
   */
  pauseMs: number
}

/** Where a run of the import left off, with what became of the statements left out till then. */
export type RunResult = RunOutcome & RunSkips

/** Where a run of the import left off. */
export type RunOutcome =
  /** Every statement of the file is done or was left out, and the import is closed. */
  | { type: 'finished'; ended: ImportEnded }
  /** It was stopped when asked, and the import is closed. */
  | { type: 'stopped'; ended: ImportEnded }
  /** A statement was refused. The import is open, and waits for `retry`, `skip` or `stop`. */
  | { type: 'failed'; failure: RunFailure }
  /**
   * The server reads on otherwise than the check took it to. The import is open, and waits for
   * `goOn` or `stop`.
   */
  | { type: 'reread'; reread: Reread }
  /** The import is over and nobody here ended it: the server closed it, or lost its connection. */
  | {
      type: 'closed'
      state: 'ended' | 'lost'
      done: number
      failure?: FailedStatement
      rolledBack?: boolean
      since?: number
      doubt?: number
    }
  /**
   * The file can't be read on from some place, and nothing after it was sent. Where the text
   * can't be split (`statement` and `line` say where), the statements before it ran first.
   * `ended` when the import was then closed.
   */
  | { type: 'unreadable'; message: string; statement?: number; line?: number; ended?: ImportEnded }
  /**
   * Where the import is can't be told, or it can't go on from there. It may be open, and
   * running: `retry` asks the server again, `stop` ends it.
   *
   * With `ending`, the import was asked to end, at the file's end or by `stop`, and may be open
   * all the same. Nothing more of the file is sent then, so there is no `retry`: `stop` asks
   * again, and what it comes to is of this type.
   */
  | { type: 'unknown'; message: string; ending?: Ending }

/** How an import that was asked to end is to end: with its file done, or stopped before that. */
export type Ending = 'finished' | 'stopped'

type Unknown = RunOutcome & { type: 'unknown' }

/** A statement taken from the splitter that the server hasn't called done. */
interface Taken {
  n: number
  line: number
  head: string
  bytes: number
  /** Where it starts: from there the text can be split again. */
  point: SplitPoint
  /** Whether the rows the server reports for it are rows it changed: see `CHANGES_ROWS`. */
  changesRows: boolean
  /** Whether it may commit the transaction it runs in: see `CANT_COMMIT`. */
  mayCommit: boolean
  /** What was counted for it, once its line came. */
  counted?: { affected: number; warnings: number }
}

/** A statement read and not yet in a batch. */
interface Read {
  taken: Taken
  text: string
}

interface Batch {
  query: ImportRunQuery
  body: Uint8Array<ArrayBuffer> | null
  /** The number of each of its statements, in order. */
  numbers: number[]
}

interface Totals {
  bytes: number
  affected: number
  warnings: number
}

/** Where the file's open transaction starts, and what was counted before it. */
interface Anchor {
  n: number
  /** Null once its text was let go of: what was counted before it is kept all the same. */
  point: SplitPoint | null
  totals: Totals
}

/** Why an answer is asked about instead of read. */
interface Lost {
  /**
   * Nothing of the batch ran: the API refused it, or a proxy called it too large a request and
   * passed none of it on. Otherwise the batch may be running.
   */
  refused: boolean
  reason: string
}

/**
 * Why import-status didn't say where the import is: it refused, with what it said; it hasn't
 * answered for `giveUpMs`; the asking was let go of; or the time the asking had ran out.
 */
type Untold = { untold: 'refused'; message: string } | { untold: 'silent' | 'halted' | 'late' }

const LATE = Symbol('late')

/**
 * One import of one file. `start` sends it until it is over or something needs a choice; after
 * a failure `retry` and `skip` go on, and `stop` ends the import at any time, at the statement
 * the server is on. Each resolves with where that left it.
 */
export class ImportRunner {
  readonly #options: RunOptions
  readonly #timing: RunTiming
  readonly #keep: number
  readonly #source: AsyncIterator<string>
  /** The file has given all its text. */
  #sourceDone = false
  #splitter: MySqlSplitter
  /** The splitter was told the text is all there, and has given all of it. */
  #closed = false
  /** How the session reads strings, as the server last said: what the text is split under. */
  #mode: SplitMode
  /** The session's reading as the server last said it; null after a refusal, until it is asked. */
  #server: ServerReading | null
  /** The readings the check took, in the file's order: see `ReadingFrom`. */
  #readings: readonly ReadingFrom[]
  /** The text the splitter was given, from the earliest place it may be read from again. */
  readonly #text = new KeptText()
  /** The statements of the batch being built or on its way, and one read past its end. */
  #taken: Taken[] = []
  #held: Read | null = null
  #anchor: Anchor | null = null
  /** The number of the last statement the splitter gave. */
  #last = 0
  /**
   * What the splitter threw with statements read before it, which are sent first: it reads no
   * more. The error stands unless the server then says the text is to be read another way.
   */
  #broken: SplitError | null = null
  /** A batch's bytes at the most: the server's limit, and less once a proxy refused that much. */
  #mostBytes: number
  /** The number of the last statement done or left out, as the server said. */
  #done = 0
  #totals: Totals = { bytes: 0, affected: 0, warnings: 0 }
  #progress: Pick<RunProgress, 'done' | 'running'> = { done: 0, running: null }
  /** How many are asking import-status where the import is: a run, and a stop beside it. */
  #askers = 0
  /**
   * The refused statements to leave out when a batch reaches them: only ones the server still
   * remembers as refused, so none up to the failure a choice is waited for.
   */
  readonly #skips = new Set<number>()
  /** The statements the server left out and still counts as left out: see `#passed`. */
  readonly #leftOut = new Set<number>()
  /** Those it left out and then rolled back with their transaction: they go again with it. */
  readonly #resends = new Set<number>()
  /** Those of them that have run since. */
  readonly #sentAgain = new Set<number>()
  /** The failure a choice is waited for, or was just made on. */
  #failure: RunFailure | null = null
  /** A choice was made, and no batch has been taken since. */
  #chosen = false
  #lost: Lost | null = null
  #tries = { start: 0, count: 0 }
  #begun = false
  #busy = false
  /** Where the last run left off, and what that was made of. */
  #outcome: RunResult | null = null
  #leftFrom: RunOutcome | null = null
  /** `stop` was called: the run that is under way sends nothing more, and ends as the import does. */
  #stopping = false
  /** Lets go of whatever the run waits on when `stop` is called. */
  readonly #halt = new AbortController()
  /**
   * The last request to end the import, how the first one was to end it, and whether the last
   * left the import open after all. Once there is one, no statement is sent any more.
   */
  #ending: Promise<RunOutcome> | null = null
  #endAs: Ending | null = null
  #endFailed = false

  constructor(options: RunOptions) {
    this.#options = options
    this.#timing = { ...RUN_TIMING, ...options.timing }
    this.#keep = options.keepChars ?? KEPT_CHARS
    this.#source = options.text[Symbol.asyncIterator]()
    this.#mode = modeOf(options.started)
    this.#server = readingOf(options.started)
    this.#readings = options.readings
    this.#splitter = this.#split()
    this.#mostBytes = limitOf(options.started.limits.batchBytes, IMPORT_BATCH_BYTES)
  }

  /** How many characters of the file's text are held, for a test to count. */
  get kept(): number {
    return this.#text.chars
  }

  /** Sends the file from its first statement. */
  start(): Promise<RunResult> {
    this.#mayRun()
    if (this.#begun) throw new Error('The import has already started.')
    this.#begun = true
    return this.#run(false)
  }

  /**
   * After a failure: sends the refused statement again, with what follows. After a rollback,
   * that is the whole transaction, from its first statement. After `unknown`: asks the server
   * where the import is, and goes on from there. Not once the import was asked to end.
   */
  retry(): Promise<RunResult> {
    this.#mayRun()
    if (this.#outcome?.type === 'unknown') return this.#run(true)
    this.#mayChoose()
    return this.#run(false)
  }

  /** After a failure: goes on as `retry` does, with the refused statement left out. */
  skip(): Promise<RunResult> {
    this.#mayRun()
    this.#skips.add(this.#mayChoose().n)
    return this.#run(false)
  }

  /**
   * After `reread`: goes on from its statement, with `readings` those of the rest of the file as
   * it was checked again, under the server's reading, and shown.
   */
  goOn(readings: readonly ReadingFrom[]): Promise<RunResult> {
    this.#mayRun()
    if (this.#outcome?.type !== 'reread') throw new Error('The import isn’t waiting on the rest.')
    const { from } = this.#outcome.reread
    if (readings[0]?.from !== from) throw new Error(`The rest is checked from statement ${from}.`)
    this.#readings = [...this.#readings.filter((reading) => reading.from < from), ...readings]
    return this.#run(false)
  }

  /**
   * Ends the import through import-end, once: the server starts no other statement, stops the
   * one that runs, and rolls back what the file left open. Nothing more of the file is sent
   * from here, also when the request to end didn't get through: then `stop` sends it again.
   */
  stop(): Promise<RunResult> {
    if (this.#outcome && isOver(this.#outcome)) return Promise.resolve(this.#outcome)
    this.#stopping = true
    this.#halt.abort()
    return this.#ended('stopped').then((outcome) => this.#leftAt(outcome))
  }

  /**
   * How often import-status is asked for nothing but to have asked, in milliseconds: three
   * times within the time the server keeps an import nothing asks about, however short a host
   * has set that.
   */
  get touchMs(): number {
    const idleMs = timeOf(this.#options.started.limits.idleMs, IDLE_MS)
    return Math.max(1, Math.min(this.#timing.touchMs, Math.floor(idleMs / 3)))
  }

  /**
   * Asks import-status once, to have asked: for whoever shows an import that waits for a choice
   * after a failure, or for the rest of the file to be read again, to call every `touchMs`.
   * Nothing else asks then, and a host may have the server wait longer for the choice than it
   * keeps an import nothing asks about. Not once the import was asked to end: the server is to
   * close it when nothing asks.
   *
   * Null, unless the answer is that the import is over: another window ended it, or its
   * connection went. Then there is no choice to wait for, and it resolves with how the import
   * ended, as `stop` would. No answer is no failure of the import, and an answer that comes
   * once a choice was made, or a stop asked for, is that one's to hear.
   */
  async touch(): Promise<RunResult | null> {
    if (this.#ending || (this.#outcome && isOver(this.#outcome))) return null
    const asked = this.#outcome
    const status = await this.#status().catch(() => null)
    if (!status || this.#busy || this.#ending || this.#outcome !== asked) return null
    if (status.state !== 'ended' && status.state !== 'lost') return null
    return this.#leftAt(this.#closedAs(status))
  }

  #mayRun(): void {
    if (this.#busy) throw new Error('The import is already running.')
    if (this.#outcome && isOver(this.#outcome)) throw new Error('The import is over.')
    // Whatever came of the request: a stop that didn't get through is no leave to go on.
    if (this.#ending) throw new Error('The import was asked to end: it can only be stopped.')
  }

  /**
   * Ends the import, unless that was asked before and didn't leave it open. Asked again, it
   * ends as it first was to: a file that was done is finished, not stopped.
   */
  #ended(as: Ending): Promise<RunOutcome> {
    if (!this.#ending || this.#endFailed) {
      this.#endFailed = false
      this.#endAs ??= as
      this.#ending = this.#end(this.#endAs)
    }
    return this.#ending
  }

  /** The failure `retry` and `skip` act on. */
  #mayChoose(): RunFailure {
    if (this.#outcome?.type !== 'failed') throw new Error('The import hasn’t failed.')
    const { failure } = this.#outcome
    if (!failure.canGoOn) throw new Error('The import can’t go on from this failure.')
    this.#chosen = true
    return failure
  }

  async #run(ask: boolean): Promise<RunResult> {
    this.#busy = true
    this.#tries.count = 0
    try {
      const outcome = await this.#steps(ask)
      // Stopped on the way: whatever the run came to, the import ends as import-end says.
      return this.#leftAt(this.#stopping ? await this.#ending! : outcome)
    } finally {
      this.#busy = false
    }
  }

  /**
   * Notes where a run left off, and says with it what became of the statements left out. Once
   * the import is over, the file is let go of.
   */
  #leftAt(outcome: RunOutcome): RunResult {
    // A run and the stop that cut it short end as one: both are given the same word of it.
    if (this.#outcome && this.#leftFrom === outcome) return this.#outcome
    this.#closedAt(outcome)
    const sentAgain = inOrder(this.#sentAgain)
    const result: RunResult = {
      ...outcome,
      leftOut: this.#leftOut.size,
      ...(sentAgain.length > 0 ? { sentAgain } : {}),
    }
    this.#outcome = result
    this.#leftFrom = outcome
    this.#chosen = false
    // The file may have been read to its end, or not: stopping early lets go of it.
    if (isOver(outcome)) void Promise.resolve(this.#source.return?.()).catch(() => {})
    return result
  }

  /**
   * Where an import that is over ended is the server's last word on how far it got, and on what
   * it left out: the answer to a stop can be the first to say that the batch on its way was
   * taken, and went past the statement it left out. The statement said to be done moves with
   * it, so that no statement is counted as left out past it.
   */
  #closedAt(outcome: RunOutcome): void {
    const done = endedAt(outcome)
    if (done === undefined) return
    const before = { done: this.#progress.done, leftOut: this.#leftOut.size }
    // What the statements up to it were counted at when they had no line: only their bytes.
    if (done !== this.#done) this.#totals = this.#totalsAt(done, null)
    this.#done = done
    this.#progress = { done, running: null }
    this.#passed(done, done)
    if (done !== before.done || this.#leftOut.size !== before.leftOut) this.#report()
  }

  /** Batch after batch, until the import is over or something needs a choice. */
  async #steps(ask: boolean): Promise<RunOutcome> {
    for (;;) {
      if (this.#stopping) return this.#ending!
      if (ask || !this.#server) {
        const told = await this.#told({ halt: this.#halt.signal })
        if (this.#stopping) return this.#ending!
        if ('untold' in told) return this.#untold(told)
        const outcome = ask ? this.#resumed(told) : this.#reread(told)
        if (outcome) return outcome
      }
      let batch: Batch | 'reread' | null
      try {
        batch = await this.#build()
      } catch (error) {
        return this.#unreadable(error)
      }
      if (this.#stopping) return this.#ending!
      if (batch === 'reread') {
        const paused = await this.#paused()
        if (paused) return paused
        continue
      }
      if (!batch) return this.#ended('finished')
      const next = await this.#send(batch)
      if (typeof next !== 'string') return next
      ask = next === 'ask'
    }
  }

  /** A splitter for the text from `from` on, or from the file's top. */
  #split(from?: SplitPoint): MySqlSplitter {
    const { started, mariadb } = this.#options
    return new MySqlSplitter({
      mode: this.#mode,
      maxStatement: limitOf(started.limits.statementBytes, IMPORT_STATEMENT_BYTES),
      mariadb,
      ...(from ? { from } : {}),
    })
  }

  /**
   * The next batch: whole statements from the one after the last done, as many as fit. It ends
   * right after a statement that names sql_mode, since what follows may have to be split another
   * way; and before one the check took another reading for than the server's, which is not
   * sent. A statement to leave out takes no place in it, and a batch leaves out one at the most.
   * Null when the file has no more; `reread` when the next to send is one of those.
   */
  async #build(): Promise<Batch | 'reread' | null> {
    // What was read before the place is done, and the text is still to be read the same way.
    if (this.#broken) throw this.#broken
    const { limits } = this.#options.started
    const mostBytes = this.#mostBytes
    const mostStatements = limitOf(limits.batchStatements, IMPORT_BATCH_STATEMENTS)
    const texts: string[] = []
    let bytes = 0
    let skip: number | undefined
    while (texts.length < mostStatements) {
      const read = this.#held ?? (await this.#readOrBroken())
      if (!read) break
      this.#held = null
      if (this.#skips.has(read.taken.n) && skip === undefined) {
        skip = read.taken.n
        this.#taken.push(read.taken)
        continue
      }
      const cost = IMPORT_LENGTH_BYTES + read.taken.bytes
      const fits = texts.length === 0 || bytes + cost <= mostBytes
      if (this.#skips.has(read.taken.n) || !fits || !this.#readsAsChecked(read.taken.n)) {
        this.#held = read
        break
      }
      this.#taken.push(read.taken)
      texts.push(read.text)
      bytes += cost
      if (readsSqlMode(read.text)) break
    }
    if (texts.length === 0 && skip === undefined) return this.#held ? 'reread' : null
    const query: ImportRunQuery = {
      connection: this.#options.connection,
      import: this.#options.started.import,
      start: this.#done + 1,
      count: texts.length,
      nbe: this.#mode.noBackslashEscapes ? 1 : 0,
      aq: this.#mode.ansiQuotes ? 1 : 0,
      ...(skip === undefined ? {} : { skip }),
    }
    return {
      query,
      body: texts.length > 0 ? (encodeFrames(texts) as Uint8Array<ArrayBuffer>) : null,
      numbers: batchNumbers(query),
    }
  }

  /**
   * The next statement for the batch being built. When the text can't be split on and the
   * batch has statements, null, and the error is kept: one of them may change how the session
   * reads strings with no word of it in its text, and the place may split under what the server
   * says then. So they go first. With none read, and for a file that can't be read at all, it
   * throws.
   */
  async #readOrBroken(): Promise<Read | null> {
    try {
      return await this.#read(this.#taken.length > 0)
    } catch (error) {
      if (!(error instanceof SplitError) || this.#taken.length === 0) throw error
      this.#broken = error
      return null
    }
  }

  /**
   * The next statement of the file, reading on as far as it takes. Null when the file has no
   * more; and with a batch `pending`, when no more text can be kept until that batch is done.
   */
  async #read(pending: boolean): Promise<Read | null> {
    for (;;) {
      const statement = this.#splitter.next()
      if (statement) {
        this.#last = statement.index
        const { index: n, line, bytes, text } = statement
        const head = shown(text, HEAD_CHARS)
        const point = this.#splitter.given!
        return { taken: { n, line, head, bytes, point, ...this.#kindOf(text) }, text }
      }
      if (this.#closed) return null
      if (this.#sourceDone) {
        this.#splitter.end()
        this.#closed = true
        continue
      }
      if (pending && this.#text.chars > this.#keep) return null
      const piece = await this.#source.next()
      if (piece.done) {
        this.#sourceDone = true
        continue
      }
      this.#text.add(piece.value)
      this.#splitter.push(piece.value)
      this.#letGo()
    }
  }

  /**
   * Whether the server's session reads statement `n` as the check took it to: the same reading,
   * by what each says of how statements are cut, which are sent, and where they go.
   */
  #readsAsChecked(n: number): boolean {
    const assumed = readingAt(this.#readings, n)
    const server = this.#server
    return assumed !== undefined && server !== null && sameReading(assumed, sessionOf(server))
  }

  /**
   * The run pauses before the statement held: the server reads it otherwise than the check
   * took it to. The server is asked for its reading now, whole, which the rest is checked under,
   * and for how long it still waits when it waits for the choice after a failure. Null when
   * that reading is the check's after all: the run goes on.
   */
  async #paused(): Promise<RunOutcome | null> {
    const told = await this.#told({ halt: this.#halt.signal })
    if (this.#stopping) return this.#ending!
    if ('untold' in told) return this.#untold(told)
    const outcome = this.#reread(told)
    if (outcome) return outcome
    if (!this.#held || this.#readsAsChecked(this.#held.taken.n)) return null
    const held = this.#held.taken
    const assumed = readingAt(this.#readings, held.n)
    if (!assumed) return this.#unknown(unchecked(held.n))
    if (told.done !== held.n - 1) return this.#unknown(elsewhere(held.n, told.done))
    const { pauseMs } = this.#options.started.limits
    const waits = told.state === 'failed' ? told.pauseLeftMs : undefined
    const skipped = this.#leftOut.has(held.n - 1) ? { skipped: held.n - 1 } : {}
    const reread: Reread = {
      from: held.n,
      point: held.point,
      session: readingOf(told)!,
      assumed,
      ...skipped,
      pauseMs: waits ?? timeOf(pauseMs, PAUSE_MS),
    }
    return { type: 'reread', reread }
  }

  /**
   * Takes the session's reading from what import-status said, before more is sent. When the
   * server now splits the text another way (a refused statement changed it), the text is made
   * ready to be read again from the next statement. Null to go on.
   */
  #reread(status: ImportStatus): RunOutcome | null {
    if (status.state === 'ended' || status.state === 'lost') return this.#closedAs(status)
    this.#server = readingOf(status)
    const mode = modeOf(status)
    if (sameMode(mode, this.#mode)) return null
    // Where the transaction began: one that is open, or one the failure waited on rolled back.
    const since = status.inTransaction || status.state === 'failed' ? status.since : undefined
    return this.#arrive(status.done, since, mode) ? null : this.#unknown(notKept(status.done))
  }

  /** What is said when import-status didn't say where the import is. */
  #untold(told: Untold): Unknown {
    const { giveUpMs } = this.#timing
    return this.#unknown(told.untold === 'refused' ? told.message : notHeard(giveUpMs))
  }

  /**
   * What the statement's kind says of it: whether the rows the server reports for it are rows it
   * changed, and whether it may commit the transaction it runs in.
   */
  #kindOf(text: string): Pick<Taken, 'changesRows' | 'mayCommit'> {
    const reading = { mode: this.#mode, mariadb: this.#options.mariadb }
    const { kind } = statementHead(text, reading)
    const plain =
      CANT_COMMIT[kind] || (kind === 'other' && PLAIN_WORDS.has(firstWord(text, reading)))
    return { changesRows: CHANGES_ROWS[kind], mayCommit: !plain }
  }

  /**
   * Lets go of the text that can't be read again: what comes before the open transaction, the
   * batch that isn't done and what the splitter is still reading. When that is more than is
   * kept, the transaction's text goes first: it can then not be sent again. What was counted
   * before it stays, for when the server rolls it back.
   */
  #letGo(): void {
    this.#text.dropBefore(this.#needed())
    if (this.#text.chars <= this.#keep || !this.#anchor?.point) return
    this.#anchor = { ...this.#anchor, point: null }
    this.#text.dropBefore(this.#needed())
  }

  /** Where the earliest text that may be read again starts. */
  #needed(): number {
    return Math.min(
      this.#anchor?.point?.offset ?? Infinity,
      this.#taken[0]?.point.offset ?? Infinity,
      this.#held?.taken.point.offset ?? Infinity,
      this.#splitter.behind,
    )
  }

  /**
   * Sends a batch, once, and follows its answer: `on` when it is done, `ask` when only
   * import-status can say what became of it, or where the import was left.
   */
  async #send(batch: Batch): Promise<'on' | 'ask' | RunOutcome> {
    const { start } = batch.query
    this.#tries = { start, count: this.#tries.start === start ? this.#tries.count + 1 : 1 }
    if (this.#tries.count > TRIES) return this.#unknown(notTaken(start, this.#lost))
    const flight = new AbortController()
    const letGo = () => flight.abort()
    this.#halt.signal.addEventListener('abort', letGo)
    // One batch can run for longer than the server keeps an import nobody asks about.
    const touch = setInterval(() => void this.#status().catch(() => {}), this.touchMs)
    const answer = { ended: false }
    try {
      const lines = this.#options.api.importRun(batch.query, batch.body, flight.signal)
      return await this.#follow(batch, lines[Symbol.asyncIterator](), answer)
    } catch (error) {
      const tooLarge = error instanceof ApiError && error.status === 413 && !error.ours
      /** The body a proxy turned away for its size. */
      const turnedAway = tooLarge ? batch.body : null
      this.#lost = {
        refused: turnedAway !== null || refuses(error),
        reason: error instanceof Error ? error.message : String(error),
      }
      return turnedAway ? this.#smaller(batch, turnedAway.byteLength) : 'ask'
    } finally {
      clearInterval(touch)
      this.#halt.signal.removeEventListener('abort', letGo)
      // The batch is the import's and not the request's: this lets go of an answer that hasn't
      // ended, and of nothing else. One read to its end is a request that completed, and is
      // left so: cut, it would show as a failed one wherever requests are listed.
      if (!answer.ended) flight.abort()
    }
  }

  /**
   * A proxy in front of the server called the batch too large a request, so none of it reached
   * the server. Batches are at most half its size from here on, which is not another try of
   * the same one. A statement the proxy won't take alone can't be sent: that is said, with
   * what has to change.
   */
  #smaller(batch: Batch, bytes: number): 'ask' | Unknown {
    if (batch.query.count === 1) return this.#unknown(notPassed(batch.numbers[0]!, bytes))
    this.#mostBytes = Math.floor(bytes / 2)
    this.#tries.count -= 1
    return 'ask'
  }

  /**
   * Reads a batch's lines to its last, and notes in `answer` whether the answer came to its end.
   * It throws for an answer that isn't the batch's own, line by line as protocol.ts has them,
   * or that stops: what the batch did is then asked.
   */
  async #follow(
    batch: Batch,
    lines: AsyncIterator<ImportLine>,
    answer: { ended: boolean },
  ): Promise<'on' | RunOutcome> {
    const { limits } = this.#options.started
    // The first line comes once the body has arrived whole, which has its own time.
    let wait = limitOf(limits.bodyMs, IMPORT_BODY_MS) + this.#timing.silenceMs
    /** How many of the batch's statements have run: -1 before the batch was taken. */
    let ran = -1
    let mode: ImportModeLine | null = null
    for (;;) {
      const next = await within(lines.next(), wait)
      if (next === LATE) throw new Error(`The server sent nothing for ${seconds(wait)}.`)
      if (next.done) {
        answer.ended = true
        throw new Error('The answer ended before its last line.')
      }
      const line = asLine(next.value)
      if (!line || !follows(batch, ran, mode !== null, line)) throw notTheAnswer()
      wait = this.#timing.silenceMs
      if (LAST_LINES.has(line.type)) answer.ended = await this.#drained(lines)
      switch (line.type) {
        case 'accepted':
          ran = 0
          this.#chosen = false
          break
        case 'statement':
          ran += 1
          this.#ran(line.n, line)
          break
        case 'beat':
          this.#progress.running = { n: line.n, ms: line.ms }
          this.#report()
          break
        case 'mode':
          mode = line
          break
        case 'done': {
          const since = line.inTransaction ? line.since : undefined
          if (mode) this.#server = readingOf(mode)
          if (this.#arrive(line.done, since, mode ? modeOf(mode) : this.#mode)) return 'on'
          return this.#unknown(notKept(line.done))
        }
        case 'failed':
          return this.#refused(line)
        case 'lost':
          return {
            type: 'closed',
            state: 'lost',
            done: line.done,
            ...(line.doubt === undefined ? {} : { doubt: line.doubt }),
          }
        case 'stopped':
          // Ended from elsewhere, or by `stop`: import-status has how, import-end's answer too.
          throw new Error('The import was ended while the batch ran.')
      }
    }
  }

  /**
   * Waits for the answer to end after its last line, for a moment: the server may count the
   * batch as running until then, and refuse the next one. True when it ended.
   */
  async #drained(lines: AsyncIterator<ImportLine>): Promise<boolean> {
    const end = await within(lines.next(), this.#timing.drainMs).catch((): typeof LATE => LATE)
    return end !== LATE && end.done === true
  }

  /** Counts a statement whose line came: the server has done it, and all before it. */
  #ran(n: number, line: { affected: number; warnings: number }): void {
    const taken = this.#taken.find((statement) => statement.n === n)
    // For a statement that changes no rows, the server reports those of a table it copied.
    const affected = taken?.changesRows === false ? 0 : line.affected
    if (taken) {
      taken.counted = { affected, warnings: line.warnings }
      this.#totals.bytes += taken.bytes
    }
    this.#totals.affected += affected
    this.#totals.warnings += line.warnings
    this.#progress = { done: n, running: null }
    this.#passed(n, n)
    this.#report()
  }

  /** A statement the server refused, as its line said. */
  #refused(line: ImportFailedLine): RunOutcome {
    // What it changed of the session before it failed, nothing says: the server is asked.
    this.#server = null
    const failed = this.#failed(line)
    if (line.ended) {
      const since = line.since === undefined ? {} : { since: line.since }
      this.#over(line.done, line.since)
      return { type: 'closed', state: 'ended', done: line.done, ...since, failure: failed }
    }
    const reached = this.#arrive(line.done, line.since, this.#mode)
    const pauseMs = timeOf(this.#options.started.limits.pauseMs, PAUSE_MS)
    return this.#waiting(failed, line.done, line.since, reached, pauseMs)
  }

  /** A refused statement fit to show: what the file and the server's message hold is cleaned. */
  #failed(failure: Pick<ImportFailedLine, 'n' | 'error' | 'state'>): FailedStatement {
    const { n, error, state } = failure
    const taken = this.#taken.find((statement) => statement.n === n)
    const again = this.#again(n)
    const known = taken ?? again
    // What was not sent did nothing, a commit least of all. Of a statement whose text is no
    // longer known, the kind can't be told.
    const mayCommit = !error.unsent && (taken?.mayCommit ?? (again ? again.mayCommit : true))
    return {
      n,
      ...(known?.line === undefined ? {} : { line: known.line }),
      ...(known?.head === undefined ? {} : { head: known.head }),
      error: {
        errno: error.errno,
        code: shown(error.code, MESSAGE_CHARS),
        message: shown(error.message, MESSAGE_CHARS),
        ...(error.unsent ? { unsent: true as const } : {}),
      },
      state,
      ...(mayCommit ? { mayCommit: true as const } : {}),
    }
  }

  /** The failure last given, when `n` is the statement it was about. */
  #again(n: number): RunFailure | undefined {
    return this.#failure?.n === n ? this.#failure : undefined
  }

  #waiting(
    failed: FailedStatement,
    done: number,
    since: number | undefined,
    reached: boolean,
    pauseMs: number,
  ): RunOutcome {
    this.#unchoose(failed.n, done)
    const resends = inOrder(this.#resends).filter((n) => n !== failed.n)
    const failure: RunFailure = {
      ...failed,
      done,
      ...(since === undefined ? {} : { since }),
      pauseMs,
      canGoOn: reached,
      ...(reached ? {} : { whyNot: this.#whyNot(failed.state, done, since) }),
      ...(reached && resends.length > 0 ? { resends } : {}),
    }
    this.#failure = failure
    return { type: 'failed', failure }
  }

  /**
   * The server waits for a choice on statement `n`, with `done` the last that counts: what was
   * chosen before for `n`, and for any statement before it, stands no more. A batch that was
   * to leave `n` out never ran when the server gives its failure again, and the choice made now
   * must not find the old one in its way. Those before it the server has run or left out to
   * come here, and remembers none of them as refused, also when a rollback then has them sent
   * again. What was chosen for a statement further on stays: after a rollback, the batch
   * hasn't reached it yet.
   */
  #unchoose(n: number, done: number): void {
    this.#passed(n - 1, done)
    this.#skips.delete(n)
  }

  /**
   * Notes what the server's place says of the statements chosen to leave out. It has gone as
   * far as statement `reached` and counts `done` as its last: fewer when a rollback took it
   * back.
   *
   * A statement chosen to leave out that it has gone past, it left out: a batch holds no such
   * statement without naming it, and the server's place moves by nothing but a batch. That is
   * so however the place was heard: by a line, by import-status after an answer that was lost,
   * or by how the import ended. What it left out past `done` it has undone with a transaction,
   * and remembers as refused no more: that statement goes again with the transaction, as one
   * to run. Once the server counts it as done after that, it has run.
   */
  #passed(reached: number, done: number): void {
    for (const n of this.#skips) {
      if (n > reached) continue
      this.#skips.delete(n)
      this.#resends.delete(n)
      this.#leftOut.add(n)
    }
    for (const n of [...this.#leftOut, ...this.#sentAgain]) {
      if (n <= done) continue
      this.#leftOut.delete(n)
      this.#sentAgain.delete(n)
      this.#resends.add(n)
    }
    for (const n of this.#resends) {
      if (n > done) continue
      this.#resends.delete(n)
      this.#sentAgain.add(n)
    }
  }

  #whyNot(state: ImportFailureState, done: number, since: number | undefined): string {
    if (state !== 'rolled-back' || since === undefined) return notKept(done)
    return `The server rolled the file’s transaction back from statement ${number(since)}. To run it again the file’s text from there on is needed, and no more than its last ${number(this.#keep)} characters are kept. The import can only be stopped here.`
  }

  /**
   * The server said where the import is: `done` is the last statement that counts, `since` the
   * first of a transaction that is open or was just rolled back, `mode` how the session reads
   * strings. The text is made ready to be read on from the statement after `done`. False when
   * that text is no longer held: the import can't go on from there. What is counted is the
   * server's `done` either way: a rollback that can't be sent again took its rows back too.
   */
  #arrive(done: number, since: number | undefined, mode: SplitMode): boolean {
    const anchor = since === undefined ? null : this.#anchored(since)
    const totals = this.#totalsAt(done, anchor)
    const reached = this.#rewind(done, mode, anchor)
    this.#anchor = anchor
    this.#taken = reached ? [] : uncounted(this.#taken, done)
    this.#letGo()
    this.#count(done, totals)
    return reached
  }

  /**
   * The server closed the import, with `done` its last statement that counts: before the
   * transaction from `since`, when the failure it closed on undid that, or left it unknown
   * whether it was kept. What is said of the import last is that count, and no more.
   */
  #over(done: number, since: number | undefined): void {
    const anchor = since === undefined ? null : this.#anchored(since)
    const totals = this.#totalsAt(done, anchor)
    this.#taken = uncounted(this.#taken, done)
    this.#count(done, totals)
  }

  /** Says how far the import is, as the server counts it. */
  #count(done: number, totals: Totals): void {
    this.#totals = totals
    this.#done = done
    this.#progress = { done, running: null }
    this.#passed(done, done)
    this.#report()
  }

  /**
   * Where the transaction that starts at statement `since` does, and what was counted before
   * it. Null when neither is known any more.
   */
  #anchored(since: number): Anchor | null {
    if (this.#anchor?.n === since) return this.#anchor
    const first = this.#taken.find((statement) => statement.n === since)
    if (!first) return null
    return { n: since, point: first.point, totals: this.#totalsAt(since - 1, null) }
  }

  /** What was counted when `done` was the last statement done. */
  #totalsAt(done: number, anchor: Anchor | null): Totals {
    if (anchor?.n === done + 1) return { ...anchor.totals }
    const totals = { ...this.#totals }
    for (const { n, bytes, counted } of this.#taken) {
      if (n > done && counted) {
        totals.bytes -= bytes
        totals.affected -= counted.affected
        totals.warnings -= counted.warnings
      }
      // Done or left out with no line seen: what it changed was never said.
      if (n <= done && !counted) totals.bytes += bytes
    }
    return totals
  }

  /**
   * Has the next statement read be the one after `done`, split under `mode`. What was read
   * past it is read again from the text kept; false when that text is gone.
   */
  #rewind(done: number, mode: SplitMode, anchor: Anchor | null): boolean {
    const same = sameMode(mode, this.#mode)
    const past = this.#last - done
    const readOn = past === 0 || (same && past === 1 && this.#held?.taken.n === done + 1)
    if (readOn && (same || !this.#broken)) {
      // Nothing was read past it under another mode. The splitter reads on from where it is.
      if (!same) this.#splitter.setMode(mode)
      this.#mode = mode
      return true
    }
    // A splitter that threw past `done` reads no more, and where the next statement starts was
    // never said: another one reads `done` again as it was sent, and on from there.
    const first = past === 0 ? done : done + 1
    const point = this.#startOf(first, anchor)
    const text = point ? this.#text.from(point.offset) : null
    // Text from anywhere else would be other statements than the file's.
    if (!point || text === null) return false
    const splitter = this.#split(point)
    splitter.push(text)
    if (first === done && splitter.next()?.index !== done) return false
    splitter.setMode(mode)
    this.#mode = mode
    this.#splitter = splitter
    this.#broken = null
    this.#closed = false
    this.#held = null
    this.#last = done
    return true
  }

  /**
   * Where statement `n` starts, when it is one whose text is held. A transaction's first
   * statement can be held though the anchor has let go of it: sent again, it is one of the
   * batch on its way, and a transaction longer than what is kept loses the anchor's hold at
   * once.
   */
  #startOf(n: number, anchor: Anchor | null): SplitPoint | undefined {
    if (anchor?.n === n && anchor.point) return anchor.point
    if (this.#held?.taken.n === n) return this.#held.taken.point
    return this.#taken.find((statement) => statement.n === n)?.point
  }

  /**
   * Asks import-status until it says no batch is running, every `pollMs`. It stops asking when
   * the server refuses; when it hasn't answered for `giveUpMs`; at once when `halt` lets go;
   * and when an asking past `until` got no such answer either. Each is said in place of a
   * status.
   */
  async #told(limit: { halt?: AbortSignal; until?: number } = {}): Promise<ImportStatus | Untold> {
    const { pollMs, giveUpMs } = this.#timing
    const { halt, until = Infinity } = limit
    let heard = Date.now()
    this.#askers += 1
    this.#report()
    try {
      for (;;) {
        try {
          const status = await this.#status(halt)
          if (status.state !== 'running') return status
          heard = Date.now()
          this.#progress = { done: status.done, running: status.running ?? null }
          this.#report()
        } catch (error) {
          if (refuses(error)) return { untold: 'refused', message: error.message }
          if (Date.now() - heard >= giveUpMs) return { untold: 'silent' }
        }
        if (Date.now() >= until) return { untold: 'late' }
        await sleep(pollMs, halt)
        if (halt?.aborted) return { untold: 'halted' }
      }
    } finally {
      // However the asking ended, it is over: whoever follows the import is told so.
      this.#askers -= 1
      this.#report()
    }
  }

  /** One answer of import-status, checked: it rejects for none within `silenceMs`, or by `halt`. */
  async #status(halt?: AbortSignal): Promise<ImportStatus> {
    const { api, connection, started } = this.#options
    const answer = await asked(
      (signal) => api.importStatus(connection, started.import, signal),
      this.#timing.silenceMs,
      halt,
    )
    const status = answer === LATE ? null : asStatus(answer)
    if (!status) throw new Error('The server didn’t say where the import is.')
    return status
  }

  /** Goes on from what import-status said, or says why not. Null to send the next batch. */
  #resumed(status: ImportStatus): RunOutcome | null {
    const mode = modeOf(status)
    if (status.state === 'ended' || status.state === 'lost') return this.#closedAs(status)
    this.#server = readingOf(status)
    if (status.state === 'failed' && status.failure) {
      const failed = this.#failed(status.failure)
      // A batch refused whole after a choice ran nothing: the server waits on the same failure.
      const still = this.#chosen && this.#lost?.refused === true && this.#again(failed.n)
      const reached = this.#arrive(status.done, status.since, mode)
      if (still && reached) return null
      const pauseMs = status.pauseLeftMs ?? timeOf(this.#options.started.limits.pauseMs, PAUSE_MS)
      return this.#waiting(failed, status.done, status.since, reached, pauseMs)
    }
    const since = status.inTransaction ? status.since : undefined
    return this.#arrive(status.done, since, mode) ? null : this.#unknown(notKept(status.done))
  }

  #closedAs(status: ImportStatus): RunOutcome {
    const { done, failure, rolledBack, since, doubt } = status
    const failed = failure ? this.#failed(failure) : undefined
    this.#over(done, since)
    return {
      type: 'closed',
      state: status.state === 'lost' ? 'lost' : 'ended',
      done,
      ...(failed ? { failure: failed } : {}),
      ...(rolledBack === undefined ? {} : { rolledBack }),
      ...(since === undefined ? {} : { since }),
      ...(doubt === undefined ? {} : { doubt }),
    }
  }

  /**
   * Ends the import. No answer isn't a no: the server may have ended it all the same, so
   * import-status is asked. Neither is waited on for longer than `endMs` from now: by then the
   * server has ended an import it was asked to. When the import may be open still, it can be
   * ended again.
   */
  async #end(as: Ending): Promise<RunOutcome> {
    const { api, connection, started } = this.#options
    const { endMs } = this.#timing
    const until = Date.now() + endMs
    try {
      const answer = await asked(
        (signal) => api.importEnd(connection, started.import, signal),
        endMs,
      )
      const ended = answer === LATE ? null : asEnded(answer)
      if (ended) return { type: as, ended }
    } catch (error) {
      if (refuses(error)) return this.#notEnded(as, error.message)
    }
    const idleMs = timeOf(started.limits.idleMs, IDLE_MS)
    const told = await this.#told({ until })
    if ('untold' in told) {
      return this.#notEnded(as, told.untold === 'refused' ? told.message : notSaidEnded(idleMs))
    }
    if (told.state === 'ended') return { type: as, ended: endedAs(told) }
    if (told.state === 'lost') return this.#closedAs(told)
    return this.#notEnded(as, notEnded(idleMs))
  }

  /** The import may be open still. It is ended again when asked, and nothing else is done. */
  #notEnded(as: Ending, why: string): Unknown {
    this.#endFailed = true
    return { ...this.#unknown(why), ending: as }
  }

  /** The file can't be read on: nothing more of it is sent, and the import is ended. */
  async #unreadable(error: unknown): Promise<RunOutcome> {
    const message = error instanceof Error ? error.message : String(error)
    const where =
      error instanceof SplitError ? { statement: error.statement, line: error.line } : {}
    const end = await this.#ended('stopped')
    const ended = end.type === 'stopped' ? { ended: end.ended } : {}
    return { type: 'unreadable', message: shown(message, MESSAGE_CHARS), ...where, ...ended }
  }

  #unknown(message: string): Unknown {
    return { type: 'unknown', message: shown(message, MESSAGE_CHARS) }
  }

  #report(): void {
    const asking = this.#askers > 0
    const leftOut = this.#leftOut.size
    this.#options.onProgress?.({ ...this.#progress, asking, ...this.#totals, leftOut })
  }
}

/** The file's text as the splitter was given it, from some place on: pieces, never joined. */
export class KeptText {
  #pieces: string[] = []
  /** How many characters of the text came before the first piece. */
  #before = 0
  chars = 0

  add(piece: string): void {
    this.#pieces.push(piece)
    this.chars += piece.length
  }

  /** Lets go of the pieces that end before `offset`. */
  dropBefore(offset: number): void {
    while (this.#pieces.length > 0 && this.#before + this.#pieces[0]!.length <= offset) {
      const { length } = this.#pieces.shift()!
      this.#before += length
      this.chars -= length
    }
  }

  /** The text from `offset` on; null when what starts there was let go of. */
  from(offset: number): string | null {
    if (offset < this.#before) return null
    let at = this.#before
    const parts: string[] = []
    for (const piece of this.#pieces) {
      if (at >= offset) parts.push(piece)
      else if (at + piece.length > offset) parts.push(piece.slice(offset - at))
      at += piece.length
    }
    return parts.join('')
  }
}

/**
 * The statements taken past `done`, as not counted: the server counts none of them, and what
 * was taken off the count for them once is not taken off again.
 */
function uncounted(taken: readonly Taken[], done: number): Taken[] {
  return taken
    .filter(({ n }) => n > done)
    .map(({ n, line, head, bytes, point, changesRows, mayCommit }) => ({
      n,
      line,
      head,
      bytes,
      point,
      changesRows,
      mayCommit,
    }))
}

/**
 * Whether the rows the server reports for a statement are rows it changed, by what head.ts
 * says the statement is. An INSERT, a REPLACE, an UPDATE and a DELETE change rows. So may all
 * that head.ts has no kind for: a CALL, a LOAD DATA, a block of statements. A CREATE TABLE
 * reports the rows its SELECT wrote, and none without one. What alters something changes none
 * of its rows: for an ALTER TABLE, a CREATE INDEX and a DROP INDEX the server reports the rows
 * of the table it copied to do so (MyISAM, ALGORITHM=COPY), and the `mysql` client prints them
 * too: a file's rows would be counted once for its INSERTs and again for an index after them.
 * The other kinds report none at all.
 *
 * It is as right as head.ts is, which goes by a statement's first words.
 */
const CHANGES_ROWS: Record<StatementKind, boolean> = {
  insert: true,
  replace: true,
  update: true,
  delete: true,
  other: true,
  'create-table': true,
  'drop-table': false,
  'alter-table': false,
  'create-index': false,
  'drop-index': false,
  truncate: false,
  'create-view': false,
  'drop-view': false,
  'create-trigger': false,
  'create-procedure': false,
  'create-function': false,
  'create-event': false,
  'lock-tables': false,
  'unlock-tables': false,
  'start-transaction': false,
  commit: false,
  set: false,
  'set-global': false,
  use: false,
  'create-database': false,
  'drop-database': false,
  'alter-database': false,
  xa: false,
  account: false,
}

/**
 * Whether a statement of each kind can't commit the transaction it runs in, nor roll it back:
 * an INSERT, a REPLACE, an UPDATE, a DELETE and a USE, which the server calls plain (its
 * STAYS_WITHIN, in packages/core/src/import/api.ts), and a SET. Every other kind commits first,
 * or may. Of what head.ts has no kind for, the plain ones are those that start with a word of
 * `PLAIN_WORDS`.
 */
const CANT_COMMIT: Record<StatementKind, boolean> = {
  insert: true,
  replace: true,
  update: true,
  delete: true,
  use: true,
  set: true,
  'set-global': true,
  other: false,
  'create-table': false,
  'drop-table': false,
  'alter-table': false,
  'create-index': false,
  'drop-index': false,
  truncate: false,
  'create-view': false,
  'drop-view': false,
  'create-trigger': false,
  'create-procedure': false,
  'create-function': false,
  'create-event': false,
  'lock-tables': false,
  'unlock-tables': false,
  'start-transaction': false,
  commit: false,
  'create-database': false,
  'drop-database': false,
  'alter-database': false,
  xa: false,
  account: false,
}

/** The first words of the plain statements head.ts has no kind for, as the server's list has them. */
const PLAIN_WORDS: ReadonlySet<string> = new Set(['SELECT', 'DO', 'SAVEPOINT', 'RELEASE'])

/** A statement's first word, in capitals, past comments as head.ts reads them. */
function firstWord(text: string, reading: Reading): string {
  return new Words(text, reading).keyword()
}

/** Statement numbers in the file's order. */
function inOrder(numbers: ReadonlySet<number>): number[] {
  return [...numbers].sort((a, b) => a - b)
}

/** The last statement that counts, as an import that is over ended; undefined while it isn't. */
function endedAt(outcome: RunOutcome): number | undefined {
  if (outcome.type === 'closed') return outcome.done
  if (outcome.type === 'finished' || outcome.type === 'stopped') return outcome.ended.done
  return outcome.type === 'unreadable' ? outcome.ended?.done : undefined
}

/** Whether the import is closed, so that nothing more can be done with it. */
export function isOver(outcome: RunOutcome): boolean {
  if (outcome.type === 'unreadable') return outcome.ended !== undefined
  return outcome.type === 'finished' || outcome.type === 'stopped' || outcome.type === 'closed'
}

/**
 * A limit the server gave, never past the protocol's own; and the protocol's own when what it
 * gave is no limit. A limit of none would end every batch before its first statement.
 */
function limitOf(given: unknown, most: number): number {
  return isCount(given) && given >= 1 ? Math.min(given, most) : most
}

/** A time the server gave, in milliseconds; `otherwise` when what it gave is none. */
function timeOf(given: unknown, otherwise: number): number {
  return isTime(given) && given >= 1 ? given : otherwise
}

function modeOf(said: SplitMode): SplitMode {
  return { noBackslashEscapes: said.noBackslashEscapes, ansiQuotes: said.ansiQuotes }
}

/** The session's reading the server said; null where it didn't say it all. */
function readingOf(said: Partial<ServerReading>): ServerReading | null {
  const { noBackslashEscapes, ansiQuotes, characterSet, database } = said
  if (!isBoolean(noBackslashEscapes) || !isBoolean(ansiQuotes)) return null
  if (typeof characterSet !== 'string' || !isDatabase(database)) return null
  return { noBackslashEscapes, ansiQuotes, characterSet, database }
}

/** The server's reading as the check sorts one: its character set by how that reads the file. */
function sessionOf({ characterSet, database, ...mode }: ServerReading): SessionReading {
  return { ...modeOf(mode), reads: readsAs(characterSet), database }
}

/** The reading the check took for statement `n`: the last that starts at it or before. */
function readingAt(readings: readonly ReadingFrom[], n: number): ReadingFrom | undefined {
  let low = 0
  let high = readings.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (readings[middle]!.from <= n) low = middle + 1
    else high = middle
  }
  return readings[low - 1]
}

function sameMode(a: SplitMode, b: SplitMode): boolean {
  return a.noBackslashEscapes === b.noBackslashEscapes && a.ansiQuotes === b.ansiQuotes
}

/** How an import that import-status says has ended did end, as import-end would have said. */
function endedAs(status: ImportStatus): ImportEnded {
  const { done, rolledBack, since, doubt } = status
  return {
    done,
    rolledBack: rolledBack === true,
    ...(rolledBack && since !== undefined ? { since } : {}),
    ...(doubt === undefined ? {} : { doubt }),
  }
}

/**
 * What `promise` resolves with, or LATE when it hasn't in `ms` milliseconds, or by the time
 * `halt` lets go.
 */
function within<T>(promise: Promise<T>, ms: number, halt?: AbortSignal): Promise<T | typeof LATE> {
  return new Promise((resolve, reject) => {
    const late = () => resolve(LATE)
    const timer = setTimeout(late, ms)
    halt?.addEventListener('abort', late)
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      halt?.removeEventListener('abort', late)
    })
  })
}

/**
 * What a request answers, or LATE as `within` has it. Either way the request is let go of:
 * one that never answers isn't left open behind the next.
 */
async function asked<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  ms: number,
  halt?: AbortSignal,
): Promise<T | typeof LATE> {
  const request = new AbortController()
  try {
    return await within(ask(request.signal), ms, halt)
  } finally {
    request.abort()
  }
}

/**
 * Whether the API itself said no: a 4xx in its own words. What a proxy answers in its place, a
 * 408 or a 429 as much as a 502, says nothing of what the server did with the request.
 */
function refuses(error: unknown): error is ApiError {
  return error instanceof ApiError && error.ours && error.status < 500
}

/** Resolves after `ms` milliseconds, or as soon as `signal` is aborted. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}

const FAILURE_STATES: readonly unknown[] = ['uncommitted', 'rolled-back', 'committed', 'unknown']
/** The lines an answer ends on: nothing comes after one but the answer's end. */
const LAST_LINES: ReadonlySet<ImportLine['type']> = new Set(['done', 'failed', 'lost', 'stopped'])
const STATUS_STATES: readonly unknown[] = ['idle', 'running', 'failed', 'ended', 'lost']

type Fields = Record<string, unknown>

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A count or a statement's number: a whole number from 0, small enough to count with. */
function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function isCountOrNone(value: unknown): value is number | undefined {
  return value === undefined || isCount(value)
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

function isMode(value: Fields): boolean {
  return isBoolean(value.noBackslashEscapes) && isBoolean(value.ansiQuotes)
}

function isDatabase(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

/** Whether what was said holds the session's reading whole: see `ServerReading`. */
function isReading(value: Fields): boolean {
  return isMode(value) && typeof value.characterSet === 'string' && isDatabase(value.database)
}

function isError(value: unknown): boolean {
  return (
    isFields(value) &&
    typeof value.errno === 'number' &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    (value.unsent === undefined || value.unsent === true)
  )
}

/** Whether what was read as a line of import-run's answer is one, with all it should hold. */
function isLine(line: Fields): boolean {
  switch (line.type) {
    case 'accepted':
      return isCount(line.start) && isCount(line.count)
    case 'statement':
      return [line.n, line.affected, line.warnings, line.rows].every(isCount) && isTime(line.ms)
    case 'beat':
      return isCount(line.n) && isTime(line.ms)
    case 'mode':
      return isCount(line.after) && isReading(line)
    case 'done':
      return isCount(line.done) && isBoolean(line.inTransaction) && isCountOrNone(line.since)
    case 'failed':
      return (
        isCount(line.n) &&
        isCount(line.done) &&
        isError(line.error) &&
        FAILURE_STATES.includes(line.state) &&
        isCountOrNone(line.since) &&
        (line.ended === undefined || line.ended === true)
      )
    case 'lost':
      return isCount(line.done) && isCountOrNone(line.doubt)
    case 'stopped':
      return isCount(line.done)
    default:
      return false
  }
}

/**
 * Whether `line` can come next in the answer to `batch`, when `ran` of its statements have had
 * their line (-1 before the batch was taken) and `moded` says a `mode` line came. Every number
 * a line carries is held against the batch as protocol.ts has it: a position is where the
 * lines before it put the import, never one to take on the line's word.
 */
function follows(batch: Batch, ran: number, moded: boolean, line: ImportLine): boolean {
  const { query, numbers } = batch
  if ((line.type === 'accepted') !== (ran === -1)) return false
  // A mode line ends the batch: only where that left the import comes after it.
  if (moded && line.type !== 'done') return false
  /** The statement that runs next, if one is left; all before it are done or left out. */
  const next = numbers[ran]
  const at = next === undefined ? batchLast(query) : next - 1
  switch (line.type) {
    case 'accepted':
      return line.start === query.start && line.count === query.count
    case 'statement':
    case 'beat':
      return line.n === next
    case 'mode':
      return ran > 0 && (line.after === numbers[ran - 1] || line.after === at)
    case 'done':
      return (
        line.done === at &&
        (moded || next === undefined) &&
        (!line.inTransaction || line.since === undefined || line.since <= at)
      )
    case 'failed':
      return line.n === next && failedAt({ ...line, unsent: line.error.unsent })
    case 'lost':
      return line.done <= at && (line.doubt === undefined || line.doubt === next)
    case 'stopped':
      // Nothing is taken from it: how the import ended is asked.
      return true
  }
}

/**
 * What a failure says of where it left the import: on a `failed` line, or in a status. With
 * `unsent` when its error says the statement was not sent.
 */
type FailurePlace = Pick<ImportFailedLine, 'n' | 'state' | 'done' | 'since' | 'ended'> & {
  unsent?: boolean
}

/**
 * Whether a failure leaves the import where its state says: before the statement that failed,
 * or before the transaction that is gone, which began at that statement or earlier. When the
 * server can't tell whether that transaction was kept (`unknown`), it has ended the import:
 * one that waits for a choice on such a failure isn't the server's. A statement that was not
 * sent changed nothing: the transaction is as it was, open or not, and never gone with it.
 */
function failedAt({ n, state, done, since, ended, unsent }: FailurePlace): boolean {
  if (since !== undefined && since > n) return false
  if (unsent && (state === 'unknown' || state === 'rolled-back')) return false
  if (state === 'unknown' && !ended) return false
  if (state === 'rolled-back' || state === 'unknown') {
    return since !== undefined && done === since - 1
  }
  return done === n - 1
}

/**
 * A line of import-run's answer, or null for anything else: a proxy can answer in the server's
 * place, and what it sends must not be taken for what a statement did.
 */
function asLine(value: unknown): ImportLine | null {
  return isFields(value) && isLine(value) ? (value as unknown as ImportLine) : null
}

function isFailure(value: unknown): value is Pick<ImportFailedLine, 'n' | 'error' | 'state'> {
  return (
    isFields(value) &&
    isCount(value.n) &&
    isError(value.error) &&
    FAILURE_STATES.includes(value.state)
  )
}

/**
 * Whether what a status says of a failure goes with the rest of it. An import that waits for
 * a choice has a failure. One it waits on, and one it closed with, leaves the import where a
 * `failed` line would have (`failedAt`): the statements from `done` + 1 are sent again on its
 * word, and the transaction from `since` is said to be undone. While a batch runs, nothing is
 * taken from a failure: the batch that met it may still be ending, and what it left comes
 * with the status after.
 */
function failureFits(
  state: unknown,
  failure: unknown,
  done: number,
  since: number | undefined,
): boolean {
  if (failure === undefined) return state !== 'failed'
  if (!isFailure(failure)) return false
  if (state === 'idle' || state === 'running') return true
  const closed = state === 'failed' ? {} : { ended: true as const }
  const { n, error } = failure
  return failedAt({ n, state: failure.state, done, since, unsent: error.unsent, ...closed })
}

/** What import-status answered, or null when it isn't one: the position is taken from it. */
function asStatus(value: unknown): ImportStatus | null {
  const is =
    isFields(value) &&
    STATUS_STATES.includes(value.state) &&
    isCount(value.done) &&
    isBoolean(value.inTransaction) &&
    isReading(value) &&
    isCountOrNone(value.since) &&
    isCountOrNone(value.doubt) &&
    failureFits(value.state, value.failure, value.done, value.since) &&
    (value.running === undefined || (isFields(value.running) && isCount(value.running.n))) &&
    (value.pauseLeftMs === undefined || isTime(value.pauseLeftMs))
  return is ? (value as unknown as ImportStatus) : null
}

/** What import-end answered, or null when it isn't one. */
function asEnded(value: unknown): ImportEnded | null {
  const is =
    isFields(value) &&
    isCount(value.done) &&
    isBoolean(value.rolledBack) &&
    isCountOrNone(value.since) &&
    isCountOrNone(value.doubt)
  return is ? (value as unknown as ImportEnded) : null
}

function notTheAnswer(): Error {
  return new Error('The answer isn’t one to the batch that was sent.')
}

function notTaken(start: number, lost: Lost | null): string {
  return `The server didn’t take the statements from ${number(start)} on, in ${TRIES} tries. The last time: ${lost?.reason ?? 'it didn’t say why.'}`
}

function notKept(done: number): string {
  return `The server is at statement ${number(done)}, and the file’s text from there on is no longer held. The import can only be stopped here.`
}

function unchecked(n: number): string {
  return `The file’s check said nothing of statement ${number(n)}, so it isn’t sent. The import can only be stopped here.`
}

function elsewhere(next: number, done: number): string {
  return `The server is at statement ${number(done)}, and this import was to send statement ${number(next)} next. The import can only be stopped here.`
}

function notHeard(ms: number): string {
  return `The server hasn’t said where the import is for ${minutes(ms)}. It may still be running: ask again, or stop it.`
}

function notPassed(n: number, bytes: number): string {
  return `A proxy in front of the server answered 413 to statement ${number(n)}: with its length it is ${number(bytes)} bytes, and the proxy takes no request that large. It has to take ${number(IMPORT_BATCH_BYTES)} bytes for an import; nginx takes ${number(NGINX_BODY_BYTES)} unless its client_max_body_size says more.`
}

function notEnded(idleMs: number): string {
  return `The request to stop didn’t reach the server. ${stopAgain(idleMs)}`
}

function notSaidEnded(idleMs: number): string {
  return `The server hasn’t said that the import ended. ${stopAgain(idleMs)}`
}

/** What is left when the import may be open after it was asked to end: never to go on. */
function stopAgain(idleMs: number): string {
  return `Stop again, or Stop and close. The server closes an import that nothing has asked about for ${minutes(idleMs)}.`
}

function seconds(ms: number): string {
  return `${number(Math.round(ms / 1_000))} seconds`
}

function minutes(ms: number): string {
  const count = Math.round(ms / 60_000)
  return count === 1 ? '1 minute' : `${number(count)} minutes`
}

function number(value: number): string {
  return value.toLocaleString('en')
}
