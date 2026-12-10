import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type {
  DropChoice,
  DropDone,
  DropFacts,
  DropKind,
  DropOutcome,
  DropPlan,
  DropRequest,
} from '@otwdesign/db-core'
import { ApiError, type Api, type Connection, type ExportFormat } from '../api.ts'
import { shown } from '../clean.ts'
import { ConfirmDialog } from '../ui/Dialog.tsx'
import { download, ExportMenu } from '../ui/ExportMenu.tsx'
import { useHistoryHeld, useLeavingWarning } from './DialogOnDemand.tsx'

/** What goes, by its database and name as the sidebar lists them. */
export interface DropTarget {
  kind: DropKind
  database: string
  /** The table or view; absent for a database. */
  name?: string
}

/**
 * What the server says is gone once it has answered: all of it, none, a database's part (what is
 * left in it is `keep`), or not known (the answer was lost, or couldn't be read back).
 */
export type Gone =
  { what: 'all' } | { what: 'none' } | { what: 'part'; keep: string[] } | { what: 'unknown' }

/**
 * The sidebar read again after the server answered, or its answer was lost: whether it could be;
 * whether it still lists what was dropped (the table or view, or the database); and the tables
 * and views, by kind, whose tabs closed because it no longer lists them, which counts only where
 * what the statement did isn't known.
 */
export type Reread =
  | { read: true; listed: boolean; closed: readonly { kind: 'table' | 'view' }[] }
  | { read: false; error: string }

export interface DropDialogProps {
  api: Api
  connection: Connection
  target: DropTarget
  /** How many open tabs show what goes: they close once it has. */
  tabs: number
  /** Once the server has answered, or its answer was lost: the sidebar is read again. */
  onDone(gone: Gone): void
  /** The sidebar as read again after `onDone`; null until it has been. */
  reread: Reread | null
  onClose(): void
}

type Step =
  | { step: 'reading' }
  | { step: 'what'; facts: DropFacts }
  /** The dry run is on its way. */
  | { step: 'planning'; facts: DropFacts }
  /** `changed`: what goes changed since the Review, and this is it as read again. */
  | { step: 'review'; facts: DropFacts; plan: DropPlan; changed: boolean }
  | { step: 'running'; facts: DropFacts; plan: DropPlan }
  /** `lost`: the run's answer never came, so what it did isn't known. */
  | { step: 'done'; facts: DropFacts; plan: DropPlan; done: DropDone; lost: boolean }

/** Names of what goes, as the server lists them, are shown whole up to this. */
const NAME = 200
/** The server's sentences, which quote names, are shown up to this. */
const SAID = 2_000

const TITLES: Record<DropKind, string> = {
  table: 'Drop table',
  view: 'Drop view',
  database: 'Drop database',
  empty: 'Empty table',
}

/**
 * Drop and Empty: what goes, read from the server; for Empty, how; a Review of the exact
 * statement the server wrote, with the name typed to confirm it and, on production, a second
 * question; then its run, and what the server says of it. While it runs, and once it has, Escape
 * and a click outside do nothing: what ran is what the dialog then says. While it runs, the page
 * is held too: leaving asks first, and the browser's Back is held where it can be.
 */
export function DropDialog({
  api,
  connection,
  target,
  tabs,
  onDone,
  reread,
  onClose,
}: DropDialogProps) {
  const [step, setStep] = useState<Step>({ step: 'reading' })
  const [error, setError] = useState<string | null>(null)
  const [how, setHow] = useState<'truncate' | 'delete'>('truncate')
  const [typed, setTyped] = useState('')
  const [asking, setAsking] = useState(false)
  const [backHeld, setBackHeld] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  const id = useId()
  const production = connection.tag === 'production'
  const name = target.name ?? target.database
  /** The name can be typed: none of its characters is one that isn't shown. */
  const typeable = shown(name, NAME) === name
  const held = step.step === 'running' || step.step === 'done'
  /** Production's question is up: only from the Review, with the name typed. */
  const asked = asking && step.step === 'review' && typeable && typed === name
  useLeavingWarning(step.step === 'running')
  useHistoryHeld(step.step === 'running', () => setBackHeld(true))

  useEffect(() => {
    // The keys go to the dialog, not to the workspace behind it.
    dialog.current?.focus()
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    // A button that had the focus goes with its step: the focus then stays in the dialog. Not
    // while production's question is asked, which has it.
    const scope = (dialog.current?.getRootNode() ?? document) as Document | ShadowRoot
    if (!asked && !dialog.current?.contains(scope.activeElement)) dialog.current?.focus()
  }, [step.step, asked])

  useEffect(() => {
    let current = true
    const what = target.kind === 'database' ? undefined : target.name
    api.dropFacts(connection.name, target.database, what).then(
      (facts) => {
        if (!current) return
        // Truncate where the login may and no key refers to the table; else Delete.
        if (target.kind === 'empty' && facts.truncate?.allowed !== true) setHow('delete')
        setStep({ step: 'what', facts })
      },
      (e: unknown) => current && setError(messageOf(e)),
    )
    return () => {
      current = false
    }
  }, [api, connection.name, target])

  const close = () => {
    if (!held) onClose()
  }

  const request = (): DropRequest['drop'] => ({
    kind: target.kind,
    database: target.database,
    ...(target.name === undefined ? {} : { name: target.name }),
    ...(target.kind === 'empty' ? { how } : {}),
  })

  /** Asks the server for the statement it would run: nothing is sent to the database. */
  const review = async (facts: DropFacts, changed = false) => {
    setError(null)
    setTyped('')
    setAsking(false)
    setStep({ step: 'planning', facts })
    try {
      const plan = await api.dropPlan({
        connection: connection.name,
        drop: request(),
        dryRun: true,
      })
      if (mounted.current) setStep({ step: 'review', facts, plan, changed })
    } catch (e) {
      if (!mounted.current) return
      setError(messageOf(e))
      setStep({ step: 'what', facts })
    }
  }

  const run = async (facts: DropFacts, plan: DropPlan) => {
    setAsking(false)
    setError(null)
    setBackHeld(false)
    setStep({ step: 'running', facts, plan })
    let done: DropDone
    try {
      done = await api.dropRun({
        connection: connection.name,
        drop: request(),
        plan: plan.plan,
        confirm: typed,
      })
    } catch (e) {
      if (!mounted.current) return
      // The server answers an error only before it sends anything. Without its answer (the
      // connection went, or a proxy answered in its place), the statement may have run.
      if (!(e instanceof ApiError && e.ours)) {
        const outcome: DropOutcome = { statement: plan.statement, state: 'in-doubt' }
        setStep({ step: 'done', facts, plan, done: { outcome }, lost: true })
        onDone({ what: 'unknown' })
        return
      }
      // What goes changed since the Review (another statement, or another table under its
      // name): it is read again, and shown again as it is now.
      if (e.code === 'plan-changed') return void again(facts)
      setError(messageOf(e))
      setStep({ step: 'review', facts, plan, changed: false })
      return
    }
    if (!mounted.current) return
    setStep({ step: 'done', facts, plan, done, lost: false })
    onDone(goneOf(target.kind, done))
  }

  /** What goes, read again where it changed since the Review, then its Review again. */
  const again = async (before: DropFacts) => {
    setStep({ step: 'planning', facts: before })
    let facts: DropFacts
    try {
      facts = await api.dropFacts(
        connection.name,
        target.database,
        target.kind === 'database' ? undefined : target.name,
      )
    } catch (e) {
      if (!mounted.current) return
      setError(messageOf(e))
      setStep({ step: 'what', facts: before })
      return
    }
    if (mounted.current) await review(facts, true)
  }

  /** Production's second question, asked only from the Review with the name typed. */
  const ask = () => {
    if (step.step === 'review' && typeable && typed === name) setAsking(true)
  }

  /**
   * Tab goes round production's question while it is asked: the dialog behind it is covered,
   * and whatever Tab found past its last button would leave the question open behind the focus.
   */
  const keepInQuestion = (event: KeyboardEvent<HTMLDivElement>) => {
    const question = event.currentTarget.querySelector<HTMLElement>('[role=alertdialog]')
    if (event.key !== 'Tab' || !question) return
    const stops = [...question.querySelectorAll<HTMLElement>('button:not(:disabled)')]
    const at = stops.indexOf(
      (question.getRootNode() as Document | ShadowRoot).activeElement as HTMLElement,
    )
    const by = event.shiftKey ? -1 : 1
    event.preventDefault()
    stops[at === -1 ? 0 : (at + by + stops.length) % stops.length]?.focus()
  }

  const facts = step.step === 'reading' ? null : step.facts
  const plan = step.step === 'review' || step.step === 'running' ? step.plan : null
  const verb = target.kind === 'empty' ? 'Empty' : 'Drop'
  const chosen: DropChoice | undefined =
    target.kind === 'empty' ? (how === 'truncate' ? facts?.truncate : facts?.delete) : facts?.drop
  const alert = error && (
    <div className="notice" role="alert">
      {shown(error, SAID)}
    </div>
  )

  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        // The focus stays in the dialog, where Escape is heard.
        e.preventDefault()
        close()
      }}
      onKeyDown={(e) => {
        // The question hears its own Escape, and closes alone.
        if (asked) return keepInQuestion(e)
        if (e.key === 'Escape') close()
      }}
    >
      <div
        ref={dialog}
        className="dialog create drop"
        role="dialog"
        aria-modal="true"
        aria-label={TITLES[target.kind]}
        tabIndex={-1}
      >
        <div className="dialog-body">
          {step.step === 'done' ? (
            <Finished step={step} kind={target.kind} reread={reread} />
          ) : plan && facts ? (
            <>
              <h2>Review</h2>
              <section aria-label="Statement">
                <pre>{shown(`${plan.statement};`, SAID)}</pre>
              </section>
              {plan.notes.map((note) => (
                <div
                  key={note.message}
                  className="notice warning"
                  role={note.refusal ? 'alert' : 'status'}
                >
                  {shown(note.message, SAID)}
                </div>
              ))}
              <div className="notice warning">
                {facts.product} can’t undo this.
                {target.kind === 'database' &&
                  ' The tool keeps no backup of a database: take one with mysqldump first.'}
              </div>
              {target.kind !== 'database' && (
                <Keep api={api} connection={connection.name} target={target} facts={facts} />
              )}
              {step.step === 'review' && step.changed && (
                <div className="notice warning" role="status">
                  What goes has changed since the Review, so it was read again: this is what the
                  server would run now.
                </div>
              )}
              {typeable ? (
                <label className="confirm">
                  <span>
                    Type <Named name={name} strong /> to{' '}
                    {target.kind === 'empty' ? 'empty' : 'drop'} it
                  </span>
                  <input
                    className="input"
                    aria-label="Name, to confirm"
                    value={typed}
                    disabled={step.step === 'running'}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setTyped(e.target.value)}
                  />
                </label>
              ) : (
                <div className="notice warning" role="status">
                  Its name holds characters that can’t be shown or typed: drop it in a SQL editor,
                  by the name the server lists.
                </div>
              )}
              {backHeld && step.step === 'running' && (
                <div className="notice warning" role="status" aria-label="Page kept">
                  The browser’s Back was held: the statement is on its way, and leaving now would
                  hide what became of it.
                </div>
              )}
              {alert}
            </>
          ) : (
            <>
              <h2>
                {TITLES[target.kind]} <Named name={shown(name, NAME)} />
              </h2>
              {alert}
              {!facts && !error && <p className="muted">Reading what goes…</p>}
              {facts && (
                <What
                  facts={facts}
                  kind={target.kind}
                  tabs={tabs}
                  how={how}
                  onHow={setHow}
                  disabled={step.step === 'planning'}
                  id={id}
                />
              )}
            </>
          )}
        </div>
        <div className="dialog-actions">
          {(step.step === 'reading' || step.step === 'what' || step.step === 'planning') && (
            <>
              <button type="button" className="button" onClick={close}>
                Cancel
              </button>
              {facts && (
                <button
                  type="button"
                  className="button primary"
                  disabled={chosen?.allowed !== true || step.step === 'planning'}
                  onClick={() => void review(facts)}
                >
                  Review
                </button>
              )}
            </>
          )}
          {plan && facts && (
            <>
              <button
                type="button"
                className="button"
                disabled={step.step === 'running'}
                onClick={() => {
                  setError(null)
                  setAsking(false)
                  setStep({ step: 'what', facts })
                }}
              >
                Back
              </button>
              <button
                type="button"
                className="button danger"
                disabled={step.step === 'running' || !typeable || typed !== name}
                onClick={() => (production ? ask() : void run(facts, plan))}
              >
                {step.step === 'running'
                  ? `${verb === 'Drop' ? 'Dropping' : 'Emptying'}…`
                  : production
                    ? `${verb} on production`
                    : verb}
              </button>
            </>
          )}
          {step.step === 'done' && (
            <button type="button" className="button primary" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>
      {asked && plan && facts && (
        <ConfirmDialog
          title={`${verb} on production?`}
          confirmLabel={`${verb} on production`}
          danger
          onCancel={() => setAsking(false)}
          onConfirm={() => void run(facts, plan)}
        >
          <p>
            <strong>{connection.label}</strong> is tagged production.{' '}
            <code>{shown(`${plan.statement};`, SAID)}</code> runs, and {facts.product} can’t undo
            it.
          </p>
        </ConfirmDialog>
      )}
    </div>
  )
}

/**
 * A name as it is typed: between quotes, its spaces kept, so that one at its start, or several in
 * a row, can be seen and typed as shown.
 */
function Named({ name, strong = false }: { name: string; strong?: boolean }) {
  const Tag = strong ? 'strong' : 'span'
  return (
    <>
      “<Tag className="drop-name">{name}</Tag>”
    </>
  )
}

/** What goes, as the server lists it now; for Empty, how. */
function What({
  facts,
  kind,
  tabs,
  how,
  onHow,
  disabled,
  id,
}: {
  facts: DropFacts
  kind: DropKind
  tabs: number
  how: 'truncate' | 'delete'
  onHow(how: 'truncate' | 'delete'): void
  disabled: boolean
  id: string
}) {
  const lines: string[] = []
  if (facts.counts) {
    const { tables, views, routines, events, triggers } = facts.counts
    lines.push(
      [
        count(tables, 'table'),
        count(views, 'view'),
        count(routines, 'routine'),
        count(events, 'event'),
        count(triggers, 'trigger'),
      ].join(', '),
    )
  }
  if (facts.rows !== undefined) lines.push(rowsOf(facts.rows))
  if (facts.bytes !== undefined && facts.bytes !== null) lines.push(`${size(facts.bytes)} on disk`)
  if (kind !== 'empty' && facts.triggers?.length) {
    lines.push(`Its triggers go with it: ${facts.triggers.map((t) => quoted(t.name)).join(', ')}`)
  }
  if (kind !== 'empty' && facts.views?.length) {
    const views = facts.views.map((v) => `${quoted(v.database)}.${quoted(v.name)}`).join(', ')
    lines.push(
      facts.viewsByName
        ? `Views that name it in their definitions stay, and may break: ${views}`
        : `Views that read it stay, and break: ${views}`,
    )
  }
  if (kind !== 'empty' && tabs > 0) {
    lines.push(tabs === 1 ? 'Its open tab closes.' : `${tabs} open tabs close.`)
  }
  const refused = kind === 'empty' ? null : facts.drop.allowed ? null : facts.drop.why
  return (
    <>
      <ul className="drop-what" aria-label={kind === 'empty' ? 'What it holds' : 'What goes'}>
        {lines.map((line) => (
          <li key={line}>{shown(line, SAID)}</li>
        ))}
      </ul>
      {refused && (
        <div className="notice" role="alert">
          {shown(refused, SAID)}
        </div>
      )}
      {kind === 'empty' && (
        <div className="create-choices drop-how" role="radiogroup" aria-label="How to empty">
          <Choice
            id={`${id}-truncate`}
            group={`${id}-how`}
            label="Truncate"
            text="Fast. AUTO_INCREMENT starts again at 1, and DELETE triggers don’t fire."
            choice={facts.truncate}
            checked={how === 'truncate'}
            disabled={disabled}
            onPick={() => onHow('truncate')}
          />
          <Choice
            id={`${id}-delete`}
            group={`${id}-how`}
            label="Delete every row"
            text={
              // All or nothing only where the server says its engine undoes a statement stopped partway.
              facts.transactional === true
                ? 'A DELETE: slower on big tables, all or nothing. AUTO_INCREMENT goes on counting, and DELETE triggers fire for each row.'
                : `A DELETE: slower on big tables. ${facts.engine ? shown(facts.engine, NAME) : 'Its engine'} doesn’t undo part of it: rows deleted before a stop or an error stay deleted. AUTO_INCREMENT goes on counting, and DELETE triggers fire for each row.`
            }
            choice={facts.delete}
            checked={how === 'delete'}
            disabled={disabled}
            onPick={() => onHow('delete')}
          />
        </div>
      )}
    </>
  )
}

/**
 * One way to empty a table: greyed, with why, where it isn't allowed. The ways share `group`, so
 * that they are one Tab stop and the arrow keys move between them; each is named by its title,
 * and described by what it does or why it isn't offered.
 */
function Choice({
  id,
  group,
  label,
  text,
  choice,
  checked,
  disabled,
  onPick,
}: {
  id: string
  group: string
  label: string
  text: string
  choice: DropChoice | undefined
  checked: boolean
  disabled: boolean
  onPick(): void
}) {
  const allowed = choice?.allowed === true
  return (
    <label className="drop-choice">
      <input
        type="radio"
        name={group}
        checked={checked && allowed}
        disabled={disabled || !allowed}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-text`}
        onChange={onPick}
      />
      <span>
        <strong id={`${id}-label`}>{label}</strong>
        <span id={`${id}-text`} className="create-hint">
          {' '}
          {allowed ? text : shown(choice?.why ?? 'Not offered.', SAID)}
        </span>
      </span>
    </label>
  )
}

/** What can be kept before it goes: its CREATE statement, copied; a table's rows, exported. */
function Keep({
  api,
  connection,
  target,
  facts,
}: {
  api: Api
  connection: string
  target: DropTarget
  facts: DropFacts
}) {
  const [said, setSaid] = useState<string | null>(null)
  const copy = () => {
    // Only a secure context has a clipboard: a page served over http at a LAN address has none.
    const clipboard = navigator.clipboard as Clipboard | undefined
    if (!clipboard || !facts.create) return setSaid('The browser wouldn’t copy it.')
    clipboard.writeText(facts.create).then(
      () => setSaid('Copied.'),
      () => setSaid('The browser wouldn’t copy it.'),
    )
  }
  const exportAs = async (format: ExportFormat) => {
    try {
      const { blob, filename } = await api.exportTable({
        connection,
        schema: target.database,
        table: target.name!,
        format,
      })
      download(blob, filename)
    } catch (e) {
      setSaid(`The rows couldn’t be exported: ${messageOf(e)}`)
    }
  }
  return (
    <div className="drop-keep">
      {facts.create && (
        <button type="button" className="button" onClick={copy}>
          Copy CREATE {facts.kind === 'view' ? 'VIEW' : 'TABLE'}
        </button>
      )}
      {facts.kind === 'table' && (
        <ExportMenu formats={['csv', 'json', 'sql']} onExport={(f) => void exportAs(f)} />
      )}
      {said && <span role="status">{shown(said, SAID)}</span>}
    </div>
  )
}

const STATES: ReadonlyMap<DropOutcome['state'], string> = new Map([
  ['ran', 'Ran'],
  ['refused', 'Refused'],
  ['not-run', 'Not run: its connection went before it was sent'],
  ['in-doubt', 'In doubt: whether it ran isn’t known'],
])

/**
 * Done: what the server answered, what it lists now where that isn't "ran", and what the sidebar,
 * read again, lists: where what ran isn't known, the tabs of what it no longer lists have closed.
 */
function Finished({
  step,
  kind,
  reread,
}: {
  step: Extract<Step, { step: 'done' }>
  kind: DropKind
  reread: Reread | null
}) {
  const { done, lost } = step
  const { outcome, left } = done
  const what = kind === 'database' ? 'the database' : kind === 'view' ? 'the view' : 'the table'
  return (
    <>
      <h2>Done</h2>
      <ol className="create-outcomes" aria-label="Statement run">
        <li className={`outcome-${outcome.state}`}>
          <code>{shown(`${outcome.statement};`, SAID)}</code>
          <div>
            {STATES.get(outcome.state)}
            {outcome.error &&
              shown(
                `: ERROR ${outcome.error.errno} (${outcome.error.code}): ${outcome.error.message}`,
                SAID,
              )}
          </div>
        </li>
      </ol>
      {lost ? (
        <p role="status">
          The answer was lost: the statement may have run, or may be running still.{' '}
          {sidebarSaid(kind, what, reread, true)}
        </p>
      ) : outcome.state === 'ran' ? (
        <p role="status">
          {kind === 'empty' ? 'The table is empty.' : `${capital(what)} is gone.`}{' '}
          {sidebarSaid(kind, what, reread, false)}
        </p>
      ) : left?.there === null ? (
        <p role="status">{sidebarSaid(kind, what, reread, true)}</p>
      ) : (
        left && <Left left={left} kind={kind} what={what} />
      )}
      {done.notes?.map((note) => (
        <div key={note.message} className="notice warning">
          {shown(note.message, SAID)}
        </div>
      ))}
    </>
  )
}

/**
 * What Done says of the sidebar: being read, read, or not; and where what the statement did isn't
 * known (`unknown`), whether it still lists what was dropped, and which tabs closed as it doesn't.
 */
export function sidebarSaid(
  kind: DropKind,
  what: string,
  reread: Reread | null,
  unknown: boolean,
): string {
  if (reread === null) return 'The sidebar is being read again.'
  if (!reread.read) return shown(`The sidebar couldn’t be read again: ${reread.error}`, SAID)
  if (!unknown || kind === 'empty') return 'The sidebar was read again.'
  const { listed } = reread
  const closed = reread.closed.length
  if (kind !== 'database') {
    if (listed) return `The sidebar was read again, and still lists ${what}.`
    return `The sidebar was read again, and no longer lists ${what}${closed ? ': its tab closed' : ''}.`
  }
  if (!listed) {
    const tabs = closed === 1 ? 'its tab' : `its ${count(closed, 'tab')}`
    return `The sidebar was read again, and no longer lists the database${closed ? `: ${tabs} closed` : ''}.`
  }
  if (!closed) return 'The sidebar was read again, and still lists the database.'
  return closed === 1
    ? `The sidebar was read again, and still lists the database, without a ${reread.closed[0]!.kind} whose tab was open: that tab closed.`
    : `The sidebar was read again, and still lists the database, without ${heldIn(reread.closed)} whose tabs were open: those tabs closed.`
}

/** What the server lists after a statement that didn't run, or may not have. */
function Left({
  left,
  kind,
  what,
}: {
  left: NonNullable<DropDone['left']>
  kind: DropKind
  what: string
}) {
  if (left.there === null) return null
  if (!left.there) return <p role="status">Read back: {what} is gone.</p>
  if (kind === 'empty') {
    return (
      <p role="status">
        Read back: the table is still there
        {left.rows ? `, with ${rowsOf(left.rows).toLowerCase()}` : ''}.
      </p>
    )
  }
  if (kind !== 'database' || !left.items) {
    return <p role="status">Read back: {what} is still there.</p>
  }
  return (
    <div role="status">
      <p>
        Read back: the database is still there, with {heldIn(left.items, left.total)} in it now
        {left.items.length ? ':' : '.'}
      </p>
      {left.items.length > 0 && (
        <ul className="drop-what" aria-label="Left in it">
          {left.items.map((item) => (
            <li key={item.name}>
              {shown(item.name, NAME)} <span className="muted">{item.kind}</span>
            </li>
          ))}
          {(left.total ?? 0) > left.items.length && (
            <li className="muted">
              and {(left.total! - left.items.length).toLocaleString('en')} more
            </li>
          )}
        </ul>
      )}
    </div>
  )
}

/**
 * What a database still holds, from what the server read back: its tables and its views counted
 * apart, where it listed them all; together where it listed only the first of them.
 */
export function heldIn(items: readonly { kind: 'table' | 'view' }[], total = items.length): string {
  if (total > items.length) return count(total, 'table or view', 'tables and views')
  const tables = items.filter((item) => item.kind === 'table').length
  const views = items.length - tables
  if (!views) return tables ? count(tables, 'table') : 'no table or view'
  return tables ? `${count(tables, 'table')} and ${count(views, 'view')}` : count(views, 'view')
}

/** What the sidebar and the tabs are told is gone, from the server's answer. */
function goneOf(kind: DropKind, { outcome, left }: DropDone): Gone {
  if (kind === 'empty') return { what: 'none' }
  if (outcome.state === 'ran' || left?.there === false) return { what: 'all' }
  if (!left || left.there === null) return { what: 'unknown' }
  if (kind === 'database' && left.items && (left.total ?? 0) <= left.items.length) {
    return { what: 'part', keep: left.items.map((item) => item.name) }
  }
  return { what: 'none' }
}

function rowsOf(rows: DropFacts['rows']): string {
  if (!rows) return 'Rows: not known'
  const n = rows.count.toLocaleString('en')
  const word = rows.count === 1 ? 'row' : 'rows'
  return rows.exact ? `${capital(n)} ${word}` : `About ${n} ${word}`
}

function size(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit ? value.toFixed(value < 10 ? 1 : 0) : value} ${units[unit]}`
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en')} ${n === 1 ? one : many}`
}

function quoted(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
