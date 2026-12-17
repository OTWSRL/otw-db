import type { CreatePlan } from '@otwdesign/db-core'
import type { Connection } from '../api.ts'
import { useNames } from '../workspace/context.ts'

/**
 * The statements as the server wrote them, and what it is likely to make of them. On production
 * it asks, in red, as the grid's commit does; no name is typed, as making destroys nothing. A
 * user's password shows as `<password>`: it goes with the run alone.
 */
export function Review({
  plan,
  production,
  connection,
}: {
  plan: CreatePlan
  production: boolean
  connection: Connection
}) {
  const names = useNames()
  const one = plan.statements.length === 1
  return (
    <>
      <h2 className={production ? 'danger-title' : undefined}>
        {production ? 'Create on production?' : 'Review'}
      </h2>
      <p>
        {production && (
          <>
            <strong>{connection.label}</strong> is tagged production.{' '}
          </>
        )}
        {one ? 'This statement runs' : `These ${plan.statements.length} statements run, in order`}
        {production ? '' : ` on ${connection.label}`}. MySQL can’t undo what runs.
      </p>
      <section aria-label="Statements">
        <pre>{names.lines(plan.statements.map((s) => `${s};`).join('\n'))}</pre>
      </section>
      {plan.notes.map((note) => (
        <div key={note.message} className="notice warning" role={note.refusal ? 'alert' : 'status'}>
          {names.lines(note.message)}
          {note.refusal && ' The server is likely to refuse it; it decides.'}
        </div>
      ))}
    </>
  )
}
