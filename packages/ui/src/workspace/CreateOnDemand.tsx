import { onDemand } from '../on-demand.ts'
import type { CreateDialogProps } from './CreateDialog.tsx'
import { DialogOnDemand } from './DialogOnDemand.tsx'

/**
 * The New dialog and its forms are a file of their own, fetched when New is first opened: most
 * visits make nothing, and PostgreSQL and SQLite never do.
 */
const dialog = onDemand(() => import('./CreateDialog.tsx').then((module) => module.CreateDialog))

/** The New dialog, its code fetched on first use. */
export function CreateOnDemand(props: CreateDialogProps) {
  return (
    <DialogOnDemand
      dialog={dialog}
      title="New"
      kind="create"
      failed="The New dialog didn’t load."
      props={props}
    />
  )
}
