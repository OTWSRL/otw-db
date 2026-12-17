import { useId, useLayoutEffect, useRef } from 'react'
import type { CreateColumnType, CreateLists } from '@otwdesign/db-core'
import { useNames } from '../workspace/context.ts'
import {
  characterSetOf,
  columnChanged,
  indexProblem,
  lengthProblem,
  moveColumn,
  newColumn,
  nullProblem,
  retyped,
  typeOf,
  type CharacterSet,
  type ColumnFields,
  type TableFields,
} from './table.ts'

interface Props {
  lists: CreateLists
  fields: TableFields
  onChange(fields: TableFields): void
  disabled: boolean
  /** The Name field takes the focus as the form opens: not where it opens for a choice of kind. */
  autoFocus: boolean
}

/** Where the focus goes once the rows have changed: a row's field or button, or Add a column. */
type Focus = { key: number; at: 'name' | 'up' | 'down' } | 'add'

/** The most columns a table made here has, as the server takes them. */
const MOST_COLUMNS = 100
const GROUPS: readonly { group: CreateColumnType['group']; title: string }[] = [
  { group: 'number', title: 'Numbers' },
  { group: 'time', title: 'Dates and times' },
  { group: 'text', title: 'Text' },
  { group: 'binary', title: 'Bytes' },
  { group: 'other', title: 'Other' },
]

/**
 * A new table: its database (the login may create one in those not greyed), its name, and its
 * columns, each with its type and what that type takes. Only what each type takes is shown: a
 * length, values, a sign, AUTO_INCREMENT, now. The rows move up and down: the primary key is in
 * their order. What the server refuses beyond that, the Review says before anything is sent.
 */
export function TableForm({ lists, fields, onChange, disabled, autoFocus }: Props) {
  const id = useId()
  const names = useNames()
  const form = useRef<HTMLDivElement>(null)
  // Where the focus goes once a row is taken away or moved: the button that had it went with
  // its row, and the browser hands the focus to nothing, where Escape isn't heard.
  const focusNext = useRef<Focus | null>(null)
  const set = (more: Partial<TableFields>) => onChange({ ...fields, ...more })
  const change = (key: number, column: ColumnFields) =>
    set({ columns: fields.columns.map((each) => (each.key === key ? column : each)) })
  const characterSet = characterSetOf(lists, fields.database)
  /** Takes a row away: the focus goes to the row in its place, else the one before it. */
  const remove = (key: number) => {
    const at = fields.columns.findIndex((column) => column.key === key)
    const left = fields.columns.filter((column) => column.key !== key)
    const next = left[at] ?? left[at - 1]
    focusNext.current = next ? { key: next.key, at: 'name' } : 'add'
    set({ columns: left })
  }
  /** Moves a row a place up or down: the focus stays on the button it was moved with. */
  const move = (key: number, by: -1 | 1) => {
    focusNext.current = { key, at: by === -1 ? 'up' : 'down' }
    set({ columns: moveColumn(fields.columns, key, by) })
  }

  useLayoutEffect(() => {
    const next = focusNext.current
    if (next === null) return
    focusNext.current = null
    const selector =
      next === 'add'
        ? '[data-focus="add"]'
        : `[data-column="${next.key}"] [data-focus="${next.at}"]`
    form.current?.querySelector<HTMLElement>(selector)?.focus()
  })

  return (
    <div className="create-form" ref={form}>
      <label htmlFor={`${id}-database`}>Database</label>
      <select
        id={`${id}-database`}
        className="select"
        value={fields.database}
        disabled={disabled}
        onChange={(e) => set({ database: e.target.value })}
      >
        <option value="" disabled>
          Choose one
        </option>
        {lists.databases.map(({ name, privileges }) => (
          <option key={name} value={name} disabled={!privileges.includes('CREATE')}>
            {names.name(name)}
          </option>
        ))}
      </select>
      <label htmlFor={`${id}-name`}>Name</label>
      <input
        id={`${id}-name`}
        className="input"
        value={fields.name}
        disabled={disabled}
        maxLength={64}
        spellCheck={false}
        autoComplete="off"
        autoFocus={autoFocus}
        onChange={(e) => set({ name: e.target.value })}
      />
      <span className="create-label">Columns</span>
      <div className="create-columns">
        {fields.columns.map((column, i) => (
          <Column
            key={column.key}
            number={i + 1}
            last={i === fields.columns.length - 1}
            lists={lists}
            characterSet={characterSet}
            column={column}
            disabled={disabled}
            onChange={(changed) => change(column.key, changed)}
            onMove={(by) => move(column.key, by)}
            onRemove={fields.columns.length > 1 ? () => remove(column.key) : null}
          />
        ))}
        {fields.columns.length < MOST_COLUMNS && (
          <button
            type="button"
            className="button"
            data-focus="add"
            disabled={disabled}
            onClick={() => set({ columns: [...fields.columns, newColumn(fields.columns)] })}
          >
            Add a column
          </button>
        )}
        <p className="create-hint">
          Foreign keys, indexes of several columns, checks, an engine, collations and comments
          aren’t in this form: the Review opens its statement in a SQL editor, to add them there.
        </p>
      </div>
    </div>
  )
}

/**
 * One column's row. What another of its choices rules out is greyed, and why is said beside it,
 * as its description: NULL with AUTO_INCREMENT, the primary key and an index where the type or
 * its length takes none.
 */
function Column({
  number,
  last,
  lists,
  characterSet,
  column,
  disabled,
  onChange,
  onMove,
  onRemove,
}: {
  number: number
  last: boolean
  lists: CreateLists
  /** The chosen database's, which a VARCHAR's length is held to. */
  characterSet: CharacterSet | undefined
  column: ColumnFields
  disabled: boolean
  onChange(column: ColumnFields): void
  onMove(by: -1 | 1): void
  onRemove: (() => void) | null
}) {
  const id = useId()
  const type = typeOf(lists, column.type)
  const set = (more: Partial<ColumnFields>) => onChange(columnChanged(column, more, type))
  const problem = type ? lengthProblem(column, type, characterSet) : null
  const unindexed = type ? indexProblem(column, type) : null
  const noNull = nullProblem(column)
  const whole = type?.value === 'whole'
  const named = `column ${number}${column.name ? ` (${column.name})` : ''}`
  return (
    <fieldset
      className="create-column"
      aria-label={`Column ${number}`}
      disabled={disabled}
      data-column={column.key}
    >
      <div className="create-column-line">
        <input
          className="input"
          aria-label="Column name"
          data-focus="name"
          value={column.name}
          maxLength={64}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => set({ name: e.target.value })}
        />
        <select
          className="select"
          aria-label="Type"
          value={column.type}
          onChange={(e) => onChange(retyped(column, typeOf(lists, e.target.value)!))}
        >
          {GROUPS.map(({ group, title }) => (
            <optgroup key={group} label={title}>
              {lists.types
                .filter((each) => each.group === group)
                .map(({ name }) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <Size column={column} type={type} problem={problem} id={id} onChange={set} />
        <label>
          <input
            type="checkbox"
            checked={column.nullable}
            disabled={noNull !== null}
            aria-describedby={noNull === null ? undefined : `${id}-null`}
            onChange={(e) => set({ nullable: e.target.checked })}
          />
          Null
        </label>
        <label>
          <input
            type="checkbox"
            checked={column.primary}
            disabled={unindexed !== null}
            aria-describedby={unindexed === null ? undefined : `${id}-unindexed`}
            onChange={(e) => set({ primary: e.target.checked })}
          />
          Primary key
        </label>
        <Move label={`Move ${named} up`} at="up" end={number === 1} onMove={() => onMove(-1)} />
        <Move label={`Move ${named} down`} at="down" end={last} onMove={() => onMove(1)} />
        {onRemove ? (
          <button
            type="button"
            className="button"
            aria-label={`Remove column ${number}`}
            onClick={onRemove}
          >
            Remove
          </button>
        ) : (
          <span />
        )}
      </div>
      <div className="create-column-line">
        <select
          className="select"
          aria-label="Default"
          value={column.default}
          onChange={(e) => set({ default: e.target.value as ColumnFields['default'] })}
        >
          <option value="none">No default</option>
          <option value="null" disabled={!column.nullable}>
            NULL
          </option>
          <option value="value" disabled={column.autoIncrement || type?.value === 'none'}>
            A value
          </option>
          <option value="now" disabled={!type?.now}>
            Now
          </option>
        </select>
        {column.default === 'value' && (
          <input
            className="input"
            aria-label="Default value"
            value={column.value}
            spellCheck={false}
            autoComplete="off"
            placeholder={type?.value === 'members' ? 'a,b' : undefined}
            onChange={(e) => set({ value: e.target.value })}
          />
        )}
        {whole && (
          <label>
            <input
              type="checkbox"
              checked={column.unsigned}
              onChange={(e) => set({ unsigned: e.target.checked })}
            />
            Unsigned
          </label>
        )}
        {whole && (
          <label>
            <input
              type="checkbox"
              checked={column.autoIncrement}
              onChange={(e) => set({ autoIncrement: e.target.checked })}
            />
            Auto-increment
          </label>
        )}
        {type?.now && (
          <label>
            <input
              type="checkbox"
              checked={column.onUpdateNow}
              onChange={(e) => set({ onUpdateNow: e.target.checked })}
            />
            On update now
          </label>
        )}
        <select
          className="select"
          aria-label="Index"
          value={column.index}
          disabled={unindexed !== null}
          aria-describedby={unindexed === null ? undefined : `${id}-unindexed`}
          onChange={(e) => set({ index: e.target.value as ColumnFields['index'] })}
        >
          <option value="none">No index</option>
          <option value="index">Index</option>
          <option value="unique">Unique</option>
        </select>
      </div>
      {problem !== null && (
        <p id={`${id}-problem`} className="create-hint create-problem">
          {problem}
        </p>
      )}
      {noNull !== null && (
        <p id={`${id}-null`} className="create-hint">
          {noNull}
        </p>
      )}
      {unindexed !== null && (
        <p id={`${id}-unindexed`} className="create-hint">
          {unindexed}
        </p>
      )}
    </fieldset>
  )
}

/**
 * Moves its row a place up or down. At an end it is greyed and does nothing, but keeps the focus
 * that moved it there: a disabled button would drop it.
 */
function Move({
  label,
  at,
  end,
  onMove,
}: {
  label: string
  at: 'up' | 'down'
  end: boolean
  onMove(): void
}) {
  return (
    <button
      type="button"
      className="button create-move"
      aria-label={label}
      aria-disabled={end}
      data-focus={at}
      onClick={() => {
        if (!end) onMove()
      }}
    >
      {at === 'up' ? '↑' : '↓'}
    </button>
  )
}

/** A column's size as its type takes it: a length, DECIMAL's digits, a second's, or values. */
function Size({
  column,
  type,
  problem,
  id,
  onChange,
}: {
  column: ColumnFields
  type: CreateColumnType | undefined
  problem: string | null
  id: string
  onChange(more: Partial<ColumnFields>): void
}) {
  const described = problem === null ? undefined : `${id}-problem`
  if (type?.size === 'values') {
    return (
      <textarea
        className="input create-values"
        aria-label="Values"
        aria-describedby={described}
        aria-invalid={problem !== null}
        rows={2}
        value={column.values}
        spellCheck={false}
        placeholder="One a line"
        onChange={(e) => onChange({ values: e.target.value })}
      />
    )
  }
  if (!type || type.size === 'none') return <span />
  return (
    <input
      className="input"
      aria-label="Length"
      aria-describedby={described}
      aria-invalid={problem !== null}
      value={column.length}
      spellCheck={false}
      autoComplete="off"
      inputMode={type.size === 'precision' ? 'text' : 'numeric'}
      placeholder={type.size === 'precision' ? '10,2' : type.size === 'fraction' ? '0 to 6' : ''}
      onChange={(e) => onChange({ length: e.target.value })}
    />
  )
}
