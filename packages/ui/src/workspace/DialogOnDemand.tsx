import { useEffect, useEffectEvent, useRef, useState, type ComponentType } from 'react'
import type { OnDemand } from '../on-demand.ts'

interface Props<P extends { onClose(): void }> {
  /** The dialog's code, fetched the first time it is opened. */
  dialog: OnDemand<ComponentType<P>>
  /** The dialog's name, which what stands in its place has too. */
  title: string
  /** Its class beside `dialog`, so that what stands in its place has its size. */
  kind: string
  /** What is said when its code couldn't be fetched. */
  failed: string
  props: P
}

/** A dialog whose code is a file of its own, fetched on first use; until then, what stands in its place. */
export function DialogOnDemand<P extends { onClose(): void }>({
  dialog,
  title,
  kind,
  failed: failedText,
  props,
}: Props<P>) {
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
  }, [dialog, Dialog, failed])

  if (Dialog) return <Dialog {...props} />
  return (
    <Waiting
      title={title}
      kind={kind}
      failedText={failedText}
      failed={failed}
      onAgain={() => setFailed(false)}
      onClose={props.onClose}
    />
  )
}

/*
 * What a dialog fetched on demand holds the page with, while it shows what leaving would lose.
 * Here, in the first script, so that two such dialogs share it with no file of its own between
 * them, which would be one more fetched with each.
 */

/** While `active`, leaving the page (a reload, a tab closed, another address) asks first. */
export function useLeavingWarning(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      // What browsers showed before they asked in their own words; some still need it set.
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [active])
}

/**
 * While `active`, a step back or forward in the browser's history is held, and `onHeld` is told.
 * The workspace is at the address's `#connection`: such a step takes it away, dialog and all.
 * Only where the browser lets a page hold one, with the Navigation API and for a step within the
 * page; elsewhere the step goes as it would, and the dialog with the workspace. A step within
 * the page never asks `beforeunload`.
 */
export function useHistoryHeld(active: boolean, onHeld: () => void): void {
  const held = useEffectEvent(onHeld)
  useEffect(() => {
    const navigation = (window as { navigation?: Navigation }).navigation
    if (!active || !navigation) return
    const hold = (event: NavigateEvent) => {
      if (event.navigationType !== 'traverse' || !event.cancelable) return
      event.preventDefault()
      held()
    }
    navigation.addEventListener('navigate', hold)
    return () => navigation.removeEventListener('navigate', hold)
  }, [active])
}

/**
 * What stands where the dialog will, until its code is here. It closes as the dialog does: a
 * fetch that stalls behind a slow proxy must not hold the workspace under something nobody can
 * put away.
 */
function Waiting({
  title,
  kind,
  failedText,
  failed,
  onAgain,
  onClose,
}: {
  title: string
  kind: string
  failedText: string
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
        className={`dialog ${kind}`}
        role={failed ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-label={title}
        aria-busy={!failed}
        tabIndex={-1}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <div className="dialog-body">
          <h2>{title}</h2>
          {failed ? (
            <div className="notice" role="alert">
              {failedText}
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
