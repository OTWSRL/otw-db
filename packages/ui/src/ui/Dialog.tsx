import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'

interface Props {
  title: string
  children: ReactNode
  confirmLabel: string
  danger?: boolean
  /** While true, the confirm button waits (a request is on its way). */
  busy?: boolean
  /**
   * The button with the focus at first: the confirm button, as every question has it, or Cancel
   * where that is the safe answer (a step that would lose work, asked about before it's taken).
   */
  focus?: 'confirm' | 'cancel'
  /**
   * Tab and Shift+Tab go round the dialog's own controls, and never behind it; a click on its
   * text keeps the focus in it, so Escape and Tab are still heard; and a click beside it cancels
   * as Cancel does, the focus going where Cancel's goes, not to the page.
   */
  trapFocus?: boolean
  onConfirm(): void
  onCancel(): void
}

/**
 * A question to confirm or cancel; Escape cancels, the confirm button has the focus (or Cancel,
 * where it is asked to), and the focus goes back where it was afterwards.
 */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  danger,
  busy,
  focus = 'confirm',
  trapFocus,
  onConfirm,
  onCancel,
}: Props) {
  const confirm = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    // Back to what had the focus (the editor, say) when the dialog goes, as native dialogs do.
    // In a shadow root, the document's active element is the host: ask the root itself.
    const scope = (confirm.current?.getRootNode() ?? document) as Document | ShadowRoot
    const before = scope.activeElement as HTMLElement | null
    ;(focus === 'cancel' ? cancel : confirm).current?.focus()
    return () => before?.focus()
  }, [focus])
  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        // The browser would move the focus to what was clicked once the dialog has gone, after it
        // was put back: to nothing.
        if (trapFocus) e.preventDefault()
        onCancel()
      }}
    >
      <div
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        {...(trapFocus ? { tabIndex: -1 } : {})}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel()
          else if (trapFocus && e.key === 'Tab') keepInside(e)
        }}
      >
        <div className="dialog-body">
          <h2>{title}</h2>
          {children}
        </div>
        <div className="dialog-actions">
          <button ref={cancel} type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            ref={confirm}
            type="button"
            className={`button ${danger ? 'danger' : 'primary'}`}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/** What Tab reaches in a dialog, in order. */
const TABBABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Tab from the dialog's last control goes to its first, and Shift+Tab from its first to its last;
 * from the dialog itself (after a click on its text), to its first and its last.
 */
function keepInside(event: KeyboardEvent<HTMLElement>) {
  const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(TABBABLE)]
  const first = controls[0]
  const last = controls.at(-1)
  if (!first || !last) return
  const at = event.target as HTMLElement
  const itself = at === event.currentTarget
  const to = event.shiftKey
    ? at === first || itself
      ? last
      : null
    : at === last || itself
      ? first
      : null
  if (!to) return
  event.preventDefault()
  to.focus()
}
