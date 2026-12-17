import type { Place } from '../address.ts'
import type { Connection } from '../api.ts'
import { shown } from '../clean.ts'
import { tabsReducer, safeStorage, type Tab } from '../tabs.ts'
import type { DropTarget } from '../workspace/DropDialog.tsx'
import type { Closed } from '../workspace/work.ts'

/** The three levels of Classic view: the server's page, a database's (or schema's), a table's. */
type Level = 'server' | 'schema' | 'table'

export const levelOf = (place: Place | null): Level =>
  !place?.schema ? 'server' : place.table ? 'table' : 'schema'

/**
 * A tab of a level: a page, which the address names, or a dialog that opens over the page.
 * `id` is what the address holds for a page.
 */
export interface LevelTab {
  id: string
  label: string
  /** Opens a dialog instead of showing a page. */
  dialog?: 'import' | 'new' | 'backup'
}

/** What the connection and its viewer have, which decides the tabs a level offers. */
export interface Offers {
  /** Import SQL (MySQL and MariaDB). */
  imports: boolean
  /** New, where the login may make something (MySQL and MariaDB, a write viewer). */
  creates: boolean
  /** Back up and restore (PostgreSQL). */
  backups: boolean
  /** Drop and Empty (MySQL and MariaDB, a write viewer). */
  drops: boolean
  /** Whether the table shown is a view: Empty is a table's. */
  view?: boolean
}

/**
 * The tabs a level offers, the first being what it shows when the address names none. Only what
 * the connection and its viewer can do: no tab stands greyed for a feature that isn't there.
 */
export function tabsOf(level: Level, offers: Offers): LevelTab[] {
  const tabs: (LevelTab | false)[] =
    level === 'server'
      ? [
          { id: 'databases', label: 'Databases' },
          { id: 'sql', label: 'SQL' },
          offers.imports && { id: 'import', label: 'Import', dialog: 'import' },
          offers.creates && { id: 'new', label: 'New', dialog: 'new' },
        ]
      : level === 'schema'
        ? [
            { id: 'structure', label: 'Structure' },
            { id: 'sql', label: 'SQL' },
            offers.imports && { id: 'import', label: 'Import', dialog: 'import' },
            offers.backups && { id: 'backup', label: 'Back up and restore', dialog: 'backup' },
            (offers.creates || offers.drops) && { id: 'operations', label: 'Operations' },
          ]
        : [
            { id: 'browse', label: 'Browse' },
            { id: 'structure', label: 'Structure' },
            { id: 'sql', label: 'SQL' },
            { id: 'export', label: 'Export' },
            offers.drops && { id: 'operations', label: 'Operations' },
          ]
  return tabs.filter((tab): tab is LevelTab => tab !== false)
}

/** The page a place shows: the tab it names where the level has that page, else its first. */
export function pageOf(place: Place | null, offers: Offers): string {
  const pages = tabsOf(levelOf(place), offers).filter((tab) => !tab.dialog)
  return pages.find((tab) => tab.id === place?.tab)?.id ?? pages[0]!.id
}

/** The place of a level's page: null for the server's on its first tab. */
export function placeAt(schema: string | null, table: string | null, tab: string | null): Place {
  return { schema, table: schema === null ? null : table, tab }
}

/**
 * Where the place moves once a drop took what it shows: from a table that's gone up to its
 * database's Structure. Decided as Tabbed view closes its tabs, the place standing for a tab.
 */
export function placeAfterClose(place: Place | null, closed: Closed): Place | null {
  if (!place?.schema || !place.table) return place
  const here: Tab = { id: 'here', kind: 'table', schema: place.schema, table: place.table }
  const after = tabsReducer(
    { tabs: [here], active: here.id, queries: 0 },
    {
      type: 'close-tables',
      ...closed,
    },
  )
  return after.tabs.length ? place : placeAt(place.schema, null, null)
}

/** Where the place moves once a database is gone: from anywhere in it to the server's page. */
export function placeAfterDatabaseGone(place: Place | null, database: string): Place | null {
  return place?.schema === database ? null : place
}

/**
 * Whether a drop of `target` would take the page shown, which then moves up as above: its table
 * or view, or its database whole. A Go its SQL tab runs stops with it.
 */
export function dropTakesPage(place: Place | null, target: DropTarget): boolean {
  if (target.kind === 'empty') return false
  if (target.kind === 'database') return placeAfterDatabaseGone(place, target.database) !== place
  return placeAfterClose(place, { schema: target.database, tables: [target.name!] }) !== place
}

/** The table the place shows, as a tab: what a drop's aftermath counts as open in Classic. */
export function placeTabs(place: Place | null): Tab[] {
  if (!place?.schema || !place.table) return []
  return [{ id: 'here', kind: 'table', schema: place.schema, table: place.table }]
}

/** A name quoted for the driver: backticks on MySQL, double quotes elsewhere, doubled inside. */
export function quoted(kind: Connection['kind'], name: string): string {
  const mark = kind === 'mysql' ? '`' : '"'
  return `${mark}${name.replaceAll(mark, mark + mark)}${mark}`
}

/** What a table's SQL tab starts with: a select of its rows, its names quoted for the driver. */
export function selectOf(kind: Connection['kind'], schema: string, table: string): string {
  return `SELECT * FROM ${quoted(kind, schema)}.${quoted(kind, table)} LIMIT 100;`
}

/** Whether a name shows as it is: nothing in it that the cleaning would hide or replace. */
export const showsAsIs = (name: string): boolean => shown(name, name.length) === name

/**
 * What a page's SQL tab holds before anything is written there: on a table's, a select of it,
 * its names in full, so that it reads the table shown whatever database the session is in. None
 * for a name that wouldn't show as it is: the editor shows text as it is, and a select whose name
 * turns the line around or hides part of it would read as something it isn't.
 */
export function initialSql(kind: Connection['kind'], place: Place | null): string {
  if (!place?.schema || !place.table) return ''
  if (!showsAsIs(place.schema) || !showsAsIs(place.table)) return ''
  return selectOf(kind, place.schema, place.table)
}

/** The rows a page Browse offers. */
export const PAGE_SIZES = [25, 50, 100, 250, 500] as const
const PAGE_SIZE = 25
const PAGE_SIZE_KEY = 'otw-db:classic:rows'

/** The rows per page the person chose last; 25 where nothing (valid) is kept. */
export function readPageSize(storage = safeStorage()): number {
  try {
    const kept = Number(storage?.getItem(PAGE_SIZE_KEY))
    return (PAGE_SIZES as readonly number[]).includes(kept) ? kept : PAGE_SIZE
  } catch {
    // Blocked storage: the default.
    return PAGE_SIZE
  }
}

export function keepPageSize(size: number, storage = safeStorage()): void {
  if (!(PAGE_SIZES as readonly number[]).includes(size)) return
  try {
    storage?.setItem(PAGE_SIZE_KEY, String(size))
  } catch {
    // Full or blocked: the choice lasts as long as the page.
  }
}

/** What a schema is called on this driver: a MySQL database, a PostgreSQL schema. */
export const schemaWord = (kind: Connection['kind']): string =>
  kind === 'postgres' ? 'Schema' : 'Database'
