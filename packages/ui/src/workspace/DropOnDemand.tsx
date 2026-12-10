import { onDemand } from '../on-demand.ts'
import type { DropDialogProps } from './DropDialog.tsx'
import { DialogOnDemand } from './DialogOnDemand.tsx'

/**
 * The Drop and Empty dialog is a file of its own, fetched when one of the sidebar's menus first
 * asks for it: most visits drop nothing, and PostgreSQL and SQLite never do.
 */
const dialog = onDemand(() => import('./DropDialog.tsx').then((module) => module.DropDialog))

const TITLES = {
  table: 'Drop table',
  view: 'Drop view',
  database: 'Drop database',
  empty: 'Empty table',
} as const

/** The Drop and Empty dialog, its code fetched on first use. */
export function DropOnDemand(props: DropDialogProps) {
  return (
    <DialogOnDemand
      dialog={dialog}
      title={TITLES[props.target.kind]}
      kind="create drop"
      failed="The Drop dialog didn’t load."
      props={props}
    />
  )
}
