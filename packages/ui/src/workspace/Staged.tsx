import type { Connection } from '../api.ts'
import { ConfirmDialog } from '../ui/Dialog.tsx'
import { useNames } from './context.ts'
import type { TableModel } from './table-model.tsx'

/** "2 changes · Discard · Commit": a table's staged edits, while it has some. */
export function StagedBar({ model }: { model: TableModel }) {
  const { changes } = model
  if (!changes) return null
  return (
    <>
      <span className="changes" aria-live="polite">
        {changes === 1 ? '1 change' : `${changes} changes`}
      </span>
      <button type="button" className="button" onClick={model.discard}>
        Discard
      </button>
      <button type="button" className="button primary" onClick={() => void model.startReview()}>
        Commit
      </button>
    </>
  )
}

/** The staged edits' statements, run in one transaction once confirmed. */
export function ReviewDialog({ model, connection }: { model: TableModel; connection: Connection }) {
  const { review } = model
  const names = useNames()
  if (!review) return null
  return (
    <ConfirmDialog
      title={connection.tag === 'production' ? 'Commit to production?' : 'Commit changes?'}
      confirmLabel="Commit"
      danger={connection.tag === 'production'}
      busy={review.saving}
      onCancel={() => model.setReview(null)}
      onConfirm={() => void model.commit()}
    >
      <p>
        {review.statements.length === 1
          ? 'This statement runs'
          : `These ${review.statements.length} statements run`}{' '}
        in one transaction: all of them, or none.
      </p>
      <pre>{names.lines(review.statements.join(';\n') + ';')}</pre>
      {review.error && (
        <div className="notice" role="alert">
          {names.lines(review.error.message)}
        </div>
      )}
    </ConfirmDialog>
  )
}

/** Why a write viewer can't edit a table's rows: they're named by a primary key it lacks. */
export function NoKeyNote({ model, connection }: { model: TableModel; connection: Connection }) {
  if (connection.access !== 'write' || !model.detail || model.editable) return null
  return (
    <span title="Rows are named by their primary key to change them">
      Read-only: no primary key
    </span>
  )
}
