import { useId, useState } from 'react'
import type { CreateLists } from '@otwdesign/db-core'
import { collationChoices } from './collations.ts'
import { creatableNote } from './user.ts'

/** The Database form's fields, as the server takes them. */
export interface DatabaseFields {
  name: string
  collation: string
}

interface Props {
  lists: CreateLists
  fields: DatabaseFields
  onChange(fields: DatabaseFields): void
  disabled: boolean
  /** The Name field takes the focus as the form opens: not where it opens for a choice of kind. */
  autoFocus: boolean
}

/**
 * A new database: its name, and its collation, the server's own chosen. The other collations of
 * the server's character set are a choice away in the list; those of every other set behind a
 * tick, as few need them. Where the login may create databases of some names alone, the name
 * says which, and offers them.
 */
export function DatabaseForm({ lists, fields, onChange, disabled, autoFocus }: Props) {
  const [every, setEvery] = useState(false)
  const id = useId()
  const groups = collationChoices(lists, every, fields.collation)
  const only = creatableNote(lists)
  return (
    <div className="create-form">
      <label htmlFor={`${id}-name`}>Name</label>
      <div className="create-field">
        <input
          id={`${id}-name`}
          className="input"
          value={fields.name}
          disabled={disabled}
          maxLength={64}
          spellCheck={false}
          autoComplete="off"
          autoFocus={autoFocus}
          list={only === null ? undefined : `${id}-names`}
          aria-describedby={only === null ? undefined : `${id}-only`}
          onChange={(e) => onChange({ ...fields, name: e.target.value })}
        />
        {only !== null && (
          <>
            <datalist id={`${id}-names`}>
              {lists.creatable!.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <p id={`${id}-only`} className="create-hint">
              {only}
            </p>
          </>
        )}
      </div>
      <label htmlFor={`${id}-collation`}>Collation</label>
      <select
        id={`${id}-collation`}
        className="select"
        value={fields.collation}
        disabled={disabled}
        onChange={(e) => onChange({ ...fields, collation: e.target.value })}
      >
        {groups.map(({ characterSet, names }) => (
          <optgroup key={characterSet} label={characterSet}>
            {names.map((name, i) => (
              <option key={name} value={name}>
                {characterSet === lists.characterSet && i === 0 ? `${name} (the server’s)` : name}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <label className="create-every">
        <input
          type="checkbox"
          checked={every}
          disabled={disabled}
          onChange={(e) => setEvery(e.target.checked)}
        />
        Show every character set’s collations
      </label>
    </div>
  )
}
