import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { storageScope } from '../address.ts'
import type { CreateOptions } from '@otwdesign/db-core'
import { ApiError, type Api, type Connection, type ServerInfo, type TableSummary } from '../api.ts'
import { loadHistory } from '../history.ts'
import { MAC, MOD } from '../keys.ts'
import { loadTabs, saveTabs, tabsReducer, type Tab } from '../tabs.ts'
import { Icon } from '../ui/icons.tsx'
import {
  WorkspaceContext,
  type LogEntry,
  type ShownRow,
  type Workspace as WorkspaceValue,
} from './context.ts'
import { BackupDialog } from './BackupDialog.tsx'
import { CreateOnDemand } from './CreateOnDemand.tsx'
import { DatabasePicker } from './DatabasePicker.tsx'
import type { DropTarget, Gone, Reread } from './DropDialog.tsx'
import { DropOnDemand } from './DropOnDemand.tsx'
import { ImportOnDemand } from './ImportOnDemand.tsx'
import { ConsolePanel, RowPanel, TabBar, ToolButton } from './Panels.tsx'
import { QueryTab } from './QueryTab.tsx'
import { QuickOpen } from './QuickOpen.tsx'
import { rowNeighbours, Sidebar, type MenuOptions } from './Sidebar.tsx'
import { TableTab } from './TableTab.tsx'

/**
 * The schemas to choose from: the server's list where it gives one (MySQL's databases, empty ones
 * too), with those the tables name, once each, in order; else those the tables name.
 */
export function schemasOf(
  tables: readonly TableSummary[],
  listed: readonly string[] | undefined,
): string[] {
  const named = tables.map((t) => t.schema)
  if (!listed) return [...new Set(named)]
  return [...new Set([...listed, ...named])].sort()
}

/**
 * The schema to show first. Where the server lists its schemas (MySQL): the connection's
 * database, even empty, then the first that has a table, then the first there is, else none.
 * Otherwise: the connection's database, then public, where psql's search path starts, then the
 * first there is.
 */
export function firstSchema(
  tables: readonly TableSummary[],
  database: string,
  listed?: readonly string[],
): string {
  const schemas = schemasOf(tables, listed)
  if (database && schemas.includes(database)) return database
  if (listed) return tables[0]?.schema ?? schemas[0] ?? ''
  if (schemas.includes('public')) return 'public'
  return tables[0]?.schema ?? 'public'
}

/**
 * The schema the sidebar shows once the tables were read: one it was asked to show (`pending`,
 * a database just made or imported into) as the server lists it, ignoring case as a server with
 * `lower_case_table_names` may; else the one it showed while that is still there (with a table,
 * where the server lists no schemas); else the first to show.
 */
export function schemaShown(
  shown: string | null,
  tables: readonly TableSummary[],
  database: string,
  listed?: readonly string[],
  pending?: string | null,
): string {
  const schemas = schemasOf(tables, listed)
  if (pending) {
    const asked =
      schemas.find((s) => s === pending) ??
      schemas.find((s) => s.toLowerCase() === pending.toLowerCase())
    if (asked !== undefined) return asked
  }
  if (shown !== null && schemas.includes(shown)) return shown
  return firstSchema(tables, database, listed)
}

/**
 * After a drop whose answer was lost, or that the server couldn't read back: whether the sidebar,
 * read again, still lists what was dropped (its table or view, or its database), and the tables
 * and views with an open tab that it no longer lists there, whose tabs then close. Nothing closes
 * after an emptying, and nothing that is still listed.
 */
export function unlistedAfter(
  target: DropTarget,
  tabs: readonly Tab[],
  tables: readonly TableSummary[],
  listed: readonly string[] | undefined,
): { listed: boolean; tables: string[] } {
  if (target.kind === 'empty') return { listed: true, tables: [] }
  const there = new Set(tables.filter((t) => t.schema === target.database).map((t) => t.name))
  const open = tabs.flatMap((tab) =>
    tab.kind === 'table' &&
    tab.schema === target.database &&
    (target.kind === 'database' || tab.table === target.name)
      ? [tab.table]
      : [],
  )
  return {
    listed:
      target.kind === 'database'
        ? schemasOf(tables, listed).includes(target.database)
        : there.has(target.name!),
    tables: open.filter((name) => !there.has(name)),
  }
}

/**
 * A drop the server answered, or whose answer was lost, what its answer says is gone, and the
 * tables and views the sidebar listed before it.
 */
interface Dropped {
  target: DropTarget
  gone: Gone
  before: readonly TableSummary[]
}

/**
 * The kinds of `names` in `database`, as the sidebar listed them before a drop: a view where it
 * listed a view by that name, else a table.
 */
export function kindsOf(
  database: string,
  names: readonly string[],
  before: readonly TableSummary[],
): { kind: 'table' | 'view' }[] {
  const views = new Set(
    before.filter((t) => t.schema === database && t.kind === 'view').map((t) => t.name),
  )
  return names.map((name) => ({ kind: views.has(name) ? 'view' : 'table' }))
}

/**
 * What the sidebar read again says after a drop: whether it still lists what was dropped, and,
 * where what the statement did isn't known, the tables and views whose tabs then close because
 * it no longer lists them. After an answer, the answer says what went, and its tabs closed then.
 */
function rereadOf(
  { target, gone }: Dropped,
  tabs: readonly Tab[],
  tables: readonly TableSummary[],
  listed: readonly string[] | undefined,
): { listed: boolean; close: string[] } {
  if (gone.what !== 'unknown') return { listed: gone.what !== 'all', close: [] }
  const found = unlistedAfter(target, tabs, tables, listed)
  return { listed: found.listed, close: found.tables }
}

interface Props {
  api: Api
  connection: Connection
  /** One of the server's other databases; null for the connection's own. */
  database: string | null
  /** Opens another database of the server (null: the connection's own) in the workspace's place. */
  onDatabase(database: string | null): void
  onSwitch(): void
}

/** A connection's window, on one of its databases: toolbar, sidebar, tabs, row panel and console. */
export function Workspace({
  api: connectionApi,
  connection,
  database,
  onDatabase,
  onSwitch,
}: Props) {
  const api = useMemo(() => connectionApi.forDatabase(database), [connectionApi, database])
  const scope = storageScope(connection.name, database)
  const others = connection.capabilities?.databases === true
  const backups = connection.capabilities?.backup === true
  const imports = connection.capabilities?.import === true
  // Asked only of a viewer who may write: a read viewer's New would be refused.
  const creates = connection.capabilities?.create === true && connection.access === 'write'
  // The sidebar's ⋯ menus, for a write viewer where the connection drops: MySQL and MariaDB.
  const drops = connection.capabilities?.drop === true && connection.access === 'write'
  const [info, setInfo] = useState<ServerInfo | null>(null)
  const [tables, setTables] = useState<TableSummary[] | null>(null)
  /** The schemas the server lists (MySQL's databases, empty ones too); undefined where it lists none. */
  const [listed, setListed] = useState<string[] | undefined>(undefined)
  /** The sql_mode a session starts with, where the server has one (MySQL); null until read. */
  const [sqlMode, setSqlMode] = useState<string | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [schema, setSchema] = useState<string | null>(null)
  const [tabs, dispatch] = useReducer(tabsReducer, scope, loadTabs)
  const [entries, setEntries] = useState<LogEntry[]>([])
  /** The row the panel shows, and the tab it is from: it shows none once that tab has closed. */
  const [row, setRow] = useState<{ tab: string; row: ShownRow } | null>(null)
  const [sidebar, setSidebar] = useState(true)
  const [panel, setPanel] = useState(false)
  const [consoleOpen, setConsoleOpen] = useState(false)
  const [quickOpen, setQuickOpen] = useState(false)
  const [picking, setPicking] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [importing, setImporting] = useState(false)
  /** What the login may make, as create-options last said; null until it has, or where it can't. */
  const [makes, setMakes] = useState<CreateOptions | null>(null)
  const [creating, setCreating] = useState(false)
  /** What the sidebar's menus may offer in the database shown, as drop-options last said. */
  const [dropOptions, setDropOptions] = useState<MenuOptions | null>(null)
  /** What the Drop dialog is open for. */
  const [dropping, setDropping] = useState<DropTarget | null>(null)
  /** The sidebar as read again after the drop the dialog shows; null until it has been. */
  const [dropReread, setDropReread] = useState<Reread | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [filterKey, setFilterKey] = useState(0)
  const [history, setHistory] = useState(() => loadHistory(scope))
  const frame = useRef<HTMLDivElement>(null)
  /**
   * A schema to show once the tables are read again: a database just made, or imported into. It
   * waits through a refresh that fails, for the next that works, unless one is chosen meanwhile.
   */
  const pendingSchema = useRef<string | null>(null)
  /** What had the focus when Import SQL or New was opened. */
  const dialogOpener = useRef<HTMLElement | null>(null)
  /** Where the focus goes instead where that is gone: the rows beside a sidebar row's ⋯. */
  const dialogNeighbours = useRef<HTMLElement[]>([])
  /** A drop the server answered, or whose answer was lost: the next read of the tables is told. */
  const droppedNow = useRef<Dropped | null>(null)
  /** The tabs as they are, for what a read of the tables finds gone. */
  const tabsNow = useRef(tabs)
  /** A dialog of its own is over the workspace, which takes no keys meanwhile. */
  const covered = importing || creating || dropping !== null

  useEffect(() => {
    saveTabs(scope, tabs)
    tabsNow.current = tabs
  }, [scope, tabs])

  useEffect(() => {
    let current = true
    Promise.all([api.info(connection.name), api.catalog(connection.name)]).then(
      ([i, { tables: t, schemas, sqlMode: mode }]) => {
        if (!current) return
        const pending = pendingSchema.current
        pendingSchema.current = null
        setInfo(i)
        setTables(t)
        setListed(schemas)
        setSqlMode(mode ?? null)
        setError(null)
        setSchema((s) => schemaShown(s, t, i.database, schemas, pending))
        const after = droppedNow.current
        droppedNow.current = null
        if (!after) return
        const { listed: there, close } = rereadOf(after, tabsNow.current.tabs, t, schemas)
        // Where what the statement did isn't known, what the sidebar no longer lists is gone: its
        // tabs close, as after a drop that ran, and the focus goes beside its row.
        if (close.length) {
          dispatch({ type: 'close-tables', schema: after.target.database, tables: close })
        }
        if (!there && after.target.kind !== 'database') dialogOpener.current = null
        setDropReread({
          read: true,
          listed: there,
          closed: kindsOf(after.target.database, close, after.before),
        })
      },
      (e: unknown) => {
        if (!current) return
        setError(e as ApiError)
        if (!droppedNow.current) return
        droppedNow.current = null
        setDropReread({ read: false, error: (e as Error).message })
      },
    )
    return () => {
      current = false
    }
  }, [api, connection.name, refreshKey])

  useEffect(() => {
    if (!creates) return
    let current = true
    // On open and at each Refresh: grants change, and a database made elsewhere changes nothing.
    api.createOptions(connection.name).then(
      (answer) => current && setMakes(answer),
      () => current && setMakes(null),
    )
    return () => {
      current = false
    }
  }, [api, connection.name, creates, refreshKey])

  useEffect(() => {
    if (!drops || schema === null || tables === null) return
    let current = true
    // On each database shown and at each Refresh: grants change, and so do its tables. A
    // refusal greys everything there, with the server's why; a request that got no answer from
    // the server greys nothing, and the dialog says why.
    api.dropOptions(connection.name, schema).then(
      (answer) => current && setDropOptions(answer),
      (e: unknown) => {
        if (!current) return
        const refusal = e instanceof ApiError && e.ours && e.status >= 400 && e.status < 500
        setDropOptions(refusal ? { database: schema, refused: e.message } : null)
      },
    )
    return () => {
      current = false
    }
  }, [api, connection.name, drops, schema, tables])

  /** Opens a dialog that covers the workspace, the focus to go back where it was after. */
  const cover = (open: (shown: boolean) => void) => {
    // In a shadow root the document's active element is the host: ask the root itself.
    const root = (frame.current?.getRootNode() ?? document) as Document | ShadowRoot
    dialogOpener.current = root.activeElement as HTMLElement | null
    dialogNeighbours.current = rowNeighbours(dialogOpener.current)
    open(true)
  }

  /**
   * After a drop the server answered, or whose answer was lost: the sidebar is read again, and the
   * tabs of what is gone close, their saved state with them. After a database that went, the
   * sidebar moves to the connection's own. Where what the statement did isn't known, the read
   * decides (`rereadOf`).
   */
  const dropped = (target: DropTarget, gone: Gone) => {
    if (target.kind === 'database' && gone.what === 'all') {
      dispatch({ type: 'close-tables', schema: target.database })
      pendingSchema.current = info?.database || null
    } else if (target.kind === 'database' && gone.what === 'part') {
      dispatch({ type: 'close-tables', schema: target.database, keep: gone.keep })
    } else if (target.name !== undefined && target.kind !== 'empty' && gone.what === 'all') {
      dispatch({ type: 'close-tables', schema: target.database, tables: [target.name] })
      // Its row goes from the sidebar, and its ⋯ with it: the focus goes beside it.
      dialogOpener.current = null
    }
    droppedNow.current = { target, gone, before: tables ?? [] }
    setDropReread(null)
    setRefreshKey((n) => n + 1)
  }

  useEffect(() => {
    // The workspace takes no focus while a dialog is over it (`inert`, below), so what the
    // dialog shows first can't hand the focus back through it to what it shows next. It goes
    // back from here, once the workspace takes it again: to what had it, or where that is gone
    // (a row dropped), beside it; never to nothing.
    if (covered) return
    const back = [dialogOpener.current, ...dialogNeighbours.current].find((e) => e?.isConnected)
    back?.focus()
    dialogOpener.current = null
    dialogNeighbours.current = []
  }, [covered])

  const log = useCallback(
    (entry: Omit<LogEntry, 'at'>) =>
      setEntries((list) => [...list.slice(-499), { at: new Date(), ...entry }]),
    [],
  )
  const activeTab = tabs.tabs.find((t) => t.id === tabs.active) ?? null

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // An import can't be left by a shortcut: opening another database would end it unseen.
      // Nor can New, whose statements may be running.
      if (event.defaultPrevented || covered) return
      const mod = MAC ? event.metaKey : event.ctrlKey
      const key = event.key.toLowerCase()
      const handled = (() => {
        if (mod && key === 'e') dispatch({ type: 'new-query' })
        else if (mod && key === 'p') setQuickOpen(true)
        else if (mod && key === 'k' && others) setPicking(true)
        else if (mod && !event.shiftKey && key === 'r') setRefreshKey((n) => n + 1)
        else if (mod && key === 'f' && activeTab?.kind === 'table') setFilterKey((n) => n + 1)
        // ⌘W closes the browser's tab whatever a page does, so ⌥W closes ours.
        else if (event.altKey && event.code === 'KeyW' && activeTab)
          dispatch({ type: 'close', id: activeTab.id })
        else if (mod && event.key === '[') dispatch({ type: 'cycle', by: -1 })
        else if (mod && event.key === ']') dispatch({ type: 'cycle', by: 1 })
        else return false
        return true
      })()
      if (handled) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeTab, others, covered])

  const showRow = useCallback(
    (tab: string, shown: ShownRow | null) => setRow(shown && { tab, row: shown }),
    [],
  )
  const value = useMemo<WorkspaceValue>(
    () => ({ api, connection, scope, log, showRow, refreshKey, filterKey }),
    [api, connection, scope, log, showRow, refreshKey, filterKey],
  )
  const summaries = useMemo(
    () => new Map((tables ?? []).map((t) => [`${t.schema}.${t.name}`, t])),
    [tables],
  )
  const kinds = useMemo(() => new Map([...summaries].map(([k, t]) => [k, t.kind])), [summaries])
  const namespace = useMemo(() => {
    const ns: Record<string, Record<string, string[]>> = {}
    for (const t of tables ?? []) (ns[t.schema] ??= {})[t.name] = []
    return ns
  }, [tables])
  // Made anew only when what it holds changes, so the editors cut their text again only then.
  const mariadb = info?.product === 'MariaDB'
  const split = useMemo(
    () => ({ kind: connection.kind, mariadb, sqlMode }),
    [connection.kind, mariadb, sqlMode],
  )
  const tag = connection.tag ? `tag-${connection.tag}` : ''
  const current =
    activeTab?.kind === 'table' ? { schema: activeTab.schema, table: activeTab.table } : null
  // The database asked for until the server names it, which it does even when it can't open it.
  const shownDatabase = info?.database ?? database
  // Offered where the grants allow a database, a user or a table, and where they couldn't be
  // read, to say why not.
  const offersNew =
    makes !== null &&
    (makes.may.database || makes.may.user || makes.may.table || makes.unreadable !== undefined)

  return (
    <WorkspaceContext.Provider value={value}>
      {/*
        Nothing behind the import or the New dialog is reached while it is open, by Tab or from
        the browser's own bar: Connections there takes the workspace away, and an open import
        or a create that runs with it.
      */}
      <div ref={frame} className="workspace" inert={covered}>
        <header className="toolbar">
          <div className="toolbar-group">
            <ToolButton
              icon="sidebar"
              label="Sidebar"
              pressed={sidebar}
              onClick={() => setSidebar((s) => !s)}
            />
            <ToolButton icon="switch" label="Connections" onClick={onSwitch} />
            <ToolButton
              icon="refresh"
              label="Refresh"
              shortcut={`${MOD}R`}
              onClick={() => setRefreshKey((n) => n + 1)}
            />
          </div>
          <div
            className={`status-pill ${tag}`}
            aria-label="Connection"
            title={connection.warning ?? undefined}
          >
            {connection.tag && <span className={`tag-dot ${tag}`} title={connection.tag} />}
            <strong>{info ? `${info.product} ${info.version}` : '…'}</strong>
            <span className="sep">:</span>
            <span>{connection.label}</span>
            <span className="sep">:</span>
            {others ? (
              <button
                type="button"
                className="database-button"
                aria-haspopup="dialog"
                title={`Open another database (${MOD}K)`}
                onClick={() => setPicking(true)}
              >
                {shownDatabase ?? '…'}
                <Icon name="down" size={11} />
              </button>
            ) : (
              <span>{shownDatabase ?? '…'}</span>
            )}
            {connection.access === 'read' && (
              <span className="read-only" title="Read-only: writes are refused">
                <Icon name="lock" size={12} /> read-only
              </span>
            )}
          </div>
          <div className="toolbar-group end">
            {backups && (
              <ToolButton
                icon="backup"
                label="Back up and restore"
                onClick={() => setBackingUp(true)}
              />
            )}
            {offersNew && <ToolButton icon="plus" label="New" onClick={() => cover(setCreating)} />}
            {imports && (
              <ToolButton icon="import" label="Import SQL" onClick={() => cover(setImporting)} />
            )}
            <ToolButton
              icon="sql"
              label="New SQL editor"
              shortcut={`${MOD}E`}
              onClick={() => dispatch({ type: 'new-query' })}
            />
            <ToolButton
              icon="console"
              label="Console"
              pressed={consoleOpen}
              onClick={() => setConsoleOpen((c) => !c)}
            />
            <ToolButton
              icon="panel"
              label="Row panel"
              pressed={panel}
              onClick={() => setPanel((p) => !p)}
            />
          </div>
        </header>
        <div className={`body${sidebar ? '' : ' no-sidebar'}${panel ? ' with-panel' : ''}`}>
          {sidebar ? (
            <Sidebar
              tables={tables}
              schemas={tables ? schemasOf(tables, listed) : []}
              schema={schema ?? 'public'}
              onSchema={(chosen) => {
                // A choice made since an import wins over the database it went into, which a
                // refresh that failed left waiting.
                pendingSchema.current = null
                setSchema(chosen)
              }}
              current={current}
              onOpen={(t) => dispatch({ type: 'open-table', schema: t.schema, table: t.name })}
              history={history}
              onHistory={(sql) => dispatch({ type: 'new-query', sql })}
              {...(drops
                ? {
                    menus: {
                      options: dropOptions,
                      onStructure: (t) =>
                        dispatch({
                          type: 'open-table',
                          schema: t.schema,
                          table: t.name,
                          view: 'structure',
                        }),
                      onDrop: (target) =>
                        cover(() => {
                          setDropReread(null)
                          setDropping(target)
                        }),
                    },
                  }
                : {})}
            />
          ) : (
            <div />
          )}
          <main className="content">
            <TabBar
              tabs={tabs.tabs}
              active={tabs.active}
              kinds={kinds}
              onActivate={(id) => dispatch({ type: 'activate', id })}
              onClose={(id) => dispatch({ type: 'close', id })}
            />
            {error && (
              <div className="notice" role="alert">
                {error.message}
              </div>
            )}
            {!tabs.tabs.length && (
              <div className="empty">
                <div>Open a table from the sidebar, or</div>
                <div>
                  Open anything <kbd>{MOD}P</kbd> · New SQL editor <kbd>{MOD}E</kbd>
                  {others && (
                    <>
                      {' '}
                      · Open database <kbd>{MOD}K</kbd>
                    </>
                  )}
                </div>
              </div>
            )}
            {tabs.tabs.map((tab) =>
              tab.kind === 'table' ? (
                <TableTab
                  key={tab.id}
                  id={tab.id}
                  schema={tab.schema}
                  table={tab.table}
                  summary={summaries.get(`${tab.schema}.${tab.table}`)}
                  active={tab.id === tabs.active}
                  view={tab.view ?? 'data'}
                  onView={(view) => dispatch({ type: 'view', id: tab.id, view })}
                />
              ) : (
                <QueryTab
                  key={tab.id}
                  id={tab.id}
                  sql={tab.sql}
                  onChange={(sql) => dispatch({ type: 'edit-sql', id: tab.id, sql })}
                  schema={namespace}
                  defaultSchema={schema ?? 'public'}
                  kind={connection.kind}
                  split={split}
                  active={tab.id === tabs.active}
                  onHistory={() => setHistory(loadHistory(scope))}
                />
              ),
            )}
            {consoleOpen && <ConsolePanel entries={entries} />}
          </main>
          {panel ? (
            <RowPanel row={row && tabs.tabs.some((t) => t.id === row.tab) ? row.row : null} />
          ) : (
            <div />
          )}
        </div>
      </div>
      {picking && (
        <DatabasePicker
          api={api}
          connection={connection.name}
          open={info?.database ?? database}
          onClose={() => setPicking(false)}
          onOpen={(name) => {
            setPicking(false)
            if (name !== database) onDatabase(name)
          }}
        />
      )}
      {backingUp && (
        <BackupDialog
          api={api}
          connection={connection}
          onClose={() => setBackingUp(false)}
          onRestored={() => setRefreshKey((n) => n + 1)}
        />
      )}
      {importing && (
        <ImportOnDemand
          api={api}
          connection={connection}
          database={shownDatabase}
          onClose={() => setImporting(false)}
          onImported={(imported) => {
            // Shown where the file went, as the server lists it once the tables are read again.
            pendingSchema.current = imported
            setRefreshKey((n) => n + 1)
          }}
        />
      )}
      {creating && (
        <CreateOnDemand
          api={api}
          connection={connection}
          schema={schema}
          onClose={() => setCreating(false)}
          onCreated={(made) => {
            // Shown as the server lists it once the tables are read again: empty, but there.
            pendingSchema.current = made
            setRefreshKey((n) => n + 1)
          }}
          onTable={(made, table) =>
            dispatch({ type: 'open-table', schema: made, table, view: 'structure' })
          }
          onEditor={(sql) => dispatch({ type: 'new-query', sql })}
        />
      )}
      {dropping && (
        <DropOnDemand
          api={api}
          connection={connection}
          target={dropping}
          tabs={
            tabs.tabs.filter(
              (t) =>
                t.kind === 'table' &&
                t.schema === dropping.database &&
                (dropping.kind === 'database' || t.table === dropping.name),
            ).length
          }
          onDone={(gone) => dropped(dropping, gone)}
          reread={dropReread}
          onClose={() => setDropping(null)}
        />
      )}
      {quickOpen && tables && (
        <QuickOpen
          tables={tables}
          onClose={() => setQuickOpen(false)}
          onOpen={(t) => {
            setQuickOpen(false)
            dispatch({ type: 'open-table', schema: t.schema, table: t.name })
          }}
        />
      )}
    </WorkspaceContext.Provider>
  )
}
