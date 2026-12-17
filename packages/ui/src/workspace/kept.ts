import type { Place } from '../address.ts'
import {
  loadTabs,
  safeStorage,
  saveTabs,
  tabsReducer,
  type Tab,
  type TabsAction,
  type TabsState,
} from '../tabs.ts'
import { tableKey, type Closed, type Work } from './work.ts'

/*
 * What a workspace keeps above both views for as long as it is open, as `work` keeps staged
 * edits: Tabbed view's tabs, and the text of each of Classic view's SQL tabs. The browser's
 * storage is where they persist, as tabs always have; where it keeps nothing (blocked, or full),
 * they last as long as the page, whichever view shows them meanwhile.
 */

/** Told after each change; returns what stops it. */
type Subscribe = (listener: () => void) => () => void

function listeners(): { subscribe: Subscribe; told(): void } {
  const all = new Set<() => void>()
  return {
    subscribe(listener) {
      all.add(listener)
      return () => all.delete(listener)
    },
    told: () => all.forEach((listener) => listener()),
  }
}

/** Tabbed view's tabs: a drop's aftermath closes theirs, whichever view showed the drop. */
export interface KeptTabs {
  state(): TabsState
  dispatch(action: TabsAction): void
  /** In place of what they are: the tabs Tabbed view opens with after Classic. */
  set(next: TabsState): void
  subscribe: Subscribe
}

/**
 * The tabs of `scope`, as the browser saved them, saved again as they change. A table's tab that
 * closes takes its staged edits with it, as it always has.
 */
export function keepTabs(scope: string, work: Work, storage = safeStorage()): KeptTabs {
  let state = loadTabs(scope, storage)
  const { subscribe, told } = listeners()
  const set = (next: TabsState) => {
    if (next === state) return
    const open = new Set(next.tabs.map((tab) => tab.id))
    const closed = state.tabs.filter((tab) => !open.has(tab.id))
    state = next
    saveTabs(scope, state, storage)
    for (const tab of closed) forgetEdits(work, tab)
    told()
  }
  return {
    state: () => state,
    dispatch: (action) => set(tabsReducer(state, action)),
    set,
    subscribe,
  }
}

function forgetEdits(work: Work, tab: Tab): void {
  if (tab.kind === 'table') work.forget(tableKey(tab.schema, tab.table))
}

/** The text of Classic's SQL tab at each page: its own where the person wrote one. */
export interface SqlTexts {
  /** What the page's SQL tab holds: what was written there, else `initial`. */
  text(place: Place | null, initial: string): string
  /** Keeps what was written; once it is `initial` again, nothing is kept for the page. */
  set(place: Place | null, text: string, initial: string): void
  /**
   * Adds a statement after what was written there, a blank line between; in place of `initial`
   * or of nothing, which nobody wrote.
   */
  add(place: Place | null, sql: string, initial: string): void
  /** Forgets the texts of what a drop took: those tables', or, of a database gone, every page's. */
  forgetClosed(closed: Closed): void
  subscribe: Subscribe
}

const SQL_KEY = 'otw-db:classic-sql:'

/** Where a page's text is kept: per connection, database and page, as tabs are. */
const pageKey = (place: Place | null) =>
  JSON.stringify([place?.schema ?? null, place?.table ?? null])

export function keepSqlTexts(scope: string, storage = safeStorage()): SqlTexts {
  const prefix = `${SQL_KEY}${scope}:`
  /**
   * What was written, by page, null for nothing: a page's text is read from storage once, and
   * kept here, its having none too. The editor asks for it at every render.
   */
  const written = new Map<string, string | null>()
  const { subscribe, told } = listeners()
  const saved = (page: string): string | null => {
    try {
      return storage?.getItem(prefix + page) ?? null
    } catch {
      return null
    }
  }
  const save = (page: string, text: string | null) => {
    try {
      if (text === null) storage?.removeItem(prefix + page)
      else storage?.setItem(prefix + page, text)
    } catch {
      // Full or blocked: the text is kept here, as long as the page.
    }
  }
  const text = (place: Place | null, initial: string) => {
    const page = pageKey(place)
    if (!written.has(page)) written.set(page, saved(page))
    return written.get(page) ?? initial
  }
  const set = (place: Place | null, next: string, initial: string) => {
    const page = pageKey(place)
    if (next === text(place, initial)) return
    const kept = next === initial ? null : next
    written.set(page, kept)
    save(page, kept)
    told()
  }
  return {
    text,
    set,
    add(place, sql, initial) {
      const now = text(place, initial)
      const untouched = now === initial || !now.trim()
      set(place, untouched ? sql : `${now.trimEnd()}\n\n${sql}`, initial)
    },
    forgetClosed({ schema, tables, keep }) {
      // A table's text, or a database's every page's where it went whole.
      const gone = ([s, table]: [string | null, string | null]) =>
        s === schema &&
        (table === null
          ? !tables && !keep
          : tables
            ? tables.includes(table)
            : !keep?.includes(table))
      const kept = [...written].filter(([, text]) => text !== null).map(([page]) => page)
      const pages = new Set([...kept, ...savedPages(storage, prefix)])
      let changed = false
      for (const page of pages) {
        const named = pageOf(page)
        if (!named || !gone(named)) continue
        written.set(page, null)
        save(page, null)
        changed = true
      }
      if (changed) told()
    },
    subscribe,
  }
}

/** The pages whose texts are saved under `prefix`; none where storage can't be read. */
function savedPages(storage: Storage | undefined, prefix: string): string[] {
  try {
    const pages: string[] = []
    for (let i = 0; i < (storage?.length ?? 0); i++) {
      const key = storage!.key(i)
      if (key?.startsWith(prefix)) pages.push(key.slice(prefix.length))
    }
    return pages
  } catch {
    return []
  }
}

/** The schema and table a page's key names; null for a key that is no page's (another scope's). */
function pageOf(key: string): [string | null, string | null] | null {
  try {
    const named: unknown = JSON.parse(key)
    const name = (part: unknown) => part === null || typeof part === 'string'
    return Array.isArray(named) && named.length === 2 && named.every(name)
      ? (named as [string | null, string | null])
      : null
  } catch {
    return null
  }
}
