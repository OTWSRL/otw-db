import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { moveOf, type Address, type Place } from '../address.ts'
import type { Api, Connection } from '../api.ts'
import { MAC, MOD } from '../keys.ts'
import type { Tab } from '../tabs.ts'
import { Icon } from '../ui/icons.tsx'
import { placeOfTab, tabsForSwitch, type View } from '../view.ts'
import { WorkspaceContext, type ShownRow } from './context.ts'
import { ClassicOnDemand } from './ClassicOnDemand.tsx'
import { WorkspaceDialogs } from './Dialogs.tsx'
import { useWorkspaceModel, useWorkspaceValue, type WorkspaceModel } from './model.tsx'
import { ConsolePanel, RowPanel, TabBar, ToolButton } from './Panels.tsx'
import { QueryTab } from './QueryTab.tsx'
import { Sidebar } from './Sidebar.tsx'
import { TableTab } from './TableTab.tsx'

// What the unit tests and the views take from here, as before the model had a file of its own.
export { firstSchema, kindsOf, schemaShown, schemasOf, unlistedAfter } from './model.tsx'

interface Props {
  api: Api
  connection: Connection
  /** One of the server's other databases; null for the connection's own. */
  database: string | null
  /** Opens another database of the server (null: the connection's own) in the workspace's place. */
  onDatabase(database: string | null): void
  onSwitch(): void
  view: View
  /** Shows the workspace in `view`, Classic's at `place`. */
  onView(view: View, place: Place | null): void
  /** Where Classic view is, from the address; null for the server's page. */
  place: Place | null
  /** Goes to a page of Classic view, as a link does; with `replace`, in the current one's place. */
  onPlace(place: Place | null, replace?: boolean): void
  /**
   * Hands the app what to do before the browser moves the address (Back, Forward, an address
   * typed): `hold`, or null to let every move go as it would.
   */
  onHold(hold: HistoryHold | null): void
}

/**
 * Before the browser moves the address to `to`: `go` takes the step, `stay` puts the address
 * back. Classic view asks first where the step would lose work, as its own links do.
 */
export type HistoryHold = (to: Address, go: () => void, stay: () => void) => void

/**
 * A connection's workspace on one of its databases, in the view chosen: its model is here, above
 * both views, so that a switch keeps what it holds (the tables read, the console, staged edits).
 */
export function Workspace({ view, onView, place, onPlace, onHold, ...props }: Props) {
  const model = useWorkspaceModel(props)
  const { work, tabs, guard, unask, settle } = model
  const { connection, database } = props

  /** To Classic, at the table in front; to Tabbed, with a tab for each table with edits. */
  const switchTo = (next: View, at: Place | null) =>
    model.guard('switch', () => {
      if (next === 'tabbed') tabs.set(tabsForSwitch(tabs.state(), at, work.staged()))
      onView(next, next === 'classic' ? at : null)
    })

  useEffect(() => {
    // Classic view holds the browser's moves (Back, Forward, an address typed) as its links are:
    // what a move does is read against where the page is, so the hold is handed over again each
    // time that changes. Tabbed view's Back goes as it always has: nothing is held.
    if (view !== 'classic') return
    onHold((to, go, stay) => {
      // First, so what a cell's editor holds is counted, or goes along where edits are kept.
      settle()
      const step = moveOf(
        { connection: connection.name, database, ...(place ? { place } : {}) },
        to,
      )
      if (step) guard(step, go, stay)
      else {
        // Nothing of this page goes: a question of an earlier move, still open, goes instead.
        unask()
        go()
      }
    })
    return () => onHold(null)
  }, [view, onHold, connection.name, database, place, guard, unask, settle])

  if (view === 'classic') {
    return (
      <ClassicOnDemand
        model={model}
        place={place}
        onPlace={onPlace}
        onDatabase={(database) => model.guard('leave', () => props.onDatabase(database))}
        onSwitch={() => model.guard('leave', props.onSwitch)}
        onTabbed={() => switchTo('tabbed', place)}
      />
    )
  }
  return (
    <TabbedWorkspace
      model={model}
      onDatabase={props.onDatabase}
      onSwitch={props.onSwitch}
      onClassic={(at) => switchTo('classic', at)}
    />
  )
}

/** The Tabbed view: toolbar, sidebar, tabs, row panel and console. */
function TabbedWorkspace({
  model,
  onDatabase,
  onSwitch,
  onClassic,
}: {
  model: WorkspaceModel
  onDatabase(database: string | null): void
  onSwitch(): void
  /** Switches to Classic view, at this place. */
  onClassic(place: Place): void
}) {
  const { connection, others, backups, imports, drops, info, tables, error, schema } = model
  const { covered, setQuickOpen, setPicking, refresh, filter, frameRef } = model
  const kept = model.tabs
  const tabs = useSyncExternalStore(kept.subscribe, kept.state)
  const dispatch = kept.dispatch
  /** The row the panel shows, and the tab it is from: it shows none once that tab has closed. */
  const [row, setRow] = useState<{ tab: string; row: ShownRow } | null>(null)
  const [sidebar, setSidebar] = useState(true)
  const [panel, setPanel] = useState(false)
  const [consoleOpen, setConsoleOpen] = useState(false)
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
        else if (mod && !event.shiftKey && key === 'r') refresh()
        else if (mod && key === 'f' && activeTab?.kind === 'table') filter()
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
  }, [activeTab, others, covered, setQuickOpen, setPicking, refresh, filter, dispatch])

  const showRow = useCallback(
    (tab: string, shown: ShownRow | null) => setRow(shown && { tab, row: shown }),
    [],
  )
  const value = useWorkspaceValue(model, showRow)
  const tag = connection.tag ? `tag-${connection.tag}` : ''
  const current =
    activeTab?.kind === 'table' ? { schema: activeTab.schema, table: activeTab.table } : null
  const shownDatabase = model.shownDatabase

  return (
    <WorkspaceContext.Provider value={value}>
      {/*
        Nothing behind the import or the New dialog is reached while it is open, by Tab or from
        the browser's own bar: Connections there takes the workspace away, and an open import
        or a create that runs with it.
      */}
      <div ref={frameRef} className="workspace" inert={covered}>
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
              onClick={model.refresh}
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
                onClick={() => model.setPicking(true)}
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
                onClick={() => model.setBackingUp(true)}
              />
            )}
            {model.offersNew && (
              <ToolButton
                icon="plus"
                label="New"
                onClick={() => model.cover(() => model.setCreating({ schema }))}
              />
            )}
            {imports && (
              <ToolButton
                icon="import"
                label="Import SQL"
                onClick={() => model.cover(() => model.setImporting(true))}
              />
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
            <ToolButton
              icon="classic"
              label="Classic view"
              onClick={() => onClassic(placeOfTab(activeTab, schema))}
            />
          </div>
        </header>
        <div className={`body${sidebar ? '' : ' no-sidebar'}${panel ? ' with-panel' : ''}`}>
          {sidebar ? (
            <Sidebar
              tables={tables}
              schemas={tables ? model.schemasShown : []}
              schema={schema ?? 'public'}
              onSchema={model.chooseSchema}
              current={current}
              onOpen={(t) => dispatch({ type: 'open-table', schema: t.schema, table: t.name })}
              history={model.history}
              onHistory={(sql) => dispatch({ type: 'new-query', sql })}
              {...(drops
                ? {
                    menus: {
                      options: model.dropOptions,
                      onStructure: (t) =>
                        dispatch({
                          type: 'open-table',
                          schema: t.schema,
                          table: t.name,
                          view: 'structure',
                        }),
                      onDrop: (target) =>
                        model.cover(() => {
                          model.setDropReread(null)
                          model.setDropping(target)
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
              kinds={model.kinds}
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
                  summary={model.summaries.get(`${tab.schema}.${tab.table}`)}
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
                  schema={model.namespace}
                  defaultSchema={schema ?? 'public'}
                  kind={connection.kind}
                  split={model.split}
                  active={tab.id === tabs.active}
                  onHistory={model.readHistory}
                />
              ),
            )}
            {consoleOpen && <ConsolePanel entries={model.entries} />}
          </main>
          {panel ? (
            <RowPanel row={row && tabs.tabs.some((t) => t.id === row.tab) ? row.row : null} />
          ) : (
            <div />
          )}
        </div>
      </div>
      <WorkspaceDialogs
        model={model}
        onDatabase={onDatabase}
        onTable={(made, table) =>
          dispatch({ type: 'open-table', schema: made, table, view: 'structure' })
        }
        onEditor={(sql) => dispatch({ type: 'new-query', sql })}
        onQuickOpen={(t) => dispatch({ type: 'open-table', schema: t.schema, table: t.name })}
        dropTabs={(dropping) => tabsShowing(tabs.tabs, dropping.database, dropping.name)}
      />
    </WorkspaceContext.Provider>
  )
}

/** How many of `tabs` show a table of `database`: `name`, or any where it is a database's drop. */
function tabsShowing(tabs: readonly Tab[], database: string, name: string | undefined): number {
  return tabs.filter(
    (t) => t.kind === 'table' && t.schema === database && (name === undefined || t.table === name),
  ).length
}
