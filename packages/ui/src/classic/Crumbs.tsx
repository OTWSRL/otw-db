import type { MouseEvent, ReactNode } from 'react'
import { addressOf, type Place } from '../address.ts'
import { shown } from '../clean.ts'
import { MOD } from '../keys.ts'
import { Icon } from '../ui/icons.tsx'
import type { WorkspaceModel } from '../workspace/model.tsx'
import { placeAt, schemaWord } from './place.ts'

/**
 * A link to a page of Classic view: its address in `href`, for a new tab or a copy of the link,
 * and a plain click that goes there through the app, so a host page's `<base>` can't send it
 * elsewhere.
 */
export function PlaceLink({
  model,
  place,
  go,
  current,
  className,
  label,
  title,
  describedBy,
  children,
}: {
  model: WorkspaceModel
  place: Place | null
  go(place: Place | null): void
  /** It is the page shown. */
  current?: boolean
  className?: string
  label?: string
  /** The whole of a name it may show cut short. */
  title?: string
  describedBy?: string
  children: ReactNode
}) {
  const hash = addressOf({
    connection: model.connection.name,
    database: model.database,
    ...(place ? { place } : {}),
  })
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return
    event.preventDefault()
    go(place)
  }
  return (
    <a
      href={`#${hash}`}
      className={className}
      aria-current={current ? 'page' : undefined}
      aria-label={label}
      title={title}
      aria-describedby={describedBy}
      onClick={onClick}
    >
      {children}
    </a>
  )
}

/**
 * Where the page is, each part a link to its level: the server (its label, product and version,
 * environment color and read-only lock, as the toolbar's pill shows them), on PostgreSQL the
 * database (which opens the database picker), the schema or database, the table or view.
 */
export function Crumbs({
  model,
  place,
  go,
}: {
  model: WorkspaceModel
  place: Place | null
  go(place: Place | null): void
}) {
  const { connection, info, others, summaries } = model
  const tag = connection.tag ? `tag-${connection.tag}` : ''
  const postgres = connection.kind === 'postgres'
  const kind =
    place?.schema && place.table ? summaries.get(`${place.schema}.${place.table}`)?.kind : null
  const database = model.shownDatabase
  return (
    <nav className={`classic-crumbs ${tag}`} aria-label="Breadcrumb">
      <ol>
        <li>
          <PlaceLink model={model} place={null} go={go} current={!place?.schema}>
            {connection.tag && (
              <span className={`tag-dot ${tag}`} title={connection.tag} aria-hidden />
            )}
            <span className="classic-crumb-kind">Server:</span>
            <strong>{connection.label}</strong>
            <span className="classic-crumb-meta">
              {info ? shown(`${info.product} ${info.version}`, 200) : '…'}
            </span>
          </PlaceLink>
          {connection.access === 'read' && (
            <span className="classic-lock" title="Read-only: writes are refused">
              <Icon name="lock" size={12} /> read-only
            </span>
          )}
        </li>
        {postgres && (
          <li>
            <Icon name="chevron" size={11} />
            {others ? (
              <button
                type="button"
                className="classic-crumb-button"
                aria-haspopup="dialog"
                title={`Open another database (${MOD}K)`}
                onClick={() => model.setPicking(true)}
              >
                <span className="classic-crumb-kind">Database:</span>
                <span className="classic-crumb-name">{database ? shown(database, 200) : '…'}</span>
                <Icon name="down" size={11} />
              </button>
            ) : (
              <span
                className="classic-crumb-text"
                title={database ? shown(database, 200) : undefined}
              >
                <span className="classic-crumb-kind">Database:</span>
                <span className="classic-crumb-name">{database ? shown(database, 200) : '…'}</span>
              </span>
            )}
          </li>
        )}
        {place?.schema && (
          <li>
            <Icon name="chevron" size={11} />
            <PlaceLink
              model={model}
              place={placeAt(place.schema, null, null)}
              go={go}
              current={!place.table}
              title={shown(place.schema, 200)}
            >
              <span className="classic-crumb-kind">{schemaWord(connection.kind)}:</span>
              <span className="classic-crumb-name">{shown(place.schema, 200)}</span>
            </PlaceLink>
          </li>
        )}
        {place?.schema && place.table && (
          <li>
            <Icon name="chevron" size={11} />
            <PlaceLink
              model={model}
              place={placeAt(place.schema, place.table, null)}
              go={go}
              current
              title={shown(place.table, 200)}
            >
              <span className="classic-crumb-kind">{kindWord(kind)}:</span>
              <span className="classic-crumb-name">{shown(place.table, 200)}</span>
            </PlaceLink>
          </li>
        )}
      </ol>
    </nav>
  )
}

/** What an item is called by its kind. */
export function kindWord(kind: string | null | undefined): string {
  if (kind === 'view') return 'View'
  if (kind === 'materialized-view') return 'Materialized view'
  if (kind === 'foreign-table') return 'Foreign table'
  return 'Table'
}
