import { useId } from 'react'
import type { CreateLists, CreatePrivilege } from '@otwdesign/db-core'
import { useNames } from '../workspace/context.ts'
import { passwordProblem } from './password.ts'
import {
  creatableNote,
  fitted,
  hostChoices,
  newDatabaseRefused,
  newRow,
  PRESETS,
  presetAllowed,
  rowProblem,
  type GrantRow,
  type Preset,
  type UserFields,
} from './user.ts'

interface Props {
  lists: CreateLists
  fields: UserFields
  onChange(fields: UserFields): void
  disabled: boolean
  /** The Name field takes the focus as the form opens: not where it opens for a choice of kind. */
  autoFocus: boolean
  /** By its grants, the login may create a database: a new one of the user's name is offered. */
  mayCreateDatabase: boolean
}

/** The most databases one user is granted on in one go, as the server takes them. */
const MOST_ROWS = 16
const GROUPS: readonly { group: CreatePrivilege['group']; title: string }[] = [
  { group: 'data', title: 'Data' },
  { group: 'structure', title: 'Structure' },
  { group: 'administration', title: 'Administration' },
]

/**
 * A new login: its name, where it signs in from, its password (made here, or typed), and what it
 * may do in databases. What the tool's own login can't pass on is greyed: the server would refuse
 * to grant it. What each field warns of, or holds the Review back for, is its description, so a
 * screen reader says it with the field.
 */
export function UserForm({
  lists,
  fields,
  onChange,
  disabled,
  mayCreateDatabase,
  autoFocus,
}: Props) {
  const id = useId()
  const set = (more: Partial<UserFields>) => onChange({ ...fields, ...more })
  // Said once something is typed: an empty password is only not ready yet.
  const typedProblem =
    fields.password === 'typed' && fields.typed ? passwordProblem(fields.typed) : null
  const newRefused = newDatabaseRefused(lists, mayCreateDatabase)
  // Where the login may create databases of some names alone, the user's name is to be one.
  const newNote = newRefused ?? creatableNote(lists)
  return (
    <div className="create-form">
      <label htmlFor={`${id}-name`}>Name</label>
      <div className="create-field">
        <input
          id={`${id}-name`}
          className="input"
          value={fields.name}
          disabled={disabled}
          maxLength={lists.most.user}
          spellCheck={false}
          autoComplete="off"
          autoFocus={autoFocus}
          aria-describedby={`${id}-name-note`}
          onChange={(e) => set({ name: e.target.value })}
        />
        <p id={`${id}-name-note`} className="create-hint">
          Another app’s login of this name, at a wider host such as %, loses its connections from
          this login’s host to this one.
        </p>
      </div>

      <span className="create-label">Host</span>
      <fieldset className="create-choices" disabled={disabled} aria-label="Host">
        {hostChoices(lists).map(({ choice, label }) => (
          <label key={choice}>
            <input
              type="radio"
              name={`${id}-host`}
              checked={fields.host === choice}
              aria-describedby={
                choice === 'any' && fields.host === 'any' ? `${id}-any-note` : undefined
              }
              onChange={() => set({ host: choice })}
            />
            {label}
          </label>
        ))}
        {fields.host === 'other' && (
          <input
            className="input"
            aria-label="Other host"
            value={fields.otherHost}
            maxLength={lists.most.host}
            spellCheck={false}
            autoComplete="off"
            placeholder="db.example.com, 10.0.0.%"
            onChange={(e) => set({ otherHost: e.target.value })}
          />
        )}
        {fields.host === 'any' && (
          <p id={`${id}-any-note`} className="create-hint">
            Anyone who reaches the server may sign in as this login, with its password.
          </p>
        )}
      </fieldset>

      <span className="create-label">Password</span>
      <fieldset className="create-choices" disabled={disabled} aria-label="Password">
        <label>
          <input
            type="radio"
            name={`${id}-password`}
            checked={fields.password === 'generated'}
            onChange={() => set({ password: 'generated' })}
          />
          Generate one: 24 characters, shown once the login is made
        </label>
        <label>
          <input
            type="radio"
            name={`${id}-password`}
            checked={fields.password === 'typed'}
            onChange={() => set({ password: 'typed' })}
          />
          Type one
        </label>
        {fields.password === 'typed' && (
          <input
            className="input"
            type="password"
            aria-label="New password"
            value={fields.typed}
            maxLength={128}
            autoComplete="new-password"
            aria-invalid={typedProblem !== null}
            aria-describedby={typedProblem === null ? undefined : `${id}-password-problem`}
            onChange={(e) => set({ typed: e.target.value })}
          />
        )}
        {typedProblem !== null && (
          <p id={`${id}-password-problem`} className="create-hint create-problem">
            {typedProblem}
          </p>
        )}
      </fieldset>

      <span className="create-label">Databases</span>
      <fieldset className="create-choices" disabled={disabled} aria-label="Databases">
        <label>
          <input
            type="radio"
            name={`${id}-databases`}
            checked={fields.databases === 'none'}
            onChange={() => set({ databases: 'none' })}
          />
          None
        </label>
        <label className={newRefused === null ? undefined : 'muted'}>
          <input
            type="radio"
            name={`${id}-databases`}
            checked={fields.databases === 'new'}
            disabled={newRefused !== null}
            aria-describedby={newNote === null ? undefined : `${id}-new-note`}
            onChange={() => set({ databases: 'new' })}
          />
          A new database of its name, with every privilege
        </label>
        {newNote !== null && (
          <p id={`${id}-new-note`} className="create-hint">
            {newNote}
          </p>
        )}
        <label>
          <input
            type="radio"
            name={`${id}-databases`}
            checked={fields.databases === 'existing'}
            disabled={!lists.databases.length}
            onChange={() =>
              set({
                databases: 'existing',
                rows: fields.rows.length ? fields.rows : [newRow(lists, [])],
              })
            }
          />
          Databases the server has
        </label>
        {fields.databases === 'existing' && (
          <Rows lists={lists} rows={fields.rows} onChange={(rows) => set({ rows })} />
        )}
      </fieldset>
    </div>
  )
}

/** The rows of databases and their privileges, with a row to add while there are databases left. */
function Rows({
  lists,
  rows,
  onChange,
}: {
  lists: CreateLists
  rows: GrantRow[]
  onChange(rows: GrantRow[]): void
}) {
  const left = lists.databases.filter((d) => !rows.some((row) => row.database === d.name))
  const change = (key: number, row: GrantRow) =>
    onChange(rows.map((each) => (each.key === key ? row : each)))
  return (
    <div className="create-rows">
      {rows.map((row, i) => (
        <Row
          key={row.key}
          number={i + 1}
          lists={lists}
          row={row}
          taken={rows.filter((each) => each.key !== row.key).map((each) => each.database)}
          onChange={(changed) => change(row.key, changed)}
          onRemove={rows.length > 1 ? () => onChange(rows.filter((r) => r.key !== row.key)) : null}
        />
      ))}
      {rows.length < MOST_ROWS && left.length > 0 && (
        <button
          type="button"
          className="button"
          onClick={() => onChange([...rows, newRow(lists, rows)])}
        >
          Add a database
        </button>
      )}
    </div>
  )
}

function Row({
  number,
  lists,
  row,
  taken,
  onChange,
  onRemove,
}: {
  number: number
  lists: CreateLists
  row: GrantRow
  taken: string[]
  onChange(row: GrantRow): void
  onRemove: (() => void) | null
}) {
  const id = useId()
  const names = useNames()
  const database = lists.databases.find((d) => d.name === row.database)
  const grantable = new Set(database?.grantable ?? [])
  const problem = rowProblem(row, lists)
  return (
    <div className="create-row" role="group" aria-label={`Grant ${number}`}>
      <select
        className="select"
        aria-label={`Database ${number}`}
        value={row.database}
        onChange={(e) => {
          const chosen = lists.databases.find((d) => d.name === e.target.value)!
          onChange(fitted({ ...row, database: chosen.name }, chosen, lists))
        }}
      >
        {lists.databases
          .filter((d) => d.name === row.database || !taken.includes(d.name))
          .map((d) => (
            <option key={d.name} value={d.name}>
              {names.name(d.name)}
            </option>
          ))}
      </select>
      <select
        className="select"
        aria-label={`Privileges on database ${number}`}
        aria-describedby={problem === null ? undefined : `${id}-problem`}
        value={row.preset}
        onChange={(e) => onChange({ ...row, preset: e.target.value as Preset, ticks: [] })}
      >
        {PRESETS.map(({ preset, label }) => (
          <option
            key={preset}
            value={preset}
            disabled={!database || !presetAllowed(preset, database, lists)}
          >
            {label}
          </option>
        ))}
        <option value="custom">Choose…</option>
      </select>
      {onRemove && (
        <button
          type="button"
          className="button"
          aria-label={`Remove database ${number}`}
          onClick={onRemove}
        >
          Remove
        </button>
      )}
      {problem !== null && (
        <p id={`${id}-problem`} className="create-hint create-problem">
          {problem}
        </p>
      )}
      {row.preset === 'custom' && (
        <div className="create-ticks">
          {GROUPS.map(({ group, title }) => (
            <fieldset key={group}>
              <legend>{title}</legend>
              {lists.privileges
                .filter((p) => p.group === group)
                .map(({ name }) => (
                  <label key={name} className={grantable.has(name) ? undefined : 'muted'}>
                    <input
                      type="checkbox"
                      checked={row.ticks.includes(name)}
                      disabled={!grantable.has(name)}
                      onChange={(e) =>
                        onChange({
                          ...row,
                          ticks: e.target.checked
                            ? [...row.ticks, name]
                            : row.ticks.filter((tick) => tick !== name),
                        })
                      }
                    />
                    {name}
                  </label>
                ))}
            </fieldset>
          ))}
        </div>
      )}
    </div>
  )
}
