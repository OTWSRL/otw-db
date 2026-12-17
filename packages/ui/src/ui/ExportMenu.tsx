import { useEffect, useRef, useState } from 'react'
import type { ExportFormat } from '../api.ts'

/** Each format's name, as the menu lists it. */
export const EXPORT_LABELS: Readonly<Record<ExportFormat, string>> = {
  csv: 'CSV',
  json: 'JSON',
  sql: 'SQL INSERTs',
}

/**
 * An "Export" button with a menu of formats; Escape or a click elsewhere closes it. Escape closes
 * the menu alone, not a dialog it stands in, and hands the focus back to the button.
 */
export function ExportMenu({
  formats,
  onExport,
}: {
  formats: readonly ExportFormat[]
  onExport(format: ExportFormat): void
}) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    // The event's path, not its target: from inside a shadow root, a listener on the window gets
    // the host as the target of every click, the menu's own included.
    const close = (event: MouseEvent) => {
      if (box.current && !event.composedPath().includes(box.current)) setOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])

  return (
    <div
      style={{ position: 'relative' }}
      ref={box}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return
        e.stopPropagation()
        setOpen(false)
        button.current?.focus()
      }}
    >
      <button
        ref={button}
        type="button"
        className="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        Export
      </button>
      {open && (
        <div className="menu" role="menu" aria-label="Export as">
          {formats.map((format) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onExport(format)
              }}
            >
              {EXPORT_LABELS[format]}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Saves a file the way a download link does. */
export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  // After the click has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}
