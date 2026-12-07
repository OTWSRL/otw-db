import { onDemand } from '../on-demand.ts'
import { DialogOnDemand } from './DialogOnDemand.tsx'
import type { ImportDialogProps } from './ImportDialog.tsx'

/**
 * The dialog and everything that reads and splits a file are a file of their own, fetched when
 * Import SQL is first opened: most visits import nothing, and PostgreSQL and SQLite never do.
 */
const dialog = onDemand(() => import('./ImportDialog.tsx').then((module) => module.ImportDialog))

/** The Import SQL dialog, its code fetched on first use. */
export function ImportOnDemand(props: ImportDialogProps) {
  return (
    <DialogOnDemand
      dialog={dialog}
      title="Import SQL"
      kind="import"
      failed="The import dialog didn’t load."
      props={props}
    />
  )
}
