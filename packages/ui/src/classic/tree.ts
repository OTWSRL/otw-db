import type { TableSummary } from '../api.ts'

/** The order items are listed in under their schema: tables, then views, then the rest. */
const KIND_ORDER: Readonly<Record<string, number>> = {
  table: 0,
  'partitioned-table': 0,
  view: 1,
  'materialized-view': 2,
  'foreign-table': 3,
}

/** One row of the navigation's tree: a schema, a table or view in one, or a New. */
export type TreeRow =
  | { kind: 'schema'; schema: string; expanded: boolean; level: 1; size: number; at: number }
  | { kind: 'item'; schema: string; table: TableSummary; level: 2; size: number; at: number }
  /** New: a database at the top (null), a table in a schema. */
  | { kind: 'new'; schema: string | null; level: 1 | 2; size: number; at: number }
  /** What an expanded schema with nothing in it says. */
  | { kind: 'empty'; schema: string; level: 2; size: number; at: number }

export interface TreeInput {
  tables: readonly TableSummary[]
  /** The schemas to list: the server's (MySQL's databases, empty ones too), else those of the tables. */
  schemas: readonly string[]
  /** The schema listed first: the connection's own database, as the sidebar shows first. */
  first: string | null
  /** The schemas open in the tree. */
  expanded: ReadonlySet<string>
  /** What the filter box holds: names that hold it, whatever their case. */
  filter: string
  /** Whether New is offered: a row at the top, which makes a database, a login or a table. */
  offersNew: boolean
  /** Where the login may make a table: each of them open has a New at the head of its items. */
  makesTablesIn: ReadonlySet<string>
}

/** The tables and views of each schema, in the order they're listed. */
export function itemsBySchema(tables: readonly TableSummary[]): Map<string, TableSummary[]> {
  const by = new Map<string, TableSummary[]>()
  for (const table of tables) {
    const list = by.get(table.schema)
    if (list) list.push(table)
    else by.set(table.schema, [table])
  }
  const rank = (t: TableSummary) =>
    Object.hasOwn(KIND_ORDER, t.kind) ? KIND_ORDER[t.kind]! : Number.MAX_SAFE_INTEGER
  // A stable sort: within a kind, the catalog's order, which is the server's by name.
  for (const list of by.values()) list.sort((a, b) => rank(a) - rank(b))
  return by
}

/**
 * The tree's rows, top to bottom, as a flat list a window of it is drawn from: each schema, the
 * first one first, then the others in their order; under each open one, a New where a table may
 * be made in it, then its tables and views. A filter shows the schemas whose name holds it, whole, and of the
 * others those with an item whose name holds it, open, with those items alone.
 */
export function treeRows(
  input: TreeInput,
  by: ReadonlyMap<string, readonly TableSummary[]> = itemsBySchema(input.tables),
): TreeRow[] {
  const needle = input.filter.trim().toLowerCase()
  const holds = (name: string) => name.toLowerCase().includes(needle)
  const ordered =
    input.first !== null && input.schemas.includes(input.first)
      ? [input.first, ...input.schemas.filter((s) => s !== input.first)]
      : [...input.schemas]
  const shown = ordered.flatMap((schema) => {
    const items = by.get(schema) ?? []
    if (!needle) return [{ schema, items, open: input.expanded.has(schema) }]
    if (holds(schema)) return [{ schema, items, open: input.expanded.has(schema) }]
    const matching = items.filter((t) => holds(t.name))
    return matching.length ? [{ schema, items: matching, open: true }] : []
  })
  const top = input.offersNew && !needle ? 1 : 0
  const size = shown.length + top
  const rows: TreeRow[] = []
  if (top) rows.push({ kind: 'new', schema: null, level: 1, size, at: 1 })
  shown.forEach(({ schema, items, open }, i) => {
    rows.push({ kind: 'schema', schema, expanded: open, level: 1, size, at: top + i + 1 })
    if (!open) return
    const lead = input.offersNew && input.makesTablesIn.has(schema) && !needle ? 1 : 0
    const children = items.length + lead || 1
    if (lead) rows.push({ kind: 'new', schema, level: 2, size: children, at: 1 })
    items.forEach((table, j) =>
      rows.push({ kind: 'item', schema, table, level: 2, size: children, at: lead + j + 1 }),
    )
    if (!items.length && !lead) rows.push({ kind: 'empty', schema, level: 2, size: 1, at: 1 })
  })
  return rows
}

/** The row's key: unique in the tree, whatever the names. */
export function rowKey(row: TreeRow): string {
  if (row.kind === 'item') return JSON.stringify(['item', row.schema, row.table.name])
  return JSON.stringify([row.kind, row.schema])
}

/**
 * Where the keyboard goes from `at` in `rows`: the arrows move a row, Home and End to the ends;
 * Right opens a schema or goes into it, Left closes it or goes up to it. Null where the key
 * isn't the tree's. `toggle` is a schema to open or close.
 */
export function treeKey(
  rows: readonly TreeRow[],
  at: number,
  key: string,
): { to: number; toggle?: string } | null {
  const row = rows[at]
  if (!row) return rows.length ? { to: 0 } : null
  const last = rows.length - 1
  switch (key) {
    case 'ArrowDown':
      return { to: Math.min(last, at + 1) }
    case 'ArrowUp':
      return { to: Math.max(0, at - 1) }
    case 'Home':
      return { to: 0 }
    case 'End':
      return { to: last }
    case 'ArrowRight':
      if (row.kind !== 'schema') return { to: at }
      return row.expanded ? { to: Math.min(last, at + 1) } : { to: at, toggle: row.schema }
    case 'ArrowLeft': {
      if (row.kind === 'schema') return row.expanded ? { to: at, toggle: row.schema } : { to: at }
      if (row.level === 1) return { to: at }
      // Up to the schema it is in.
      for (let i = at - 1; i >= 0; i--) if (rows[i]!.kind === 'schema') return { to: i }
      return { to: at }
    }
    default:
      return null
  }
}
