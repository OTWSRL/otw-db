import type { Connection, ServerInfo, TableSummary } from '../api.ts'
import { shown } from '../clean.ts'
import { quoted, showsAsIs } from './place.ts'

/** Where a SQL tab's statements run, said before anything is typed. */
export interface RunsIn {
  /** Where every statement of the tab runs, in a sentence. */
  where: string
  /** Where the page is another database's or schema's than that: that its names go in full. */
  inFull: string | null
}

/** A name as a sentence shows it: on one line, nothing in it that hides or turns it. */
const named = (name: string) => shown(name, 200)

/**
 * Where the SQL tab of a page runs its statements: in the connection's session, whatever the
 * page is for. Said from what the server answered (`info`, null until it has), in words true for
 * the driver: MySQL's database, as `SELECT DATABASE()` answers; PostgreSQL's open database, whose
 * search path the app doesn't read, so it says nothing of where a name without its schema goes;
 * SQLite's file. Where the page is for another database (MySQL) or a schema (PostgreSQL, whose
 * path may not start there), it says that names go in full, with an example from the page
 * (`table`, as `exampleIn` chooses it; a word stands in for none): only of names that show as
 * they are, since an example is to be typed as it reads.
 */
export function runsIn({
  kind,
  info,
  schema,
  table,
}: {
  kind: Connection['kind']
  info: Pick<ServerInfo, 'database'> | null
  schema: string | null
  table: string | null
}): RunsIn {
  if (!info) return { where: 'Runs in …', inFull: null }
  const example =
    schema && showsAsIs(schema) && (table === null || showsAsIs(table))
      ? `, such as ${shown(`${quoted(kind, schema)}.${quoted(kind, table ?? 'name')}`, 400)}`
      : ''
  if (kind === 'sqlite') {
    return {
      where: `Runs in ${named(info.database)}, the connection’s file: its tables are main’s.`,
      inFull: null,
    }
  }
  if (kind === 'postgres') {
    return {
      where: `Runs in database ${named(info.database)}. A name without its schema is looked up on the login’s search_path, which this page doesn’t read.`,
      inFull: schema
        ? `This is schema ${named(schema)}’s page: to reach its tables whatever that search_path is, write them in full${example}.`
        : null,
    }
  }
  const own = info.database
  return {
    where: own
      ? `Runs in database ${named(own)}: the connection’s own, as SELECT DATABASE() answers.`
      : 'Runs with no database selected: the connection names none, so SELECT DATABASE() answers NULL.',
    inFull:
      schema && schema !== own
        ? `This is database ${named(schema)}’s page, not where its statements run: write ${named(schema)}’s names in full${example}.`
        : null,
  }
}

/**
 * The table a SQL tab's example names: the page's own, else the schema's first table, else its
 * first item, in the catalog's order; of those, the first whose name shows as it is. Where none
 * does, the first, of which `runsIn` gives no example; null where the schema holds nothing.
 */
export function exampleIn(
  tables: readonly TableSummary[],
  schema: string | null,
  table: string | null,
): string | null {
  if (schema === null) return null
  const here = tables.filter((t) => t.schema === schema)
  const names = [
    ...(table !== null ? [table] : []),
    ...here.filter((t) => t.kind === 'table').map((t) => t.name),
    ...here.filter((t) => t.kind !== 'table').map((t) => t.name),
  ]
  return names.find(showsAsIs) ?? names[0] ?? null
}
