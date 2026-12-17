import type { TableSummary } from '../api.ts'
import { ExportMenu } from '../ui/ExportMenu.tsx'
import { Icon } from '../ui/icons.tsx'
import type { TableView } from '../tabs.ts'
import { useWorkspace } from './context.ts'
import { DataGrid } from './DataGrid.tsx'
import { FilterBar } from './FilterBar.tsx'
import { NoKeyNote, ReviewDialog, StagedBar } from './Staged.tsx'
import { StructureView } from './StructureView.tsx'
import { useTableModel } from './table-model.tsx'

const PAGE_SIZES = [100, 300, 1000] as const

interface Props {
  /** Its tab's id. */
  id: string
  schema: string
  table: string
  summary: TableSummary | undefined
  active: boolean
  /** What it shows, which its tab keeps: a table made in New opens on its structure. */
  view: TableView
  onView(view: TableView): void
}

/** A table's tab: its rows a page at a time, filtered and sorted, or its structure. */
export function TableTab({ id, schema, table, summary, active, view, onView: setView }: Props) {
  const { connection } = useWorkspace()
  const model = useTableModel({
    id,
    schema,
    table,
    summary,
    active,
    showData: () => setView('data'),
    pageSize: 300,
  })
  const { detail, drafts, error, result, offset, limit, loading, shownCount, counted } = model
  const rows = model.loaded

  return (
    <div className="tab-body" hidden={!active}>
      {drafts && view === 'data' && (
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
      {error && (
        <div className="notice" role="alert">
          {error.message}
          {error.detail && <div className="detail">{error.detail}</div>}
        </div>
      )}
      {view === 'structure' ? (
        detail && <StructureView table={detail} />
      ) : (
        <DataGrid
          label={model.name}
          columns={model.gridColumns}
          rows={model.shown}
          firstRow={offset + 1}
          sort={model.sort}
          onSort={model.sortBy}
          selected={model.selected}
          onSelect={model.setSelected}
          {...model.gridEdits}
        />
      )}
      <div className="bottombar">
        <div className="segmented" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'data'} onClick={() => setView('data')}>
            Data
          </button>
          <button
            type="button"
            aria-pressed={view === 'structure'}
            onClick={() => setView('structure')}
          >
            Structure
          </button>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Filter"
          aria-pressed={drafts !== null}
          onClick={model.toggleFilters}
        >
          <Icon name="filter" />
        </button>
        {model.editable && (
          <button type="button" className="button" onClick={model.addRow}>
            <Icon name="plus" size={12} /> Row
          </button>
        )}
        <StagedBar model={model} />
        <NoKeyNote model={model} connection={connection} />
        <span className="spacer" />
        <ExportMenu formats={['csv', 'json', 'sql']} onExport={model.exportAs} />
        {view === 'data' && (
          <>
            <span aria-live="polite">
              {loading
                ? 'Loading…'
                : rows.length
                  ? `Rows ${(offset + 1).toLocaleString()}–${(offset + rows.length).toLocaleString()}`
                  : 'No rows'}
              {shownCount !== null &&
                ` of ${counted === null ? '~' : ''}${shownCount.toLocaleString()}`}
            </span>
            <button type="button" className="button" onClick={model.countRows}>
              Count
            </button>
            <div className="pager">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous page"
                disabled={offset === 0}
                onClick={() => model.setOffset((o) => Math.max(0, o - limit))}
              >
                <Icon name="left" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Next page"
                disabled={!result?.truncated}
                onClick={() => model.setOffset((o) => o + limit)}
              >
                <Icon name="right" />
              </button>
              <select
                className="select"
                aria-label="Rows per page"
                value={limit}
                onChange={(e) => {
                  model.setLimit(Number(e.target.value))
                  model.setOffset(0)
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size} rows
                  </option>
                ))}
              </select>
            </div>
            {result && <span>{result.durationMs} ms</span>}
          </>
        )}
      </div>
      <ReviewDialog model={model} connection={connection} />
    </div>
  )
}
