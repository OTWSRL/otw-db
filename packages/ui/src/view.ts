import type { UiView as View } from '@otwdesign/db-core'
import type { Place } from './address.ts'
import { safeStorage, tabsReducer, type Tab, type TabsState } from './tabs.ts'

export type { View }

/** Where each person's own choice is kept: one for the app, whatever the connection. */
export const VIEW_KEY = 'otw-db:view'

const isView = (value: unknown): value is View => value === 'tabbed' || value === 'classic'

/**
 * The view to show: the person's own choice where they made one, else the host's default, else
 * Tabbed. A stored value that isn't a view, and storage that can't be read, count as no choice.
 */
export function chosenView(hostDefault: unknown, storage = safeStorage()): View {
  let stored: unknown = null
  try {
    stored = storage?.getItem(VIEW_KEY)
  } catch {
    // Blocked storage: no choice was kept.
  }
  if (isView(stored)) return stored
  return isView(hostDefault) ? hostDefault : 'tabbed'
}

/** Keeps the person's choice; where storage can't keep it, it holds until the page goes. */
export function chooseView(view: View, storage = safeStorage()): void {
  try {
    storage?.setItem(VIEW_KEY, view)
  } catch {
    // Full or blocked: the choice lasts as long as the page.
  }
}

/** Where Classic view opens from Tabbed's: the table in front, on what it shows; else the schema. */
export function placeOfTab(tab: Tab | null, schema: string | null): Place {
  if (tab?.kind === 'table') {
    return {
      schema: tab.schema,
      table: tab.table,
      tab: tab.view === 'structure' ? 'structure' : null,
    }
  }
  return { schema, table: null, tab: null }
}

/**
 * The tabs Tabbed view opens with after Classic: those it had, a tab for each table with edits
 * staged (which it finds again), and the place's table in front, on what Classic showed of it.
 */
export function tabsForSwitch(
  state: TabsState,
  place: Place | null,
  staged: readonly { schema: string; table: string }[],
): TabsState {
  let next = state
  for (const { schema, table } of staged) {
    next = tabsReducer(next, { type: 'open-table', schema, table })
  }
  next = { ...next, active: state.active ?? next.active }
  if (place?.schema && place.table) {
    const view = place.tab === 'structure' ? 'structure' : 'data'
    next = tabsReducer(next, { type: 'open-table', schema: place.schema, table: place.table, view })
  }
  return next
}
