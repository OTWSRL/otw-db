import { useEffect, useRef, useState } from 'react'
import { onDemand } from '../on-demand.ts'
import type { ImportDialogProps } from './ImportDialog.tsx'

/**
 * The dialog and everything that reads and splits a file are a file of their own, fetched when
 * Import SQL is first opened: most visits import nothing, and PostgreSQL and SQLite never do.
 */
const dialog = onDemand(() => import('./ImportDialog.tsx').then((module) => module.ImportDialog))

/** The Import SQL dialog, its code fetched on first use. */
export function ImportOnDemand(props: ImportDialogProps) {
  const [Dialog, setDialog] = useState(() => dialog.loaded)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (Dialog || failed) return
    let current = true
    dialog.load().then(
      (loaded) => current && setDialog(() => loaded),
      () => current && setFailed(true),
    )
    return () => {
      current = false
    }
  }, [Dialog, failed])

  if (Dialog) return <Dialog {...props} />
  return <Waiting failed={failed} onAgain={() => setFailed(false)} onClose={props.onClose} />
}

/**
 * What stands where the dialog will, until its code is here. It closes as the dialog does: a
 * fetch that stalls behind a slow proxy must not hold the workspace under something nobody can
 * put away.
 */
function Waiting({
  failed,
  onAgain,
  onClose,
}: {
  failed: boolean
  onAgain(): void
  onClose(): void
}) {
  const shown = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Escape is heard where the focus is; and it goes back where it was, from where the dialog
    // takes it in its turn. In a shadow root the document's active element is the host.
    const scope = (shown.current?.getRootNode() ?? document) as Document | ShadowRoot
    const before = scope.activeElement as HTMLElement | null
    shown.current?.focus()
    return () => before?.focus()
  }, [])
  useEffect(() => {
    // Try again goes with the notice it stood under, and had the focus.
    const scope = (shown.current?.getRootNode() ?? document) as Document | ShadowRoot
    if (!shown.current?.contains(scope.activeElement)) shown.current?.focus()
  }, [failed])
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={shown}
        className="dialog import"
        role={failed ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-label="Import SQL"
        aria-busy={!failed}
        tabIndex={-1}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <div className="dialog-body">
          <h2>Import SQL</h2>
          {failed ? (
            <div className="notice" role="alert">
              The import dialog didn’t load.
            </div>
          ) : (
            <p className="muted">Loading…</p>
          )}
        </div>
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
          {failed && (
            <button type="button" className="button primary" onClick={onAgain}>
              Try again
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
