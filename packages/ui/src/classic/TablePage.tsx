import { useRef, useState } from 'react'
import type { Connection, ExportFormat } from '../api.ts'
import { shown, shownLines } from '../clean.ts'
import { keyDefaults, type KeyDefault } from '../edits.ts'
import { EXPORT_LABELS } from '../ui/ExportMenu.tsx'
import { Icon } from '../ui/icons.tsx'
import { DataGrid, type GridHandle } from '../workspace/DataGrid.tsx'
import type { DropTarget } from '../workspace/DropDialog.tsx'
import { FilterBar } from '../workspace/FilterBar.tsx'
import { choicesIn } from '../workspace/Sidebar.tsx'
import { NoKeyNote, ReviewDialog, StagedBar } from '../workspace/Staged.tsx'
import { StructureView } from '../workspace/StructureView.tsx'
import { useTableModel, type TableModel } from '../workspace/table-model.tsx'
import { kindWord } from './Crumbs.tsx'
import { keepPageSize, PAGE_SIZES, placeAt, readPageSize } from './place.ts'
import { ChoiceButton, SqlPage, type PageProps } from './Pages.tsx'
import { rowKeys, tickedRows } from './ticks.ts'

/** The width of Browse's column of a tick and Edit · Copy · Delete. */
const ACTIONS = 200

/**
 * A table's or view's page. Its rows, filters, order, count and staged edits are held here, above
 * its tabs, so Browse, Export and Structure share them; the edits are kept with the workspace's
 * work too, so a visit to another page and back finds them.
 */
export function TablePage({
  model: workspace,
  place,
  go,
  page,
  onDrop,
}: PageProps & { page: string; onDrop(target: DropTarget): void }) {
  const schema = place!.schema!
  const table = place!.table!
  const { connection } = workspace
  const browse = () => go(placeAt(schema, table, null))
  // The rows a page as the person chose them last: read from the browser once, for the first.
  const [pageSize] = useState(readPageSize)
  const model = useTableModel({
    id: `classic:${JSON.stringify([schema, table])}`,
    schema,
    table,
    summary: workspace.summaries.get(`${schema}.${table}`),
    // Its keys are heard on every tab but SQL's, whose editor has its own.
    active: page !== 'sql',
    showData: browse,
    pageSize,
  })
  // The SQL tab is kept once opened, so a Go running there runs on while another tab shows.
  const [sqlOpened, setSqlOpened] = useState(page === 'sql')
  if (page === 'sql' && !sqlOpened) setSqlOpened(true)

  return (
    <>
      {page === 'browse' && <Browse model={model} connection={connection} />}
      {page === 'structure' && (
        <div className="classic-page-body">
          {model.detail ? <StructureView table={model.detail} /> : <Failure model={model} />}
        </div>
      )}
      {page === 'export' && <Export model={model} />}
      {page === 'operations' && (
        <TableOperations
          workspace={workspace}
          model={model}
          schema={schema}
          table={table}
          onDrop={onDrop}
        />
      )}
      {sqlOpened && <SqlPage model={workspace} place={place} active={page === 'sql'} />}
      <ReviewDialog model={model} connection={connection} />
    </>
  )
}

/** What went wrong reading the table, or that it is being read. */
function Failure({ model }: { model: TableModel }) {
  if (!model.error) return <p className="muted">Loading…</p>
  return <ErrorNotice error={model.error} />
}

/** The server's error, its names shown as they may be. */
function ErrorNotice({ error }: { error: NonNullable<TableModel['error']> }) {
  return (
    <div className="notice" role="alert">
      {shownLines(error.message, 2_000)}
      {error.detail && <div className="detail">{shownLines(error.detail, 2_000)}</div>}
    </div>
  )
}

/**
 * Browse: which rows show and of how many, the page's statement, the pages, the filter bar, and
 * the rows, each with a tick and Edit · Copy · Delete where the table may be edited. All of them
 * only stage: the bar's Commit reviews the statements, as everywhere.
 */
function Browse({ model, connection }: { model: TableModel; connection: Connection }) {
  const { drafts, error, result, offset, limit, loading, editable } = model
  const grid = useRef<GridHandle>(null)
  /**
   * The rows ticked, by who they are (`ticks.ts`), and the rows read they were ticked among: none
   * once other rows are read (another page, order or filter, or the same read again).
   */
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [tickedOf, setTickedOf] = useState(result)
  /**
   * The key columns the last Copy kept as they are, and those it left to a default every copy
   * takes, said until other rows are read.
   */
  const [kept, setKept] = useState<{
    keys: string[]
    defaults: KeyDefault[]
    of: typeof result
  } | null>(null)
  if (tickedOf !== result) {
    setTickedOf(result)
    setTicked(new Set())
  }
  const rows = model.loaded
  const first = model.names.findIndex((_, i) => !model.locked.has(i))
  const deleted = (row: number) => model.gridEdits.rowState?.(row) === 'deleted'
  const keys = rowKeys(model.ids, model.staged.inserts)
  const tickable = keys.filter((key): key is string => key !== null)
  const tickedNow = tickedRows(keys, ticked)
  const all = tickable.length > 0 && tickedNow.length === tickable.length

  const tick = (key: string | null, on: boolean) => {
    if (key === null) return
    const next = new Set(ticked)
    if (on) next.add(key)
    else next.delete(key)
    setTicked(next)
  }

  const actions = editable
    ? {
        width: ACTIONS,
        head: (
          <input
            type="checkbox"
            aria-label="Select every row on this page"
            checked={all}
            onChange={(e) => setTicked(new Set(e.target.checked ? tickable : []))}
          />
        ),
        cell: (row: number) => {
          const n =
            row < rows.length ? (offset + row + 1).toLocaleString() : `new ${row - rows.length + 1}`
          const gone = deleted(row)
          return (
            <>
              <input
                type="checkbox"
                aria-label={`Select row ${n}`}
                checked={keys[row] != null && ticked.has(keys[row])}
                disabled={keys[row] == null}
                onChange={(e) => tick(keys[row] ?? null, e.target.checked)}
              />
              <button
                type="button"
                className="classic-link"
                aria-label={`Edit row ${n}`}
                disabled={gone || first === -1}
                onClick={() => grid.current?.edit({ row, col: first })}
              >
                Edit
              </button>
              <button
                type="button"
                className="classic-link"
                aria-label={`Copy row ${n}`}
                onClick={() =>
                  setKept({
                    keys: model.copyRow(row),
                    defaults: keyDefaults(
                      model.detail?.columns ?? [],
                      model.detail?.primaryKey ?? [],
                    ),
                    of: result,
                  })
                }
              >
                Copy
              </button>
              <button
                type="button"
                className="classic-link danger"
                aria-label={`${gone ? 'Keep' : 'Delete'} row ${n}`}
                onClick={() => model.deleteRow(row)}
              >
                {gone ? 'Keep' : 'Delete'}
              </button>
            </>
          )
        },
      }
    : undefined

  return (
    <div className="classic-browse">
      <div className="classic-browse-head">
        <p className="classic-rows" aria-live="polite">
          {rowsSaid(model, loading || (model.detail === null && !error))}
          {result && !loading && <span className="muted"> · {result.durationMs} ms</span>}
        </p>
        <code className="classic-statement">{shown(model.statement, 2_000)}</code>
      </div>
      <div className="classic-pager" role="group" aria-label="Rows">
        <button
          type="button"
          className="button"
          aria-label="Previous page"
          disabled={offset === 0}
          onClick={() => model.setOffset((o) => Math.max(0, o - limit))}
        >
          <Icon name="left" size={12} /> Previous
        </button>
        <button
          type="button"
          className="button"
          aria-label="Next page"
          disabled={!result?.truncated}
          onClick={() => model.setOffset((o) => o + limit)}
        >
          Next <Icon name="right" size={12} />
        </button>
        <label className="classic-field">
          Rows per page
          <select
            className="select"
            value={limit}
            onChange={(e) => {
              const size = Number(e.target.value)
              keepPageSize(size)
              model.setLimit(size)
              model.setOffset(0)
            }}
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="button" onClick={model.countRows}>
          Count
        </button>
        <button
          type="button"
          className="button"
          aria-pressed={drafts !== null}
          onClick={model.toggleFilters}
        >
          <Icon name="filter" size={12} /> Filter
        </button>
        {editable && (
          <button type="button" className="button" onClick={model.addRow}>
            <Icon name="plus" size={12} /> Row
          </button>
        )}
      </div>
      {drafts && (
        <FilterBar
          columns={model.columns}
          drafts={drafts}
          onChange={(d) =>
            d.length ? model.setDrafts(d) : (model.setDrafts(null), model.apply(null))
          }
          onApply={() => model.apply(drafts)}
          onClose={() => {
            model.setDrafts(null)
            model.apply(null)
          }}
          focusKey={model.focusFilters}
        />
      )}
      {error && <ErrorNotice error={error} />}
      {kept &&
        kept.of === result &&
        (kept.keys.length > 0 || kept.defaults.length > 0) &&
        model.changes > 0 && (
          <p className="classic-kept" role="status">
            {copySaid(kept.keys, kept.defaults, model.detail?.primaryKey.length ?? 0)}
          </p>
        )}
      <DataGrid
        label={shown(model.name, 400)}
        columns={model.gridColumns}
        rows={model.shown}
        firstRow={offset + 1}
        sort={model.sort}
        onSort={model.sortBy}
        selected={model.selected}
        onSelect={model.setSelected}
        {...model.gridEdits}
        {...(actions ? { rowActions: actions, handle: grid } : {})}
      />
      <div className="bottombar classic-under">
        {editable && (
          <>
            <span>With selected:</span>
            <button
              type="button"
              className="button"
              disabled={!tickedNow.length}
              onClick={() => {
                model.deleteRows(tickedNow)
                setTicked(new Set())
              }}
            >
              Delete
            </button>
          </>
        )}
        <StagedBar model={model} />
        <NoKeyNote model={model} connection={connection} />
      </div>
    </div>
  )
}

/** Export: the rows as Browse has them, filtered and in its order, in each format the menu offers. */
function Export({ model }: { model: TableModel }) {
  const formats: ExportFormat[] = ['csv', 'json', 'sql']
  return (
    <div className="classic-page-body">
      <section className="classic-operations" aria-label="Export">
        <div className="classic-operation">
          <h2>Export the rows</h2>
          <p className="muted">
            {model.filters.length
              ? 'Every row Browse’s filters let through, in its order, streamed from the server.'
              : 'Every row, in Browse’s order, streamed from the server.'}
          </p>
          <div className="classic-buttons">
            {formats.map((format) => (
              <button
                key={format}
                type="button"
                className="button"
                onClick={() => void model.exportAs(format)}
              >
                {EXPORT_LABELS[format]}
              </button>
            ))}
          </div>
        </div>
      </section>
      {model.error && <ErrorNotice error={model.error} />}
    </div>
  )
}

/** Which rows show and of how many: "Rows 1–25 of ~1,500", "No rows". */
function rowsSaid(model: TableModel, loading: boolean): string {
  const { loaded, offset, shownCount, counted } = model
  if (loading) return 'Loading…'
  const of =
    shownCount !== null ? ` of ${counted === null ? '~' : ''}${shownCount.toLocaleString()}` : ''
  if (loaded.length) {
    return `Rows ${(offset + 1).toLocaleString()}–${(offset + loaded.length).toLocaleString()}${of}`
  }
  // A page past the last row still says how many there are; an empty table says no more.
  return shownCount ? `No rows on this page${of}` : 'No rows'
}

/**
 * What a copy took of the primary key (of `size` columns) that the person may have to change
 * before a commit: the columns it kept as they are, which have no default, and those it left to
 * a default every copy takes alike.
 */
function copySaid(kept: readonly string[], defaults: readonly KeyDefault[], size: number): string {
  const of = (count: number) =>
    count === size
      ? size === 1
        ? 'its primary key'
        : 'the columns of its primary key'
      : count === 1
        ? 'a column of its primary key'
        : 'columns of its primary key'
  const listed = (names: readonly string[]) => names.map((name) => shown(name, 200)).join(', ')
  const said: string[] = []
  if (kept.length) {
    const one = kept.length === 1
    said.push(
      `The copy keeps ${listed(kept)}, ${of(kept.length)}, which ${one ? 'has' : 'have'} no default: change ${one ? 'it' : 'them'} before Commit.`,
    )
  }
  if (defaults.length) {
    const one = defaults.length === 1
    const values = defaults.map((d) => shown(d.default, 200)).join(', ')
    said.push(
      `${said.length ? 'It' : 'The copy'} leaves ${listed(defaults.map((d) => d.name))}, ${of(defaults.length)}, to ${one ? 'its default' : 'their defaults'} (${values}), which every copy takes: change ${one ? 'it' : 'them'} before Commit where the copy needs ${one ? 'another' : 'others'}.`,
    )
  }
  return said.join(' ')
}

/** A table's Operations: Empty table and Drop table, or Drop view, as the sidebar's menu offers them. */
function TableOperations({
  workspace,
  model,
  schema,
  table,
  onDrop,
}: {
  workspace: PageProps['model']
  model: TableModel
  schema: string
  table: string
  onDrop(target: DropTarget): void
}) {
  const kind = workspace.summaries.get(`${schema}.${table}`)?.kind ?? model.detail?.kind
  const view = kind === 'view'
  const choice = choicesIn(workspace.dropOptions, schema).item(table)
  const target = { database: schema, name: table }
  const word = kindWord(kind).toLowerCase()
  return (
    <div className="classic-page-body">
      <section className="classic-operations" aria-label="Operations">
        {!view && (
          <div className="classic-operation">
            <h2>Empty the table</h2>
            <p className="muted">Its rows go; the table, its keys and its indexes stay.</p>
            <ChoiceButton
              label="Empty table…"
              choice={choice?.empty}
              onPick={() => onDrop({ kind: 'empty', ...target })}
            />
          </div>
        )}
        <div className="classic-operation">
          <h2>Drop the {word}</h2>
          <p className="muted">
            {view ? 'The view goes; the tables it reads stay.' : 'The table goes, with its rows.'}{' '}
            The dialog shows what goes with it, and asks for <q>{shown(table, 200)}</q> typed.
          </p>
          <ChoiceButton
            label={view ? 'Drop view…' : 'Drop table…'}
            className="button danger-outline"
            choice={choice?.drop}
            onPick={() => onDrop({ kind: view ? 'view' : 'table', ...target })}
          />
        </div>
      </section>
    </div>
  )
}
