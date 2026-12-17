/**
 * What the address names, so a reload comes back to it: `#main` is connection main at its own
 * database, `#main/archive` at the server's database archive. Connection names have no `/`.
 * Classic view adds where it is after a `?`: `#main/archive?schema=public&table=users&tab=sql`.
 */
export interface Address {
  /** Empty for the connection list. */
  connection: string
  /** Null for the connection's own database. */
  database: string | null
  /** Where Classic view is; absent where the address names no place (Tabbed view's). */
  place?: Place
}

/**
 * A page of Classic view: the server's (no schema), a database's or schema's (no table), or a
 * table's; and the tab it shows, null for the level's first.
 */
export interface Place {
  /** A MySQL database, a PostgreSQL schema of the open database, SQLite's main. */
  schema: string | null
  table: string | null
  tab: string | null
}

const decode = (part: string): string | null => {
  try {
    return decodeURIComponent(part)
  } catch {
    // Escapes that don't decode: as if nothing were named.
    return null
  }
}

/**
 * The address in `hash` (`location.hash`). What comes before the first `?` reads as it always
 * has: no name written here holds a `?` but escaped, so an address from before places reads the
 * same. What follows it is the place, as a query string.
 */
export function readAddress(hash: string): Address {
  const whole = hash.replace(/^#/, '')
  const question = whole.indexOf('?')
  const text = question === -1 ? whole : whole.slice(0, question)
  const slash = text.indexOf('/')
  const connection = decode(slash === -1 ? text : text.slice(0, slash)) ?? ''
  const database = slash === -1 ? null : decode(text.slice(slash + 1)) || null
  if (question === -1) return { connection, database }
  return { connection, database, place: placeIn(whole.slice(question + 1)) }
}

/** A place from its query string; a table only with its schema, and empty names as none. */
function placeIn(query: string): Place {
  const params = new URLSearchParams(query)
  const schema = params.get('schema') || null
  return {
    schema,
    table: (schema !== null && params.get('table')) || null,
    tab: params.get('tab') || null,
  }
}

/** The hash for `address`, without its `#`. */
export function addressOf({ connection, database, place }: Address): string {
  if (!connection) return ''
  const name = encodeURIComponent(connection)
  const head = database ? `${name}/${encodeURIComponent(database)}` : name
  const params = new URLSearchParams()
  if (place?.schema) params.set('schema', place.schema)
  if (place?.schema && place.table) params.set('table', place.table)
  if (place?.tab) params.set('tab', place.tab)
  const query = params.toString()
  return query ? `${head}?${query}` : head
}

/** Whether two places show the same page, whatever its tab: the same schema and table. */
export function samePage(a: Place | null | undefined, b: Place | null | undefined): boolean {
  return (a?.schema ?? null) === (b?.schema ?? null) && (a?.table ?? null) === (b?.table ?? null)
}

/**
 * What a move of the address from `from` to `to` does to the workspace shown: takes it away
 * (another connection or database, or the list), shows another of its pages (another schema or
 * table), or neither (another tab of the same page). Both name the database as the app opens it:
 * null for the connection's own.
 */
export function moveOf(from: Address, to: Address): 'leave' | 'page' | null {
  if (to.connection !== from.connection || to.database !== from.database) return 'leave'
  return samePage(from.place, to.place) ? null : 'page'
}

/**
 * The key tabs and history are kept under in the browser: the connection's name for its own
 * database, as before it could open others, and `name/database` for each other.
 */
export function storageScope(connection: string, database: string | null): string {
  return database ? `${connection}/${database}` : connection
}
