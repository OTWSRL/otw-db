import { asListed } from '../create/mysql-facts.ts'
import { DbAdminError, QueryError } from '../errors.ts'
import { readingOf, SERVER_OWN } from '../import/grants.ts'
import {
  close,
  PLAN,
  pinnedTo,
  planOf,
  send,
  takePlace,
  urlDatabase,
  type Outcome,
} from '../statements.ts'
import type {
  Access,
  AuditEvent,
  ConnectionConfig,
  Driver,
  DropAudit,
  Importer,
  Viewer,
} from '../types.ts'
import {
  countRows,
  hasRows,
  readCounts,
  readCreate,
  readDatabase,
  readIdentity,
  readItems,
  readKeysTo,
  readKeysToTables,
  readServer,
  readTriggers,
  readView,
  readViewsOf,
  sameName,
  type DropServer,
  type Item,
  type Key,
} from './mysql-facts.ts'
import {
  aboutRows,
  ALLOWED,
  analyzeOf,
  analyzeSafe,
  byGrants,
  bytesOf,
  CASCADE_LEVELS,
  cascadeNotes,
  definerNote,
  dropMayReader,
  dropNotes,
  emptyNotes,
  inDatabase,
  keysFromOtherDatabases,
  keysFromOthers,
  keysRefusal,
  LOCK_WAIT_S,
  notAllowed,
  quoted,
  REFRESHED_MOST,
  staleNotes,
  statementOf,
  stoppedNotes,
  transactional,
  unreadable,
  versionedRefusal,
  type Cascade,
  type DropMay,
  type Reached,
  type Referring,
  type Resolved,
  type Stale,
} from './mysql-drop.ts'
import type {
  DropChoice,
  DropDone,
  DropFacts,
  DropKind,
  DropLeft,
  DropNote,
  DropOptions,
  DropPlan,
  DropWhat,
} from './protocol.ts'

/*
 * The drop endpoints, loaded on their first use: a host whose viewers never drop anything never
 * loads this. The browser names what goes; the server checks each name against what it lists,
 * writes the one statement, and runs it on an import's connection of its own: errors as answers,
 * a kill at the import's statement limit. The request's abort signal is never handed on: a
 * statement that was sent finishes, and is logged, whoever is left to hear of it.
 *
 * An error status means nothing was sent: every refusal comes before the statement goes. Once it
 * has gone, the answer is 200 with what became of it, and, after anything but `ran`, what the
 * server lists then: MariaDB's DROP DATABASE drops some of what it holds before it refuses.
 */

/** What an endpoint gets from the handler: the connection it reached, and who asks. */
export interface DropContext {
  connection: ConnectionConfig
  access: Access
  db: Driver
  viewer: Viewer
  record(event: Omit<AuditEvent, 'at'>): Promise<void>
  /** How long a read of what goes may take, in milliseconds: the tool's limit. */
  timeoutMs: number
  /** How long the statement may run, in milliseconds: an import's statement limit. */
  statementMs: number
}

/** MySQL's and MariaDB's longest name of a database, a table or a view, in characters. */
const LONGEST_NAME = 64
/** What a database still there after a drop lists of what is left in it, at most. */
const LEFT_SHOWN = 50
/** Sent first, for a DELETE: on a server whose sessions start with autocommit off, it commits as it ends. */
const AUTOCOMMIT = 'SET SESSION autocommit = 1'
/**
 * Sent first, for the others: while a DROP or a TRUNCATE waits for another session's hold on what
 * it drops (a long transaction, a backup), every new read of it queues behind it. So it waits
 * this long, and is refused (1205), not the import's half hour its statement may otherwise take.
 * A DELETE holds no reader back while it waits, and keeps that limit.
 */
const LOCK_WAIT = `SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`
/** "Lock wait timeout exceeded": another session held what the statement waited for. */
const LOCK_WAITED = 1205

/**
 * GET drop-options. Without `facts`: what the sidebar's menus offer in `database`, for it and
 * each of its tables and views. With `facts=1`: what the dialog shows of the table or view
 * `name`, or of the database itself where no name is given.
 */
export async function options(
  ctx: DropContext,
  params: URLSearchParams,
): Promise<DropOptions | DropFacts> {
  droppable(ctx)
  const database = nameOf(params.get('database'), '"database" is a database’s name.')
  const named = params.get('name')
  const name = named === null ? undefined : nameOf(named, '"name" is a table’s or a view’s name.')
  const facts = params.get('facts') === '1'
  if (name !== undefined && !facts) throw bad('A table’s or a view’s "name" goes with "facts=1".')
  refusePin(ctx, name === undefined && facts ? 'database' : 'table', database)
  const server = await readServer(ctx.db, ctx.timeoutMs, urlDatabase(ctx.connection))
  const listed = await listedDatabase(ctx, server, database)
  const may = mayOf(server)
  if (!facts) return await menu(ctx, server, listed, may)
  if (name === undefined) return await databaseFacts(ctx, server, listed, may)
  return await itemFacts(ctx, server, listed, name, may)
}

/**
 * POST drop: a dry run's statement, or its run. In this order, each before anything after it is
 * asked: the viewer may write; the connection isn't pinned away from what goes; the request's
 * shape; what the tool never drops, by its name alone; for a run, a place among the
 * connection's drops, taken with nothing awaited between the look and the taking and given back
 * however it ends (a dry run sends nothing, and takes none); what the server lists, and the
 * refusals that rest on it; then, for a run, the plan built again and held against the one
 * shown, and only then a connection of its own.
 *
 * The plan is the statement's and what it names as the server has it (see `readIdentity`): a
 * table renamed away and another renamed to its name, a view defined anew, or a database that
 * holds more than it did at the Review, is not what was reviewed.
 */
export async function drop(
  ctx: DropContext,
  body: Record<string, unknown>,
): Promise<DropPlan | DropDone> {
  droppable(ctx)
  const kind = kindOf(body.drop)
  const fields = body.drop as Record<string, unknown>
  refusePin(ctx, kind, fields.database)
  const what = whatOf(fields, kind)
  refuseByName(ctx, what)
  const asked = requestOf(body, what)
  const release = asked.dryRun ? () => {} : takePlace(ctx.connection, 'drops', 'drop-limit')
  try {
    const server = await readServer(ctx.db, ctx.timeoutMs, urlDatabase(ctx.connection))
    const resolved = await resolve(ctx, server, what)
    const statement = statementOf(resolved)
    const identity = await readIdentity(
      ctx.db,
      ctx.timeoutMs,
      resolved.kind === 'empty' ? 'table' : resolved.kind,
      resolved.database,
      resolved.name,
    )
    const plan = planOf([statement, identity])
    if (asked.dryRun) {
      return { statement, plan, notes: await notesOf(ctx, server, resolved) }
    }
    if (asked.plan !== plan) {
      throw new DbAdminError(
        'What goes has changed since the Review: review it again.',
        409,
        'plan-changed',
      )
    }
    return await run(ctx, server, resolved, statement)
  } finally {
    release()
  }
}

/** Refuses a viewer who may not write, and a connection nothing can be dropped on. */
function droppable(ctx: DropContext): void {
  if (ctx.access !== 'write') {
    throw new DbAdminError(
      `Dropping needs write access, and connection "${ctx.connection.name}" is read-only.`,
      403,
      'read-only',
    )
  }
  if (typeof ctx.db.importer !== 'function') {
    throw new DbAdminError(
      `Connection "${ctx.connection.name}" can’t drop here: dropping is for MySQL and MariaDB.`,
      400,
      'no-drop',
    )
  }
}

/**
 * Refuses what a connection pinned to its own database drops elsewhere: any database, and a table
 * or view in another. Its own is matched ignoring case here, as the server may compare names so;
 * `resolve`, which knows how it does, asks for its exact name where it doesn't.
 */
function refusePin(ctx: DropContext, kind: DropKind, database: unknown): void {
  const own = pinnedTo(ctx.connection)
  if (own === null) return
  if (kind === 'database') throw onlyOwn(ctx, 'no database')
  const inside =
    typeof database === 'string' && own !== '' && database.toLowerCase() === own.toLowerCase()
  if (!inside) throw onlyOwn(ctx, 'nothing in another')
}

function onlyOwn(ctx: DropContext, what: string): DbAdminError {
  return new DbAdminError(
    `Connection "${ctx.connection.name}" opens its own database only: it drops ${what}.`,
    400,
    'one-database',
  )
}

/**
 * What the tool never drops, by the name alone: anything in the server's own databases, and the
 * database the connection's URL names, which every connection of it selects. That name in
 * another case waits for the server (`resolve`), which says whether it is the same database.
 */
function refuseByName(ctx: DropContext, { kind, database }: DropWhat): void {
  const why = refusalByName(ctx, kind, database)
  if (why !== null) throw refused(why)
}

/**
 * Why `database` is never dropped from, by its name: null where it may be. The URL's database in
 * another case is refused too: where the server folds names it is the connection's own, and
 * where it tells them apart (`server`, once read) it is refused so that it can't be taken for
 * that one, which a person reading the two names may well do. A name that differs from it by an
 * accent is another database, and never refused for it.
 */
function refusalByName(
  ctx: DropContext,
  kind: DropKind,
  database: string,
  server?: DropServer,
): string | null {
  if (SERVER_OWN.has(database.toLowerCase())) {
    return `${quoted(database)} is one of the server’s own databases: the tool drops nothing in it.`
  }
  const own = urlDatabase(ctx.connection)
  if (kind !== 'database' || own === '') return null
  if (database === own) return ownRefusal(ctx, database)
  if (server === undefined || caseless(database) !== caseless(own)) return null
  // Where the server folds names, the same database, unless it folds this name to another than
  // its own: the URL's `Σ` is `σ` to the server, and `ς` is another database there.
  const same =
    server.lowerCaseTableNames !== 0 &&
    server.own.some((name) => foldedAsServer(name) === foldedAsServer(database))
  return same
    ? ownRefusal(ctx, database)
    : `${quoted(database)} differs from ${quoted(own)}, the database connection "${ctx.connection.name}" opens, in case alone: the tool never drops it, so that it can’t be taken for that one.`
}

/**
 * A name with case taken out, for telling whether two names differ in case alone: through upper
 * case, as lower case alone keeps `σ` and a word's last `ς` apart, and `ı` and `ſ` from `i` and `s`.
 */
function caseless(name: string): string {
  return name.toUpperCase().toLowerCase()
}

/**
 * A name as a server with lower_case_table_names set keeps it: each letter lowercased on its own,
 * so `Σ` is `σ` wherever it stands, and `İ` is `i`.
 */
function foldedAsServer(name: string): string {
  return Array.from(name, (letter) => (letter === 'İ' ? 'i' : letter.toLowerCase())).join('')
}

function ownRefusal(ctx: DropContext, database: string): string {
  return `${quoted(database)} is the database connection "${ctx.connection.name}" opens: without it no connection of it opens, so the tool never drops it.`
}

/**
 * Why a database as the server lists it isn't offered, by its name, the pin, or the server's own
 * word for the connection's database, before the grants: null where it is.
 */
function databaseRefusal(ctx: DropContext, server: DropServer, database: string): string | null {
  if (pinnedTo(ctx.connection) !== null) {
    return `Connection "${ctx.connection.name}" opens its own database only: it drops no database.`
  }
  return refusalByName(ctx, 'database', database, server) ?? ownByServer(ctx, server, database)
}

/**
 * The connection's own database, as the server names it: the URL's name folded as the server
 * folds names, where JavaScript's case-insensitive look above may miss it (`Σ`, `İ`).
 */
function ownByServer(ctx: DropContext, server: DropServer, database: string): string | null {
  return server.own.includes(database) ? ownRefusal(ctx, database) : null
}

/** What to drop, by its kind. */
function kindOf(drop: unknown): DropKind {
  if (typeof drop !== 'object' || drop === null || Array.isArray(drop)) {
    throw bad('"drop" is what goes: { kind, database, … }.')
  }
  const { kind } = drop as { kind?: unknown }
  if (kind !== 'table' && kind !== 'view' && kind !== 'database' && kind !== 'empty') {
    throw bad('"drop.kind" is what goes: table, view, database or empty.')
  }
  return kind
}

/** The rest of what goes: its database, its name, and how a table is emptied. */
function whatOf(fields: Record<string, unknown>, kind: DropKind): DropWhat {
  const database = nameOf(fields.database, '"drop.database" is a database’s name.')
  if (kind === 'database') {
    if (fields.name !== undefined) throw bad('A database takes no "name".')
    if (fields.how !== undefined) throw bad('Only "empty" takes "how".')
    return { kind, database }
  }
  const name = nameOf(fields.name, '"drop.name" is a table’s or a view’s name.')
  if (kind !== 'empty') {
    if (fields.how !== undefined) throw bad('Only "empty" takes "how".')
    return { kind, database, name }
  }
  const { how } = fields
  if (how !== 'truncate' && how !== 'delete') throw bad('"drop.how" is truncate or delete.')
  return { kind, database, name, how }
}

/** A name as the server could list it: text of 1 to 64 characters, with no NUL. */
function nameOf(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value || value.length > LONGEST_NAME || value.includes('\0')) {
    throw bad(message)
  }
  return value
}

/**
 * A dry run, or a run with the plan it was shown and the name typed to confirm it: the table's
 * or the database's, exactly as the request names it.
 */
function requestOf(
  body: Record<string, unknown>,
  what: DropWhat,
): { dryRun: true } | { dryRun: false; plan: string } {
  const { dryRun = false, plan, confirm } = body
  if (typeof dryRun !== 'boolean') throw bad('"dryRun" is true or false.')
  if (dryRun) return { dryRun }
  if (typeof plan !== 'string' || !PLAN.test(plan)) throw bad('To run, send the dry run’s "plan".')
  const name = what.name ?? what.database
  if (confirm !== name) {
    throw bad(`To run, send the name typed to confirm, exactly: ${JSON.stringify(name)}.`)
  }
  return { dryRun, plan }
}

/** The database as the server lists it, or a refusal where it doesn't. */
async function listedDatabase(
  ctx: DropContext,
  server: DropServer,
  database: string,
): Promise<string> {
  const listed = await readDatabase(ctx.db, ctx.timeoutMs, database, ignoreCase(server))
  if (listed === undefined) throw refused(`The server lists no database ${quoted(database)}.`)
  const own = pinnedTo(ctx.connection)
  // Where the server compares names as written, a pin's own is that name alone.
  if (own !== null && server.lowerCaseTableNames === 0 && listed !== own) {
    throw onlyOwn(ctx, 'nothing in another')
  }
  return listed
}

/**
 * What goes, as the server lists it now: the database, and the table or view of that kind in it.
 * A name not listed, or listed as another kind, and what the server refuses while a key of
 * another table refers to it (as far as the login sees the keys), are refused here.
 */
async function resolve(ctx: DropContext, server: DropServer, what: DropWhat): Promise<Resolved> {
  // The URL's database in another case, which only the server's way with names decides: before
  // its list is read, where a server that tells names apart may well list no such database.
  const byCase = refusalByName(ctx, what.kind, what.database, server)
  if (byCase !== null) throw refused(byCase)
  const database = await listedDatabase(ctx, server, what.database)
  const same = sameName(ignoreCase(server))
  if (what.kind === 'database') {
    const own = ownByServer(ctx, server, database)
    if (own !== null) throw refused(own)
    const keys = keysFromOtherDatabases(
      await readKeysTo(ctx.db, ctx.timeoutMs, database, undefined, ignoreCase(server)),
      database,
      same,
    )
    const why = keysRefusal(keys, 'drop', database)
    if (why !== null) throw refused(why)
    return { kind: 'database', database }
  }
  const item = await listedItem(ctx, server, database, what.name!)
  const wanted = what.kind === 'view' ? 'view' : 'table'
  if (item.kind !== wanted) throw refused(kindRefusal(database, item))
  const found = {
    kind: what.kind,
    database,
    name: item.name,
    ...(what.how ? { how: what.how } : {}),
    ...(item.kind === 'table' ? { engine: item.engine } : {}),
  }
  if (what.kind === 'view' || what.how === 'delete') return found
  if (what.how === 'truncate' && item.versioned) {
    throw refused(versionedRefusal(inDatabase(database, item.name)))
  }
  const keys = keysFromOthers(
    await readKeysTo(ctx.db, ctx.timeoutMs, database, item.name, ignoreCase(server)),
    database,
    item.name,
    same,
  )
  const why = keysRefusal(keys, what.kind === 'table' ? 'drop' : 'TRUNCATE')
  if (why !== null) throw refused(why)
  return found
}

/** The table or view `name` of `database`, as the server lists it, or a refusal where it doesn't. */
async function listedItem(
  ctx: DropContext,
  server: DropServer,
  database: string,
  name: string,
): Promise<Item> {
  const items = await readItems(ctx.db, ctx.timeoutMs, database, name)
  const listed = asListed(
    items.map((item) => item.name),
    name,
    ignoreCase(server),
  )
  const item = items.find((each) => each.name === listed)
  if (!item) {
    throw refused(`The server lists no table or view ${quoted(name)} in ${quoted(database)}.`)
  }
  return item
}

/** Why a table isn't dropped as a view, a view as a table, or a sequence as either. */
function kindRefusal(database: string, item: Item): string {
  const at = inDatabase(database, item.name)
  if (item.kind === 'view') return `${at} is a view, not a table.`
  if (item.kind === 'table') return `${at} is a table, not a view.`
  return `${at} is a ${item.type.toLowerCase()}: the tool drops tables and views alone.`
}

/** What the login may do by its grants, or null where they couldn't be read. */
function mayOf(server: DropServer): ((database: string, table?: string) => DropMay) | null {
  return server.grants === null ? null : dropMayReader(server.grants, readingOf(server))
}

/** One choice as the grants say: allowed, not, or not known where they couldn't be read. */
function granted(
  server: DropServer,
  may: DropMay | null,
  privilege: 'DROP' | 'DELETE',
  on: string,
): DropChoice {
  if (may === null) return unreadable(server.unreadable ?? '')
  return byGrants(privilege === 'DROP' ? may.drop : may.delete, privilege, on)
}

/** The sidebar's menus in one database. */
async function menu(
  ctx: DropContext,
  server: DropServer,
  database: string,
  may: ((database: string, table?: string) => DropMay) | null,
): Promise<DropOptions> {
  const items = await readItems(ctx.db, ctx.timeoutMs, database)
  const refusal = refusalByName(ctx, 'table', database)
  const own = databaseRefusal(ctx, server, database)
  return {
    database,
    drop:
      own === null
        ? granted(server, may?.(database) ?? null, 'DROP', quoted(database))
        : notAllowed(own),
    items: items.map((item) => {
      const kind = item.kind === 'view' ? 'view' : 'table'
      const at = inDatabase(database, item.name)
      if (refusal !== null || item.kind === 'other') {
        const no = notAllowed(refusal ?? kindRefusal(database, item))
        return { name: item.name, kind, drop: no, ...(kind === 'table' ? { empty: no } : {}) }
      }
      const held = may?.(database, item.name) ?? null
      const drop = granted(server, held, 'DROP', at)
      if (kind === 'view') return { name: item.name, kind, drop }
      const empty =
        held === null
          ? drop
          : held.drop || held.delete
            ? ALLOWED
            : notAllowed(`This login has no DROP or DELETE on ${at}.`)
      return { name: item.name, kind, drop, empty }
    }),
  }
}

/** What the dialog shows of a table or a view. */
async function itemFacts(
  ctx: DropContext,
  server: DropServer,
  database: string,
  name: string,
  may: ((database: string, table?: string) => DropMay) | null,
): Promise<DropFacts> {
  const item = await listedItem(ctx, server, database, name)
  const at = inDatabase(database, item.name)
  const refusal = refusalByName(ctx, 'table', database)
  const kind = item.kind === 'view' ? 'view' : 'table'
  const base = { kind, product: server.product, database, name: item.name } as const
  if (refusal !== null || item.kind === 'other') {
    const no = notAllowed(refusal ?? kindRefusal(database, item))
    return { ...base, drop: no, ...(kind === 'table' ? { truncate: no, delete: no } : {}) }
  }
  const held = may?.(database, item.name) ?? null
  const [{ views, byName }, create] = await Promise.all([
    readViewsOf(ctx.db, ctx.timeoutMs, server.product, database, item.name),
    readCreate(ctx.db, ctx.timeoutMs, kind, database, item.name),
  ])
  if (kind === 'view') {
    return { ...base, drop: granted(server, held, 'DROP', at), views, viewsByName: byName, create }
  }
  const same = sameName(ignoreCase(server))
  const [keys, triggers, rows] = await Promise.all([
    readKeysTo(ctx.db, ctx.timeoutMs, database, item.name, ignoreCase(server)),
    readTriggers(ctx.db, ctx.timeoutMs, database, item.name),
    countRows(ctx.db, database, item.name, item.rows),
  ])
  const others = keysFromOthers(keys, database, item.name, same)
  const drop = granted(server, held, 'DROP', at)
  const keyed = (statement: 'drop' | 'TRUNCATE') => {
    const why = keysRefusal(others, statement)
    return why === null ? null : notAllowed(why)
  }
  const truncate = item.versioned
    ? notAllowed(versionedRefusal(at))
    : held !== null && !held.drop
      ? notAllowed(`This login has no DROP on ${at}: Truncate needs it.`)
      : drop
  return {
    ...base,
    drop: drop.allowed ? (keyed('drop') ?? drop) : drop,
    truncate: truncate.allowed ? (keyed('TRUNCATE') ?? truncate) : truncate,
    delete: granted(server, held, 'DELETE', at),
    rows,
    bytes: item.bytes,
    engine: item.engine,
    transactional: transactional(item.engine),
    triggers: triggers.map(({ name: trigger, event }) => ({ name: trigger, event })),
    views,
    viewsByName: byName,
    create,
  }
}

/** What the dialog shows of a database. */
async function databaseFacts(
  ctx: DropContext,
  server: DropServer,
  database: string,
  may: ((database: string, table?: string) => DropMay) | null,
): Promise<DropFacts> {
  const same = sameName(ignoreCase(server))
  const [items, keys, counts] = await Promise.all([
    readItems(ctx.db, ctx.timeoutMs, database),
    readKeysTo(ctx.db, ctx.timeoutMs, database, undefined, ignoreCase(server)),
    readCounts(ctx.db, ctx.timeoutMs, database),
  ])
  const own = databaseRefusal(ctx, server, database)
  const why = keysRefusal(keysFromOtherDatabases(keys, database, same), 'drop', database)
  const drop =
    own !== null
      ? notAllowed(own)
      : why !== null
        ? notAllowed(why)
        : granted(server, may?.(database) ?? null, 'DROP', quoted(database))
  return {
    kind: 'database',
    product: server.product,
    database,
    drop,
    rows: aboutRows(items),
    bytes: bytesOf(items),
    counts: {
      tables: items.filter((item) => item.kind !== 'view').length,
      views: items.filter((item) => item.kind === 'view').length,
      ...counts,
    },
  }
}

/**
 * What the Review says beside the statement: what goes with a table, the views that break, what
 * an emptying does to the rows that refer to it, all the way down its cascades, what its engine
 * keeps of a DELETE stopped partway, and where the grants say the server is likely to refuse.
 */
async function notesOf(
  ctx: DropContext,
  server: DropServer,
  { kind, database, name, how, engine }: Resolved,
): Promise<DropNote[]> {
  const notes: DropNote[] = []
  const may = mayOf(server)?.(database, name)
  const privilege = kind === 'empty' && how === 'delete' ? 'DELETE' : 'DROP'
  if (may && !(privilege === 'DROP' ? may.drop : may.delete)) {
    const on = name === undefined ? quoted(database) : inDatabase(database, name)
    notes.push({
      refusal: true,
      message: `By its grants, this login has no ${privilege} on ${on}: the server is likely to refuse.`,
    })
  }
  if (kind === 'database') return notes
  if (kind === 'table' || kind === 'view') {
    const [triggers, { views, byName }, view] = await Promise.all([
      kind === 'table' ? readTriggers(ctx.db, ctx.timeoutMs, database, name) : [],
      readViewsOf(ctx.db, ctx.timeoutMs, server.product, database, name!),
      kind === 'view' ? readView(ctx.db, ctx.timeoutMs, database, name!) : null,
    ])
    const definer = view && definerNote(server, inDatabase(database, name!), view.definer)
    return [...notes, ...dropNotes(triggers, views, byName), ...(definer ? [definer] : [])]
  }
  const [triggers, cascade, [item]] = await Promise.all([
    readTriggers(ctx.db, ctx.timeoutMs, database, name),
    how === 'delete'
      ? cascadeOf(ctx, server, database, name!, may?.delete === true && !may.drop)
      : null,
    readItems(ctx.db, ctx.timeoutMs, database, name),
  ])
  const listed = item && item.name === name ? item : undefined
  return [
    ...notes,
    ...emptyNotes(how!, triggers, cascade ? cascadeNotes(cascade) : [], listed?.rows ?? null, {
      at: inDatabase(database, name!),
      engine: engine ?? null,
      versioned: listed?.versioned ?? false,
    }),
  ]
}

/**
 * What a DELETE of every row of `name` meets, level by level: each key that refers to a table
 * whose rows go (see `reachOf`), and, for a key that holds them back, whether its table has a row.
 */
async function cascadeOf(
  ctx: DropContext,
  server: DropServer,
  database: string,
  name: string,
  deleteOnly: boolean,
): Promise<Cascade> {
  const same = sameName(ignoreCase(server))
  const { reached, found } = await reachOf(ctx, server, database, name)
  const root = reached[0]!
  const find = (key: Key) =>
    reached.find((table) => same(table.database, key.database) && same(table.table, key.table))
  // Whether a table whose key holds rows back has a row: asked once a table.
  const asked = new Map<string, Promise<boolean | null>>()
  const fold = (text: string) => (ignoreCase(server) ? text.toLowerCase() : text)
  const hasAny = (key: Key) => {
    const id = JSON.stringify([fold(key.database), fold(key.table)])
    if (!asked.has(id)) asked.set(id, hasRows(ctx.db, ctx.timeoutMs, key.database, key.table))
    return asked.get(id)!
  }
  const keys: Referring[] = await Promise.all(
    found.map(async ({ key, parent }) => ({
      key,
      parent,
      child: find(key) ?? null,
      rows: key.onDelete === 'CASCADE' || key.onDelete === 'SET NULL' ? null : await hasAny(key),
    })),
  )
  return { root, keys, ...shapeOf(root, keys), deleteOnly }
}

/**
 * The tables whose rows a DELETE of every row of `name` removes, it first: each a key with ON
 * DELETE CASCADE leads to from one of them, in any database as far as the login sees the keys,
 * each table once, however the keys go round. With them, every key met that refers to one of
 * them, and the table it refers to. It reads as deep as InnoDB follows a cascade, and no deeper.
 */
async function reachOf(
  ctx: DropContext,
  server: DropServer,
  database: string,
  name: string,
): Promise<{ reached: Reached[]; found: { key: Key; parent: Reached }[] }> {
  const same = sameName(ignoreCase(server))
  const root: Reached = { database, table: name, path: [] }
  const reached: Reached[] = [root]
  const known = (key: Key) =>
    reached.some((table) => same(table.database, key.database) && same(table.table, key.table))
  const found: { key: Key; parent: Reached }[] = []
  let level = [root]
  for (let depth = 0; level.length && depth < CASCADE_LEVELS; depth++) {
    const keys = await readKeysToTables(
      ctx.db,
      ctx.timeoutMs,
      level.map((table) => ({ database: table.database, name: table.table })),
      ignoreCase(server),
    )
    const next: Reached[] = []
    for (const key of keys) {
      const parent = level.find(
        (table) => same(table.database, key.toDatabase) && same(table.table, key.to),
      )!
      found.push({ key, parent })
      if (key.onDelete !== 'CASCADE' || known(key)) continue
      const child = { database: key.database, table: key.table, path: [...parent.path, key] }
      reached.push(child)
      next.push(child)
    }
    level = next
  }
  return { reached, found }
}

/**
 * How deep a cascade goes: a circle of keys between tables, each with ON DELETE CASCADE, which has
 * no end but the rows'; else the longest way from the emptied table, where it is as deep as
 * InnoDB follows, or deeper.
 */
function shapeOf(root: Reached, keys: readonly Referring[]): Pick<Cascade, 'deep' | 'circle'> {
  const out = new Map<Reached, { key: Key; child: Reached }[]>()
  for (const { key, parent, child } of keys) {
    if (key.onDelete !== 'CASCADE' || !child || child === parent) continue
    out.set(parent, [...(out.get(parent) ?? []), { key, child }])
  }
  const way: Reached[] = []
  const wayKeys: Key[] = []
  const done = new Set<Reached>()
  const circleFrom = (table: Reached): Key[] | null => {
    way.push(table)
    for (const { key, child } of out.get(table) ?? []) {
      const at = way.indexOf(child)
      if (at !== -1) return [...wayKeys.slice(at), key]
      if (done.has(child)) continue
      wayKeys.push(key)
      const circle = circleFrom(child)
      if (circle) return circle
      wayKeys.pop()
    }
    way.pop()
    done.add(table)
    return null
  }
  const circle = circleFrom(root)
  if (circle) return { circle, deep: null }
  const longest = new Map<Reached, Key[]>()
  const deepestFrom = (table: Reached): Key[] => {
    const known = longest.get(table)
    if (known) return known
    let deepest: Key[] = []
    for (const { key, child } of out.get(table) ?? []) {
      const way = [key, ...deepestFrom(child)]
      if (way.length > deepest.length) deepest = way
    }
    longest.set(table, deepest)
    return deepest
  }
  const deep = deepestFrom(root)
  return { circle: null, deep: deep.length >= CASCADE_LEVELS ? deep : null }
}

/**
 * Logs the statement as it is sent, then sends it on a connection of its own, and logs its
 * outcome; after anything but `ran`, reads back what the server lists, and after an emptying
 * that ran on MySQL, has its counts of rows refreshed (see `refresh`). It throws only when the
 * connection can't be had, or made ready, before anything is sent.
 */
async function run(
  ctx: DropContext,
  server: DropServer,
  resolved: Resolved,
  statement: string,
): Promise<DropDone> {
  const started = performance.now()
  const audit: DropAudit = {
    step: 'start',
    kind: resolved.kind,
    ...(resolved.how ? { how: resolved.how } : {}),
  }
  let importer: Importer | undefined
  try {
    importer = await ctx.db.importer!()
    await settle(importer, resolved.how === 'delete' ? AUTOCOMMIT : LOCK_WAIT, ctx.timeoutMs)
  } catch (error) {
    if (importer) await close(importer)
    // Nothing was sent: logged as shown, not run.
    await log(ctx, audit, `${statement};\n`)
    await logEnd(ctx, audit, { statement, state: 'not-run' }, started, (error as Error).message)
    throw error
  }
  // In the log before it is sent: what ran is never more than what it says.
  await log(ctx, audit, `${statement};\n`)
  const {
    outcomes: [outcome],
    unsent,
  } = await send(importer, [statement], [statement], ctx.statementMs)
  const { error } = outcome!
  await logEnd(
    ctx,
    audit,
    outcome!,
    started,
    error
      ? `ERROR ${error.errno} (${error.code}): ${error.message}`
      : unsent && `Not sent: ${unsent}`,
  )
  if (outcome!.state === 'ran') {
    const notes = resolved.kind === 'empty' ? await refresh(ctx, server, resolved, audit) : []
    return { outcome: outcome!, ...(notes.length ? { notes } : {}) }
  }
  const { left, notes } = await readBack(ctx, server, resolved)
  const said = [...whyNotes(resolved, outcome!, left), ...notes]
  return { outcome: outcome!, left, ...(said.length ? { notes: said } : {}) }
}

/**
 * What Done says of a statement that didn't run, or may not have: another session's hold on it,
 * which the lock wait gave up on; and for a DELETE, what its engine kept of it.
 */
function whyNotes(
  { kind, database, name, how, engine }: Resolved,
  { state, error }: Outcome,
  left: DropLeft,
): DropNote[] {
  if (how === 'delete') {
    return state === 'in-doubt'
      ? stoppedNotes(inDatabase(database, name!), engine ?? null, error, left)
      : []
  }
  if (error?.errno !== LOCK_WAITED) return []
  const held =
    kind === 'database' ? 'something in the database' : kind === 'view' ? 'the view' : 'the table'
  return [
    {
      message: `Another session holds ${held}, for example a long transaction or a backup: the server waited ${LOCK_WAIT_S} seconds for it, then refused, so nothing was ${kind === 'empty' ? 'emptied' : 'dropped'}. Try again later.`,
    },
  ]
}

/**
 * After an emptying that ran on MySQL: ANALYZE TABLE, so that the count of rows MySQL keeps (for a
 * day, by default: information_schema_stats_expiry), which the sidebar shows, is not the old one:
 * the table's, and those of the tables its DELETE's cascade deleted rows from, up to
 * `REFRESHED_MOST` of them. Each is logged as a statement of its own. It changes no rows, and what
 * becomes of it changes nothing of the emptying's outcome. None is sent before MySQL 8.0.24 (see
 * `analyzeSafe`), on a table the grants say the login may not send it on (SELECT and INSERT), or
 * after one that failed: Done says which counts may be old, and why. The sidebar's listing of
 * every table stays as fast as it is.
 */
async function refresh(
  ctx: DropContext,
  server: DropServer,
  resolved: Resolved,
  start: DropAudit,
): Promise<DropNote[]> {
  if (server.product !== 'MySQL') return []
  const root = { database: resolved.database, table: resolved.name! }
  const { reached, notes } = await cascadeReached(ctx, server, resolved)
  const tables = [root, ...reached]
  if (!analyzeSafe(server)) {
    return [
      ...staleNotes(
        root,
        tables.map((table) => ({ table, why: 'version' })),
      ),
      ...notes,
    ]
  }
  const may = mayOf(server)
  const stale: Stale[] = []
  let failed = false
  let sent = 0
  for (const table of tables) {
    const held = may?.(table.database, table.table)
    if (held && !held.analyze) stale.push({ table, why: 'grants' })
    else if (failed) stale.push({ table, why: 'stopped' })
    else if (table !== root && sent === REFRESHED_MOST) stale.push({ table, why: 'bound' })
    else {
      if (table !== root) sent += 1
      const error = await analyze(ctx, table, start)
      if (error !== undefined) {
        stale.push({ table, why: { failed: error } })
        failed = true
      }
    }
  }
  return [...staleNotes(root, stale), ...notes]
}

/**
 * The tables a DELETE's cascade deleted rows from, the emptied table left out: none after a
 * TRUNCATE. Where the keys can't be read, none, and a note that says so: the DELETE has run.
 */
async function cascadeReached(
  ctx: DropContext,
  server: DropServer,
  { how, database, name }: Resolved,
): Promise<{ reached: Reached[]; notes: DropNote[] }> {
  if (how !== 'delete') return { reached: [], notes: [] }
  try {
    return { reached: (await reachOf(ctx, server, database, name!)).reached.slice(1), notes: [] }
  } catch (error) {
    console.error(
      'otw-db: an Empty ran, and the tables its cascade reached could not be read',
      error,
    )
    const why = error instanceof Error ? error.message : String(error)
    return {
      reached: [],
      notes: [
        {
          message: `The tables its cascade deleted rows from couldn’t be read (${why}), so the sidebar may show their old counts of rows for a while: a day, by default.`,
        },
      ],
    }
  }
}

/** One table's ANALYZE TABLE, logged as a statement of its own: what it failed with, if it did. */
async function analyze(
  ctx: DropContext,
  table: { database: string; table: string },
  start: DropAudit,
): Promise<string | undefined> {
  const statement = analyzeOf(table)
  const audit: DropAudit = { ...start, analyze: true }
  const started = performance.now()
  await log(ctx, audit, `${statement};\n`)
  let failed: string | undefined
  try {
    const { rows } = await ctx.db.query(statement, {
      access: 'write',
      maxRows: 100,
      timeoutMs: ctx.timeoutMs,
    })
    // ANALYZE answers what it couldn't do as rows: Table, Op, Msg_type, Msg_text.
    const error = rows.find(([, , type]) => type?.toLowerCase() === 'error')
    if (error) failed = error[3] ?? 'ANALYZE TABLE failed'
  } catch (error) {
    failed =
      error instanceof QueryError && error.details.errno !== undefined
        ? `ERROR ${error.details.errno} (${error.sqlState ?? 'HY000'}): ${error.message}`
        : (error as Error).message
  }
  await logEnd(
    ctx,
    audit,
    { statement, state: failed === undefined ? 'ran' : 'refused' },
    started,
    failed,
  )
  return failed
}

/**
 * Readies the run's own session: for a DELETE, autocommit on, as on a server whose sessions start
 * with it off the DELETE would otherwise be left in a transaction the connection's close rolls
 * back; for the others, a short lock wait (see `LOCK_WAIT`). Nothing is sent where the session
 * won't take it.
 */
async function settle(importer: Importer, setting: string, timeoutMs: number): Promise<void> {
  const { error } = await importer.run(setting, { timeoutMs })
  if (error) {
    throw new DbAdminError(
      `The run’s connection refused ${setting} (ERROR ${error.errno} (${error.code}): ${error.message}), so nothing was sent.`,
      502,
      'connection-failed',
    )
  }
}

/**
 * What the server lists after a statement that didn't run, or may not have: whether it is still
 * there; for a database, what is left in it; for a table emptied, its rows. A read that fails is
 * said, not thrown: the statement's outcome stands.
 */
async function readBack(
  ctx: DropContext,
  server: DropServer,
  { kind, database, name }: Resolved,
): Promise<{ left: DropLeft; notes: DropNote[] }> {
  try {
    const listed = await readDatabase(ctx.db, ctx.timeoutMs, database, ignoreCase(server))
    if (listed !== database) return { left: { there: false }, notes: [] }
    if (kind === 'database') {
      const items = await readItems(ctx.db, ctx.timeoutMs, database)
      return {
        left: {
          there: true,
          items: items.slice(0, LEFT_SHOWN).map((item) => ({
            name: item.name,
            kind: item.kind === 'view' ? 'view' : 'table',
          })),
          total: items.length,
        },
        notes: [],
      }
    }
    const item = (await readItems(ctx.db, ctx.timeoutMs, database, name)).find(
      (each) => each.name === name,
    )
    if (!item) return { left: { there: false }, notes: [] }
    if (kind !== 'empty') return { left: { there: true }, notes: [] }
    return {
      left: { there: true, rows: await countRows(ctx.db, database, name!, item.rows) },
      notes: [],
    }
  } catch (error) {
    console.error('otw-db: a drop didn’t run, and what is there could not be read back', error)
    const why = error instanceof Error ? error.message : String(error)
    return {
      left: { there: null },
      notes: [{ message: `What is there now couldn’t be read back: ${why}` }],
    }
  }
}

/** The end of a run in the audit log: its outcome, and its error. */
function logEnd(
  ctx: DropContext,
  start: DropAudit,
  outcome: Outcome,
  started: number,
  error: string | undefined,
): Promise<void> {
  return log(
    ctx,
    { ...start, step: 'end', outcome: outcome.state },
    `${outcome.statement}; -- ${outcome.state}\n`,
    {
      durationMs: Math.round(performance.now() - started),
      ...(error === undefined ? {} : { error }),
    },
  )
}

function log(
  ctx: DropContext,
  drop: DropAudit,
  statement: string,
  more: { durationMs?: number; error?: string } = {},
): Promise<void> {
  return ctx.record({
    viewer: ctx.viewer.id,
    connection: ctx.connection.name,
    action: 'drop',
    statement,
    durationMs: 0,
    ...more,
    drop,
  })
}

function ignoreCase(server: DropServer): boolean {
  return server.lowerCaseTableNames !== 0
}

function bad(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'bad-request')
}

function refused(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'refused')
}
