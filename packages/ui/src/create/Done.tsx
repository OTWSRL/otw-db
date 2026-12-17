import { useState } from 'react'
import type { CreateDone, CreateOutcome } from '@otwdesign/db-core'
import { useNames } from '../workspace/context.ts'

const STATES: ReadonlyMap<CreateOutcome['state'], string> = new Map([
  ['ran', 'Ran'],
  ['refused', 'Refused'],
  ['not-run', 'Not run'],
  ['in-doubt', 'In doubt: whether it ran isn’t known, and MySQL can’t undo it'],
])

/** Whether a statement ran, or may have. */
export const mayHaveRun = ({ state }: CreateOutcome) => state === 'ran' || state === 'in-doubt'

/**
 * Each statement with what the server answered for it. `lost`: no answer came, so each is in
 * doubt. Under it, what the caller adds: what the sidebar shows, a user's password.
 */
export function Outcomes({ done }: { done: CreateDone }) {
  const names = useNames()
  return (
    <>
      <h2>Done</h2>
      <ol className="create-outcomes" aria-label="Statements run">
        {done.outcomes.map(({ statement, state, error }) => (
          <li key={statement} className={`outcome-${state}`}>
            <code>{names.lines(statement)};</code>
            <div>
              {STATES.get(state)}
              {error && `: ERROR ${error.errno} (${error.code}): ${names.lines(error.message)}`}
            </div>
          </li>
        ))}
      </ol>
      {done.notes?.map((note) => (
        <div key={note.message} className="notice warning">
          {names.lines(note.message)}
        </div>
      ))}
    </>
  )
}

/**
 * A new login's password, shown this once: nothing keeps it, in the browser or on the server.
 * `sure`: the login was made; else it may have been.
 */
export function Password({
  account,
  password,
  sure,
}: {
  account: string
  password: string
  sure: boolean
}) {
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null)
  const copy = () => {
    // Only a secure context has a clipboard: a page served over http at a LAN address has none.
    const clipboard = navigator.clipboard as Clipboard | undefined
    if (!clipboard) return setCopied('no')
    clipboard.writeText(password).then(
      () => setCopied('yes'),
      () => setCopied('no'),
    )
  }
  return (
    <section className="create-password" aria-label="Password">
      <p>
        {sure ? 'The password of ' : 'If it was made, the password of '}
        <strong>{account}</strong>, shown this once and kept nowhere:
      </p>
      <div className="create-secret">
        <code>{password}</code>
        <button type="button" className="button" onClick={copy}>
          Copy
        </button>
      </div>
      {copied && (
        <p role="status">
          {copied === 'yes' ? 'Copied.' : 'The browser wouldn’t copy it: select it and copy it.'}
        </p>
      )}
    </section>
  )
}
