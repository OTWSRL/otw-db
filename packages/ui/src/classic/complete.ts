import type { Completion } from '@codemirror/autocomplete'
import type { SQLNamespace } from '@codemirror/lang-sql'
import type { Connection, TableSummary } from '../api.ts'
import { shown } from '../clean.ts'
import { quoted, showsAsIs } from './place.ts'

/** What a SQL tab's editor completes, and the schema whose names it offers without one. */
interface Completing {
  namespace: SQLNamespace
  /** Empty where no name goes without its schema. */
  defaultSchema: string
}

/** A name the editor writes as it is: as it writes one of its own, else quoted. */
const PLAIN = /^[a-z_][a-z_\d]*$/

/** How much of a name the list shows: past it, the name is cut short there, and written whole. */
const LABEL = 200

/**
 * A name the editor offers: its label, cleaned as Classic shows every name (bounded), and what it
 * writes, the name whole, quoted for the driver where it needs to be.
 */
function option(kind: Connection['kind'], name: string): Completion {
  const label = shown(name, LABEL)
  const written = PLAIN.test(name) ? name : quoted(kind, name)
  return { label, type: 'type', ...(written === label ? {} : { apply: written }) }
}

/**
 * What Classic's SQL tab completes: only names that mean what the page says. A statement runs
 * where the connection's session is, whatever the page: a name without its schema goes to `own`
 * (MySQL's session database, as the server named it; SQLite's main; none on PostgreSQL, whose
 * search_path the app doesn't read). Such names are offered without their schema only on that
 * schema's own page, or the server's; on another database's page they would read as the page's
 * and run as the session's, so every name there goes through its database, as the line over the
 * editor says to write them.
 *
 * And only names that show as they are: the editor shows its text as it is, so a name that would
 * turn the line around or hide part of it isn't offered, nor the names in a schema that would.
 */
export function completionOf({
  kind,
  tables,
  own,
  schema,
}: {
  kind: Connection['kind']
  tables: readonly TableSummary[]
  own: string | null
  /** The page's schema; null for the server's page. */
  schema: string | null
}): Completing {
  const namespace: Record<string, { self: Completion; children: Completion[] }> = {}
  for (const table of tables) {
    // A schema's name is its level's key, whose label the editor matches to it: one cut short
    // would be listed twice. No server names a schema that long (MySQL's 64, PostgreSQL's 63).
    if (!showsAsIs(table.schema) || table.schema.length > LABEL || !showsAsIs(table.name)) continue
    // A dot in a name is one of its letters, not a step into another.
    const key = table.schema.replaceAll('.', '\\.')
    namespace[key] ??= { self: option(kind, table.schema), children: [] }
    namespace[key].children.push(option(kind, table.name))
  }
  const here = own !== null && own !== '' && showsAsIs(own) && (schema === null || schema === own)
  return { namespace, defaultSchema: here ? own : '' }
}
