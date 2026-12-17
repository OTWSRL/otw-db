import type { SQLNamespace } from '@codemirror/lang-sql'
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { ApiError, type ScriptEndLine, type ScriptLine, type ScriptResult } from '../api.ts'
import { remember } from '../history.ts'
import { GO_KEYS, RUN_KEYS } from '../keys.ts'
import {
  commandOf,
  outcomeLabel,
  rowBudget,
  runSummary,
  shownAfter,
  stopNote,
  tooBig,
  transactionNote,
  type Outcome,
} from '../outcomes.ts'
import { asWritten, looksLikeWrite, type Statement } from '../sql.ts'
import type { SplitDialect } from '../split.ts'
import { toCsv, toJson } from '@otwdesign/db-core/format'
import { ConfirmDialog } from '../ui/Dialog.tsx'
import { download, ExportMenu } from '../ui/ExportMenu.tsx'
import { Icon } from '../ui/icons.tsx'
import { useNames, useWorkspace } from './context.ts'
import { DataGrid, type Cell } from './DataGrid.tsx'
import { EditorOnDemand } from './EditorOnDemand.tsx'

interface Props {
  id: string
  sql: string
  onChange(sql: string): void
  schema: SQLNamespace
  /** Where unqualified names are looked up, for completion. */
  defaultSchema: string
  /** The database's kind, for the editor's dialect. */
  kind: string
  /** How the editor's text is cut into statements: by the rules of the server it runs on. */
  split: SplitDialect
  active: boolean
  onHistory(): void
  /**
   * Where its statements run, said over the editor (Classic view's SQL tab, a page whose name
   * isn't where they run), and in the sentence a production run's question adds.
   */
  where?: { note: ReactNode; said: string }
}

/** A run's statements, each with what became of it, once it is over. */
interface Run {
  outcomes: Outcome[]
  durationMs: number
  /** How the server said a run on one session ended: what became of its transaction. */
  end?: ScriptEndLine
  /** Why the run as a whole was refused, or stopped without saying how it ended. */
  error?: ApiError
  /** What stopped it between two statements, and before which: nothing else says so. */
  stop?: { why: Exclude<ScriptEndLine['why'], 'done' | 'failed'>; before: number }
}

let runs = 0
const queryId = () => `q${Date.now().toString(36)}${(runs++).toString(36)}`

/** The row limit of a server that doesn't say its own. */
const MAX_ROWS = 1_000

/** A SQL editor's tab: the editor above, each statement's result below. */
export function QueryTab({
  id,
  sql,
  onChange,
  schema,
  defaultSchema,
  kind,
  split,
  active,
  onHistory,
  where,
}: Props) {
  const { api, connection, scope, log, showRow, work } = useWorkspace()
  const names = useNames()
  const [run, setRun] = useState<Run | null>(null)
  const [shown, setShown] = useState(0)
  const [running, setRunning] = useState<{ id: string; at: number; of: number } | null>(null)
  /** What the run started last runs: every statement, or the one at the cursor. */
  const [runs, setRuns] = useState<'go' | 'statement'>('go')
  const [pending, setPending] = useState<Statement[] | null>(null)
  const [selected, setSelected] = useState<Cell | null>(null)
  const [editorShare, setEditorShare] = useState(45)
  const body = useRef<HTMLDivElement>(null)
  const unmounted = useRef(false)
  /** Cancel was asked for: no statement starts after it. */
  const canceled = useRef(false)
  /** Lets go of a run on one session: the editor that goes takes its run with it. */
  const leaving = useRef<AbortController | null>(null)
  useEffect(() => {
    // Made here, not with the ref: React may mount a component twice, and the first is let go.
    const left = new AbortController()
    leaving.current = left
    unmounted.current = false
    return () => {
      unmounted.current = true
      left.abort()
    }
  }, [])

  // While a run runs, leaving the workspace or its view stops it: the workspace asks first.
  const busy = running !== null
  useEffect(() => {
    if (!busy) return
    work.running(id, runs)
    return () => work.running(id, null)
  }, [work, id, busy, runs])

  // A write viewer's run is one session on the server, where the driver has it; a read viewer's,
  // and SQLite's, a request a statement.
  const sessions = connection.capabilities?.script === true && connection.access === 'write'

  function start(mode: 'current' | 'all', targets: Statement[]) {
    if (running || !targets.length) return
    setRuns(mode === 'all' ? 'go' : 'statement')
    const refused = tooBig(targets)
    if (refused) {
      setRun({ outcomes: [], durationMs: 0, error: new ApiError(0, 'too-large', refused) })
      return
    }
    // Production asks before anything that may change it, once for the whole run.
    if (
      connection.tag === 'production' &&
      connection.access === 'write' &&
      targets.some((s) => looksLikeWrite(s.text))
    ) {
      setPending(targets)
      return
    }
    void execute(targets)
  }

  /** Runs the statements in order, stopping at the first that fails. */
  async function execute(targets: Statement[]) {
    if (sessions) await executeInSession(targets)
    else await executeEach(targets)
  }

  /**
   * One request for all of them, which the server runs on one session: what each sets, selects
   * or leaves open reaches the next, and what is open at the end is committed, or rolled back
   * after a stop. Each statement's outcome shows as it comes.
   */
  async function executeInSession(targets: Statement[]) {
    const runId = queryId()
    const done: Outcome[] = []
    const started = performance.now()
    setRun({ outcomes: [], durationMs: 0 })
    setShown(0)
    setSelected(null)
    setRunning({ id: runId, at: 1, of: targets.length })
    const heard = (line: ScriptLine) => {
      if (line.type !== 'statement') return
      const statement = targets[line.index - 1]
      if (!statement) return
      if (line.result) {
        done.push({ state: 'ran', statement, result: line.result })
        log({ statement: statement.text, durationMs: line.result.durationMs })
      } else {
        const { code, message, sqlState, position, detail, hint } = line.error
        const error = new ApiError(400, code, message, sqlState, position, detail, hint)
        done.push({ state: 'failed', statement, error })
        log({ statement: statement.text, durationMs: line.durationMs, error: message })
      }
      remember(scope, asWritten(statement))
      if (unmounted.current) return
      setRun({ outcomes: [...done], durationMs: 0 })
      setShown(done.length - 1)
      setRunning({ id: runId, at: Math.min(line.index + 1, targets.length), of: targets.length })
    }
    let end: ScriptEndLine | undefined
    let error: ApiError | undefined
    try {
      end = await api.script(
        connection.name,
        targets.map((s) => s.text),
        runId,
        heard,
        leaving.current?.signal,
      )
    } catch (e) {
      error = e instanceof ApiError ? e : new ApiError(0, 'failed', (e as Error).message)
    }
    if (unmounted.current) return
    finish(targets, done, Math.round(performance.now() - started), {
      ...(end ? { end } : {}),
      ...(error ? { error } : {}),
      ...stoppedBetween(end, done.length),
    })
  }

  /**
   * A request a statement, each on a session of its own, all logged with the run's id. Rows are
   * kept as a run on one session keeps them: past ten times the row limit, a result its count.
   */
  async function executeEach(targets: Statement[]) {
    const runId = queryId()
    const done: Outcome[] = []
    const started = performance.now()
    const keep = rowBudget(connection.maxRows ?? MAX_ROWS)
    canceled.current = false
    setRun({ outcomes: [], durationMs: 0 })
    setShown(0)
    setSelected(null)
    for (const [i, statement] of targets.entries()) {
      if (canceled.current) break
      setRunning({ id: runId, at: i + 1, of: targets.length })
      const at = performance.now()
      try {
        const result = await api.query(connection.name, statement.text, runId, { run: runId })
        done.push({ state: 'ran', statement, result: keep(result) })
        log({ statement: statement.text, durationMs: result.durationMs })
      } catch (e) {
        const error = e instanceof ApiError ? e : new ApiError(0, 'failed', (e as Error).message)
        done.push({ state: 'failed', statement, error })
        log({
          statement: statement.text,
          durationMs: Math.round(performance.now() - at),
          error: error.message,
        })
        break
      } finally {
        remember(scope, asWritten(statement))
      }
      if (unmounted.current) return
      setRun({ outcomes: [...done], durationMs: 0 })
      setShown(done.length - 1)
    }
    if (unmounted.current) return
    const stopped = canceled.current && done.length < targets.length && done.at(-1)?.state === 'ran'
    finish(
      targets,
      done,
      Math.round(performance.now() - started),
      stopped ? { stop: { why: 'canceled', before: done.length + 1 } } : {},
    )
  }

  /** Shows a run that is over: its outcomes, those never run, and the one to look at. */
  function finish(
    targets: Statement[],
    done: Outcome[],
    durationMs: number,
    ended: Pick<Run, 'end' | 'error' | 'stop'> = {},
  ) {
    const outcomes: Outcome[] = [
      ...done,
      ...targets.slice(done.length).map((statement) => ({ state: 'not-run' as const, statement })),
    ]
    setRun({ outcomes, durationMs, ...ended })
    setShown(shownAfter(outcomes))
    setSelected(null)
    setRunning(null)
    onHistory()
  }

  async function cancel() {
    if (!running) return
    canceled.current = true
    await api.cancel(running.id)
  }

  const outcomes = run?.outcomes ?? []
  const outcome = outcomes[shown]
  const result = outcome?.state === 'ran' ? outcome.result : undefined
  const note = run?.end ? transactionNote(run.end) : null
  const stopped = run?.stop ? stopNote(run.stop.why, run.stop.before) : null
  // Said once as a run starts and once as it ends, not at each statement.
  const announced = running
    ? `Running ${running.of.toLocaleString('en')} ${running.of === 1 ? 'statement' : 'statements'}…`
    : run && outcomes.length > 1
      ? `Done: ${runSummary(outcomes, run.durationMs)}`
      : result
        ? rowsSaid(result)
        : (run?.error?.message ?? '')

  useEffect(() => {
    if (!active) return
    const row = result && selected ? result.rows[selected.row] : undefined
    showRow(id, row && result ? { columns: result.columns, values: row } : null)
  }, [id, active, result, selected, showRow])

  function drag(event: ReactMouseEvent) {
    event.preventDefault()
    const box = body.current!.getBoundingClientRect()
    const onMove = (e: MouseEvent) =>
      setEditorShare(Math.max(15, Math.min(85, ((e.clientY - box.top) / box.height) * 100)))
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const writes = pending?.filter((s) => looksLikeWrite(s.text)) ?? []

  return (
    <div className="tab-body" hidden={!active}>
      {connection.warning && (
        <div className="notice warning" role="note">
          {connection.warning}
        </div>
      )}
      {where?.note}
      <div className="query" ref={body} style={{ ['--editor' as string]: `${editorShare}%` }}>
        <EditorOnDemand
          value={sql}
          onChange={onChange}
          onRun={start}
          running={running && { at: running.at, of: running.of }}
          split={split}
          schema={schema}
          defaultSchema={defaultSchema}
          kind={kind}
          label={`SQL editor ${id}`}
        />
        <div
          className="splitter"
          role="separator"
          aria-orientation="horizontal"
          onMouseDown={drag}
        />
        <div className="results">
          {outcomes.length > 1 && (
            <div className="results-head">
              <div className="results-tabs" role="tablist" aria-label="Results">
                {outcomes.map((o, i) => (
                  <button
                    key={i}
                    type="button"
                    role="tab"
                    className={`button${o.state === 'not-run' ? ' not-run' : ''}`}
                    aria-selected={i === shown}
                    disabled={o.state === 'not-run'}
                    onClick={() => {
                      setShown(i)
                      setSelected(null)
                    }}
                  >
                    {outcomeLabel(o, i)}
                  </button>
                ))}
              </div>
              {!running && run && (
                <span className="results-summary">{runSummary(outcomes, run.durationMs)}</span>
              )}
            </div>
          )}
          {stopped && !running && <div className="message stop-note">{stopped}</div>}
          {note && !running && <div className="message transaction-note">{note}</div>}
          {run?.error && !running && (
            <div className="notice" role="alert">
              {names.lines(run.error.message)}
            </div>
          )}
          {outcome?.state === 'failed' && <QueryErrorView outcome={outcome} sql={sql} />}
          {result && result.columns.length > 0 && result.kept && (
            <DataGrid
              label="Result"
              columns={result.columns}
              rows={result.rows}
              selected={selected}
              onSelect={setSelected}
            />
          )}
          {result && result.columns.length > 0 && !result.kept && (
            <div className="message">
              {result.rowCount.toLocaleString('en')}
              {result.truncated ? '+' : ''} rows, counted and not kept: the run had kept as many
              rows as it keeps.
            </div>
          )}
          {outcome?.state === 'ran' && result && !result.columns.length && (
            <div className="message" role="status">
              {commandOf(outcome)}
              {result.affectedRows !== null &&
                ` · ${result.affectedRows.toLocaleString()} rows affected`}{' '}
              · {result.durationMs} ms
            </div>
          )}
          {!outcomes.length && !running && !run?.error && (
            <div className="message">
              Results show here. {RUN_KEYS} runs the statement at the cursor, {GO_KEYS} all of them.
            </div>
          )}
        </div>
      </div>
      <div className="bottombar">
        {running ? (
          <button type="button" className="button danger" onClick={cancel}>
            <Icon name="stop" size={12} /> Cancel
          </button>
        ) : (
          <span>{connection.access === 'read' ? 'Read-only connection' : ''}</span>
        )}
        <span className="spacer" />
        {result && result.columns.length > 0 && result.kept && (
          <ExportMenu
            formats={['csv', 'json']}
            onExport={(format) => {
              const names = result.columns.map((c) => c.name)
              const text = format === 'csv' ? toCsv(names, result.rows) : toJson(names, result.rows)
              const type = format === 'csv' ? 'text/csv' : 'application/json'
              download(new Blob([text], { type: `${type};charset=utf-8` }), `result.${format}`)
            }}
          />
        )}
        <span>{running ? 'Running…' : result ? rowsSaid(result) : ''}</span>
        <span className="visually-hidden" aria-live="polite">
          {announced}
        </span>
      </div>
      {pending && (
        <ConfirmDialog
          title="Run on production?"
          confirmLabel="Run"
          danger
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const targets = pending
            setPending(null)
            void execute(targets)
          }}
        >
          <p>
            <strong>{connection.label}</strong> is tagged production.{' '}
            {pending.length === 1
              ? 'This may change it:'
              : `${writes.length} of these ${pending.length} statements may change it:`}
          </p>
          <pre>{names.lines(writes.map((s) => s.text).join(';\n\n'))}</pre>
          {where && <p>{where.said}</p>}
        </ConfirmDialog>
      )}
    </div>
  )
}

/** What stopped a run before a statement it never sent: no statement's error says so. */
function stoppedBetween(end: ScriptEndLine | undefined, sent: number): Pick<Run, 'stop'> {
  if (!end || end.stoppedAt === undefined || end.stoppedAt <= sent) return {}
  if (end.why === 'done' || end.why === 'failed') return {}
  return { stop: { why: end.why, before: end.stoppedAt } }
}

/** A result's rows and time, as the bottom bar says them. */
function rowsSaid(result: ScriptResult): string {
  return `${result.rowCount.toLocaleString()} rows${result.truncated ? ' (cut at the row limit)' : ''} · ${result.durationMs} ms`
}

/** The database's error, with where in the editor's text it points. */
function QueryErrorView({
  outcome,
  sql,
}: {
  outcome: Extract<Outcome, { state: 'failed' }>
  sql: string
}) {
  const { error, statement } = outcome
  const names = useNames()
  let where = ''
  if (error.position) {
    const offset = statement.from + error.position - 1
    const before = sql.slice(0, offset)
    const line = before.split('\n').length
    const column = offset - before.lastIndexOf('\n')
    where = ` (line ${line}, column ${column})`
  }
  return (
    <div className="notice" role="alert">
      {names.lines(error.message)}
      {where}
      {error.sqlState && <div className="detail">SQLSTATE {error.sqlState}</div>}
      {error.detail && <div className="detail">{names.lines(error.detail)}</div>}
      {error.hint && <div className="detail">Hint: {names.lines(error.hint)}</div>}
    </div>
  )
}
