import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import type { DropChoice } from '@otwdesign/db-core'
import type { Place } from '../address.ts'
import type { ApiError, DatabaseList, TableSummary } from '../api.ts'
import { shown, shownLines } from '../clean.ts'
import { Icon } from '../ui/icons.tsx'
import type { DropTarget } from '../workspace/DropDialog.tsx'
import type { WorkspaceModel } from '../workspace/model.tsx'
import { QueryTab } from '../workspace/QueryTab.tsx'
import { choicesIn } from '../workspace/Sidebar.tsx'
import { completionOf } from './complete.ts'
import { itemsBySchema } from './tree.ts'
import { kindWord, PlaceLink } from './Crumbs.tsx'
import { initialSql, placeAt, schemaWord, type LevelTab } from './place.ts'
import { exampleIn, runsIn, type RunsIn } from './runs-in.ts'

/** What every page is given. */
export interface PageProps {
  model: WorkspaceModel
  place: Place | null
  go(place: Place | null): void
}

/** What opens a dialog from a page, the focus to go back where it was. */
interface Openers {
  onDrop(target: DropTarget): void
  /** New, for a database (null) or in one; `start` its Table form, where the login may. */
  onNew(schema: string | null, start?: 'table'): void
}

/** The level's tabs: links to its pages, and buttons for the dialogs that stand among them. */
export function LevelTabs({
  model,
  place,
  go,
  tabs,
  page,
  label,
  onDialog,
}: PageProps & {
  tabs: readonly LevelTab[]
  page: string
  label: string
  onDialog(dialog: NonNullable<LevelTab['dialog']>): void
}) {
  return (
    <nav className="classic-tabs" aria-label={label}>
      <ul>
        {tabs.map((tab) => (
          <li key={tab.id}>
            {tab.dialog ? (
              <button
                type="button"
                className="classic-tab"
                aria-haspopup="dialog"
                onClick={() => onDialog(tab.dialog!)}
              >
                {tab.label}
              </button>
            ) : (
              <PlaceLink
                model={model}
                place={placeAt(place?.schema ?? null, place?.table ?? null, tab.id)}
                go={go}
                current={tab.id === page}
                className="classic-tab"
              >
                {tab.label}
              </PlaceLink>
            )}
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** The server's why a choice is greyed, as it is shown. */
const whyOf = (choice: DropChoice) => shown(choice.why ?? 'Not offered.', 400)

/** A button that may be greyed, with the server's why beside it, as the sidebar's menus grey theirs. */
export function ChoiceButton({
  label,
  choice,
  onPick,
  className = 'button',
  name,
  whyAt,
}: {
  label: string
  choice: DropChoice | undefined
  onPick(): void
  className?: string
  /** What it acts on, for its accessible name: "Drop table orders". */
  name?: string
  /** Where its why is said instead, where it shows elsewhere: a line under a row's links. */
  whyAt?: string
}) {
  const id = useId()
  const greyed = choice?.allowed === false
  const button = (
    <button
      type="button"
      className={className}
      aria-haspopup="dialog"
      aria-disabled={greyed || undefined}
      aria-label={name ? `${label} ${name}` : undefined}
      aria-describedby={greyed ? (whyAt ?? id) : undefined}
      onClick={() => !greyed && onPick()}
    >
      {label}
    </button>
  )
  if (whyAt !== undefined) return button
  return (
    <span className="classic-choice">
      {button}
      {greyed && (
        <span id={id} className="classic-why">
          {whyOf(choice)}
        </span>
      )}
    </span>
  )
}

/**
 * A level's SQL tab: the SQL editor, Run statement and Go, its results, and over the editor where
 * its statements run. Its text is kept with the workspace, and saved where the person wrote one.
 */
export function SqlPage({
  model,
  place,
  active,
}: {
  model: WorkspaceModel
  place: Place | null
  active: boolean
}) {
  const { connection, sqlTexts, info, tables } = model
  const initial = initialSql(connection.kind, place)
  const sql = useSyncExternalStore(sqlTexts.subscribe, () => sqlTexts.text(place, initial))
  const schema = place?.schema ?? null
  // The example of a name in full: the table shown, else the schema's first, as it reads.
  const example = useMemo(
    () => exampleIn(tables ?? [], schema, place?.table ?? null),
    [place?.table, schema, tables],
  )
  const said = runsIn({ kind: connection.kind, info, schema, table: example })
  // Where a name without its schema goes: MySQL's session database, as the server named it;
  // SQLite's main; on PostgreSQL nowhere, whose search_path the app doesn't read.
  const own =
    connection.kind === 'sqlite'
      ? 'main'
      : connection.kind === 'mysql'
        ? (info?.database ?? null)
        : null
  const completing = useMemo(
    () => completionOf({ kind: connection.kind, tables: tables ?? [], own, schema }),
    [connection.kind, tables, own, schema],
  )
  // A table whose name doesn't show as it is has no select written for it: the editor shows
  // its text as it is.
  const unwritten = Boolean(place?.table) && !initial
  return (
    <QueryTab
      // One SQL tab is open at a time: the page's.
      id="classic"
      sql={sql}
      onChange={(next) => sqlTexts.set(place, next, initial)}
      schema={completing.namespace}
      defaultSchema={completing.defaultSchema}
      kind={connection.kind}
      split={model.split}
      active={active}
      onHistory={model.readHistory}
      where={{
        note: <WhereItRuns said={said} unwritten={unwritten} />,
        // The production run's question says it all again: where it runs, and whose page it is.
        said: said.inFull ? `${said.where} ${said.inFull}` : said.where,
      }}
    />
  )
}

/** The line over a SQL tab's editor that says where its statements run. */
function WhereItRuns({ said, unwritten }: { said: RunsIn; unwritten: boolean }) {
  return (
    <div className="classic-runs-in" role="note" aria-label="Where it runs">
      <Icon name="database" size={13} />
      <div>
        <p>
          <strong>{said.where}</strong>
          {said.inFull && <> {said.inFull}</>}
        </p>
        {unwritten && (
          <p>
            No select of this table is written here: its name holds characters that don’t show as
            they are, so a statement naming it would read as something it isn’t.
          </p>
        )}
      </div>
    </div>
  )
}

/**
 * The page of a database (or schema) or a table the server doesn't list: dropped, made under
 * another name, or named in an address. It says so, leads up, and offers to read the server
 * again, for one made elsewhere a moment ago; it asks nothing of what isn't listed.
 */
export function NotListed({ model, place, go }: PageProps) {
  const word = schemaWord(model.connection.kind).toLowerCase()
  const schema = place!.schema!
  const there = model.schemasShown.includes(schema)
  return (
    <div className="classic-page-body">
      <div className="notice" role="alert">
        {there && place?.table
          ? `The server lists no table ${shown(place.table, 200)} in ${word} ${shown(schema, 200)}.`
          : `The server lists no ${word} ${shown(schema, 200)}.`}
      </div>
      <p>
        <PlaceLink
          model={model}
          place={there ? placeAt(schema, null, null) : null}
          go={go}
          className="classic-link"
        >
          {there ? `Up to ${word} ${shown(schema, 200)}` : 'Up to the server'}
        </PlaceLink>
        {' · '}
        <button type="button" className="classic-link" onClick={model.refresh}>
          Refresh
        </button>
        , for one made a moment ago.
      </p>
    </div>
  )
}

/**
 * The page of a table New made, where the server's tables couldn't be read again since: whether
 * it lists the table isn't known. The error says why, above the page; Refresh reads them again.
 */
export function Unread({ model }: { model: WorkspaceModel }) {
  return (
    <div className="classic-page-body">
      <p>The table was made, but the server’s tables couldn’t be read again to show it.</p>
      <p>
        <button type="button" className="classic-link" onClick={model.refresh}>
          Refresh
        </button>
        , to read them again.
      </p>
    </div>
  )
}

/** The server's page: its databases (or schemas), each a link to its own. */
export function ServerDatabases({
  model,
  go,
  onDatabase,
}: PageProps & { onDatabase(database: string | null): void }) {
  const { api, connection, others, tables, schemasShown, info } = model
  const postgres = connection.kind === 'postgres'
  const [list, setList] = useState<DatabaseList | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  useEffect(() => {
    if (!others) return
    let current = true
    // The database picker's list, asked for when the page shows: the server's other databases.
    api.databases(connection.name).then(
      (databases) => current && setList(databases),
      (e: unknown) => current && setError(e as ApiError),
    )
    return () => {
      current = false
    }
  }, [api, connection.name, others])
  const by = itemsBySchema(tables ?? [])
  const first = info?.database && schemasShown.includes(info.database) ? info.database : null
  const ordered = first ? [first, ...schemasShown.filter((s) => s !== first)] : schemasShown
  const word = schemaWord(connection.kind)
  return (
    <div className="classic-page-body">
      {others && (
        <section aria-labelledby="classic-server-databases">
          <h2 id="classic-server-databases">Databases on the server</h2>
          {error && (
            <div className="notice" role="alert">
              {shownLines(error.message, 2_000)}
            </div>
          )}
          {!list && !error && <p className="muted">Loading…</p>}
          {list && (
            <table className="classic-table" aria-label="Databases on the server">
              <thead>
                <tr>
                  <th scope="col">Database</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {list.databases.map((name) => {
                  const open = name === (info?.database ?? list.current)
                  return (
                    <tr key={name} className="classic-row">
                      <td>
                        <button
                          type="button"
                          className="classic-link classic-name"
                          title={shown(name, 200)}
                          aria-current={open || undefined}
                          onClick={() => !open && onDatabase(name === list.current ? null : name)}
                        >
                          {shown(name, 200)}
                        </button>
                      </td>
                      <td className="muted">{open ? 'open' : ''}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </section>
      )}
      <section aria-labelledby="classic-server-schemas">
        <h2 id="classic-server-schemas">
          {postgres ? `Schemas in ${shown(model.shownDatabase ?? '…', 200)}` : 'Databases'}
        </h2>
        {tables === null ? (
          <p className="muted">Loading…</p>
        ) : !ordered.length ? (
          <p className="muted">Nothing here yet.</p>
        ) : (
          <table className="classic-table" aria-label={postgres ? 'Schemas' : 'Databases'}>
            <thead>
              <tr>
                <th scope="col">{word}</th>
                <th scope="col" className="number">
                  Tables
                </th>
                <th scope="col" className="number">
                  Rows
                </th>
                <th scope="col" className="number">
                  Size
                </th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((schema) => {
                const items = by.get(schema) ?? []
                return (
                  <tr key={schema} className="classic-row">
                    <td>
                      <PlaceLink
                        model={model}
                        place={placeAt(schema, null, null)}
                        go={go}
                        className="classic-name"
                        title={shown(schema, 200)}
                      >
                        {shown(schema, 200)}
                      </PlaceLink>
                    </td>
                    <td className="number">{items.length.toLocaleString()}</td>
                    <td className="number">{rowsOf(items)}</td>
                    <td className="number">{sizeOf(items)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}

/** Items a page of a database's Structure lists: enough to read, few enough to stay quick. */
const STRUCTURE_PAGE = 250

/**
 * A database's (or schema's) Structure: its tables and views, with their row estimates and sizes,
 * and links to each one's Browse and Structure, and Empty and Drop where the sidebar's menus
 * would offer them, greyed with the server's why.
 */
export function DatabaseStructure({
  model,
  place,
  go,
  onDrop,
}: PageProps & Pick<Openers, 'onDrop'>) {
  const schema = place!.schema!
  const { tables, drops } = model
  const items = itemsBySchema(tables ?? []).get(schema) ?? []
  const [from, setFrom] = useState(0)
  const choices = choicesIn(model.dropOptions, schema)
  const page = items.slice(from, from + STRUCTURE_PAGE)
  return (
    <div className="classic-page-body">
      {tables === null ? (
        <p className="muted">Loading…</p>
      ) : !items.length ? (
        <p className="muted">No tables or views here.</p>
      ) : (
        <>
          <table className="classic-table" aria-label="Tables and views">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Kind</th>
                <th scope="col" className="number">
                  Rows
                </th>
                <th scope="col" className="number">
                  Size
                </th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {page.map((t) => (
                <StructureRow
                  key={t.name}
                  model={model}
                  table={t}
                  go={go}
                  drops={drops}
                  choice={choices.item(t.name)}
                  onDrop={onDrop}
                />
              ))}
            </tbody>
          </table>
          {items.length > STRUCTURE_PAGE && (
            <div className="classic-pager">
              <button
                type="button"
                className="button"
                disabled={from === 0}
                onClick={() => setFrom(Math.max(0, from - STRUCTURE_PAGE))}
              >
                Previous
              </button>
              <span>
                {(from + 1).toLocaleString()}–{(from + page.length).toLocaleString()} of{' '}
                {items.length.toLocaleString()}
              </span>
              <button
                type="button"
                className="button"
                disabled={from + STRUCTURE_PAGE >= items.length}
                onClick={() => setFrom(from + STRUCTURE_PAGE)}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function StructureRow({
  model,
  table: t,
  go,
  drops,
  choice,
  onDrop,
}: {
  model: WorkspaceModel
  table: TableSummary
  go(place: Place | null): void
  drops: boolean
  choice: ReturnType<ReturnType<typeof choicesIn>['item']>
  onDrop(target: DropTarget): void
}) {
  const name = shown(t.name, 200)
  const target = { database: t.schema, name: t.name }
  const view = t.kind === 'view'
  const id = useId()
  const empty = drops && !view ? choice?.empty : undefined
  const drop = drops && (view || t.kind === 'table') ? choice?.drop : undefined
  const whys = whysOf(empty, drop, id)
  return (
    <tr className="classic-row">
      <th scope="row">
        <PlaceLink
          model={model}
          place={placeAt(t.schema, t.name, null)}
          go={go}
          className="classic-name"
          title={name}
        >
          {name}
        </PlaceLink>
      </th>
      <td>{kindWord(t.kind)}</td>
      <td className="number">
        {t.estimatedRows === null ? '' : `~${t.estimatedRows.toLocaleString()}`}
      </td>
      <td className="number">{t.bytes === null ? '' : bytes(t.bytes)}</td>
      <td>
        <div className="classic-actions">
          <PlaceLink
            model={model}
            place={placeAt(t.schema, t.name, 'browse')}
            go={go}
            label={`Browse ${name}`}
          >
            Browse
          </PlaceLink>
          <PlaceLink
            model={model}
            place={placeAt(t.schema, t.name, 'structure')}
            go={go}
            label={`Structure of ${name}`}
          >
            Structure
          </PlaceLink>
          {drops && !view && (
            <ChoiceButton
              label="Empty"
              name={name}
              className="classic-link"
              choice={empty}
              whyAt={whys.empty}
              onPick={() => onDrop({ kind: 'empty', ...target })}
            />
          )}
          {/* A view has no Empty: its column keeps its width, so that Drop lines up. */}
          {drops && view && (
            <span className="classic-link classic-slot" aria-hidden>
              Empty
            </span>
          )}
          {drops && (view || t.kind === 'table') && (
            <ChoiceButton
              label="Drop"
              name={name}
              className="classic-link danger classic-drop"
              choice={drop}
              whyAt={whys.drop}
              onPick={() => onDrop({ kind: view ? 'view' : 'table', ...target })}
            />
          )}
        </div>
        {whys.lines.map((line) => (
          <p key={line.id} id={line.id} className="classic-why">
            {line.text}
          </p>
        ))}
      </td>
    </tr>
  )
}

/**
 * The lines under a row's links that say why Empty and Drop are greyed: one for both where the
 * server gave both one why, else one each; and the line each button is described by.
 */
function whysOf(
  empty: DropChoice | undefined,
  drop: DropChoice | undefined,
  id: string,
): { lines: { id: string; text: string }[]; empty: string; drop: string } {
  const greyedEmpty = empty?.allowed === false ? whyOf(empty) : null
  const greyedDrop = drop?.allowed === false ? whyOf(drop) : null
  if (greyedEmpty !== null && greyedEmpty === greyedDrop) {
    const both = `${id}-both`
    return {
      lines: [{ id: both, text: `Empty and Drop: ${greyedEmpty}` }],
      empty: both,
      drop: both,
    }
  }
  const lines = [
    ...(greyedEmpty !== null ? [{ id: `${id}-empty`, text: `Empty: ${greyedEmpty}` }] : []),
    ...(greyedDrop !== null ? [{ id: `${id}-drop`, text: `Drop: ${greyedDrop}` }] : []),
  ]
  return { lines, empty: `${id}-empty`, drop: `${id}-drop` }
}

/** A database's Operations: New table, Drop database, as the login may. */
export function DatabaseOperations({ model, place, onDrop, onNew }: PageProps & Openers) {
  const schema = place!.schema!
  const choice = choicesIn(model.dropOptions, schema).database
  return (
    <div className="classic-page-body">
      <section className="classic-operations" aria-label="Operations">
        {model.offersNew && (
          <div className="classic-operation">
            <h2>Make something new here</h2>
            <p className="muted">
              A table in this database, a database, or a login, after a Review of its statements.
            </p>
            <button
              type="button"
              className="button"
              aria-haspopup="dialog"
              // It says a table first: it opens on the Table form, where the login may make one.
              onClick={() => onNew(schema, 'table')}
            >
              New…
            </button>
          </div>
        )}
        {model.drops && (
          <div className="classic-operation">
            <h2>Drop the database</h2>
            <p className="muted">
              Everything in it goes: the dialog shows what, and asks for its name.
            </p>
            <ChoiceButton
              label="Drop database…"
              className="button danger-outline"
              choice={choice}
              onPick={() => onDrop({ kind: 'database', database: schema })}
            />
          </div>
        )}
      </section>
    </div>
  )
}

/** The rows of `items`, the server's estimates added up; empty where it has none. */
function rowsOf(items: readonly TableSummary[]): string {
  const known = items.filter((t) => t.estimatedRows !== null)
  if (!known.length) return ''
  return `~${known.reduce((sum, t) => sum + t.estimatedRows!, 0).toLocaleString()}`
}

function sizeOf(items: readonly TableSummary[]): string {
  const known = items.filter((t) => t.bytes !== null)
  return known.length ? bytes(known.reduce((sum, t) => sum + t.bytes!, 0)) : ''
}

/** 16 KiB, 3.2 MiB: a size, readable. */
export function bytes(n: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = n
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}
