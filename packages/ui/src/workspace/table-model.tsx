import { useEffect, useRef, useState } from 'react'
import type {
  ApiError,
  ExportFormat,
  Filter,
  ResultSet,
  TableDetail,
  TableSummary,
} from '../api.ts'
import {
  copiedValues,
  keptKeys,
  NOTHING_STAGED,
  rowId,
  stagedCount,
  stagedReducer,
  toChanges,
  type Staged,
  type StagedAction,
} from '../edits.ts'
import { download } from '../ui/ExportMenu.tsx'
import { useWorkspace } from './context.ts'
import type { Cell, Sort } from './DataGrid.tsx'
import { newFilter, toFilters, type DraftFilter } from './FilterBar.tsx'
import { tableKey } from './work.ts'

interface Props {
  /** What the row panel knows the rows by: the tab's id. */
  id: string
  schema: string
  table: string
  summary: TableSummary | undefined
  /** In front: its keys (⌘S, ⌘Z, ⌘F) are heard, and its selected row is the panel's. */
  active: boolean
  /** Shows the rows, where something else (the structure) shows: ⌘F and a new row need them. */
  showData(): void
  /** Rows a page at first. */
  pageSize: number
}

/** The review of staged edits: their statements, and how the commit went. */
export interface Review {
  statements: string[]
  error?: ApiError
  saving?: boolean
}

/**
 * A table's rows a page at a time, filtered and sorted, with their count, the edits staged on
 * them until a review commits them, and their export: what a table's tab holds, whichever view
 * lays it out. Its staged edits are kept with the workspace's work, where the other view finds
 * them after a switch.
 */
export function useTableModel({ id, schema, table, summary, active, showData, pageSize }: Props) {
  const { api, connection, log, showRow, refreshKey, filterKey, work, held } = useWorkspace()
  const key = tableKey(schema, table)
  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [result, setResult] = useState<ResultSet | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  /** The request the rows on screen answer; loading until it's the current one. */
  const [answered, setAnswered] = useState<string | null>(null)
  const [offset, setOffset] = useState(0)
  const [limit, setLimit] = useState<number>(pageSize)
  const [sort, setSort] = useState<Sort | null>(null)
  const [drafts, setDrafts] = useState<DraftFilter[] | null>(null)
  const [filters, setFilters] = useState<Filter[]>([])
  /**
   * What Count counted, and at which refresh: once the tab is read again (after an Empty, say),
   * that number is of rows that may be gone, and the server's guess shows instead.
   */
  const [count, setCount] = useState<{ rows: number; at: number } | null>(null)
  const [selected, setSelected] = useState<Cell | null>(null)
  const [focusFilters, setFocusFilters] = useState(0)
  const [staged, setStaged] = useState<Staged>(() => work.edits(key)?.staged ?? NOTHING_STAGED)
  const [undo, setUndo] = useState<Staged[]>(() => work.edits(key)?.undo ?? [])
  const [review, setReview] = useState<Review | null>(null)
  const [saved, setSaved] = useState(0)
  const name = `${schema}.${table}`

  useEffect(() => {
    work.keep(key, { staged, undo })
  }, [work, key, staged, undo])

  useEffect(() => {
    let current = true
    api.table(connection.name, schema, table).then(
      (d) => current && setDetail(d),
      (e: unknown) => current && setError(e as ApiError),
    )
    return () => {
      current = false
    }
  }, [api, connection.name, schema, table, refreshKey])

  // Rows in the primary key's order unless a header says otherwise, so pages don't shuffle.
  const order = sort
    ? [{ column: sort.column, descending: sort.descending }]
    : (detail?.primaryKey.map((column) => ({ column })) ?? [])
  // Everything the page depends on, as one value the effect below can compare.
  const request = JSON.stringify({ limit, offset, order, filters, refreshKey, saved })
  const loading = detail !== null && answered !== request

  useEffect(() => {
    if (!detail) return
    const controller = new AbortController()
    const page = JSON.parse(request) as {
      limit: number
      offset: number
      order: { column: string; descending?: boolean }[]
      filters: Filter[]
    }
    const statement = describe(name, page.filters, page.limit, page.offset)
    const started = performance.now()
    api
      .rows({ connection: connection.name, schema, table, ...page }, controller.signal)
      .then(
        (rows) => {
          setResult(rows)
          setError(null)
          setSelected(null)
          log({ statement, durationMs: rows.durationMs })
        },
        (e: unknown) => {
          if (controller.signal.aborted) return
          setError(e as ApiError)
          log({
            statement,
            durationMs: Math.round(performance.now() - started),
            error: (e as Error).message,
          })
        },
      )
      .finally(() => !controller.signal.aborted && setAnswered(request))
    return () => controller.abort()
  }, [api, connection.name, schema, table, name, detail, request, log])

  // ⌘F in the workspace opens the bar of the tab in front.
  const seenFilterKey = useRef(filterKey)
  useEffect(() => {
    if (!active || filterKey === seenFilterKey.current) return
    seenFilterKey.current = filterKey
    showData()
    setDrafts((d) => d ?? [newFilter(detail?.columns[0]?.name ?? '')])
    setFocusFilters((n) => n + 1)
  }, [active, filterKey, detail, showData])

  const loaded = result?.rows ?? []
  const gridColumns = result?.columns ?? detail?.columns ?? []
  const names = gridColumns.map((c) => c.name)
  const primaryKey = detail?.primaryKey ?? []
  // Edits need a table to write to, a row to name, and a connection that may write.
  const editable =
    connection.access === 'write' &&
    primaryKey.length > 0 &&
    (detail?.kind === 'table' || detail?.kind === 'partitioned-table')
  const ids = loaded.map((row) => rowId(primaryKey, names, row))
  // What the grid shows: the page with its staged edits, then the new rows.
  const shown = [
    ...loaded.map((row, i) => {
      const update = ids[i] && staged.updates[ids[i]!.id]
      // Object.hasOwn: a column may be named as something every object has (constructor).
      return update
        ? names.map((c, j) => (Object.hasOwn(update.values, c) ? update.values[c]! : row[j]!))
        : row
    }),
    ...staged.inserts.map((insert) =>
      names.map((c) => (Object.hasOwn(insert.values, c) ? (insert.values[c] ?? null) : null)),
    ),
  ]
  const locked = new Set(
    names.flatMap((c, i) => {
      const column = detail?.columns.find((d) => d.name === c)
      return column?.generated && column.generated !== 'by default' ? [i] : []
    }),
  )
  const changes = stagedCount(staged)

  useEffect(() => {
    if (!active) return
    const row = selected ? shown[selected.row] : undefined
    showRow(id, row ? { columns: gridColumns, values: row } : null)
    // shown and gridColumns follow from result, staged and detail.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, active, result, staged, detail, selected, showRow])

  /** Stages `actions` as one step, which ⌘Z takes back whole. */
  function stage(...actions: StagedAction[]) {
    setUndo((u) => [...u.slice(-99), staged])
    setStaged((s) => actions.reduce(stagedReducer, s))
  }

  function edit(cell: Cell, value: string | null) {
    const column = names[cell.col]!
    if (cell.row >= loaded.length) {
      const insert = staged.inserts[cell.row - loaded.length]
      if (insert) stage({ type: 'edit-new', id: insert.id, column, value })
      return
    }
    const id = ids[cell.row]
    if (id)
      stage({ type: 'edit', ...id, column, value, original: loaded[cell.row]![cell.col] ?? null })
  }

  /** What deleting `row` stages: a new row goes, a row to delete stays, a row is deleted. */
  function deletion(row: number): StagedAction | null {
    if (row >= loaded.length) {
      const insert = staged.inserts[row - loaded.length]
      return insert ? { type: 'remove-new', id: insert.id } : null
    }
    const id = ids[row]
    if (!id) return null
    return id.id in staged.deletes ? { type: 'undelete', id: id.id } : { type: 'delete', ...id }
  }

  function deleteRow(row: number) {
    const action = deletion(row)
    if (action) stage(action)
  }

  /** Deletes each of `rows` as one step: new rows go, and those deleted already stay deleted. */
  function deleteRows(rows: readonly number[]) {
    const actions = rows.flatMap((row) => {
      const action = deletion(row)
      return action && action.type !== 'undelete' ? [action] : []
    })
    if (actions.length) stage(...actions)
  }

  function addRow() {
    stage({ type: 'add' })
    showData()
    const first = names.findIndex((_, i) => !locked.has(i))
    setSelected({ row: loaded.length + staged.inserts.length, col: Math.max(0, first) })
  }

  /**
   * Stages a new row with `row`'s values, but those the database fills; says which columns of
   * the primary key it copied as they are, which the person must change before a commit.
   */
  function copyRow(row: number): string[] {
    const values = shown[row]
    if (!values || !detail) return []
    stage({ type: 'add', values: copiedValues(detail.columns, names, values, primaryKey) })
    const kept = keptKeys(detail.columns, primaryKey)
    // On the first of them, where the change is to be made; else on the first cell.
    const col = kept.length ? names.indexOf(kept[0]!) : 0
    setSelected({ row: loaded.length + staged.inserts.length, col: Math.max(0, col) })
    return kept
  }

  function discard() {
    if (!changes) return
    setUndo((u) => [...u.slice(-99), staged])
    setStaged(NOTHING_STAGED)
  }

  const target = { connection: connection.name, schema, table }

  async function startReview() {
    if (!changes || review) return
    try {
      const { statements } = await api.apply({
        ...target,
        changes: toChanges(staged),
        dryRun: true,
      })
      setReview({ statements })
    } catch (e) {
      setError(e as ApiError)
    }
  }

  async function commit() {
    if (!review) return
    setReview({ ...review, saving: true })
    const started = performance.now()
    try {
      const { statements } = await api.apply({ ...target, changes: toChanges(staged) })
      log({
        statement: statements.join(';\n'),
        durationMs: Math.round(performance.now() - started),
      })
      setStaged(NOTHING_STAGED)
      setUndo([])
      setReview(null)
      setSaved((n) => n + 1)
    } catch (e) {
      log({ statement: `${changes} changes to ${name}`, error: (e as Error).message })
      setReview({ ...review, saving: false, error: e as ApiError })
    }
  }

  async function exportAs(format: ExportFormat) {
    try {
      const { blob, filename } = await api.exportTable({ ...target, filters, order, format })
      download(blob, filename)
    } catch (e) {
      setError(e as ApiError)
    }
  }

  // ⌘S reviews the staged edits, ⌘Z steps back; not while typing in a field. Neither does
  // anything while the view holds its keys: a question counts these edits as they are.
  useEffect(() => {
    if (!active || !editable) return
    function onKey(event: KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey
      if (!mod || event.defaultPrevented) return
      // The element itself, even inside a shadow root, where event.target is the host.
      const target = (event.composedPath()[0] ?? event.target) as HTMLElement
      const typing = target.closest?.('input, textarea, select, [contenteditable="true"]')
      const holds = held?.() === true
      if (event.key === 's') {
        event.preventDefault()
        if (!holds) void startReview()
      } else if (event.key === 'z' && !event.shiftKey && !typing && undo.length && !holds) {
        event.preventDefault()
        setStaged(undo.at(-1)!)
        setUndo(undo.slice(0, -1))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  function sortBy(column: string) {
    // Ascending, then descending, then back to the table's own order.
    setSort((s) =>
      s?.column !== column
        ? { column, descending: false }
        : s.descending
          ? null
          : { column, descending: true },
    )
    setOffset(0)
  }

  function apply(next: DraftFilter[] | null) {
    setFilters(next ? toFilters(next) : [])
    setOffset(0)
    setCount(null)
  }

  /** Opens the filter bar with a first condition, or closes it, its conditions going. */
  function toggleFilters() {
    showData()
    if (drafts) {
      setDrafts(null)
      apply(null)
    } else setDrafts([newFilter(columns[0] ?? '')])
  }

  async function countRows() {
    const started = performance.now()
    try {
      const rows = await api.count({ connection: connection.name, schema, table, filters })
      setCount({ rows, at: refreshKey })
      log({
        statement: `SELECT count(*) FROM ${name}${filters.length ? ' WHERE …' : ''}`,
        durationMs: Math.round(performance.now() - started),
      })
    } catch (e) {
      setError(e as ApiError)
    }
  }

  const columns = detail?.columns.map((c) => c.name) ?? []
  const counted = count?.at === refreshKey ? count.rows : null
  const shownCount = counted ?? (filters.length ? null : (summary?.estimatedRows ?? null))

  /** The grid's edit props, for a table whose rows may be edited. */
  const gridEdits = editable
    ? {
        onEdit: edit,
        onDeleteRow: deleteRow,
        lockedColumns: locked,
        rowState: (row: number) =>
          row >= loaded.length
            ? ('inserted' as const)
            : ids[row] && ids[row]!.id in staged.deletes
              ? ('deleted' as const)
              : null,
        cellState: (row: number, col: number) => {
          const column = names[col]!
          if (row >= loaded.length) {
            return Object.hasOwn(staged.inserts[row - loaded.length]?.values ?? {}, column)
              ? ('changed' as const)
              : ('default' as const)
          }
          const update = ids[row] && staged.updates[ids[row]!.id]
          return update && Object.hasOwn(update.values, column) ? ('changed' as const) : null
        },
      }
    : {}

  return {
    name,
    detail,
    result,
    error,
    loading,
    offset,
    setOffset,
    limit,
    setLimit,
    sort,
    sortBy,
    drafts,
    setDrafts,
    filters,
    apply,
    toggleFilters,
    focusFilters,
    selected,
    setSelected,
    loaded,
    gridColumns,
    names,
    editable,
    ids,
    shown,
    locked,
    staged,
    changes,
    addRow,
    copyRow,
    deleteRow,
    deleteRows,
    discard,
    review,
    setReview,
    startReview,
    commit,
    exportAs,
    countRows,
    columns,
    counted,
    shownCount,
    gridEdits,
    /** The page's statement as the console words it. */
    statement: describe(name, filters, limit, offset),
  }
}

export type TableModel = ReturnType<typeof useTableModel>

/** The page's statement as the console shows it; the server builds the real one. */
export function describe(
  name: string,
  filters: readonly Filter[],
  limit: number,
  offset: number,
): string {
  const where = filters.length
    ? ` WHERE ${filters.map((f) => `${f.column} ${f.operator}${f.value === undefined ? '' : ' …'}`).join(' AND ')}`
    : ''
  return `SELECT * FROM ${name}${where} LIMIT ${limit} OFFSET ${offset}`
}
