import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { DropChoice, DropOptions } from '@otwdesign/db-core'
import type { TableSummary } from '../api.ts'
import { oneLine, shown } from '../clean.ts'
import type { HistoryEntry } from '../history.ts'
import { Icon, kindIcon } from '../ui/icons.tsx'
import type { DropTarget } from './DropDialog.tsx'

const GROUPS: readonly { kinds: readonly string[]; title: string }[] = [
  { kinds: ['table', 'partitioned-table'], title: 'Tables' },
  { kinds: ['view'], title: 'Views' },
  { kinds: ['materialized-view'], title: 'Materialized views' },
  { kinds: ['foreign-table'], title: 'Foreign tables' },
]

/**
 * What the menus may offer in a database: as drop-options answered; or nothing, with the server's
 * why, where it refused to answer for that database (another than a pinned connection's own).
 */
export type MenuOptions = DropOptions | { database: string; refused: string }

/** The sidebar's ⋯ menus: a write viewer's, where the connection drops (MySQL and MariaDB). */
export interface SidebarMenus {
  /** What the login's grants allow in the shown database; null until known, when nothing is greyed. */
  options: MenuOptions | null
  onStructure(table: TableSummary): void
  onDrop(target: DropTarget): void
}

interface Props {
  tables: readonly TableSummary[] | null
  /** The schemas to choose from: those of the tables, and where the server lists them its empty ones. */
  schemas: readonly string[]
  schema: string
  onSchema(schema: string): void
  current: { schema: string; table: string } | null
  onOpen(table: TableSummary): void
  history: readonly HistoryEntry[]
  onHistory(sql: string): void
  /** Absent where nothing is dropped from here. */
  menus?: SidebarMenus
}

/**
 * Where a menu opens: below `y`, or where it has no room there, ending at `above`, which is the
 * top of the ⋯ it opened from, so that it never covers that ⋯.
 */
interface At {
  x: number
  y: number
  above: number
}

/** A menu open: whose, in which database, where on the screen, and what gets the focus back when it closes. */
interface Open {
  key: string
  schema: string
  at: At
  opener: HTMLElement | null
}

/** The left sidebar: a schema, a search, the schema's tables by kind; or the SQL history. */
export function Sidebar({
  tables,
  schemas,
  schema,
  onSchema,
  current,
  onOpen,
  history,
  onHistory,
  menus,
}: Props) {
  const [search, setSearch] = useState('')
  const [pane, setPane] = useState<'items' | 'history'>('items')
  const [opened, setMenu] = useState<Open | null>(null)
  // A menu belongs to the database it was opened in.
  const menu = opened?.schema === schema ? opened : null
  /** Names each row's name, which its ⋯ is described by. */
  const rows = useId()
  const needle = search.trim().toLowerCase()
  const shownTables = (tables ?? []).filter(
    (t) => t.schema === schema && (!needle || t.name.toLowerCase().includes(needle)),
  )

  /** Opens a menu below its ⋯ button, or where the right-click was. */
  const openMenu = (key: string, opener: HTMLElement | null, point?: { x: number; y: number }) => {
    const rect = opener?.getBoundingClientRect()
    const at = point
      ? { ...point, above: point.y }
      : { x: rect?.left ?? 0, y: rect?.bottom ?? 0, above: rect?.top ?? 0 }
    setMenu({ key, schema, at, opener })
  }
  const closeMenu = (back: boolean) => {
    if (back) menu?.opener?.focus()
    setMenu(null)
  }
  const choices = choicesIn(menus?.options ?? null, schema)

  /** A table's or view's menu: open, its structure, and what may be dropped. */
  const itemMenu = (t: TableSummary) => {
    const allowed = choices.item(t.name)
    const target = { database: t.schema, name: t.name }
    const items: MenuEntry[] = [{ label: 'Open', onPick: () => onOpen(t) }]
    if (t.kind === 'view') {
      items.push({
        label: 'Drop view…',
        choice: allowed?.drop,
        onPick: () => menus!.onDrop({ kind: 'view', ...target }),
      })
      return items
    }
    items.push(
      { label: 'Structure', onPick: () => menus!.onStructure(t) },
      {
        label: 'Empty table…',
        choice: allowed?.empty,
        onPick: () => menus!.onDrop({ kind: 'empty', ...target }),
      },
      {
        label: 'Drop table…',
        choice: allowed?.drop,
        onPick: () => menus!.onDrop({ kind: 'table', ...target }),
      },
    )
    return items
  }

  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="sidebar-head">
        {(schemas.length > 1 || (menus && tables !== null && schema)) && (
          <div className="sidebar-database">
            {schemas.length > 1 ? (
              <select
                className="select"
                aria-label="Schema"
                value={schema}
                onChange={(e) => onSchema(e.target.value)}
              >
                {schemas.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            ) : (
              <span className="sidebar-name">{shown(schema, 200)}</span>
            )}
            {menus && tables !== null && schema && (
              <>
                <button
                  type="button"
                  className="tree-more"
                  aria-label="More for the database"
                  aria-haspopup="menu"
                  aria-expanded={menu?.key === 'database'}
                  onClick={(e) => openMenu('database', e.currentTarget)}
                >
                  ⋯
                </button>
                {menu?.key === 'database' && (
                  <ItemMenu
                    label={`Database ${shown(schema, 200)}`}
                    at={menu.at}
                    items={[
                      {
                        label: 'Drop database…',
                        choice: choices.database,
                        onPick: () => menus.onDrop({ kind: 'database', database: schema }),
                      },
                    ]}
                    onClose={closeMenu}
                  />
                )}
              </>
            )}
          </div>
        )}
        <input
          className="input"
          type="search"
          aria-label="Search for item"
          placeholder="Search for item…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {pane === 'items' ? (
        <ul className="tree" aria-label="Items">
          {tables === null && <li className="tree-empty">Loading…</li>}
          {tables !== null && !shownTables.length && (
            <li className="tree-empty">{needle ? 'Nothing matches.' : 'No tables here.'}</li>
          )}
          {GROUPS.map((group) => {
            const items = shownTables.filter((t) => group.kinds.includes(t.kind))
            if (!items.length) return null
            return (
              <li key={group.title}>
                <div className="tree-group">{group.title}</div>
                <ul style={{ listStyle: 'none', margin: 0, padding: 0 }} aria-label={group.title}>
                  {items.map((t, i) => {
                    const key = `item:${t.name}`
                    const nameId = `${rows}-${group.title}-${i}`
                    return (
                      <li
                        key={t.name}
                        className="tree-row"
                        onKeyDown={
                          menus
                            ? (e) => {
                                // The menu key and ⇧F10 open it from the row, as a right-click does.
                                if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10'))
                                  return
                                e.preventDefault()
                                openMenu(
                                  key,
                                  e.currentTarget.querySelector<HTMLElement>('.tree-more'),
                                )
                              }
                            : undefined
                        }
                        onContextMenu={
                          menus
                            ? (e) => {
                                e.preventDefault()
                                const more =
                                  e.currentTarget.querySelector<HTMLElement>('.tree-more')
                                // From the keyboard (the menu key, ⇧F10) it has no point: below ⋯.
                                const point =
                                  e.clientX || e.clientY
                                    ? { x: e.clientX, y: e.clientY }
                                    : undefined
                                openMenu(key, more, point)
                              }
                            : undefined
                        }
                      >
                        <button
                          type="button"
                          className="tree-item"
                          aria-current={current?.schema === t.schema && current.table === t.name}
                          onClick={() => onOpen(t)}
                          title={`${t.schema}.${t.name}`}
                        >
                          <Icon name={kindIcon(t.kind)} size={14} />
                          <span className="name" id={nameId}>
                            {oneLine(t.name)}
                          </span>
                          {t.estimatedRows !== null && (
                            <span className="count">{compact(t.estimatedRows)}</span>
                          )}
                        </button>
                        {menus && (
                          <button
                            type="button"
                            className="tree-more"
                            aria-label="More"
                            aria-describedby={nameId}
                            aria-haspopup="menu"
                            aria-expanded={menu?.key === key}
                            onClick={(e) => openMenu(key, e.currentTarget)}
                          >
                            ⋯
                          </button>
                        )}
                        {menus && menu?.key === key && (
                          <ItemMenu
                            label={shown(t.name, 200)}
                            at={menu.at}
                            items={itemMenu(t)}
                            onClose={closeMenu}
                          />
                        )}
                      </li>
                    )
                  })}
                </ul>
              </li>
            )
          })}
        </ul>
      ) : (
        <ul className="tree" aria-label="History">
          {!history.length && <li className="tree-empty">Statements you run show here.</li>}
          {history
            .filter((h) => !needle || h.sql.toLowerCase().includes(needle))
            .map((h) => (
              <li key={h.at + h.sql}>
                <button
                  type="button"
                  className="tree-item"
                  title={h.sql}
                  onClick={() => onHistory(h.sql)}
                >
                  <Icon name="sql" size={14} />
                  <span className="name">{h.sql.replace(/\s+/g, ' ')}</span>
                </button>
              </li>
            ))}
        </ul>
      )}
      <div className="sidebar-foot">
        <div className="segmented" role="group" aria-label="Sidebar view">
          <button type="button" aria-pressed={pane === 'items'} onClick={() => setPane('items')}>
            Items
          </button>
          <button
            type="button"
            aria-pressed={pane === 'history'}
            onClick={() => setPane('history')}
          >
            History
          </button>
        </div>
      </div>
    </aside>
  )
}

/**
 * What may be dropped and emptied in `schema`, as drop-options said: the database, and each of its
 * tables and views. Where the server refused to say, nothing may, and its refusal says why; where
 * nothing was said yet, or not of this database, nothing is greyed.
 */
export function choicesIn(
  given: MenuOptions | null,
  schema: string,
): {
  database: DropChoice | undefined
  item(name: string): { drop?: DropChoice | undefined; empty?: DropChoice | undefined } | undefined
} {
  const shownOptions = given?.database === schema ? given : null
  // Where the server refused to say what may go in this database, nothing may, and it says why.
  const refused: DropChoice | null =
    shownOptions && 'refused' in shownOptions ? { allowed: false, why: shownOptions.refused } : null
  const options = shownOptions && !('refused' in shownOptions) ? shownOptions : null
  // By name, made once asked: a database's Structure asks for each of its rows.
  let byName: Map<string, DropOptions['items'][number]> | undefined
  return {
    database: refused ?? options?.drop,
    item(name) {
      if (refused) return { drop: refused, empty: refused }
      byName ??= new Map(options?.items.map((i) => [i.name, i]))
      return byName.get(name)
    },
  }
}

/** One of a menu's items: greyed, with why, where its choice isn't allowed. */
interface MenuEntry {
  label: string
  choice?: DropChoice | undefined
  onPick(): void
}

/**
 * A menu at a point on the screen, its first item focused. The arrow keys, Home and End move
 * through its items, the greyed ones too, so that why each is greyed is read; Enter picks one;
 * Escape closes it, the focus back on what opened it; Tab and a click elsewhere close it.
 */
function ItemMenu({
  label,
  at,
  items,
  onClose,
}: {
  label: string
  at: At
  items: MenuEntry[]
  onClose(back: boolean): void
}) {
  const box = useRef<HTMLDivElement>(null)
  const id = useId()
  const [place, setPlace] = useState<{ x: number; y: number }>(at)

  useLayoutEffect(() => {
    const shownBox = box.current!.getBoundingClientRect()
    // Kept on the screen: left of the point where it wouldn't fit right, and where it wouldn't
    // fit below, above what it opened from, clear of it.
    setPlace({
      x: Math.max(4, Math.min(at.x, window.innerWidth - shownBox.width - 4)),
      y:
        at.y + shownBox.height > window.innerHeight - 4
          ? Math.max(4, at.above - shownBox.height)
          : at.y,
    })
    box.current!.querySelector<HTMLElement>('[role=menuitem]')?.focus()
  }, [at])

  useEffect(() => {
    // The event's path, not its target: from inside a shadow root, a listener on the window gets
    // the host as the target of every click, the menu's own included.
    const away = (event: MouseEvent) => {
      if (box.current && !event.composedPath().includes(box.current)) onClose(false)
    }
    window.addEventListener('mousedown', away)
    return () => window.removeEventListener('mousedown', away)
  }, [onClose])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...box.current!.querySelectorAll<HTMLElement>('[role=menuitem]')]
    const scope = box.current!.getRootNode() as Document | ShadowRoot
    const at = buttons.indexOf(scope.activeElement as HTMLElement)
    const to = (i: number) => buttons[(i + buttons.length) % buttons.length]?.focus()
    if (event.key === 'ArrowDown') to(at + 1)
    else if (event.key === 'ArrowUp') to(at - 1)
    else if (event.key === 'Home') to(0)
    else if (event.key === 'End') to(buttons.length - 1)
    else if (event.key === 'Escape') onClose(true)
    else if (event.key === 'Tab') return onClose(false)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div
      ref={box}
      className="menu item-menu"
      role="menu"
      aria-label={label}
      style={{ left: place.x, top: place.y }}
      onKeyDown={onKeyDown}
    >
      {items.map((item, i) => {
        const greyed = item.choice?.allowed === false
        return (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            aria-disabled={greyed || undefined}
            // Named by its label alone, and described by why it is greyed.
            aria-labelledby={greyed ? `${id}-${i}-label` : undefined}
            aria-describedby={greyed ? `${id}-${i}-why` : undefined}
            onClick={() => {
              if (greyed) return
              // The focus back on what opened the menu first: a dialog the item opens hands it back there.
              onClose(true)
              item.onPick()
            }}
          >
            <span id={`${id}-${i}-label`}>{item.label}</span>
            {greyed && (
              <span id={`${id}-${i}-why`} className="menu-why">
                {shown(item.choice?.why ?? 'Not offered.', 400)}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Where the focus goes once what a sidebar row's ⋯ opened is done and that row is gone: the next
 * row, else the one before, else the database's ⋯; in that order, for the first still there then.
 */
export function rowNeighbours(opener: HTMLElement | null): HTMLElement[] {
  const row = opener?.closest<HTMLElement>('.tree-row')
  const sidebar = row?.closest<HTMLElement>('.sidebar')
  if (!row || !sidebar) return []
  const rows = [...sidebar.querySelectorAll<HTMLElement>('.tree-row')]
  const at = rows.indexOf(row)
  return [
    rows[at + 1]?.querySelector<HTMLElement>('.tree-item'),
    rows[at - 1]?.querySelector<HTMLElement>('.tree-item'),
    sidebar.querySelector<HTMLElement>('.sidebar-database .tree-more'),
  ].filter((element): element is HTMLElement => !!element)
}

/** 1.2k, 3.4M: room for a row count beside a name. */
function compact(n: number): string {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
}
