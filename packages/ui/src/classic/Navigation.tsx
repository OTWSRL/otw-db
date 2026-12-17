import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { Place } from '../address.ts'
import { shown } from '../clean.ts'
import { MOD } from '../keys.ts'
import { Icon, kindIcon } from '../ui/icons.tsx'
import type { WorkspaceModel } from '../workspace/model.tsx'
import { ToolButton } from '../workspace/Panels.tsx'
import { placeAt } from './place.ts'
import { itemsBySchema, rowKey, treeKey, treeRows, type TreeRow } from './tree.ts'

const ROW = 26

interface Props {
  model: WorkspaceModel
  place: Place | null
  /** Goes to a page. */
  go(place: Place | null): void
  onConnections(): void
  onTabbed(): void
  /** Opens New, to make a database (null), or on its Table form for this schema. */
  onNew(schema: string | null, start?: 'table'): void
  /** The filter box, which ⌘F reaches where no table's rows show. */
  filterBox: RefObject<HTMLInputElement | null>
  /** Where the login may make a table: New is under those alone. */
  makesTablesIn: ReadonlySet<string>
}

/**
 * The left navigation: the product's name, Home, Connections, Refresh and the view's switch, a
 * filter, and the tree of schemas and their tables, from the catalog the workspace read. The tree
 * is a window of its rows: what scrolls into view is drawn, so thousands of tables cost nothing.
 */
export function Navigation({
  model,
  place,
  go,
  onConnections,
  onTabbed,
  onNew,
  filterBox,
  makesTablesIn,
}: Props) {
  const { tables, schemasShown, info, offersNew } = model
  const [filter, setFilter] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(place?.schema ? [place.schema] : []),
  )
  // The schema the place is in shows open, each time the place moves to another.
  const [opened, setOpened] = useState(place?.schema ?? null)
  if ((place?.schema ?? null) !== opened) {
    setOpened(place?.schema ?? null)
    if (place?.schema && !expanded.has(place.schema))
      setExpanded(new Set(expanded).add(place.schema))
  }
  // The schema Tabbed's sidebar shows first shows open at first, where the place opens none.
  const [seeded, setSeeded] = useState(false)
  if (!seeded && tables !== null) {
    setSeeded(true)
    if (!expanded.size && model.schema !== null) setExpanded(new Set([model.schema]))
  }
  const by = useMemo(() => itemsBySchema(tables ?? []), [tables])
  // The connection's own database first, as the sidebar shows it first.
  const first = info?.database && schemasShown.includes(info.database) ? info.database : null
  const rows = useMemo(
    () =>
      treeRows(
        {
          tables: tables ?? [],
          schemas: schemasShown,
          first,
          expanded,
          filter,
          offersNew,
          makesTablesIn,
        },
        by,
      ),
    [tables, schemasShown, first, expanded, filter, offersNew, makesTablesIn, by],
  )
  const here = rows.findIndex((row) => isHere(row, place))
  /** The row that takes the focus when the tree does: the last one moved to, else the place's. */
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const kept = focusKey === null ? -1 : rows.findIndex((row) => rowKey(row) === focusKey)
  const active = kept !== -1 ? kept : Math.max(0, here)
  const scroller = useRef<HTMLDivElement>(null)
  /** A row to give the focus once it is drawn: it may be out of the window until scrolled to. */
  const focusing = useRef<number | null>(null)

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 12,
  })

  useEffect(() => {
    // After each render: the row asked for is drawn once the window has scrolled to it.
    if (focusing.current === null) return
    const row = scroller.current?.querySelector<HTMLElement>(`[data-index="${focusing.current}"]`)
    if (!row) return
    row.focus()
    focusing.current = null
  })

  /** Opens or closes a schema. */
  const toggle = (schema: string) => {
    const next = new Set(expanded)
    if (!next.delete(schema)) next.add(schema)
    setExpanded(next)
  }

  /** What a row does when it is chosen: a page, or New. */
  const choose = (row: TreeRow) => {
    if (row.kind === 'schema') {
      if (!expanded.has(row.schema)) toggle(row.schema)
      go(placeAt(row.schema, null, null))
    } else if (row.kind === 'item') go(placeAt(row.schema, row.table.name, null))
    else if (row.kind === 'new') {
      if (row.schema === null) onNew(null)
      else onNew(row.schema, 'table')
    }
  }

  const moveTo = (index: number) => {
    const row = rows[index]
    if (!row) return
    setFocusKey(rowKey(row))
    virtualizer.scrollToIndex(index)
    focusing.current = index
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      const row = rows[active]
      if (!row) return
      event.preventDefault()
      if (event.key === ' ' && row.kind === 'schema') toggle(row.schema)
      else choose(row)
      return
    }
    const step = treeKey(rows, active, event.key)
    if (!step) return
    event.preventDefault()
    if (step.toggle !== undefined) toggle(step.toggle)
    moveTo(step.to)
  }

  return (
    <nav className="classic-nav" aria-label="Navigation">
      <div className="classic-brand">
        <Icon name="database" size={18} />
        <span>OTW DB</span>
      </div>
      <div className="classic-nav-tools">
        <ToolButton icon="home" label="Server" onClick={() => go(null)} />
        <ToolButton icon="switch" label="Connections" onClick={onConnections} />
        <ToolButton icon="refresh" label="Refresh" shortcut={`${MOD}R`} onClick={model.refresh} />
        <ToolButton icon="tabbed" label="Tabbed view" onClick={onTabbed} />
      </div>
      <input
        ref={filterBox}
        className="input classic-filter"
        type="search"
        aria-label="Filter databases and tables"
        placeholder="Filter…"
        value={filter}
        onChange={(e) => {
          setFilter(e.target.value)
          setFocusKey(null)
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' || !rows.length) return
          e.preventDefault()
          moveTo(0)
        }}
      />
      <div
        ref={scroller}
        className="classic-tree"
        role="tree"
        aria-label="Databases and tables"
        aria-busy={tables === null}
        onKeyDown={onKeyDown}
      >
        {tables === null && <div className="classic-tree-note">Loading…</div>}
        {tables !== null && !rows.length && (
          <div className="classic-tree-note">{filter ? 'Nothing matches.' : 'No databases.'}</div>
        )}
        <div role="none" style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index]!
            return (
              <TreeItem
                key={rowKey(row)}
                row={row}
                index={item.index}
                top={item.start}
                focusable={item.index === active}
                selected={item.index === here}
                onFocus={() => setFocusKey(rowKey(row))}
                onChoose={() => choose(row)}
                onToggle={() => row.kind === 'schema' && toggle(row.schema)}
                count={row.kind === 'schema' ? (by.get(row.schema)?.length ?? 0) : null}
              />
            )
          })}
        </div>
      </div>
    </nav>
  )
}

/** Whether `row` is where the place is: its table, or its schema's page. */
function isHere(row: TreeRow, place: Place | null): boolean {
  if (!place?.schema) return false
  if (place.table)
    return row.kind === 'item' && row.schema === place.schema && row.table.name === place.table
  return row.kind === 'schema' && row.schema === place.schema
}

function TreeItem({
  row,
  index,
  top,
  focusable,
  selected,
  onFocus,
  onChoose,
  onToggle,
  count,
}: {
  row: TreeRow
  index: number
  top: number
  focusable: boolean
  selected: boolean
  onFocus(): void
  onChoose(): void
  onToggle(): void
  count: number | null
}) {
  const name =
    row.kind === 'schema'
      ? row.schema
      : row.kind === 'item'
        ? row.table.name
        : row.kind === 'new'
          ? 'New'
          : 'Empty'
  // Names from the database as they may be shown: on one line, nothing that hides or turns them.
  const label = row.kind === 'schema' || row.kind === 'item' ? shown(name, 200) : name
  return (
    <div
      className={`classic-treeitem level-${row.level} ${row.kind}`}
      role="treeitem"
      data-index={index}
      tabIndex={focusable ? 0 : -1}
      aria-level={row.level}
      aria-setsize={row.size}
      aria-posinset={row.at}
      aria-expanded={row.kind === 'schema' ? row.expanded : undefined}
      aria-selected={selected}
      aria-disabled={row.kind === 'empty' || undefined}
      title={row.kind === 'item' ? shown(`${row.schema}.${row.table.name}`, 400) : undefined}
      style={{ transform: `translateY(${top}px)` }}
      onFocus={onFocus}
      onClick={onChoose}
    >
      {row.kind === 'schema' ? (
        <span
          className="classic-twisty"
          aria-hidden
          onClick={(e) => {
            e.stopPropagation()
            onToggle()
          }}
        >
          <Icon name="chevron" size={12} />
        </span>
      ) : (
        <span className="classic-twisty" aria-hidden />
      )}
      <Icon
        name={
          row.kind === 'schema'
            ? 'database'
            : row.kind === 'item'
              ? kindIcon(row.table.kind)
              : row.kind === 'new'
                ? 'plus'
                : 'minus'
        }
        size={14}
      />
      <span className="name">{row.kind === 'empty' ? 'No tables' : label}</span>
      {count !== null && <span className="count">{count.toLocaleString()}</span>}
    </div>
  )
}
