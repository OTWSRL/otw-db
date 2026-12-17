import { useEffect, useId, useRef, useState } from 'react'
import type {
  CreateDone,
  CreateMake,
  CreateOptions,
  CreateOutcome,
  CreatePlan,
} from '@otwdesign/db-core'
import { ApiError, type Api, type Connection } from '../api.ts'
import { DatabaseForm, type DatabaseFields } from '../create/DatabaseForm.tsx'
import { mayHaveRun, Outcomes, Password } from '../create/Done.tsx'
import { generatePassword, passwordProblem } from '../create/password.ts'
import { Review } from '../create/Review.tsx'
import {
  emptyTable,
  tableDatabase,
  tableMakeOf,
  tableReady,
  type TableFields,
} from '../create/table.ts'
import { TableForm } from '../create/TableForm.tsx'
import {
  emptyUser,
  makeOf,
  notRunStatements,
  passwordOf,
  rowPrivileges,
  userFor,
  type UserFields,
} from '../create/user.ts'
import { UserForm } from '../create/UserForm.tsx'
import { useNames } from './context.ts'
import { useHistoryHeld, useLeavingWarning } from './DialogOnDemand.tsx'

export interface CreateDialogProps {
  api: Api
  connection: Connection
  /** The sidebar's database, where a new table goes where the login may make one there. */
  schema: string | null
  /**
   * Opens on the Table form where the login may make a table in `schema` (Classic's New under a
   * database); else on the first form the grants allow, as everywhere.
   */
  start?: 'table'
  /**
   * After a run that made a database or a table, or may have: the database's name as the server
   * lists it, else as it was asked for. The sidebar is read again, and shows it if it is there.
   */
  onCreated(database: string): void
  /** After a table was made, and read back as the server lists it: it opens on its Structure. */
  onTable(database: string, table: string): void
  /**
   * The server's tables couldn't be read again after the table was made, so the view can't show
   * it yet: Done says so instead of where it is open. Classic view says; without it, Done reads
   * as it always has.
   */
  tablesUnread?: boolean
  /**
   * Opens a SQL editor with `sql`: a user's statements that didn't run, behind the dialog; or a
   * table's, to add there what the form can't write.
   */
  onEditor(sql: string): void
  onClose(): void
}

type Kind = 'database' | 'user' | 'table'

const KINDS: readonly { kind: Kind; label: string }[] = [
  { kind: 'database', label: 'Database' },
  { kind: 'user', label: 'User' },
  { kind: 'table', label: 'Table' },
]

type Step =
  | { step: 'form' }
  /** The dry run is on its way, or the lists for a new user's form. */
  | { step: 'planning' }
  /** `changed`: the server built other statements than the ones shown, and these are new. */
  | { step: 'review'; plan: CreatePlan; changed: boolean }
  | { step: 'running'; plan: CreatePlan }
  /**
   * `lost`: the run's answer never came, so what it did isn't known. `password`: a user's, to
   * show this once, where its CREATE USER ran or may have; `account`, whose it is.
   */
  | {
      step: 'done'
      make: CreateMake
      done: CreateDone
      lost: boolean
      secret: { account: string; password: string; sure: boolean } | null
    }

/**
 * New: a form (a database, a user or a table), then a Review of the exact statements the server wrote
 * from it, then their run, and what the server answered for each. While the statements run, and
 * once they have, Escape and a click outside do nothing: what ran is what the dialog then says,
 * and a new login's password shows there this once. While they run, and while that password
 * shows, the page is held too: leaving it asks first, and the browser's Back is held where it
 * can be.
 */
export function CreateDialog({
  api,
  connection,
  schema,
  start,
  onCreated,
  onTable,
  tablesUnread,
  onEditor,
  onClose,
}: CreateDialogProps) {
  const [options, setOptions] = useState<CreateOptions | null>(null)
  const [kind, setKind] = useState<Kind>('database')
  const [fields, setFields] = useState<DatabaseFields>({ name: '', collation: '' })
  const [user, setUser] = useState<UserFields>(() => emptyUser(generatePassword()))
  const [table, setTable] = useState<TableFields>(() => emptyTable(''))
  const [step, setStep] = useState<Step>({ step: 'form' })
  const [error, setError] = useState<string | null>(null)
  // A form takes the focus to its Name as it opens, but not when it opens for a kind chosen with
  // the arrow keys: the focus stays in "What to make", to go on to the next.
  const [nameFocus, setNameFocus] = useState(true)
  const dialog = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  const production = connection.tag === 'production'
  const lists = options?.lists
  const may = options?.unreadable === undefined ? options?.may : undefined
  const offered = lists !== undefined && may?.[kind] === true
  /** What leaving now would hide: statements on their way, or what they did. */
  const held = step.step === 'running' || step.step === 'done'
  /** What leaving the page would lose for good: statements on their way, or the password. */
  const kept = step.step === 'running' || (step.step === 'done' && step.secret !== null)
  /** The browser's Back was held since this run started. */
  const [backHeld, setBackHeld] = useState(false)
  useLeavingWarning(kept)
  useHistoryHeld(kept, () => setBackHeld(true))

  useEffect(() => {
    // The keys go to the dialog, not to the workspace behind it. The workspace hands the focus
    // back to what had it once the dialog has gone.
    dialog.current?.focus()
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    // A button that had the focus goes with its step: the focus then stays in the dialog.
    const scope = (dialog.current?.getRootNode() ?? document) as Document | ShadowRoot
    if (!dialog.current?.contains(scope.activeElement)) dialog.current?.focus()
  }, [step.step, options, kind])

  useEffect(() => {
    let current = true
    api.createOptions(connection.name, true).then(
      (answer) => {
        if (!current) return
        setOptions(answer)
        // The form the grants allow, a database's first, then a user's, then a table's; the
        // Table form first where it was asked for and a table may be made in that database.
        const lists = answer.lists
        const table = start === 'table' && answer.may.table && lists && tableDatabase(lists, schema)
        const first = table ? 'table' : KINDS.find(({ kind: each }) => answer.may[each])?.kind
        if (first) setKind(first)
        const own = answer.lists?.collations[0]?.name
        if (own) setFields((now) => ({ ...now, collation: now.collation || own }))
        if (lists) {
          setTable((now) => ({ ...now, database: now.database || tableDatabase(lists, schema) }))
        }
      },
      (e: unknown) => current && setError(messageOf(e)),
    )
    return () => {
      current = false
    }
    // The sidebar's database when the dialog opened: one chosen after doesn't move the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, connection.name])

  const close = () => {
    if (!held) onClose()
  }

  /** Back to the form, as it was left: its Name takes the focus. */
  const toForm = () => {
    setNameFocus(true)
    setStep({ step: 'form' })
  }

  const make = (): CreateMake =>
    kind === 'user' && lists
      ? makeOf(user, lists)
      : kind === 'table' && lists
        ? tableMakeOf(table, lists)
        : { kind: 'database', ...fields }

  /** Asks the server for the statements it would run: nothing is sent to the database. */
  const review = async (changed = false) => {
    setError(null)
    setStep({ step: 'planning' })
    try {
      const plan = await api.createPlan({ connection: connection.name, make: make(), dryRun: true })
      if (mounted.current) setStep({ step: 'review', plan, changed })
    } catch (e) {
      if (!mounted.current) return
      setError(messageOf(e))
      setStep({ step: 'form' })
    }
  }

  const create = async (plan: CreatePlan) => {
    setError(null)
    setBackHeld(false)
    setStep({ step: 'running', plan })
    const asked = make()
    // A user's password goes with the run alone: no dry run, and nothing shown, holds it.
    const password = asked.kind === 'user' ? passwordOf(user) : null
    let done: CreateDone
    try {
      done = await api.createRun({
        connection: connection.name,
        make: asked,
        plan: plan.plan,
        ...(password === null ? {} : { password }),
      })
    } catch (e) {
      if (!mounted.current) return
      // The server answers an error only before it sends anything. Without its answer (the
      // connection went, or a proxy answered in its place), the statements may have run.
      if (!(e instanceof ApiError && e.ours)) {
        const unknown = plan.statements.map((statement): CreateOutcome => ({
          statement,
          state: 'in-doubt',
        }))
        finish(asked, { outcomes: unknown }, true, password)
        return
      }
      // The server builds the statements anew and found others: they are shown again, as they are now.
      if (e.code === 'plan-changed') return void review(true)
      setError(messageOf(e))
      setStep({ step: 'review', plan, changed: false })
      return
    }
    if (!mounted.current) return
    const first = done.outcomes[0]
    if (asked.kind !== 'database' && first?.state === 'refused') {
      // Nothing was made (a table is one statement, and a user's first is CREATE USER): the form
      // comes back as it was, to change what the server refused.
      setError(`CREATE ${asked.kind.toUpperCase()} was refused: ${errorOf(first)}`)
      toForm()
      return
    }
    if (asked.kind === 'table' && first?.state === 'not-run') {
      // Never sent: its connection went before it. Only an answer lost goes to Done.
      setError('CREATE TABLE wasn’t sent: its connection went before it, so nothing was made.')
      toForm()
      return
    }
    finish(asked, done, false, password)
  }

  /**
   * Done: what the server answered; the sidebar read again where a database or a table may have
   * been made; a table read back opened on its Structure.
   */
  const finish = (asked: CreateMake, done: CreateDone, lost: boolean, password: string | null) => {
    if (asked.kind === 'table') {
      setStep({ step: 'done', make: asked, done, lost, secret: null })
      if (done.database !== undefined && done.table !== undefined) {
        onCreated(done.database)
        onTable(done.database, done.table)
      } else if (done.outcomes[0] && mayHaveRun(done.outcomes[0])) onCreated(asked.database)
      return
    }
    const made = madeAt(asked)
    const secret =
      asked.kind === 'user' && password !== null && done.outcomes[0] && mayHaveRun(done.outcomes[0])
        ? {
            account: `${asked.name}@${asked.host}`,
            password,
            sure: !lost && done.outcomes[0].state === 'ran',
          }
        : null
    setStep({ step: 'done', make: asked, done, lost, secret })
    if (done.database !== undefined) onCreated(done.database)
    else if (made !== -1 && done.outcomes[made] && mayHaveRun(done.outcomes[made])) {
      onCreated(asked.name)
    }
  }

  /** The User or Table form for the database just made, the lists read again to have it. */
  const formFor = async (next: 'user' | 'table', database: string) => {
    setError(null)
    setStep({ step: 'planning' })
    try {
      const answer = await api.createOptions(connection.name, true)
      if (!mounted.current) return
      setOptions(answer)
      const lists = answer.lists
      if (lists && next === 'user') setUser(userFor(database, lists, generatePassword()))
      if (lists && next === 'table') setTable(emptyTable(tableDatabase(lists, database)))
      setKind(next)
      toForm()
    } catch (e) {
      if (!mounted.current) return
      setError(messageOf(e))
      toForm()
    }
  }

  const shownPlan = step.step === 'review' || step.step === 'running' ? step.plan : null
  const refusal = shownPlan?.notes.some((note) => note.refusal) === true
  /** The form shows: a refusal of what it sent goes at its top, seen before its fields. */
  const atForm = step.step === 'form' || step.step === 'planning'
  const alert = error && (
    <div className="notice" role="alert">
      {error}
    </div>
  )
  const ready =
    kind === 'database'
      ? Boolean(fields.name && fields.collation)
      : kind === 'table'
        ? lists !== undefined && tableReady(table, lists)
        : Boolean(
            user.name &&
            (user.host !== 'other' || user.otherHost.trim()) &&
            passwordProblem(passwordOf(user)) === null &&
            (user.databases !== 'existing' ||
              (user.rows.length > 0 &&
                lists !== undefined &&
                user.rows.every((row) => rowPrivileges(row, lists).length > 0))),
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
      onKeyDown={(e) => e.key === 'Escape' && close()}
    >
      <div
        ref={dialog}
        className={`dialog create${kind === 'table' ? ' wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="New"
        tabIndex={-1}
      >
        <div className="dialog-body">
          {shownPlan ? (
            <Review plan={shownPlan} production={production} connection={connection} />
          ) : step.step === 'done' ? (
            <Finished
              step={step}
              mayUser={may?.user === true}
              mayTable={may?.table === true}
              mariadb={lists?.product === 'MariaDB'}
              tablesUnread={tablesUnread === true}
              onUser={(database) => void formFor('user', database)}
              onTable={(database) => void formFor('table', database)}
              onEditor={onEditor}
            />
          ) : (
            <>
              <h2>New {kind}</h2>
              {atForm && alert}
              {!options && !error && <p className="muted">Loading…</p>}
              {options?.unreadable && (
                <div className="notice warning" role="status">
                  {options.unreadable}. So nothing is offered: the SQL editor runs what the login
                  may.
                </div>
              )}
              {may && KINDS.filter(({ kind: each }) => may[each]).length > 1 && (
                <div className="create-kind" role="radiogroup" aria-label="What to make">
                  {KINDS.filter(({ kind: each }) => may[each]).map(({ kind: each, label }) => (
                    <label key={each}>
                      <input
                        type="radio"
                        name="create-kind"
                        checked={kind === each}
                        disabled={step.step === 'planning'}
                        onChange={() => {
                          setKind(each)
                          setNameFocus(false)
                        }}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              )}
              {options && !options.unreadable && !offered && (
                <div className="notice warning" role="status">
                  By its grants, this connection’s login may not create a {kind}.
                </div>
              )}
              {offered && kind === 'database' && (
                <DatabaseForm
                  lists={lists}
                  fields={fields}
                  onChange={setFields}
                  disabled={step.step === 'planning'}
                  autoFocus={nameFocus}
                />
              )}
              {offered && kind === 'user' && (
                <UserForm
                  lists={lists}
                  fields={user}
                  onChange={setUser}
                  disabled={step.step === 'planning'}
                  mayCreateDatabase={may?.database === true}
                  autoFocus={nameFocus}
                />
              )}
              {offered && kind === 'table' && (
                <TableForm
                  lists={lists}
                  fields={table}
                  onChange={setTable}
                  disabled={step.step === 'planning'}
                  autoFocus={nameFocus}
                />
              )}
            </>
          )}
          {kept && backHeld && (
            <div className="notice warning" role="status" aria-label="Page kept">
              {step.step === 'running'
                ? 'The browser’s Back was held: the statements are on their way, and leaving now would hide what became of them.'
                : 'The browser’s Back was held: leaving now loses the password, shown this once. Copy it first, then Close.'}
            </div>
          )}
          {step.step === 'review' && step.changed && (
            <div className="notice warning" role="status">
              The server would run other statements than those shown before: these are what it runs
              now.
            </div>
          )}
          {!atForm && alert}
        </div>
        <div className="dialog-actions">
          {(step.step === 'form' || step.step === 'planning') && (
            <>
              <button type="button" className="button" onClick={close}>
                Cancel
              </button>
              {offered && (
                <button
                  type="button"
                  className="button primary"
                  disabled={!ready || step.step === 'planning'}
                  onClick={() => void review()}
                >
                  Review
                </button>
              )}
            </>
          )}
          {shownPlan && (
            <>
              {kind === 'table' && step.step === 'review' && (
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    // A table's statement holds no secret: what the form can't write is added there.
                    onEditor(shownPlan.statements.map((s) => `${s};`).join('\n'))
                    onClose()
                  }}
                >
                  Open in a SQL editor
                </button>
              )}
              <button
                type="button"
                className="button"
                disabled={step.step === 'running'}
                onClick={() => {
                  // What the run was refused with is about the Review, not the form.
                  setError(null)
                  toForm()
                }}
              >
                Back
              </button>
              <button
                type="button"
                className={`button ${production ? 'danger' : 'primary'}`}
                disabled={step.step === 'running'}
                onClick={() => void create(shownPlan)}
              >
                {step.step === 'running' ? 'Creating…' : refusal ? 'Create anyway' : 'Create'}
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
    </div>
  )
}

/** Which statement makes a database the sidebar is to show: -1 where none does. */
function madeAt(make: CreateMake): number {
  if (make.kind === 'database') return 0
  if (make.kind === 'table') return -1
  return make.database ? 1 : -1
}

/**
 * Done: each statement's outcome; what the sidebar shows, and the table opened (or that it can't
 * be shown yet, where the view says so); a new login's password, once; the statements a user's run
 * left, for the SQL editor; and after a database, a user or a table for it.
 *
 * On MariaDB the editor's GRANTs run without the NO_AUTO_CREATE_USER the run added to its own
 * session, since each of the editor's statements has a connection of its own: that is said.
 */
function Finished({
  step,
  mayUser,
  mayTable,
  mariadb,
  tablesUnread,
  onUser,
  onTable,
  onEditor,
}: {
  step: Extract<Step, { step: 'done' }>
  mayUser: boolean
  mayTable: boolean
  mariadb: boolean
  tablesUnread: boolean
  onUser(database: string): void
  onTable(database: string): void
  onEditor(sql: string): void
}) {
  const id = useId()
  const names = useNames()
  const [opened, setOpened] = useState(false)
  const { make, done, lost, secret } = step
  const made = make.kind === 'table' ? 0 : madeAt(make)
  const left = make.kind === 'user' && !lost ? notRunStatements(done) : null
  const sidebar =
    made !== -1 && done.outcomes[made] && mayHaveRun(done.outcomes[made])
      ? done.database !== undefined
        ? 'shows'
        : 'read'
      : null
  const what = make.kind === 'user' ? 'login' : make.kind
  return (
    <>
      <Outcomes done={done} />
      {lost ? (
        <p role="status">
          The answer was lost: the {what} may have been made.
          {sidebar ? ' The sidebar was read again.' : ''}
        </p>
      ) : sidebar === 'shows' && done.table !== undefined && tablesUnread ? (
        <p role="status">
          <strong>{names.name(done.table)}</strong> was made in{' '}
          <strong>{names.name(done.database!)}</strong>, and can’t be shown yet: the server’s tables
          couldn’t be read again.
        </p>
      ) : sidebar === 'shows' && done.table !== undefined ? (
        <p role="status">
          The sidebar shows <strong>{names.name(done.database!)}</strong>, and{' '}
          <strong>{names.name(done.table)}</strong> is open on its Structure.
        </p>
      ) : sidebar === 'shows' ? (
        <p role="status">
          The sidebar shows <strong>{names.name(done.database!)}</strong>, empty.
        </p>
      ) : (
        sidebar === 'read' && <p role="status">The sidebar was read again.</p>
      )}
      {secret && <Password {...secret} />}
      {left !== null && (
        <div className="create-left">
          <p>The login was made, and these didn’t run: they can be run in a SQL editor.</p>
          {mariadb && (
            <p id={`${id}-editor-note`} className="create-hint">
              The editor runs each statement on a connection of its own, without the
              NO_AUTO_CREATE_USER this run added: where the server’s sql_mode lacks it, a GRANT to a
              login that is gone by then makes that login again, with no password.
            </p>
          )}
          <button
            type="button"
            className="button"
            aria-describedby={mariadb ? `${id}-editor-note` : undefined}
            disabled={opened}
            onClick={() => {
              onEditor(left)
              setOpened(true)
            }}
          >
            {opened ? 'Opened in a SQL editor, behind this' : 'Open them in a SQL editor'}
          </button>
        </div>
      )}
      {make.kind === 'database' && done.database !== undefined && (mayUser || mayTable) && (
        <div className="create-next">
          {mayUser && (
            <button type="button" className="button" onClick={() => onUser(done.database!)}>
              New user for it
            </button>
          )}
          {mayTable && (
            <button type="button" className="button" onClick={() => onTable(done.database!)}>
              New table
            </button>
          )}
        </div>
      )}
    </>
  )
}

function errorOf({ error }: CreateOutcome): string {
  return error ? `ERROR ${error.errno} (${error.code}): ${error.message}` : 'no reason given'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
