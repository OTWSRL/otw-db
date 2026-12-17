import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { CreateOptions } from '@otwdesign/db-core'
import { storageScope } from '../address.ts'
import { ApiError, type Api, type Connection, type ServerInfo, type TableSummary } from '../api.ts'
import { loadHistory } from '../history.ts'
import type { Tab } from '../tabs.ts'
import type { LogEntry, ShownRow, Workspace as WorkspaceValue } from './context.ts'
import type { DropTarget, Gone, Reread } from './DropDialog.tsx'
import { keepSqlTexts, keepTabs } from './kept.ts'
import { rowNeighbours, type MenuOptions } from './Sidebar.tsx'
import { createWork, whatGoes, type Closed, type WhatGoes } from './work.ts'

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
 * A schema asked to be shown (a database just made, or imported into) as the server lists it,
 * ignoring case as a server with `lower_case_table_names` may; undefined where it lists none such.
 */
function listedAs(schemas: readonly string[], asked: string): string | undefined {
  return (
    schemas.find((s) => s === asked) ?? schemas.find((s) => s.toLowerCase() === asked.toLowerCase())
  )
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
    const asked = listedAs(schemas, pending)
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
export function rereadOf(
  { target, gone }: Pick<Dropped, 'target' | 'gone'>,
  tabs: readonly Tab[],
  tables: readonly TableSummary[],
  listed: readonly string[] | undefined,
): { listed: boolean; close: string[] } {
  if (gone.what !== 'unknown') return { listed: gone.what !== 'all', close: [] }
  const found = unlistedAfter(target, tabs, tables, listed)
  return { listed: found.listed, close: found.tables }
}

/**
 * What a drop the server answered took, for the tabs and pages that show it: a table or view, a
 * database whole, or a database but what it kept. Null where it took nothing (none, an emptying,
 * or an answer lost, which the sidebar read again decides: `rereadOf`).
 */
export function closedBy(target: DropTarget, gone: Gone): Closed | null {
  if (target.kind === 'empty') return null
  if (target.kind === 'database') {
    if (gone.what === 'all') return { schema: target.database }
    return gone.what === 'part' ? { schema: target.database, keep: gone.keep } : null
  }
  return target.name !== undefined && gone.what === 'all'
    ? { schema: target.database, tables: [target.name] }
    : null
}

/**
 * What Classic view shows of the tables, told what a drop took. The model decides what is gone,
 * the same way whichever view shows it, and closes Tabbed's tabs of it; the view moves its page.
 */
interface Aftermath {
  /** The table Classic's page shows, as a tab. */
  open(): readonly Tab[]
  /** What a drop took, or what the sidebar read again after one no longer lists. */
  close(closed: Closed): void
  /** A database a drop took whole, or the sidebar read again after one no longer lists. */
  databaseGone(database: string): void
}

const NO_AFTERMATH: Aftermath = { open: () => [], close: () => {}, databaseGone: () => {} }

/**
 * A question's own words, where its step stops nothing itself but leads on to what may (Classic's
 * Drop, which would take the page): its title, its confirm button, and when the page's runs stop.
 */
export interface AskingWords {
  title: string
  confirm: string
  /** As "if the table is dropped". */
  when: string
}

/** A question asked before a step that would lose work: what it loses, and the step. */
export interface Asking {
  /** The question's own number: one asked anew, even of the same step, is another question. */
  id: number
  step: 'switch' | 'page' | 'leave'
  goes: WhatGoes
  then(): void
  /** What staying does, where it puts something back: the address the browser moved. */
  stay?(): void
  /** Its own words; without them, it asks as its step does. */
  words?: AskingWords
}

interface ModelProps {
  api: Api
  connection: Connection
  /** One of the server's other databases; null for the connection's own. */
  database: string | null
}

/**
 * A connection's workspace on one of its databases, whichever view shows it: what the server
 * says of it (its tables, the schemas, what the login may make and drop), the dialogs open over
 * it, the console, and what a drop leaves. Both views run it; each lays it out its own way.
 */
export function useWorkspaceModel({ api: connectionApi, connection, database }: ModelProps) {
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
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [quickOpen, setQuickOpen] = useState(false)
  const [picking, setPicking] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [importing, setImporting] = useState(false)
  /** What the login may make, as create-options last said; null until it has, or where it can't. */
  const [makes, setMakes] = useState<CreateOptions | null>(null)
  /**
   * The New dialog, the database a new table goes in where the login may make one there, and,
   * opened for that database, to start on its Table form.
   */
  const [creating, setCreating] = useState<{ schema: string | null; start?: 'table' } | null>(null)
  /** What the sidebar's menus may offer in the database shown, as drop-options last said. */
  const [dropOptions, setDropOptions] = useState<MenuOptions | null>(null)
  /** What the Drop dialog is open for. */
  const [dropping, setDropping] = useState<DropTarget | null>(null)
  /** The sidebar as read again after the drop the dialog shows; null until it has been. */
  const [dropReread, setDropReread] = useState<Reread | null>(null)
  /** A step that would lose work, asked about first. */
  const [asking, setAsking] = useState<Asking | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [filterKey, setFilterKey] = useState(0)
  const [history, setHistory] = useState(() => loadHistory(scope))
  const [work] = useState(createWork)
  /** Tabbed view's tabs and Classic's SQL texts, kept whichever view shows, and saved. */
  const [tabs] = useState(() => keepTabs(scope, work))
  const [sqlTexts] = useState(() => keepSqlTexts(scope))
  /** The view's own frame, which dialogs make inert and whose root holds the focus. */
  const frame = useRef<HTMLDivElement>(null)
  /**
   * A schema to show once the tables are read again: a database just made, or imported into. It
   * waits through a refresh that fails, for the next that works, unless one is chosen meanwhile.
   */
  const pendingSchema = useRef<string | null>(null)
  /** Told the schema asked for once the server lists it: Classic goes there. */
  const arrived = useRef<((schema: string) => void) | null>(null)
  /** The pending schema is one a dialog asked for (Import, New), not a drop's way back home. */
  const announced = useRef(false)
  /** What had the focus when Import SQL or New was opened. */
  const dialogOpener = useRef<HTMLElement | null>(null)
  /** Where the focus goes instead where that is gone: the rows beside a sidebar row's ⋯. */
  const dialogNeighbours = useRef<HTMLElement[]>([])
  /** A drop the server answered, or whose answer was lost: the next read of the tables is told. */
  const droppedNow = useRef<Dropped | null>(null)
  /** What the view shows, told what a drop took. */
  const aftermath = useRef<Aftermath>(NO_AFTERMATH)
  /** The question open now: whatever ends it ends it once, and its step or its staying is told. */
  const asked = useRef<Asking | null>(null)
  /** How many questions were asked: each one's number. */
  const questions = useRef(0)
  /**
   * A dialog of its own is over the workspace, which takes no keys meanwhile, and nothing behind
   * it is reached: a question about a step too, which nothing else may take the place of.
   */
  const covered = importing || creating !== null || dropping !== null || asking !== null
  /** `covered` as of the last render, for what asks between renders (`guard`). */
  const coveredNow = useRef(covered)
  useLayoutEffect(() => {
    coveredNow.current = covered
  }, [covered])
  /** Where the view's frame is: the ref it puts on it. */
  const frameRef = useCallback((element: HTMLDivElement | null) => {
    frame.current = element
  }, [])
  /** The schema to show once the tables are read again: a database just made, or imported into. */
  const pend = useCallback((asked: string) => {
    pendingSchema.current = asked
    announced.current = true
  }, [])
  /** Shows `chosen`: a choice made since an import wins over where the import went. */
  const chooseSchema = useCallback((chosen: string) => {
    // A choice made since an import wins over the database it went into, which a refresh that
    // failed left waiting.
    pendingSchema.current = null
    announced.current = false
    setSchema(chosen)
  }, [])
  /**
   * Asks `next`, or nothing. A question that goes unanswered, another in its place, ends as
   * staying does: nothing it asked about was taken, and the browser's address goes back too.
   */
  const ask = useCallback((next: Asking | null) => {
    const open = asked.current
    asked.current = next
    setAsking(next)
    if (open && open !== next) open.stay?.()
  }, [])
  /** Ends the question open, if one is, as staying: the step it asked about isn't taken. */
  const unask = useCallback(() => ask(null), [ask])
  /**
   * Keeps what a cell's editor holds, as leaving the cell does, and at once: a move the browser
   * made takes the focus from no cell, so what was typed would be counted by no question, and
   * kept by no move that keeps edits.
   */
  const settle = useCallback(() => {
    const root = (frame.current?.getRootNode() ?? document) as Document | ShadowRoot
    const editor = root.activeElement
    if (editor instanceof HTMLElement && editor.matches('.cell-editor'))
      flushSync(() => editor.blur())
  }, [])
  /** Whether a question is open now, read when it's asked: between renders too. */
  const questionOpen = useCallback(() => asked.current !== null, [])
  /** The answer to the question open: its step, or staying. */
  const answer = useCallback((step: boolean) => {
    const open = asked.current
    if (!open) return
    asked.current = null
    setAsking(null)
    if (step) open.then()
    else open.stay?.()
  }, [])
  useEffect(
    () => () => {
      // The workspace gone with a question open (signed out, say): it ends as staying.
      const open = asked.current
      asked.current = null
      open?.stay?.()
    },
    [],
  )
  /** Tells `told` the schema asked for once the server lists it, until it is told nothing. */
  const onArrived = useCallback((told: ((schema: string) => void) | null) => {
    arrived.current = told
  }, [])
  /** What the view shows, told what a drop took. */
  const setAftermath = useCallback((told: Aftermath | null) => {
    aftermath.current = told ?? NO_AFTERMATH
  }, [])

  /** Closes what a drop took: Tabbed's tabs, Classic's page and SQL texts, the edits kept. */
  const closeTables = useCallback(
    (closed: Closed) => {
      tabs.dispatch({ type: 'close-tables', ...closed })
      sqlTexts.forgetClosed(closed)
      aftermath.current.close(closed)
      work.forgetClosed(closed)
    },
    [tabs, sqlTexts, work],
  )

  useEffect(() => {
    let current = true
    Promise.all([api.info(connection.name), api.catalog(connection.name)]).then(
      ([i, { tables: t, schemas, sqlMode: mode }]) => {
        if (!current) return
        const pending = pendingSchema.current
        const told = announced.current
        pendingSchema.current = null
        announced.current = false
        setInfo(i)
        setTables(t)
        setListed(schemas)
        setSqlMode(mode ?? null)
        setError(null)
        setSchema((s) => schemaShown(s, t, i.database, schemas, pending))
        const asked = pending ? listedAs(schemasOf(t, schemas), pending) : undefined
        if (asked !== undefined && told) arrived.current?.(asked)
        const after = droppedNow.current
        droppedNow.current = null
        if (!after) return
        const open = [...tabs.state().tabs, ...aftermath.current.open()]
        const { listed: there, close } = rereadOf(after, open, t, schemas)
        // Where what the statement did isn't known, what the sidebar no longer lists is gone: its
        // tabs close, as after a drop that ran, and the focus goes beside its row.
        if (close.length) closeTables({ schema: after.target.database, tables: close })
        if (!there && after.target.kind !== 'database') dialogOpener.current = null
        if (!there && after.target.kind === 'database') {
          aftermath.current.databaseGone(after.target.database)
        }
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
  }, [api, connection.name, refreshKey, closeTables, tabs])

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

  /**
   * Opens a dialog that covers the workspace, the focus to go back where it was after; where that
   * is gone by then, to the first of `neighbours` still there (the rows beside a sidebar row's ⋯).
   */
  const cover = (
    open: () => void,
    neighbours: (opener: HTMLElement | null) => HTMLElement[] = rowNeighbours,
  ) => {
    // In a shadow root the document's active element is the host: ask the root itself.
    const root = (frame.current?.getRootNode() ?? document) as Document | ShadowRoot
    dialogOpener.current = root.activeElement as HTMLElement | null
    dialogNeighbours.current = neighbours(dialogOpener.current)
    open()
  }

  /**
   * After a drop the server answered, or whose answer was lost: the sidebar is read again, and the
   * tabs of what is gone close, their saved state with them. After a database that went, the
   * sidebar moves to the connection's own. Where what the statement did isn't known, the read
   * decides (`rereadOf`).
   */
  const dropped = (target: DropTarget, gone: Gone) => {
    const closed = closedBy(target, gone)
    if (closed) closeTables(closed)
    if (target.kind === 'database' && gone.what === 'all') {
      aftermath.current.databaseGone(target.database)
      pendingSchema.current = info?.database || null
      announced.current = false
    } else if (closed && target.kind !== 'database') {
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

  /**
   * Takes `step` now, or asks first where it would lose work; `stay` is told if they stay, and
   * `words`, where given, are the question's. The same function for the workspace's life: what
   * the views do with it needn't be done again.
   */
  const guard = useCallback(
    (step: Asking['step'], then: () => void, stay?: () => void, words?: AskingWords) => {
      const goes = whatGoes(work, step)
      if (!goes) {
        // A question still open (the browser moved on meanwhile) is of a step not taken now.
        ask(null)
        return then()
      }
      if (!coveredNow.current) {
        // The question takes the focus, out of the workspace it makes inert: it goes back after.
        const root = (frame.current?.getRootNode() ?? document) as Document | ShadowRoot
        dialogOpener.current = root.activeElement as HTMLElement | null
        dialogNeighbours.current = []
      }
      ask({
        id: ++questions.current,
        step,
        goes,
        then,
        ...(stay ? { stay } : {}),
        ...(words ? { words } : {}),
      })
    },
    [work, ask],
  )

  const refresh = useCallback(() => setRefreshKey((n) => n + 1), [])
  const filter = useCallback(() => setFilterKey((n) => n + 1), [])
  const readHistory = useCallback(() => setHistory(loadHistory(scope)), [scope])
  const schemasShown = useMemo(() => (tables ? schemasOf(tables, listed) : []), [tables, listed])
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
  // The database asked for until the server names it, which it does even when it can't open it.
  const shownDatabase = info?.database ?? database
  // Offered where the grants allow a database, a user or a table, and where they couldn't be
  // read, to say why not.
  const offersNew =
    makes !== null &&
    (makes.may.database || makes.may.user || makes.may.table || makes.unreadable !== undefined)

  return {
    api,
    connection,
    database,
    scope,
    others,
    backups,
    imports,
    drops,
    info,
    tables,
    /** The schemas to choose from, once the tables are read. */
    schemasShown,
    error,
    schema,
    chooseSchema,
    entries,
    log,
    offersNew,
    dropOptions,
    quickOpen,
    setQuickOpen,
    picking,
    setPicking,
    backingUp,
    setBackingUp,
    importing,
    setImporting,
    creating,
    setCreating,
    dropping,
    setDropping,
    dropReread,
    setDropReread,
    asking,
    answer,
    unask,
    settle,
    questionOpen,
    guard,
    refreshKey,
    refresh,
    filterKey,
    filter,
    history,
    readHistory,
    work,
    tabs,
    sqlTexts,
    frameRef,
    pend,
    onArrived,
    setAftermath,
    covered,
    cover,
    dropped,
    summaries,
    kinds,
    namespace,
    split,
    shownDatabase,
  }
}

export type WorkspaceModel = ReturnType<typeof useWorkspaceModel>

/**
 * What the workspace's components read from the context, with the view's own row panel, and when
 * the view holds its keys: while a question is open, or what the view says besides.
 */
export function useWorkspaceValue(
  model: WorkspaceModel,
  showRow: (tab: string, row: ShownRow | null) => void,
  held: () => boolean = model.questionOpen,
): WorkspaceValue {
  const { api, connection, scope, log, refreshKey, filterKey, work } = model
  return useMemo(
    () => ({ api, connection, scope, log, showRow, refreshKey, filterKey, work, held }),
    [api, connection, scope, log, showRow, refreshKey, filterKey, work, held],
  )
}
