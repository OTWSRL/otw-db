import { useSyncExternalStore } from 'react'
import type { TableSummary } from '../api.ts'
import { ConfirmDialog } from '../ui/Dialog.tsx'
import { BackupDialog } from './BackupDialog.tsx'
import { CreateOnDemand } from './CreateOnDemand.tsx'
import { DatabasePicker } from './DatabasePicker.tsx'
import type { DropTarget, Reread } from './DropDialog.tsx'
import { DropOnDemand } from './DropOnDemand.tsx'
import { ImportOnDemand } from './ImportOnDemand.tsx'
import type { Asking, WorkspaceModel } from './model.tsx'
import { QuickOpen } from './QuickOpen.tsx'
import { whatGoes, type WhatGoes, type Work } from './work.ts'

interface Props {
  model: WorkspaceModel
  /** Opens another database of the server (null: the connection's own) in the workspace's place. */
  onDatabase(database: string | null): void
  /** Opens a table New made, on its structure. */
  onTable(schema: string, table: string): void
  /** The tables couldn't be read again after the table New made: its Done says so. */
  tablesUnread?: boolean
  /** Opens a SQL editor with `sql`. */
  onEditor(sql: string): void
  /** Opens the table chosen in ⌘P. */
  onQuickOpen(table: TableSummary): void
  /** How many of the view's tabs show what `target` drops: they close once it has. */
  dropTabs(target: DropTarget): number
  /** The sidebar as read again after a drop, as the view words it. */
  reread?(reread: Reread | null): Reread | null
  /** The database Import SQL offers first, where the view shows another than the workspace's. */
  importInto?: string | null
}

/**
 * The dialogs over a workspace, whichever view shows it: the database picker, Back up and
 * restore, Import SQL, New, Drop and Empty, ⌘P, and the question before a step that loses work.
 */
export function WorkspaceDialogs({
  model,
  onDatabase,
  onTable,
  tablesUnread,
  onEditor,
  onQuickOpen,
  dropTabs,
  reread = (r) => r,
  importInto = model.shownDatabase,
}: Props) {
  const { api, connection, database, info, tables, dropping, creating, asking } = model
  return (
    <>
      {model.picking && (
        <DatabasePicker
          api={api}
          connection={connection.name}
          open={info?.database ?? database}
          onClose={() => model.setPicking(false)}
          onOpen={(name) => {
            model.setPicking(false)
            if (name !== database) onDatabase(name)
          }}
        />
      )}
      {model.backingUp && (
        <BackupDialog
          api={api}
          connection={connection}
          onClose={() => model.setBackingUp(false)}
          onRestored={model.refresh}
        />
      )}
      {model.importing && (
        <ImportOnDemand
          api={api}
          connection={connection}
          database={importInto}
          onClose={() => model.setImporting(false)}
          onImported={(imported) => {
            // Shown where the file went, as the server lists it once the tables are read again.
            model.pend(imported)
            model.refresh()
          }}
        />
      )}
      {creating && (
        <CreateOnDemand
          api={api}
          connection={connection}
          schema={creating.schema}
          {...(creating.start ? { start: creating.start } : {})}
          onClose={() => model.setCreating(null)}
          onCreated={(made) => {
            // Shown as the server lists it once the tables are read again: empty, but there.
            model.pend(made)
            model.refresh()
          }}
          onTable={onTable}
          {...(tablesUnread ? { tablesUnread } : {})}
          onEditor={onEditor}
        />
      )}
      {dropping && (
        <DropOnDemand
          api={api}
          connection={connection}
          target={dropping}
          tabs={dropTabs(dropping)}
          onDone={(gone) => model.dropped(dropping, gone)}
          reread={reread(model.dropReread)}
          onClose={() => model.setDropping(null)}
        />
      )}
      {model.quickOpen && tables && (
        <QuickOpen
          tables={tables}
          onClose={() => model.setQuickOpen(false)}
          onOpen={(t) => {
            model.setQuickOpen(false)
            onQuickOpen(t)
          }}
        />
      )}
      {asking && (
        <LeaveQuestion
          // Each question asked is a dialog of its own: it opens on Cancel, and is announced.
          key={asking.id}
          asking={asking}
          work={model.work}
          onCancel={() => model.answer(false)}
          onConfirm={() => model.answer(true)}
        />
      )}
    </>
  )
}

/** Before a step that loses work: what it loses, said once, and the step only when told. */
function LeaveQuestion({
  asking,
  work,
  onCancel,
  onConfirm,
}: {
  asking: Asking
  work: Work
  onCancel(): void
  onConfirm(): void
}) {
  const { step, words } = asking
  // Counted again while it asks: a cell being edited keeps its edit as the question takes the
  // focus, after it was asked, and the step would take that edit too. Where nothing is left to
  // lose (the run ended), it says what it asked about.
  const lost = useSyncExternalStore(work.subscribe, () =>
    lostBy(whatGoes(work, step) ?? asking.goes, words?.when),
  )
  return (
    <ConfirmDialog
      title={
        words?.title ??
        (step === 'switch'
          ? 'Switch the view?'
          : step === 'page'
            ? 'Leave this page?'
            : 'Leave this database?')
      }
      confirmLabel={words?.confirm ?? (step === 'switch' ? 'Switch' : 'Leave')}
      danger
      // Staying is the answer that loses nothing: it has the focus, and Tab stays on the question.
      focus="cancel"
      trapFocus
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <p>{lost}</p>
    </ConfirmDialog>
  )
}

/**
 * What a step loses, in a sentence; with `when`, the runs are the page's, and stop only then (as
 * "if the table is dropped").
 */
export function lostBy({ changes, tables, runs, statements }: WhatGoes, when?: string): string {
  const parts: string[] = []
  if (changes) {
    const where = tables === 1 ? 'one table' : `${tables} tables`
    parts.push(
      `${changes === 1 ? '1 staged change' : `${changes} staged changes`} in ${where} ${changes === 1 ? 'is' : 'are'} not committed, and ${changes === 1 ? 'goes' : 'go'}`,
    )
  }
  if (runs) parts.push(stopping(runs, 'a Go runs', `${runs} Go runs run`, when))
  if (statements) {
    parts.push(stopping(statements, 'a statement runs', `${statements} statements run`, when))
  }
  return `${parts.join('; ')}.`.replace(/^./, (c) => c.toUpperCase())
}

/** What leaving does to `count` runs, said as `one` or as `many`; with `when`, the page's. */
function stopping(count: number, one: string, many: string, when?: string): string {
  const it = count === 1 ? 'it' : 'they'
  const stops = count === 1 ? 'stops' : 'stop'
  return when
    ? `${count === 1 ? one : many} on this page: ${it} ${stops} ${when}, and what ${it} left open is rolled back`
    : `${count === 1 ? one : many}: ${it} ${stops}, and what ${it} left open is rolled back`
}
