import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { samePage, type Place } from '../address.ts'
import { shown, shownLines } from '../clean.ts'
import { MAC } from '../keys.ts'
import { Icon } from '../ui/icons.tsx'
import { NamesContext, WorkspaceContext, type NamesShown } from '../workspace/context.ts'
import type { ClassicProps } from '../workspace/ClassicOnDemand.tsx'
import { useLeavingWarning } from '../workspace/DialogOnDemand.tsx'
import { WorkspaceDialogs } from '../workspace/Dialogs.tsx'
import type { DropTarget } from '../workspace/DropDialog.tsx'
import { useWorkspaceValue, type WorkspaceModel } from '../workspace/model.tsx'
import { ConsolePanel } from '../workspace/Panels.tsx'
import { Crumbs, kindWord, PlaceLink } from './Crumbs.tsx'
import { Navigation } from './Navigation.tsx'
import {
  DatabaseOperations,
  DatabaseStructure,
  LevelTabs,
  NotListed,
  ServerDatabases,
  SqlPage,
  Unread,
} from './Pages.tsx'
import {
  dropTakesPage,
  initialSql,
  levelOf,
  pageOf,
  placeAfterClose,
  placeAfterDatabaseGone,
  placeAt,
  placeTabs,
  schemaWord,
  tabsOf,
  type LevelTab,
  type Offers,
} from './place.ts'
import { TablePage } from './TablePage.tsx'

/** Classic's grid has no row panel: what it selects is shown nowhere else. */
const NO_ROW_PANEL = () => {}

/**
 * Every name from the database as Classic shows it, in its own parts and in those it shares with
 * Tabbed view: on one line, nothing in it that hides or turns it, bounded.
 */
const CLEANED: NamesShown = {
  name: (text) => shown(text, 1_000),
  lines: (text) => shownLines(text, 20_000),
}

/**
 * Classic view: a server a page at a time, in OTW DB's own look. The navigation on the left, the
 * breadcrumb and the level's tabs on top, the page, and the console docked at the bottom. It runs
 * the workspace's model, as Tabbed view does: the same tables, the same dialogs, the same staged
 * edits and their review.
 */
export function Classic({ model, place, onPlace, onDatabase, onSwitch, onTabbed }: ClassicProps) {
  const { connection, covered, work, others } = model
  const { setAftermath, onArrived, chooseSchema, frameRef, guard, questionOpen } = model
  const { setQuickOpen, setPicking, refresh, filter } = model
  const main = useRef<HTMLElement>(null)
  /** The page's keys do nothing while a question is open, or any dialog is over the page. */
  const held = useCallback(() => questionOpen() || dialogOver(main.current), [questionOpen])
  const filterBox = useRef<HTMLInputElement>(null)
  /** The database New just made a table in: the page goes to the table, not to the database. */
  const madeTableIn = useRef<string | null>(null)
  /**
   * The table New just made, the catalog read before it, and the workspace's error then: until
   * the catalog is read again, the page waits; where that read fails, it says so.
   */
  const [made, setMade] = useState<{
    place: Place
    before: WorkspaceModel['tables']
    error: WorkspaceModel['error']
  } | null>(null)
  if (made && made.before !== model.tables) setMade(null)
  /** The read after New failed: whether the server lists the table isn't known. */
  const unread = made !== null && model.error !== null && model.error !== made.error
  useEffect(() => {
    // No arrival comes of that read: an import into the database later goes there as any does.
    if (unread) madeTableIn.current = null
  }, [unread])
  const offers: Offers = {
    // Only a viewer who may write: a read viewer's import would be refused.
    imports: model.imports && connection.access === 'write',
    creates: model.offersNew,
    backups: model.backups,
    drops: model.drops,
  }
  const level = levelOf(place)
  // A page of what the server doesn't list (a table dropped, an address typed) has no tabs: it
  // says so, and leads up. Until the catalog says whether it lists it, the page says it loads.
  // A table New just made: the catalog read before it doesn't list it yet, which says nothing.
  const madeHere = made !== null && samePage(made.place, place)
  const listed = madeHere ? null : isListed(model, place)
  const tabs = listed === true ? tabsOf(level, offers) : []
  const page = pageOf(place, offers)

  /**
   * Goes to a page, as a link does. A move to another place closes the SQL tab of this one: while
   * its Go runs, that asks first.
   */
  const go = useCallback(
    (next: Place | null, replace = false) => {
      if (samePage(next, place)) onPlace(next, replace)
      else guard('page', () => onPlace(next, replace))
    },
    [place, onPlace, guard],
  )

  useEffect(() => {
    // The schema the drop menus are read for, and the editors complete in, is the place's.
    if (place?.schema) chooseSchema(place.schema)
  }, [place?.schema, chooseSchema])

  useLayoutEffect(() => {
    // After a drop, the place moves up to where what remains is: as Tabbed's tabs close.
    setAftermath({
      open: () => placeTabs(place),
      close: (closed) => {
        const next = placeAfterClose(place, closed)
        if (next !== place) onPlace(next, true)
      },
      databaseGone: (database) => {
        const next = placeAfterDatabaseGone(place, database)
        if (next !== place) onPlace(next, true)
      },
    })
    // After Import or New, the database as the server lists it, where the place isn't in it yet:
    // a move like any, which asks first where it would stop a run. Not after a table New made,
    // which the page went to, or stayed away from, already.
    onArrived((schema) => {
      const made = madeTableIn.current
      madeTableIn.current = null
      if (made !== null && made.toLowerCase() === schema.toLowerCase()) return
      if (place?.schema !== schema) go(placeAt(schema, null, null))
    })
  }, [place, onPlace, setAftermath, onArrived, go])
  useLayoutEffect(
    () => () => {
      setAftermath(null)
      onArrived(null)
    },
    [setAftermath, onArrived],
  )

  // Staged edits are kept while the workspace is: a reload would lose them, so it asks first.
  const changes = useSyncExternalStore(work.subscribe, work.changes)
  useLeavingWarning(changes > 0)

  const { asking } = model
  useLayoutEffect(() => {
    // A question asked over ⌘P or the database picker (by the browser's Back, say) stands alone:
    // they close under it.
    if (!asking) return
    setQuickOpen(false)
    setPicking(false)
  }, [asking, setQuickOpen, setPicking])

  const placeKey = JSON.stringify([place?.schema ?? null, place?.table ?? null])
  const answered = asking === null
  useEffect(() => {
    // A link that went with the page it was on leaves the focus nowhere: the page takes it. So
    // does a Refresh on a page of what the server didn't list, once it lists it: the page it was
    // on is gone, and the table's own takes its place. And so does Back from a SQL tab, whose
    // editor had it: the tab is kept, hidden, and the editor with it. And a question answered
    // that closed ⌘P or the picker, which had it.
    const root = (main.current?.getRootNode() ?? document) as Document | ShadowRoot
    const focused = root.activeElement as HTMLElement | null
    if (
      !focused ||
      focused === document.body ||
      !focused.isConnected ||
      !focused.getClientRects().length
    ) {
      main.current?.focus({ preventScroll: true })
    }
  }, [placeKey, page, listed, answered])

  const sqlPlace = placeAt(place?.schema ?? null, place?.table ?? null, 'sql')

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // No shortcut leaves a dialog that is over the workspace: an import or a New runs in it.
      if (event.defaultPrevented || covered) return
      const mod = MAC ? event.metaKey : event.ctrlKey
      const key = event.key.toLowerCase()
      const shortcut = (() => {
        if (mod && key === 'e') return () => onPlace(sqlPlace)
        if (mod && key === 'p') return () => setQuickOpen(true)
        if (mod && key === 'k' && others) return () => setPicking(true)
        if (mod && !event.shiftKey && key === 'r') return refresh
        // On a SQL tab ⌘F is the editor's own search.
        if (mod && key === 'f' && page !== 'sql') {
          return level === 'table' ? filter : () => filterBox.current?.focus()
        }
        return null
      })()
      if (!shortcut) return
      event.preventDefault()
      // Behind any other dialog (⌘P, the picker, Back up and restore, a review) it does nothing:
      // what it opens or moves is behind that dialog.
      if (!held()) shortcut()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  /** Opens a dialog over the workspace, the focus to go back to its opener, or beside it. */
  const cover = (open: () => void) => model.cover(open, besides(main.current))
  const openDrop = (target: DropTarget) => {
    // Where the focus goes after the dialog, read as it's asked for: a question before it has the
    // focus once the dialog opens, and takes nothing of where it goes back to, or beside.
    const root = (main.current?.getRootNode() ?? document) as Document | ShadowRoot
    const opener = root.activeElement as HTMLElement | null
    const back = [opener, ...besides(main.current)(opener)].filter((e): e is HTMLElement => !!e)
    const open = () =>
      model.cover(
        () => {
          model.setDropReread(null)
          model.setDropping(target)
        },
        () => back,
      )
    // A drop that takes the page stops the Go its SQL tab runs: that is asked first, as a move
    // to another page asks, before the dialog opens. Only once the drop has run does it stop, so
    // the question says that, and goes on to the dialog.
    if (!dropTakesPage(place, target)) return open()
    // A table, a view or a database: an emptying takes no page.
    const what = target.kind
    guard('page', open, undefined, {
      title: `Drop this ${what}?`,
      confirm: 'Continue',
      when: `if the ${what} is dropped`,
    })
  }
  /** New, for a database (null) or in one; `start` its Table form, where the login may. */
  const openNew = (schema: string | null, start?: 'table') =>
    cover(() => model.setCreating({ schema, ...(start ? { start } : {}) }))
  const openDialog = (dialog: NonNullable<LevelTab['dialog']>) => {
    if (dialog === 'import') cover(() => model.setImporting(true))
    else if (dialog === 'new') openNew(place?.schema ?? null)
    else {
      const root = (main.current?.getRootNode() ?? document) as Document | ShadowRoot
      backupOpener.current = root.activeElement as HTMLElement | null
      model.setBackingUp(true)
    }
  }
  // Back up and restore takes no hold of the focus: it goes back to its tab once it closes.
  const backupOpener = useRef<HTMLElement | null>(null)
  const makesTablesIn = useTablesMadeIn(model)
  const { backingUp } = model
  useEffect(() => {
    if (backingUp) return
    const opener = backupOpener.current
    backupOpener.current = null
    if (!opener) return
    // The browser's Back may have moved the page under it meanwhile: its tab gone, the page
    // takes the focus.
    if (opener.isConnected && opener.getClientRects().length) opener.focus()
    else main.current?.focus({ preventScroll: true })
  }, [backingUp])

  const value = useWorkspaceValue(model, NO_ROW_PANEL, held)
  const elsewhere = work
    .staged()
    .filter((t) => t.schema !== place?.schema || t.table !== place?.table)
  const name = place?.table ?? place?.schema ?? connection.label
  const levelName =
    level === 'server'
      ? 'Server'
      : level === 'schema'
        ? schemaWord(connection.kind)
        : kindWord(model.summaries.get(`${place!.schema}.${place!.table}`)?.kind)
  // The page's name as its tab says it, whether the tabs show (a page the server doesn't list
  // shows none): never the address's word for it.
  const pageLabel = tabsOf(level, offers).find((t) => t.id === page)?.label ?? page

  return (
    <NamesContext.Provider value={CLEANED}>
      <WorkspaceContext.Provider value={value}>
        <div ref={frameRef} className="classic" inert={covered}>
          <Navigation
            model={model}
            place={place}
            go={go}
            onConnections={onSwitch}
            onTabbed={onTabbed}
            onNew={openNew}
            filterBox={filterBox}
            makesTablesIn={makesTablesIn}
          />
          <div className="classic-main">
            <header className="classic-head">
              <Crumbs model={model} place={place} go={go} />
            </header>
            {tabs.length > 0 && (
              <LevelTabs
                model={model}
                place={place}
                go={go}
                tabs={tabs}
                page={page}
                label={`${levelName} pages`}
                onDialog={openDialog}
              />
            )}
            {model.error && (
              <div className="notice" role="alert">
                {shownLines(model.error.message, 2_000)}
              </div>
            )}
            {elsewhere.length > 0 && (
              <div className="classic-staged" role="status">
                Staged and not committed:{' '}
                {elsewhere.map((t, i) => (
                  <span key={JSON.stringify([t.schema, t.table])}>
                    {i > 0 && ' · '}
                    <PlaceLink model={model} place={placeAt(t.schema, t.table, null)} go={go}>
                      {shown(`${t.schema}.${t.table}`, 400)}
                    </PlaceLink>{' '}
                    ({t.changes === 1 ? '1 change' : `${t.changes} changes`})
                  </span>
                ))}
              </div>
            )}
            <main
              ref={main}
              className="classic-page"
              tabIndex={-1}
              aria-label={`${pageLabel}: ${shown(name, 200)}`}
            >
              <h1 className="visually-hidden">
                {pageLabel} · {levelName} {shown(name, 200)}
              </h1>
              {listed === false ? (
                <NotListed model={model} place={place} go={go} />
              ) : madeHere && unread ? (
                <Unread model={model} />
              ) : listed === null ? (
                // The catalog isn't read yet: no row is asked for of a table it may not list.
                <p className="classic-page-body muted">Loading…</p>
              ) : level === 'table' ? (
                <TablePage
                  key={placeKey}
                  model={model}
                  place={place}
                  go={go}
                  page={page}
                  onDrop={openDrop}
                />
              ) : (
                <LevelBody key={placeKey} model={model} place={place} page={page}>
                  {level === 'server' && page === 'databases' && (
                    <ServerDatabases model={model} place={place} go={go} onDatabase={onDatabase} />
                  )}
                  {level === 'schema' && page === 'structure' && (
                    <DatabaseStructure model={model} place={place} go={go} onDrop={openDrop} />
                  )}
                  {level === 'schema' && page === 'operations' && (
                    <DatabaseOperations
                      model={model}
                      place={place}
                      go={go}
                      onDrop={openDrop}
                      onNew={openNew}
                    />
                  )}
                </LevelBody>
              )}
            </main>
            <ConsoleDock model={model} />
          </div>
        </div>
        <WorkspaceDialogs
          model={model}
          onDatabase={onDatabase}
          onTable={(database, table) => {
            const there = placeAt(database, table, 'structure')
            madeTableIn.current = database
            setMade({ place: there, before: model.tables, error: model.error })
            go(there)
          }}
          tablesUnread={unread}
          onEditor={(sql) => {
            // After what was written there, and on this page's own SQL tab: nothing is lost, no run
            // stops. New's statements name their database in full, so they run right from any page.
            model.sqlTexts.add(sqlPlace, sql, initialSql(connection.kind, sqlPlace))
            go(sqlPlace)
          }}
          onQuickOpen={(t) => go(placeAt(t.schema, t.name, null))}
          // Classic shows one page, no tabs: the dialog says nothing of tabs that close.
          dropTabs={() => 0}
          reread={(reread) => (reread?.read ? { ...reread, closed: [] } : reread)}
          // Into the database the page is of, as its Import tab says; the server's page, the
          // connection's own.
          importInto={place?.schema ?? model.shownDatabase}
        />
      </WorkspaceContext.Provider>
    </NamesContext.Provider>
  )
}

const NOWHERE: ReadonlySet<string> = new Set()

/**
 * The databases the login may make a table in, as New's own lists say (by its grants: CREATE
 * there), read where New is offered, on open and at each Refresh; none until they are read, and
 * where they can't be. The tree offers New under those alone: New opens on its Table form there.
 */
function useTablesMadeIn(model: WorkspaceModel): ReadonlySet<string> {
  const { api, connection, offersNew, refreshKey } = model
  const [made, setMade] = useState<ReadonlySet<string>>(NOWHERE)
  useEffect(() => {
    if (!offersNew) return
    let current = true
    api.createOptions(connection.name, true).then(
      ({ may, lists }) => {
        if (!current) return
        const where = may.table && lists ? lists.databases : []
        setMade(new Set(where.filter((d) => d.privileges.includes('CREATE')).map((d) => d.name)))
      },
      () => current && setMade(NOWHERE),
    )
    return () => {
      current = false
    }
  }, [api, connection.name, offersNew, refreshKey])
  return offersNew ? made : NOWHERE
}

/**
 * Whether the server lists what the place shows: its schema, and its table; null until the
 * catalog is read. The server's own page is always there.
 */
function isListed(model: WorkspaceModel, place: Place | null): boolean | null {
  if (!place?.schema) return true
  if (model.tables === null) return null
  if (!model.schemasShown.includes(place.schema)) return false
  return !place.table || model.summaries.has(`${place.schema}.${place.table}`)
}

/** A server's or a database's page; its SQL tab, once opened, kept while it is shown. */
function LevelBody({
  model,
  place,
  page,
  children,
}: {
  model: WorkspaceModel
  place: Place | null
  page: string
  children: ReactNode
}) {
  const [sqlOpened, setSqlOpened] = useState(page === 'sql')
  if (page === 'sql' && !sqlOpened) setSqlOpened(true)
  return (
    <>
      {page !== 'sql' && children}
      {sqlOpened && <SqlPage model={model} place={place} active={page === 'sql'} />}
    </>
  )
}

/** The console, docked: a bar that says what ran last, and opens on every statement run. */
function ConsoleDock({ model }: { model: WorkspaceModel }) {
  const [open, setOpen] = useState(false)
  const { entries } = model
  const last = entries.at(-1)
  return (
    <div className={`classic-console${open ? ' open' : ''}`}>
      {open && <ConsolePanel entries={entries} />}
      <button
        type="button"
        className="classic-console-bar"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="console" size={13} />
        <span>Console</span>
        <span className={`classic-console-last${last?.error ? ' failed' : ''}`}>
          {last
            ? `${entries.length.toLocaleString()} run · last: ${shown(last.statement, 160)}`
            : 'Nothing run yet'}
        </span>
        <Icon name={open ? 'down' : 'chevron'} size={11} />
      </button>
    </div>
  )
}

/**
 * Whether a dialog is open over the page or in it: any modal one (a question, a review, ⌘P, the
 * picker, Back up and restore), found where the page is, in a host's shadow root too.
 */
function dialogOver(page: HTMLElement | null): boolean {
  const root = (page?.getRootNode() ?? document) as Document | ShadowRoot
  return root.querySelector('[aria-modal="true"]') !== null
}

/**
 * Where the focus goes after a dialog when what opened it is gone: the row after its row, else
 * the one before, else the page.
 */
function besides(page: HTMLElement | null) {
  return (opener: HTMLElement | null): HTMLElement[] => {
    const row = opener?.closest<HTMLElement>('.classic-row')
    const rows = row?.parentElement ? [...row.parentElement.children] : []
    const at = row ? rows.indexOf(row) : -1
    return [
      rows[at + 1]?.querySelector<HTMLElement>('a, button'),
      at > 0 ? rows[at - 1]?.querySelector<HTMLElement>('a, button') : null,
      page,
    ].filter((element): element is HTMLElement => !!element)
  }
}
