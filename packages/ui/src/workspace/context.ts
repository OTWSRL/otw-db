import { createContext, useContext } from 'react'
import type { Api, Connection } from '../api.ts'
import type { GridColumn } from './DataGrid.tsx'
import type { Work } from './work.ts'

/** A line of the console: every statement the workspace ran, as TablePlus logs them. */
export interface LogEntry {
  at: Date
  statement: string
  durationMs?: number
  error?: string
}

/** The row the right-hand panel shows, from whichever grid has the selection. */
export interface ShownRow {
  columns: readonly GridColumn[]
  values: readonly (string | null)[]
}

export interface Workspace {
  api: Api
  connection: Connection
  /** What tabs and history are kept under: the connection, and the database when not its own. */
  scope: string
  log(entry: Omit<LogEntry, 'at'>): void
  /** Shows the row a tab's grid has selected in the panel, until that tab closes. */
  showRow(tab: string, row: ShownRow | null): void
  /** Bumped by ⌘R: tabs reload what they show. */
  refreshKey: number
  /** Bumped by ⌘F: the active table tab opens its filter bar. */
  filterKey: number
  /** The staged edits and running Go runs, kept above the view: a switch of view finds them. */
  work: Work
  /**
   * Whether the view holds its keys now: while a question about a step that would lose work is
   * open, and in Classic view while any dialog is. A table's ⌘S and ⌘Z do nothing then.
   */
  held?(): boolean
}

export const WorkspaceContext = createContext<Workspace | null>(null)

/**
 * How what the database names (tables, columns, the statements and messages that quote them) is
 * shown by the parts both views share: as it is, as Tabbed view always has, or cleaned, as
 * Classic view shows every name, which gives `clean.ts` here. A name on one line; a statement
 * with its line breaks kept.
 */
export interface NamesShown {
  name(text: string): string
  lines(text: string): string
}

const AS_THEY_ARE: NamesShown = { name: (text) => text, lines: (text) => text }

export const NamesContext = createContext<NamesShown>(AS_THEY_ARE)

export const useNames = (): NamesShown => useContext(NamesContext)

export function useWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext)
  if (!workspace) throw new Error('useWorkspace() is for components inside a workspace.')
  return workspace
}
