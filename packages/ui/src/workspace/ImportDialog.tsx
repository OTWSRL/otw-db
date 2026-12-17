import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent } from 'react'
import type { ImportLimits, ImportOptions, ImportStarted } from '@otwdesign/db-core/import'
import { ApiError, type Api, type Connection } from '../api.ts'
import { checkImport, type ImportCheck, type Refusal, type TableCount } from '../import/check.ts'
import { shown } from '../clean.ts'
import { STATEMENT_KINDS, type StatementKind } from '../import/head.ts'
import type { SplitMode } from '../import/lex.ts'
import {
  ImportRunner,
  isOver,
  type Reread,
  type RunFailure,
  type RunOutcome,
  type RunProgress,
  type RunResult,
} from '../import/run.ts'
import { fileText, textFrom } from '../import/source.ts'
import {
  choiceLine,
  clashes,
  clock,
  count,
  errorLine,
  keptAfter,
  mayGoOn,
  mayImport,
  modeWords,
  rereadLine,
  size,
  splitModeOf,
  missingPrivileges,
  number,
  overSentences,
  overTone,
  refusedLine,
  resendsLine,
  sameSplit,
  sentAgainLine,
  took,
  unsentLine,
  unsentWarning,
  type Clash,
  type Over as OverProps,
} from '../import/summary.ts'
import { ConfirmDialog } from '../ui/Dialog.tsx'
import { useNames } from './context.ts'
import { useHistoryHeld, useLeavingWarning } from './DialogOnDemand.tsx'

export interface ImportDialogProps {
  api: Api
  connection: Connection
  /** The database the workspace shows: offered first, when a file can be imported into it. */
  database: string | null
  /**
   * After an import that ran, with the database it was run in: what the workspace shows is out
   * of date, and that database is the one to show.
   */
  onImported(database: string): void
  onClose(): void
}

/** A file's check, and what it was checked against. */
interface Checked {
  check: ImportCheck
  /** The names of the tables and views the chosen database holds; null when they couldn't be listed. */
  existing: string[] | null
  /** How strings were read from the file's first statement. */
  mode: SplitMode
  /** The file was checked a second time, under what the import's session said of itself. */
  again: boolean
}

type Phase =
  | { step: 'choose' }
  | { step: 'checking' }
  | { step: 'checked' }
  /** `waiting`: what the server said it waits for, while import-start is asked again. */
  | { step: 'starting'; waiting: string | null }
  | { step: 'running'; stopping: boolean }
  /** `sentAgain`: statements skipped before that have run since, sent again after a rollback. */
  | { step: 'failed'; failure: RunFailure; until: number; sentAgain?: number[] }
  /**
   * The server reads the rest of the file otherwise than the check took it to: it is checked
   * again (`rest`, null until that is done), and nothing more runs until the person goes on.
   */
  | { step: 'reread'; reread: Reread; until: number; rest: Checked | null }
  /**
   * The import may be open, and nothing here can tell: it is asked about again, or stopped.
   * Closing the dialog stops it too, with nobody left to hear how that went.
   */
  | { step: 'open'; message: string; canAsk: boolean }
  /** `waited`: the failure it was stopped at, which says what the server had undone by then. */
  | { step: 'over'; outcome: RunResult; tookMs: number; waited: RunFailure | null }

/** What changes many times a second while something runs, shown a few times a second. */
interface Live {
  now: number
  /** How much of the file's text the check has read, in bytes of UTF-8. */
  checkBytes: number
  progress: RunProgress
  /** When the import's first batch was sent. */
  startedAt: number
}

const PLAIN: SplitMode = { noBackslashEscapes: false, ansiQuotes: false }
const NOT_BEGUN: RunProgress = {
  done: 0,
  bytes: 0,
  affected: 0,
  warnings: 0,
  leftOut: 0,
  running: null,
  asking: false,
}
const NOTHING_YET: Omit<Live, 'now'> = { checkBytes: 0, progress: NOT_BEGUN, startedAt: 0 }
/** How often what runs is shown again, in milliseconds. */
const TICK_MS = 250
/** How long before import-start is asked again, while the last import's statement still runs. */
const AGAIN_MS = 5_000
/** How long import-start has to answer, in milliseconds. */
const START_MS = 60_000
/**
 * How long the end of an import that nothing of the file ran in may take, in milliseconds: one
 * opened for a start that was cancelled, or one whose session reads the file another way. The
 * next start waits for it until then.
 */
const LATE_END_MS = 60_000
/** How many tables the summary lists by name. */
const TABLES_SHOWN = 50

/**
 * The connection of the last import this page opened on each connection, until that import is
 * known to have closed. An import that was lost sight of (the server restarted under it) may
 * have left a statement running on the database: the next import-start names it, and waits.
 */
const unended = new Map<string, number>()

/**
 * Import an SQL file into a MySQL or MariaDB database, as phpMyAdmin does: choose, check (which
 * runs nothing), then run it a statement at a time on one connection the server holds. The
 * browser reads and splits the file; the server keeps none of it beyond the batch it is running,
 * and writes its statements to the audit log.
 */
export function ImportDialog({
  api,
  connection,
  database: shownDatabase,
  onImported,
  onClose,
}: ImportDialogProps) {
  const names = useNames()
  const readOnly = connection.access === 'read'
  /** As it was when the dialog opened: the workspace may learn its database's name later. */
  const [preferred] = useState(shownDatabase)
  const [options, setOptions] = useState<ImportOptions | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [database, setDatabase] = useState('')
  /** The database chosen, as the view shows names from the server. */
  const chosen = names.name(database)
  const [file, setFile] = useState<File | null>(null)
  const [checked, setChecked] = useState<Checked | null>(null)
  const [typed, setTyped] = useState('')
  const [agreed, setAgreed] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [phase, setPhase] = useState<Phase>({ step: 'choose' })
  const [error, setError] = useState<string | null>(null)
  const [live, setLive] = useState<Live>({ now: 0, ...NOTHING_YET })
  /**
   * The viewer's import that is open on the connection from elsewhere, which this dialog can't
   * go on with: asked whether to end it, or being ended.
   */
  const [endingOpen, setEndingOpen] = useState<'asking' | 'ending' | null>(null)
  /**
   * This dialog's own import opened after the options were read: what they say of an import
   * open elsewhere is of before it, and is not shown until they are read again.
   */
  const [optionsStale, setOptionsStale] = useState(false)
  /** The import closed because nobody chose in time after a failure. */
  const [expired, setExpired] = useState(false)
  /** The browser was kept from going back while this import was open. */
  const [held, setHeld] = useState(false)
  /**
   * The number of the file's last statement once the rest was checked again and gone on with:
   * read another way, the file may hold more statements than the first check counted.
   */
  const [last, setLast] = useState<number | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  const feed = useRef({ ...NOTHING_YET })
  const checking = useRef<AbortController | null>(null)
  const starting = useRef<AbortController | null>(null)
  /**
   * The end of an import this dialog let go of before anything ran in it, with, for a start
   * that was cancelled, the answer that names it. The server keeps one open import a viewer on
   * a connection, so the next start waits for it.
   */
  const unsettled = useRef<Promise<void> | null>(null)
  const runner = useRef<ImportRunner | null>(null)
  /** The check of the rest of the file after a `reread`, while it runs. */
  const rechecking = useRef<AbortController | null>(null)

  /** Something is under way that closing the dialog would leave with nobody to see it. */
  const busy =
    phase.step === 'checking' ||
    phase.step === 'starting' ||
    phase.step === 'running' ||
    phase.step === 'failed' ||
    phase.step === 'reread' ||
    phase.step === 'open'
  const ticking =
    phase.step === 'checking' ||
    phase.step === 'running' ||
    phase.step === 'failed' ||
    phase.step === 'reread'
  /** An import is open on the server, or about to be: taking the dialog away ends it. */
  const importOpen = busy && phase.step !== 'checking'

  useEffect(() => {
    // The keys go to the dialog, not to the workspace behind it; and back to what had the focus
    // when it closes. In a shadow root the document's active element is the host: ask the root.
    const scope = (dialog.current?.getRootNode() ?? document) as Document | ShadowRoot
    const before = scope.activeElement as HTMLElement | null
    dialog.current?.focus()
    return () => before?.focus()
  }, [])

  const asking = confirming || endingOpen === 'asking'
  useEffect(() => {
    // A button that had the focus goes with its step, or with the notice it stood in: the focus
    // then stays in the dialog. Not while a question is asked, which has it.
    const scope = (dialog.current?.getRootNode() ?? document) as Document | ShadowRoot
    if (!asking && !dialog.current?.contains(scope.activeElement)) dialog.current?.focus()
  }, [phase.step, asking, options])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      checking.current?.abort()
      starting.current?.abort()
      rechecking.current?.abort()
      // An import nobody can see any more is not left running.
      void runner.current?.stop().catch(() => {})
    }
  }, [])

  /**
   * Reads import-options again, for the state of the viewer's import that is open elsewhere.
   * `quietly` when nobody asked for it: a failure then shows nothing, and the notice they would
   * show stays hidden.
   */
  const reread = async (quietly = false) => {
    try {
      const answer = await api.importOptions(connection.name)
      if (!mounted.current) return
      setOptions(answer)
      setOptionsStale(false)
    } catch (e) {
      if (mounted.current && !quietly) setError(messageOf(e))
    }
  }

  /**
   * Ends the viewer's import that another window or an earlier visit has open on the
   * connection, which the server finds by who asks: this dialog never had its id. Then the
   * options are read again, and an import can start.
   */
  const endOpen = async () => {
    setEndingOpen('ending')
    setError(null)
    try {
      await api.importEndOpen(connection.name)
    } catch (e) {
      // One that ended meanwhile has nothing left to end: the options say how it did.
      const gone = e instanceof ApiError && e.code === 'unknown-import'
      if (mounted.current && !gone) setError(messageOf(e))
    }
    await reread()
    if (mounted.current) setEndingOpen(null)
  }

  useEffect(() => {
    if (readOnly) return
    let current = true
    api.importOptions(connection.name).then(
      (answer) => {
        if (!current) return
        setOptions(answer)
        setDatabase(firstChoice(answer, preferred))
      },
      (e: unknown) => current && setLoadError(messageOf(e)),
    )
    return () => {
      current = false
    }
  }, [api, connection.name, preferred, readOnly])

  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setLive({ now: Date.now(), ...feed.current }), TICK_MS)
    return () => clearInterval(timer)
  }, [ticking])

  useLeavingWarning(busy)
  // Back in the browser's history takes the workspace away, dialog and all, and the import ends
  // with it, with nothing left to say how far it got. Where the browser lets a page hold such a
  // step, it is held, and said.
  useHistoryHeld(importOpen, () => setHeld(true))

  const close = () => {
    if (!busy) onClose()
  }

  /**
   * Tab goes round inside the dialog. The workspace behind it takes no focus while it is open,
   * but a host's page around the app does, and so would whatever Tab found past the last
   * button: the focus stays where Escape is heard and where the import is seen.
   */
  const keepFocus = (event: KeyboardEvent) => {
    const box = dialog.current
    if (event.key !== 'Tab' || !box) return
    const stops = tabStops(box)
    const at = (box.getRootNode() as Document | ShadowRoot).activeElement
    const back = event.shiftKey
    // The browser's own step stays inside while a stop lies further that way, as the document
    // orders them. What has the focus may be none of them: the dialog itself, a part that scrolls.
    const beyond = back ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING
    if (at && stops.some((stop) => at.compareDocumentPosition(stop) & beyond)) return
    event.preventDefault()
    ;(stops.at(back ? -1 : 0) ?? box).focus()
  }

  /**
   * Another database or another file: what was checked is of neither any more, and the name
   * that was typed was for what the check showed then.
   */
  const choose = (next: { database?: string; file?: File | null }) => {
    if (next.database !== undefined) setDatabase(next.database)
    if (next.file !== undefined) setFile(next.file)
    setTyped('')
    setError(null)
    setPhase({ step: 'choose' })
  }

  /**
   * Reads the file once and sums it up, as a session reads strings: the import's own (`known`)
   * when one has said, else a new one's as far as the server tells. Nothing is run of the file.
   */
  const check = async (known: SplitMode | null) => {
    if (!options || !file) return
    const abort = new AbortController()
    checking.current = abort
    feed.current.checkBytes = 0
    // What was agreed to was in another reading of the file; and so was what the name was typed
    // under, when the import's own session has it read a second time.
    setAgreed(false)
    if (known !== null) setTyped('')
    setError(null)
    setLive({ now: Date.now(), ...feed.current })
    setPhase({ step: 'checking' })
    try {
      const mode = known ?? (await startingMode(api, connection.name, abort.signal))
      abort.signal.throwIfAborted()
      const read = Promise.all([
        checkImport(fileText(file), {
          mode,
          mariadb: isMariaDb(options),
          version: options.version,
          database,
          limits: options.limits,
          onProgress: (bytes) => {
            feed.current.checkBytes = bytes
          },
          signal: abort.signal,
        }),
        tablesIn(api, connection.name, database),
      ])
      // A cancel is not kept waiting for the server's list of tables, which nothing cuts short.
      const answer = await unlessCancelled(read, abort.signal, () => {})
      if (!mounted.current) return
      if (!answer) return setPhase({ step: 'choose' })
      const [result, existing] = answer
      setChecked({ check: result, existing, mode, again: known !== null })
      setPhase({ step: 'checked' })
    } catch (e) {
      if (!mounted.current) return
      if (!abort.signal.aborted) setError(`The file couldn’t be read: ${messageOf(e)}`)
      setPhase({ step: 'choose' })
    }
  }

  /**
   * Opens the import, asking again for as long as the server says the last one's statement
   * still runs. Null when it didn't open, or was cancelled.
   *
   * A cancel doesn't wait for the answer, and doesn't cut the request either: the server may
   * have opened the import by then, and only the answer says which one to end. So the answer is
   * still heard, for as long as any is given (`START_MS`), and an import opened for someone who
   * cancelled or has gone meanwhile is ended at once. A start after it waits for both, shown
   * as opening and with Cancel there: before that, the server would take it for a second import
   * of the viewer's, and refuse it.
   */
  const open = async (given: Checked, of: File, limits: ImportLimits) => {
    const cancel = new AbortController()
    starting.current = cancel
    if (unsettled.current) await unlessCancelled(unsettled.current, cancel.signal, () => {})
    if (cancel.signal.aborted) return null
    const previous = unended.get(connection.name)
    for (;;) {
      const limit = new AbortController()
      const timer = setTimeout(() => limit.abort(), START_MS)
      const asked = api
        .importStart(
          {
            connection: connection.name,
            database,
            confirm: typed,
            file: { name: of.name, size: of.size, statements: given.check.statements },
            ...(previous === undefined ? {} : { previousThread: previous }),
          },
          limit.signal,
        )
        .finally(() => clearTimeout(timer))
      try {
        const answer = await unlessCancelled(asked, cancel.signal, () => {})
        if (answer === null) settleLate(asked)
        return answer
      } catch (e) {
        if (cancel.signal.aborted) return null
        if (limit.signal.aborted) {
          setError(noAnswer(limits))
          return null
        }
        if (!(e instanceof ApiError) || e.code !== 'import-thread') {
          setError(messageOf(e))
          // Open from elsewhere: the notice that offers to end it comes with the options.
          if (e instanceof ApiError && e.code === 'import-open') void reread()
          return null
        }
        setPhase({ step: 'starting', waiting: e.message })
        await pause(AGAIN_MS, cancel.signal)
        if (cancel.signal.aborted) return null
      }
    }
  }

  /** Ends an import nothing of the file ran in, and has the next start wait for that. */
  const endUnused = (id: string): Promise<unknown> =>
    api.importEnd(connection.name, id, AbortSignal.timeout(LATE_END_MS))

  /** Has the next start wait until `settling` has, whichever way (`unsettled`). */
  const holdNextStart = (settling: Promise<unknown>) => {
    const settled: Promise<void> = settling
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (unsettled.current === settled) unsettled.current = null
      })
    unsettled.current = settled
  }

  /** Hears the answer of a start that was cancelled, and ends the import it opened, if it did. */
  const settleLate = (asked: Promise<ImportStarted>) =>
    holdNextStart(asked.then((late) => endUnused(late.import)))

  const begin = async () => {
    if (!options || !file || !checked) return
    setConfirming(false)
    setError(null)
    setHeld(false)
    setPhase({ step: 'starting', waiting: null })
    const started = await open(checked, file, options.limits)
    if (!mounted.current) return
    if (!started) return setPhase({ step: 'checked' })
    unended.set(connection.name, started.thread)
    setOptionsStale(true)
    if (!sameSplit(checked.mode, started)) {
      // The summary was of other statements than this session would run: it is made again
      // before anything is sent, and read again before anything runs. The check doesn't wait
      // for this import's end: an end that never answers would hold the dialog with it. The
      // next start does, as it waits for a cancelled one's.
      const ended = endUnused(started.import).then(() => unended.delete(connection.name))
      holdNextStart(ended.finally(() => void reread(true)))
      await check(modeOf(started))
      return
    }
    feed.current = { ...NOTHING_YET, startedAt: Date.now() }
    const run = new ImportRunner({
      api,
      connection: connection.name,
      started,
      mariadb: isMariaDb(options),
      text: fileText(file),
      readings: checked.check.readings,
      onProgress: (progress) => {
        feed.current.progress = progress
      },
    })
    runner.current = run
    setExpired(false)
    setLast(null)
    void follow(() => run.start(), false)
  }

  /**
   * Shows a run of the import while it goes, and where it left off. `waited` is the failure a
   * stop came at: nothing ran since, so what the server had undone by then is all that was
   * undone.
   */
  const follow = async (
    run: () => Promise<RunResult>,
    stopping: boolean,
    waited: RunFailure | null = null,
  ) => {
    setLive({ now: Date.now(), ...feed.current })
    setPhase({ step: 'running', stopping })
    let outcome: RunResult
    try {
      outcome = await run()
    } catch (e) {
      const { leftOut } = feed.current.progress
      outcome = { type: 'unknown', message: messageOf(e), leftOut }
    }
    if (mounted.current) settle(outcome, waited)
  }

  const settle = (outcome: RunResult, waited: RunFailure | null) => {
    const now = Date.now()
    setLive({ now, ...feed.current })
    if (outcome.type === 'failed') {
      const { failure, sentAgain } = outcome
      const again = sentAgain === undefined ? {} : { sentAgain }
      return setPhase({ step: 'failed', failure, until: now + failure.pauseMs, ...again })
    }
    if (outcome.type === 'reread') {
      const { reread } = outcome
      setAgreed(false)
      setError(null)
      setPhase({ step: 'reread', reread, until: now + reread.pauseMs, rest: null })
      return void recheck(reread)
    }
    if (!isOver(outcome)) {
      const canAsk = outcome.type === 'unknown' && outcome.ending === undefined
      return setPhase({ step: 'open', message: notOver(outcome), canAsk })
    }
    unended.delete(connection.name)
    setPhase({ step: 'over', outcome, tookMs: now - feed.current.startedAt, waited })
    onImported(database)
    // What the options said of an import open elsewhere was said before this one opened.
    void reread(true)
  }

  /**
   * Checks the rest of the file from where the run paused, under the reading the server's
   * session has there: what is shown before the import may go on. Nothing is run.
   */
  const recheck = async (reread: Reread) => {
    if (!options || !file) return
    const abort = new AbortController()
    rechecking.current = abort
    feed.current.checkBytes = 0
    const { session, point } = reread
    const read = Promise.all([
      checkImport(textFrom(fileText(file), point.offset), {
        mode: session,
        mariadb: isMariaDb(options),
        version: options.version,
        database,
        limits: options.limits,
        rest: { from: point, characterSet: session.characterSet, database: session.database },
        onProgress: (bytes) => {
          feed.current.checkBytes = bytes
        },
        signal: abort.signal,
      }),
      tablesIn(api, connection.name, database),
    ])
    try {
      const answer = await unlessCancelled(read, abort.signal, () => {})
      if (!answer || !mounted.current) return
      const [check, existing] = answer
      const rest: Checked = { check, existing, mode: modeOf(session), again: false }
      // Only while the run still waits on this same pause: a stop may have come meanwhile.
      setPhase((now) => (now.step === 'reread' && now.reread === reread ? { ...now, rest } : now))
    } catch (e) {
      if (mounted.current && !abort.signal.aborted) {
        setError(`The rest of the file couldn’t be read: ${messageOf(e)}`)
      }
    }
  }

  const stop = (late = false) => {
    const run = runner.current
    if (!run) return
    rechecking.current?.abort()
    if (late) setExpired(true)
    if (phase.step !== 'running') {
      return void follow(() => run.stop(), true, phase.step === 'failed' ? phase.failure : null)
    }
    // The run under way ends as the stop does, and says so where it is followed.
    setPhase({ step: 'running', stopping: true })
    void run.stop().catch(() => {})
  }

  const goOn = (leaveOut: boolean) => {
    const run = runner.current
    if (!run) return
    void follow(() => (leaveOut ? run.skip() : run.retry()), false)
  }

  /** Goes on with the rest of the file as it was checked again, and read. */
  const goOnWithRest = (rest: Checked) => {
    const run = runner.current
    if (!run) return
    setLast(rest.check.statements)
    void follow(() => run.goOn(rest.check.readings), false)
  }

  /**
   * The server closes an import nobody chose for: by then it is stopped from here, to say how
   * it ended. The same when nobody went on after the rest was checked again.
   */
  const expire = useEffectEvent(() => stop(true))
  useEffect(() => {
    if (phase.step !== 'failed' && phase.step !== 'reread') return
    const timer = setTimeout(expire, Math.max(0, phase.until - Date.now()))
    return () => clearTimeout(timer)
  }, [phase])

  // While a choice is waited for, nothing else asks the server about the import, and a host may
  // have it wait longer for the choice than it keeps an import nothing asks about: the countdown
  // would then show time that isn't there. Not while the import may be open with nobody able to
  // tell (`open`): that one the server is to close when nothing asks. When the answer is that
  // the import is over (another window ended it), there is no choice left to offer.
  const waiting =
    phase.step === 'failed' ? phase.failure : phase.step === 'reread' ? phase.reread : null
  const closedMeanwhile = useEffectEvent((closed: RunResult, at: RunFailure | Reread) => {
    rechecking.current?.abort()
    if (mounted.current) settle(closed, 'canGoOn' in at ? at : null)
  })
  useEffect(() => {
    const run = runner.current
    if (!waiting || !run) return
    const touch = () =>
      void run.touch().then((closed) => closed && closedMeanwhile(closed, waiting))
    const timer = setInterval(touch, run.touchMs)
    return () => clearInterval(timer)
  }, [waiting])

  const ready = checked !== null && mayImport({ check: checked.check, agreed, typed, database })
  const restReady =
    phase.step === 'reread' &&
    phase.rest !== null &&
    mayGoOn(phase.rest.check, agreed, phase.reread.session.database !== database)
  const settled = phase.step === 'choose' || phase.step === 'checked'

  return (
    <>
      <div
        className="overlay"
        onMouseDown={(e) => {
          if (e.target !== e.currentTarget) return
          // The focus stays in the dialog, where Escape is heard.
          e.preventDefault()
          close()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close()
          keepFocus(e)
        }}
      >
        <div
          ref={dialog}
          className="dialog import"
          role="dialog"
          aria-modal="true"
          aria-label="Import SQL"
          tabIndex={-1}
        >
          <div className="dialog-body">
            <h2>Import SQL</h2>
            {readOnly && (
              <div className="notice warning">
                Importing needs write access, and this connection is read-only.
              </div>
            )}
            {loadError && (
              <div className="notice" role="alert">
                {loadError}
              </div>
            )}
            {!readOnly && !options && !loadError && <p className="muted">Loading…</p>}
            {options && (
              <>
                <Choice
                  options={options}
                  database={database}
                  file={file}
                  disabled={!settled}
                  mine={importOpen || optionsStale}
                  ending={endingOpen === 'ending'}
                  onChoose={choose}
                  onEndOpen={() => setEndingOpen('asking')}
                />
                {error && (
                  <div className="notice" role="alert">
                    {error}
                  </div>
                )}
                {phase.step === 'checking' && (
                  <div className="progress" role="status">
                    <progress
                      max={file && !isGzipName(file.name) ? file.size : undefined}
                      value={file && !isGzipName(file.name) ? live.checkBytes : undefined}
                    />
                    Checking the file: {size(live.checkBytes)} read…
                  </div>
                )}
                {checked && (phase.step === 'checked' || phase.step === 'starting') && (
                  <Summary
                    options={options}
                    database={database}
                    checked={checked}
                    agreed={agreed}
                    onAgree={setAgreed}
                    typed={typed}
                    onType={setTyped}
                    disabled={phase.step !== 'checked'}
                  />
                )}
                {phase.step === 'starting' && (
                  <p role="status">{phase.waiting ?? 'Opening the import…'}</p>
                )}
                {importOpen && held && (
                  <div className="notice warning" role="status" aria-label="Page kept">
                    The browser’s Back was held: leaving this page ends the import. Stop it first,
                    if that is what you want.
                  </div>
                )}
                {checked &&
                  (phase.step === 'running' ||
                    phase.step === 'failed' ||
                    phase.step === 'reread') && (
                    <Running
                      total={{ ...checked.check, statements: last ?? checked.check.statements }}
                      progress={live.progress}
                      elapsedMs={live.now - live.startedAt}
                      stopping={phase.step === 'running' && phase.stopping}
                    />
                  )}
                {phase.step === 'failed' && (
                  <Failed
                    failure={phase.failure}
                    sentAgain={phase.sentAgain}
                    leftMs={phase.until - live.now}
                  />
                )}
                {phase.step === 'reread' && (
                  <Rest
                    options={options}
                    database={database}
                    reread={phase.reread}
                    rest={phase.rest}
                    checking={error === null}
                    checkBytes={live.checkBytes}
                    agreed={agreed}
                    onAgree={setAgreed}
                    leftMs={phase.until - live.now}
                  />
                )}
                {phase.step === 'open' && (
                  <>
                    <div className="notice" role="alert">
                      {phase.message}
                    </div>
                    <p className="muted">
                      Stop asks the server to end the import, and shows how it ended. Stop and close
                      asks the same and closes this dialog without waiting for the answer. An import
                      that nothing asks about is closed by the server after{' '}
                      {minutes(options.limits.idleMs)}.
                    </p>
                  </>
                )}
                {phase.step === 'over' && checked && (
                  <Over
                    outcome={phase.outcome}
                    total={last ?? checked.check.statements}
                    affected={live.progress.affected}
                    warnings={live.progress.warnings}
                    tookMs={phase.tookMs}
                    expired={expired}
                    waited={phase.waited}
                  />
                )}
              </>
            )}
          </div>
          <div className="dialog-actions">
            {!busy && (
              <button type="button" className="button" onClick={close}>
                {phase.step === 'over' || readOnly || !options ? 'Close' : 'Cancel'}
              </button>
            )}
            {phase.step === 'choose' && options && (
              <button
                type="button"
                className="button primary"
                disabled={!database || !file || isZipName(file.name)}
                onClick={() => void check(null)}
              >
                Check file
              </button>
            )}
            {phase.step === 'checking' && (
              <button type="button" className="button" onClick={() => checking.current?.abort()}>
                Cancel check
              </button>
            )}
            {phase.step === 'checked' && (
              <button
                type="button"
                className="button danger"
                // Until the import open elsewhere has ended, the server refuses another.
                disabled={!ready || endingOpen === 'ending'}
                onClick={() =>
                  connection.tag === 'production' ? setConfirming(true) : void begin()
                }
              >
                Import
              </button>
            )}
            {phase.step === 'starting' && (
              <button type="button" className="button" onClick={() => starting.current?.abort()}>
                Cancel
              </button>
            )}
            {phase.step === 'open' && (
              <button type="button" className="button" onClick={onClose}>
                Stop and close
              </button>
            )}
            {(phase.step === 'running' ||
              phase.step === 'failed' ||
              phase.step === 'reread' ||
              phase.step === 'open') && (
              <button
                type="button"
                className="button danger"
                disabled={phase.step === 'running' && phase.stopping}
                onClick={() => stop()}
              >
                {phase.step === 'running' && phase.stopping ? 'Stopping…' : 'Stop'}
              </button>
            )}
            {phase.step === 'open' && phase.canAsk && (
              <button type="button" className="button primary" onClick={() => goOn(false)}>
                Ask again
              </button>
            )}
            {phase.step === 'reread' && (
              <button
                type="button"
                className="button primary"
                disabled={!restReady}
                onClick={() => phase.rest && goOnWithRest(phase.rest)}
              >
                Go on with the rest
              </button>
            )}
            {phase.step === 'failed' && phase.failure.canGoOn && (
              <>
                <button type="button" className="button" onClick={() => goOn(true)}>
                  Skip it and go on
                </button>
                <button type="button" className="button primary" onClick={() => goOn(false)}>
                  Try again
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      {confirming && (
        <ConfirmDialog
          title="Import into production?"
          confirmLabel="Import"
          danger
          onCancel={() => setConfirming(false)}
          onConfirm={() => void begin()}
        >
          <p>
            <strong>{connection.label}</strong> is tagged production. The file’s{' '}
            {count(checked?.check.statements ?? 0, 'statement')} run on <strong>{chosen}</strong>,
            and what ran can’t be undone.
          </p>
        </ConfirmDialog>
      )}
      {endingOpen === 'asking' && (
        <ConfirmDialog
          title="End that import?"
          confirmLabel="End import"
          danger
          onCancel={() => setEndingOpen(null)}
          onConfirm={() => void endOpen()}
        >
          <p>
            Your import on <strong>{connection.label}</strong> that another window or an earlier
            visit has open is ended: the statement it runs is stopped, and a transaction it has open
            is rolled back. What it committed stays.
          </p>
        </ConfirmDialog>
      )}
    </>
  )
}

/**
 * The database to import into, and the file. And the viewer's import that is open on the
 * connection from elsewhere, if there is one, with a way to end it.
 */
function Choice({
  options,
  database,
  file,
  disabled,
  mine,
  ending,
  onChoose,
  onEndOpen,
}: {
  options: ImportOptions
  database: string
  file: File | null
  disabled: boolean
  /**
   * This dialog has an import open, or opening, or has had one since the options were read. The
   * server keeps one a viewer on a connection, so whatever the options said of another is over:
   * ending "the open one" would end this one, or none.
   */
  mine: boolean
  /** That import is being ended from here. */
  ending: boolean
  onChoose(next: { database?: string; file?: File | null }): void
  onEndOpen(): void
}) {
  const names = useNames()
  const { current } = options
  const open = !mine && current !== null && OPEN_STATES.has(current.state)
  /** Being ended, from here or by the server: there is nothing to end any more. */
  const going = ending || current?.ending === true
  return (
    <>
      <p className="muted">
        {names.name(options.product)} {names.name(options.version)}
      </p>
      {open && (
        <div className="notice warning" role="group" aria-label="Import open elsewhere">
          You have an import open on this connection, from another window or an earlier visit. A new
          one can start when that has ended.{' '}
          {going
            ? 'It is being ended.'
            : `End it here, or the server closes it once nothing has asked about it for ${minutes(options.limits.idleMs)}.`}
          {!going && (
            <div className="notice-actions">
              <button type="button" className="button danger" onClick={onEndOpen}>
                End that import
              </button>
            </div>
          )}
        </div>
      )}
      {options.databases.length === 0 ? (
        <div className="notice" role="alert">
          The connection’s login sees no database to import into.
        </div>
      ) : (
        <label className="file-choice">
          <span>Database to import into</span>
          <select
            className="select"
            value={database}
            disabled={disabled}
            onChange={(e) => onChoose({ database: e.target.value })}
          >
            {options.databases.map(({ name }) => (
              <option key={name} value={name}>
                {names.name(name)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="file-choice">
        <span>SQL file (.sql or .sql.gz)</span>
        <input
          type="file"
          accept=".sql,.gz,application/sql,application/gzip"
          disabled={disabled}
          onChange={(e) => onChoose({ file: e.target.files?.[0] ?? null })}
        />
      </label>
      {file && isZipName(file.name) && (
        <div className="notice" role="alert">
          A .zip can’t be imported: unpack it and choose the .sql in it, or a .sql.gz.
        </div>
      )}
    </>
  )
}

/**
 * The rest of the file, checked again where the server reads it otherwise than the first check
 * took it to: why, what it holds now, what is to be agreed to, and how long the import waits.
 */
function Rest({
  options,
  database,
  reread,
  rest,
  checking,
  checkBytes,
  agreed,
  onAgree,
  leftMs,
}: {
  options: ImportOptions
  database: string
  reread: Reread
  rest: Checked | null
  /** The rest is still being checked: no error has stopped that. */
  checking: boolean
  checkBytes: number
  agreed: boolean
  onAgree(agreed: boolean): void
  leftMs: number
}) {
  return (
    <>
      <div className="notice warning" role="alert" aria-label="Checked again">
        {rereadLine(reread)}
      </div>
      {rest ? (
        <Summary
          options={options}
          database={database}
          checked={rest}
          agreed={agreed}
          onAgree={onAgree}
          disabled={false}
          rest={reread}
        />
      ) : (
        checking && (
          <div className="progress" role="status">
            <progress />
            Checking the rest of the file: {size(checkBytes)} read…
          </div>
        )
      )}
      <p role="timer" aria-label="Time left to go on">
        Go on with the rest, or stop. The import waits {clock(leftMs)}, then it is stopped: its
        connection may hold locks on a live database.
      </p>
    </>
  )
}

/**
 * What the check found, what stands in the import's way, and the name to type. Of the rest of
 * a file that was checked again (`rest`), no name is typed: what is agreed to is the rest.
 */
function Summary({
  options,
  database,
  checked,
  agreed,
  onAgree,
  typed = '',
  onType,
  disabled,
  rest,
}: {
  options: ImportOptions
  database: string
  checked: Checked
  agreed: boolean
  onAgree(agreed: boolean): void
  typed?: string
  onType?(typed: string): void
  disabled: boolean
  rest?: Reread
}) {
  const names = useNames()
  /** The database chosen, as the view shows names from the server. */
  const named = names.name(database)
  const { check, existing, mode, again } = checked
  const privileges = options.databases.find((d) => d.name === database)?.privileges ?? null
  const missing = missingPrivileges(check.kinds, privileges)
  const found = existing ? clashes(check.tables, existing) : null
  const wide = check.kinds.account + check.kinds['set-global']
  const refused = check.stopped !== null || check.refused.total > 0
  /** The database the rest runs in when that isn't the chosen one: none is null. */
  const away = rest && rest.session.database !== database ? rest.session.database : undefined
  const agree = (
    <label className="agree">
      <input
        type="checkbox"
        checked={agreed}
        disabled={disabled || refused}
        onChange={(e) => onAgree(e.target.checked)}
      />
      <span>Run them too, outside {named}</span>
    </label>
  )
  return (
    <section className="import-summary" aria-label="What the file holds">
      {again && (
        <div className="notice warning">
          The import’s session reads strings another way than the first check took it to (its
          sql_mode has {modeWords(mode)}), so the file was checked again as that session reads it,
          and nothing was run. Read what it holds now, then start the import.
        </div>
      )}
      <p>
        <strong>{count(check.statements - check.from + 1, 'statement')}</strong>
        {rest ? ` left, from statement ${number(check.from)}` : ''}, {size(check.bytes)} of SQL
        {check.stopped ? ', as far as it could be read' : ''}.{' '}
        {rest ? 'Nothing more has run.' : 'Nothing has run yet.'}
      </p>
      {away !== undefined && (
        <div className="notice warning">
          The import’s session has {away === null ? 'no database' : shown(away, 64)} selected, not{' '}
          {named}: the statements from {number(check.from)} on that name no database run there.
          {check.leaves.total === 0 && agree}
        </div>
      )}
      {check.statements > 0 && <p className="muted">{kindsLine(check.kinds)}</p>}
      {check.tables.length > 0 && <Tables check={check} />}
      {check.stopped && (
        <div className="notice" role="alert">
          The file can’t be imported as it is. {refusalLine(check.stopped)}
        </div>
      )}
      {check.refused.total > 0 && (
        <div className="notice" role="alert">
          An import doesn’t run {count(check.refused.total, 'statement')} of this file:
          <ul>
            {check.refused.first.map((r) => (
              <li key={r.n}>{refusalLine(r)}</li>
            ))}
          </ul>
        </div>
      )}
      {found && found.total > 0 && (
        <div className="notice warning">
          {named} already holds {count(found.total, 'table')} the file makes or drops:
          <ul>
            {found.first.map((clash) => (
              <li key={clash.name}>
                <strong>{clash.name}</strong> {CLASH[clash.what]}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!existing && (
        <p className="muted">
          What {named} holds couldn’t be listed, so the tables the file would clash with aren’t
          shown.
        </p>
      )}
      {missing === null && (
        <p className="muted">
          The login’s grants couldn’t be read: the server says at each statement what it may run.
        </p>
      )}
      {missing && missing.length > 0 && (
        <div className="notice warning">
          By its grants, the connection’s login may not run all of this in {named}:
          <ul>
            {missing.map((m) => (
              <li key={m.privilege}>
                <strong>{m.privilege}</strong>, which {count(m.statements, 'statement')}{' '}
                {m.statements === 1 ? 'needs' : 'need'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {wide > 0 && (
        <div className="notice warning">
          {count(wide, 'statement')} {wide === 1 ? 'acts' : 'act'} on the whole server, not on{' '}
          {named}: {serverWide(check.kinds)}.
        </div>
      )}
      {check.unsent.total > 0 && (
        <div className="notice warning" role="group" aria-label="Statements that won’t be sent">
          {unsentWarning(check.unsent)}
        </div>
      )}
      {check.modeUnread.total > 0 && (
        <div className="notice warning">
          {count(check.modeUnread.total, 'statement')} may change how strings are read (sql_mode) in
          a way the check can’t tell from the text, the first being statement{' '}
          {number(check.modeUnread.first[0]!.n)} on line {number(check.modeUnread.first[0]!.line)}.
          The counts after it may be off. The import itself asks the server.
        </div>
      )}
      {check.leaves.total > 0 && (
        <div className="notice warning">
          {count(check.leaves.total, 'statement')} {check.leaves.total === 1 ? 'leaves' : 'leave'}{' '}
          {named}:
          <ul>
            {check.leaves.first.map((l) => (
              <li key={l.n}>
                Statement {number(l.n)}, line {number(l.line)}: <code>{l.head}</code>
              </li>
            ))}
            {check.leaves.total > check.leaves.first.length && (
              <li>and {number(check.leaves.total - check.leaves.first.length)} more</li>
            )}
          </ul>
          {agree}
        </div>
      )}
      {!refused && check.statements > 0 && (
        <>
          <div className="notice warning">
            {names.name(options.product)} can’t undo an import. What ran stays if it stops partway.
          </div>
          {!rest &&
            // Where the view shows a name other than it is (Classic's, cleaned), it can't be typed.
            (named === database ? (
              <label className="confirm">
                <span>
                  Type <strong>{named}</strong> to import into it
                </span>
                <input
                  className="input"
                  aria-label="Database name, to confirm"
                  value={typed}
                  disabled={disabled}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => onType?.(e.target.value)}
                />
              </label>
            ) : (
              <div className="notice warning" role="status">
                The database’s name holds characters that can’t be shown or typed here: import into
                it with the {names.name(options.product)} command-line client, by the name the
                server lists.
              </div>
            ))}
        </>
      )}
    </section>
  )
}

/** What the file does, by table: the first of them, and how many more. */
function Tables({ check }: { check: ImportCheck }) {
  const more = check.tables.length - TABLES_SHOWN + check.tablesUnlisted
  return (
    <ul className="import-tables" aria-label="Tables in the file">
      {check.tables.slice(0, TABLES_SHOWN).map((table) => (
        <li key={`${table.database ?? ''}\0${table.name}`}>
          <strong>
            {table.database === null ? table.name : `${table.database}.${table.name}`}
          </strong>{' '}
          <span className="muted">{tableLine(table)}</span>
        </li>
      ))}
      {more > 0 && <li className="muted">and {number(more)} more</li>}
    </ul>
  )
}

/** How far the import is: statements, megabytes, rows, time, and a statement that takes long. */
function Running({
  total,
  progress,
  elapsedMs,
  stopping,
}: {
  total: ImportCheck
  progress: RunProgress
  elapsedMs: number
  stopping: boolean
}) {
  return (
    <>
      <div className="progress" role="status" aria-label="Import progress">
        <progress max={total.statements || 1} value={Math.min(progress.done, total.statements)} />
        Statement {number(progress.done)} of {number(total.statements)} · {size(progress.bytes)} of{' '}
        {size(total.bytes)} · {count(progress.affected, 'row')} · {took(Math.max(0, elapsedMs))}
      </div>
      {progress.running && (
        <p className="muted" role="status" aria-label="Statement running">
          Statement {number(progress.running.n)} has been running for {took(progress.running.ms)}.
        </p>
      )}
      {progress.asking && !stopping && (
        <p className="muted" role="status">
          The answer from the server was cut. Asking it where the import is: nothing is sent again
          until it says.
        </p>
      )}
    </>
  )
}

/**
 * A refused statement, what became of those before it and of those skipped before, and how
 * long the choice has.
 */
function Failed({
  failure,
  sentAgain,
  leftMs,
}: {
  failure: RunFailure
  sentAgain: readonly number[] | undefined
  leftMs: number
}) {
  return (
    <>
      <div className="notice" role="alert">
        {refusedLine(failure)}
        <div className="detail">{errorLine(failure.error)}</div>
        {failure.head !== undefined && <pre>{failure.head}</pre>}
      </div>
      {failure.error.unsent && <p>{unsentLine(failure.error)}</p>}
      <p>{keptAfter(failure)}</p>
      {sentAgain && <p>{sentAgainLine(sentAgain)}</p>}
      {failure.resends && <div className="notice warning">{resendsLine(failure.resends)}</div>}
      {failure.canGoOn ? (
        <p role="timer" aria-label="Time left to choose">
          {choiceLine(failure, leftMs)}
        </p>
      ) : (
        <>
          <div className="notice warning">{failure.whyNot}</div>
          <p role="timer" aria-label="Time left to stop">
            {choiceLine(failure, leftMs)}
          </p>
        </>
      )}
    </>
  )
}

/** How the import ended: green only when all that ran is there. */
function Over(over: OverProps) {
  const [first, ...more] = overSentences(over)
  const tone = overTone(over.outcome)
  return (
    <div
      className={tone === 'error' ? 'notice' : `notice ${tone}`}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      {first}
      <Sentences said={more} />
    </div>
  )
}

function Sentences({ said }: { said: readonly string[] }) {
  return (
    <>
      {said.map((sentence) => (
        <div key={sentence} className="detail">
          {sentence}
        </div>
      ))}
    </>
  )
}

const OPEN_STATES: ReadonlySet<string> = new Set(['idle', 'running', 'failed'])

const CLASH: Record<Clash['what'], string> = {
  exists: 'is there, and the file makes it: that CREATE fails unless it says IF NOT EXISTS.',
  dropped: 'is dropped, with the rows it holds.',
  replaced: 'is dropped and made again: the rows it holds now are gone.',
}

/** Each kind of statement as the summary names it. */
const KIND: Record<StatementKind, string> = {
  'create-table': 'CREATE TABLE',
  'drop-table': 'DROP TABLE',
  'alter-table': 'ALTER TABLE',
  truncate: 'TRUNCATE',
  insert: 'INSERT',
  replace: 'REPLACE',
  update: 'UPDATE',
  delete: 'DELETE',
  'create-view': 'CREATE VIEW',
  'drop-view': 'DROP VIEW',
  'create-trigger': 'CREATE TRIGGER',
  'create-procedure': 'CREATE PROCEDURE',
  'create-function': 'CREATE FUNCTION',
  'create-event': 'CREATE EVENT',
  'lock-tables': 'LOCK TABLES',
  'unlock-tables': 'UNLOCK TABLES',
  'start-transaction': 'START TRANSACTION',
  commit: 'COMMIT',
  set: 'SET',
  'set-global': 'SET GLOBAL',
  use: 'USE',
  'create-database': 'CREATE DATABASE',
  'drop-database': 'DROP DATABASE',
  'alter-database': 'ALTER DATABASE',
  'create-index': 'CREATE INDEX',
  'drop-index': 'DROP INDEX',
  xa: 'XA',
  account: 'users and grants',
  other: 'other',
}

/** How many statements there are of each kind the file has. */
function kindsLine(kinds: Readonly<Record<StatementKind, number>>): string {
  return STATEMENT_KINDS.filter((kind) => kinds[kind] > 0)
    .map((kind) => `${KIND[kind]} ${number(kinds[kind])}`)
    .join(' · ')
}

/** What the statements that act on the whole server are about, with how many of each. */
function serverWide(kinds: Readonly<Record<StatementKind, number>>): string {
  const parts = [
    kinds.account > 0 && `${number(kinds.account)} about users and grants`,
    kinds['set-global'] > 0 &&
      `${number(kinds['set-global'])} setting a variable for every session`,
  ]
  return parts.filter((part) => part !== false).join(', ')
}

/** What the file does to one table. */
function tableLine(table: TableCount): string {
  const parts = [
    table.drops > 0 && 'dropped',
    table.creates > 0 && 'created',
    table.fills > 0 && `filled by ${count(table.fills, 'statement')}`,
    table.changes > 0 && `changed by ${count(table.changes, 'statement')}`,
  ]
  return parts.filter((part) => part !== false).join(', ')
}

function refusalLine(refusal: Refusal): string {
  const line = refusal.line === undefined ? '' : `, line ${number(refusal.line)}`
  return `Statement ${number(refusal.n)}${line}: ${refusal.message}`
}

/** What an import that isn't over, and didn't fail on a statement, says of itself. */
function notOver(outcome: RunOutcome): string {
  if (outcome.type === 'unknown') return outcome.message
  if (outcome.type !== 'unreadable') return 'The server didn’t say where the import is.'
  return `The file can’t be read on: ${outcome.message} The import couldn’t be closed: stop it again.`
}

/** The database offered first: the workspace's, else the connection's own, else the first. */
function firstChoice(options: ImportOptions, preferred: string | null): string {
  const names = options.databases.map((d) => d.name)
  if (preferred !== null && names.includes(preferred)) return preferred
  return options.database ?? names[0] ?? ''
}

/** How many times the server's sql_mode was asked for: each question has a name of its own. */
let asked = 0

/**
 * How a new session on the server reads strings, by the server's own sql_mode: what an import's
 * session starts with. Plain when the server won't say: import-start says how the session it
 * opened does read them, and the file is checked again when that is another way.
 */
async function startingMode(api: Api, connection: string, signal: AbortSignal): Promise<SplitMode> {
  try {
    const answer = await api.query(
      connection,
      'SELECT @@GLOBAL.sql_mode',
      `import-mode-${Date.now().toString(36)}-${(asked++).toString(36)}`,
      { signal },
    )
    return splitModeOf(answer.rows[0]?.[0] ?? '')
  } catch {
    return PLAIN
  }
}

/** The tables and views `database` holds, by name; null when the server wouldn't list them. */
function tablesIn(api: Api, connection: string, database: string): Promise<string[] | null> {
  return api.tables(connection).then(
    (tables) => tables.filter((t) => t.schema === database).map((t) => t.name),
    () => null,
  )
}

function isMariaDb(options: ImportOptions): boolean {
  return options.product === 'MariaDB'
}

function modeOf({ noBackslashEscapes, ansiQuotes }: SplitMode): SplitMode {
  return { noBackslashEscapes, ansiQuotes }
}

function isGzipName(name: string): boolean {
  return /\.gz$/i.test(name)
}

function isZipName(name: string): boolean {
  return /\.zip$/i.test(name)
}

/** What Tab stops at inside `within`, in the document's order. */
function tabStops(within: HTMLElement): HTMLElement[] {
  const found = within.querySelectorAll<HTMLElement>(
    'button, input, select, textarea, a[href], [tabindex]',
  )
  return [...found].filter(
    (stop) => stop.tabIndex >= 0 && !stop.matches(':disabled') && stop.getClientRects().length > 0,
  )
}

/** An error's message, fit to show: it may quote the file. */
function messageOf(error: unknown): string {
  return shown(error instanceof Error ? error.message : String(error), 1_024)
}

/**
 * `asked`'s answer, or null as soon as `signal` aborts. An answer that comes after that goes to
 * `late`: nobody waits for it any more.
 */
function unlessCancelled<T>(
  asked: Promise<T>,
  signal: AbortSignal,
  late: (answer: T) => void,
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const gone = () => resolve(null)
    // A signal that has fired already fires no listener.
    if (signal.aborted) gone()
    else signal.addEventListener('abort', gone, { once: true })
    asked.then(
      (answer) => {
        signal.removeEventListener('abort', gone)
        if (signal.aborted) late(answer)
        else resolve(answer)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', gone)
        reject(error)
      },
    )
  })
}

/** What is said when import-start gave no answer in the time it has. */
function noAnswer(limits: ImportLimits): string {
  return `The server didn’t say within ${count(START_MS / 1_000, 'second')} whether the import opened, and it wasn’t waited for longer. If one did open, the server closes it once nothing has asked about it for ${minutes(limits.idleMs)}.`
}

/** A time in milliseconds as whole minutes, one at the least. */
function minutes(ms: number): string {
  return count(Math.max(1, Math.round(ms / 60_000)), 'minute')
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}
