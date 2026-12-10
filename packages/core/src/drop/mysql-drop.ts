import { backtick } from '../drivers/mysql.ts'
import {
  allows,
  grantsReader,
  parseGrant,
  tableAllows,
  tableGrantsReader,
  type GrantReading,
} from '../import/grants.ts'
import type { Item, Key } from './mysql-facts.ts'
import type { DropChoice, DropKind, DropLeft, DropNote, DropRows } from './protocol.ts'

/*
 * A drop's one statement, written from the names as the server lists them, and what the dialog
 * and the Review say of it: what the login's grants allow (a help: the server decides), and what
 * the tool never sends. Nothing here asks the server anything.
 */

/** Rows past which a DELETE is slow enough that the Review suggests Truncate. */
const MANY_ROWS = 1_000_000
/**
 * InnoDB follows a cascade this many levels deep at most, the DELETE itself the first: a row 15
 * keys away is past it, and the server refuses the DELETE (MySQL 3008, MariaDB 1296).
 */
export const CASCADE_LEVELS = 15
/** How long a drop waits for another session's hold on what it drops, in seconds: see `run`. */
export const LOCK_WAIT_S = 10
/** The engines that can't undo part of a statement, by their names in small letters. */
const NOT_UNDONE: ReadonlySet<string> = new Set([
  'myisam',
  'aria',
  'memory',
  'heap',
  'csv',
  'archive',
  'mrg_myisam',
  'merge',
  'blackhole',
])

/** What the login may do to a database, or to one of its tables or views, by its grants. */
export interface DropMay {
  drop: boolean
  delete: boolean
  /** ANALYZE TABLE, which needs SELECT and INSERT. */
  analyze: boolean
}

/**
 * What the login may do by its SHOW GRANTS, read once for every name asked about: in a database,
 * its privileges on everything and on the database, as the server reads them; on a table or a
 * view, those and its rows about that table alone.
 */
export function dropMayReader(
  grants: readonly string[],
  reading: GrantReading,
): (database: string, table?: string) => DropMay {
  const inDatabase = grantsReader(grants, reading)
  const onTable = tableGrantsReader(grants, reading)
  const none: ReadonlySet<string> = new Set()
  return (database, table) => {
    const there = inDatabase(database)
    const own = table === undefined ? none : onTable(database, table)
    const holds = (privilege: string) => allows(there, privilege) || tableAllows(own, privilege)
    return {
      drop: holds('DROP'),
      delete: holds('DELETE'),
      analyze: holds('SELECT') && holds('INSERT'),
    }
  }
}

/**
 * Whether the login holds `privilege` on everything, by its name: SYSTEM_USER, which MySQL
 * lists on a line of its own. ALL PRIVILEGES is not taken for it.
 */
export function holdsGlobally(grants: readonly string[], privilege: string): boolean {
  return grants.some((line) => {
    const grant = parseGrant(line)
    return (
      grant !== null &&
      !grant.revoke &&
      grant.database === null &&
      grant.privileges.includes(privilege)
    )
  })
}

/** What a drop names, as the server lists it. */
export interface Resolved {
  kind: DropKind
  database: string
  /** The table or view, as listed; absent for a database. */
  name?: string
  how?: 'truncate' | 'delete'
  /** A table's storage engine, as the server names it. */
  engine?: string | null
}

/** The one statement: each name in backticks, the database's always, never IF EXISTS. */
export function statementOf({ kind, database, name, how }: Resolved): string {
  if (kind === 'database') return `DROP DATABASE ${backtick(database)}`
  const table = `${backtick(database)}.${backtick(name!)}`
  if (kind === 'view') return `DROP VIEW ${table}`
  if (kind === 'table') return `DROP TABLE ${table}`
  return how === 'truncate' ? `TRUNCATE TABLE ${table}` : `DELETE FROM ${table}`
}

/**
 * After an emptying on MySQL: the statement that has the server count a table's rows again,
 * for its cached count. NO_WRITE_TO_BINLOG: a replica keeps its own.
 */
export function analyzeOf({ database, table }: { database: string; table: string }): string {
  return `ANALYZE NO_WRITE_TO_BINLOG TABLE ${backtick(database)}.${backtick(table)}`
}

/**
 * Whether ANALYZE TABLE may refresh MySQL's cached count of a table's rows without holding back
 * a read of it: on MySQL 8.0.24 and later. Before, it flushes the table, so every new statement
 * on it waits for those already running ("Waiting for table flush"), a long report or a backup's
 * read for as long as that takes. MariaDB keeps no such count.
 */
export function analyzeSafe(server: { product: string; version: string }): boolean {
  return server.product === 'MySQL' && atLeast(server.version, [8, 0, 24])
}

/** The most tables a cascade reached whose counts of rows are refreshed after an Empty. */
export const REFRESHED_MOST = 20
/** The most tables a note names: past them, it counts the rest. */
const NAMED_MOST = 3

/**
 * Why MySQL's cached count of a table's rows wasn't refreshed after an Empty: the server's
 * version, the login's grants, past `REFRESHED_MOST`, the ANALYZE failed, or one before it did.
 */
export type Unrefreshed = 'version' | 'grants' | 'bound' | 'stopped' | { failed: string }

/** A table whose count of rows may show the old number after an Empty, and why. */
export interface Stale {
  table: { database: string; table: string }
  why: Unrefreshed
}

/**
 * What Done says of the counts of rows an Empty left as MySQL had them: the emptied table's
 * (`root`), and those of the tables its cascade deleted rows from, named, past a few counted;
 * one note for each reason, in the order met.
 */
export function staleNotes(
  root: { database: string; table: string },
  stale: readonly Stale[],
): DropNote[] {
  const groups = new Map<string, { why: Unrefreshed; tables: Stale['table'][] }>()
  for (const { table, why } of stale) {
    const id = typeof why === 'string' ? why : JSON.stringify(why)
    const group = groups.get(id) ?? { why, tables: [] }
    group.tables.push(table)
    groups.set(id, group)
  }
  return [...groups.values()].map(({ why, tables }) => {
    const others = tables.filter((table) => table !== root)
    const reached = others.length ? namesOf(others) : ''
    const whose =
      others.length === tables.length
        ? `the rows of ${reached}, where its cascade deleted rows,`
        : reached
          ? `its rows, and of those of ${reached}, where its cascade deleted rows too,`
          : 'its rows'
    if (typeof why !== 'string') {
      return {
        message: `MySQL’s cached count of ${whose} couldn’t be refreshed (${why.failed}), so the sidebar may show the old number for a while: a day, by default.`,
      }
    }
    const because = {
      version:
        'before MySQL 8.0.24, ANALYZE TABLE, which would refresh it, makes every new read of a table wait for the reads already running, so the tool doesn’t send it',
      grants: `this login may not refresh it, as ANALYZE TABLE needs SELECT and INSERT on ${tables.length === 1 ? 'the table' : 'each table'}`,
      bound: `the tool refreshes it for ${REFRESHED_MOST} tables of a cascade, and no more`,
      stopped: 'once an ANALYZE TABLE failed, the tool sent no more',
    }[why]
    return {
      message: `The sidebar’s count of ${whose} is MySQL’s cached estimate, and may show the old number for a while, a day by default: ${because}.`,
    }
  })
}

/** Tables in a sentence: each named, up to a few, then how many more. */
function namesOf(tables: readonly { database: string; table: string }[]): string {
  const named = tables.slice(0, NAMED_MOST).map(tableOf)
  const more = tables.length - named.length
  if (more) return `${named.join(', ')} and ${more} more ${more === 1 ? 'table' : 'tables'}`
  return named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0]!
}

/** Why a MariaDB system-versioned table isn't emptied by TRUNCATE. */
export function versionedRefusal(at: string): string {
  return `${at} is system-versioned: the server refuses TRUNCATE TABLE on it (4137).`
}

/**
 * MySQL 8.0.16 and later refuse DROP VIEW (1227) to a login without SYSTEM_USER where the view's
 * definer holds it, as root does: the Review says so where the definer isn't the login and its
 * grants don't name SYSTEM_USER. A note, not a refusal: the definer may not hold it.
 */
export function definerNote(
  server: { product: string; version: string; user: string; grants: string[] | null },
  at: string,
  definer: string | null,
): DropNote | null {
  if (server.product !== 'MySQL' || !atLeast(server.version, [8, 0, 16])) return null
  if (!definer || definer === server.user || server.grants === null) return null
  if (holdsGlobally(server.grants, 'SYSTEM_USER')) return null
  return {
    message: `${at} was defined by ${definer}, and this login doesn’t hold SYSTEM_USER: if ${definer} does, as root does, MySQL refuses the drop (1227).`,
  }
}

/** Whether a version such as `8.4.3` is `least` or later. */
function atLeast(version: string, least: readonly number[]): boolean {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10))
  for (const [i, wanted] of least.entries()) {
    const part = parts[i] ?? 0
    if (Number.isNaN(part) || part !== wanted) return !Number.isNaN(part) && part > wanted
  }
  return true
}

/** A name as SQL writes it, for a sentence: never refused, whatever it holds. */
export function quoted(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

/** A table or view in its database, as SQL writes it. */
export function inDatabase(database: string, name: string): string {
  return `${quoted(database)}.${quoted(name)}`
}

export const ALLOWED: DropChoice = { allowed: true }

export function notAllowed(why: string): DropChoice {
  return { allowed: false, why }
}

/** What the grants say of a privilege: allowed, or why not. */
export function byGrants(held: boolean, privilege: string, on: string): DropChoice {
  return held ? ALLOWED : notAllowed(`This login has no ${privilege} on ${on}.`)
}

/** Why nothing can be offered where the grants couldn't be read. */
export function unreadable(why: string): DropChoice {
  return notAllowed(`The login’s grants couldn’t be read: ${why}`)
}

/** The keys that refer to a table from another table: those that stop DROP TABLE and TRUNCATE. */
export function keysFromOthers(
  keys: readonly Key[],
  database: string,
  table: string,
  same: (a: string, b: string) => boolean,
): Key[] {
  return keys.filter((key) => !(same(key.database, database) && same(key.table, table)))
}

/** The keys that refer to a database's tables from another database: those that stop DROP DATABASE. */
export function keysFromOtherDatabases(
  keys: readonly Key[],
  database: string,
  same: (a: string, b: string) => boolean,
): Key[] {
  return keys.filter((key) => !same(key.database, database))
}

/** Why the server refuses a drop while these keys stand; null where none does. */
export function keysRefusal(
  keys: readonly Key[],
  statement: 'drop' | 'TRUNCATE',
  database?: string,
): string | null {
  if (!keys.length) return null
  const each = keys.map((key) => {
    const to = database === undefined ? 'it' : inDatabase(database, key.to)
    return `${inDatabase(key.database, key.table)} refers to ${to} (${key.constraint}).`
  })
  const after =
    statement === 'drop'
      ? 'The server refuses the drop while that key stands.'
      : 'The server refuses TRUNCATE while that key stands: Delete every row can empty it.'
  return `${each.join(' ')} ${keys.length > 1 ? after.replace('that key stands', 'those keys stand') : after}`
}

/** The Review's notes for dropping a table or a view: what goes with it, and what breaks. */
export function dropNotes(
  triggers: readonly { name: string }[],
  views: readonly { database: string; name: string }[],
  byName: boolean,
): DropNote[] {
  const notes: DropNote[] = []
  if (triggers.length) {
    notes.push({
      message: `Its ${plural(triggers.length, 'trigger')} ${triggers.length === 1 ? 'goes' : 'go'} with it: ${triggers.map((t) => quoted(t.name)).join(', ')}.`,
    })
  }
  if (views.length) {
    const names = views.map((view) => inDatabase(view.database, view.name)).join(', ')
    notes.push({
      message: byName
        ? `${names} ${views.length === 1 ? 'names' : 'name'} it, and may read it: such a view stays, and every read of it fails (1356) once it has gone.`
        : `${names} ${views.length === 1 ? 'reads' : 'read'} it: such a view stays, and every read of it fails (1356) once it has gone.`,
    })
  }
  return notes
}

/**
 * The Review's notes for emptying a table: its DELETE triggers; for a DELETE, what it does to the
 * rows that refer to it (`keys`, see `cascadeNotes`), what its engine keeps of a DELETE that
 * stops partway, the history a system-versioned table keeps, and, for many rows, that Truncate
 * is faster.
 */
export function emptyNotes(
  how: 'truncate' | 'delete',
  triggers: readonly { name: string; event: string }[],
  keys: readonly DropNote[],
  guess: number | null,
  table: { at: string; engine: string | null; versioned: boolean },
): DropNote[] {
  const notes: DropNote[] = []
  const deletes = triggers.filter((trigger) => trigger.event === 'DELETE')
  if (deletes.length) {
    const names = deletes.map((t) => quoted(t.name)).join(', ')
    notes.push({
      message:
        how === 'truncate'
          ? `Its DELETE ${deletes.length === 1 ? 'trigger' : 'triggers'} ${names} ${deletes.length === 1 ? 'doesn’t' : 'don’t'} fire.`
          : `Its DELETE ${deletes.length === 1 ? 'trigger' : 'triggers'} ${names} ${deletes.length === 1 ? 'fires' : 'fire'} for each row.`,
    })
  }
  if (how === 'truncate') return notes
  notes.push(...keys)
  const kept = partKept(table.at, table.engine)
  if (kept) {
    notes.push({
      message: `${kept.words}: if the DELETE stops at its time limit or on an error, the rows it deleted before then ${kept.stay} deleted.`,
    })
  }
  if (table.versioned) {
    notes.push({
      message: `${table.at} is system-versioned: the rows a DELETE removes stay in its history, which SELECT … FOR SYSTEM_TIME ALL still reads. The tool doesn’t remove history.`,
    })
  }
  if (guess !== null && guess > MANY_ROWS) {
    notes.push({
      message: kept
        ? `It has about ${guess.toLocaleString('en')} rows: a DELETE of that many takes long. Truncate is much faster, where the login may.`
        : `It has about ${guess.toLocaleString('en')} rows: a DELETE of that many takes long, and the server undoes it all if it fails. Truncate is much faster, where the login may.`,
    })
  }
  return notes
}

/** Whether a table's engine undoes a statement stopped partway: InnoDB's does, and only it is taken to. */
export function transactional(engine: string | null): boolean {
  return engine?.toLowerCase() === 'innodb'
}

/**
 * What the Review and Done say of a table whose engine may not undo a statement stopped partway:
 * which it is, and whether what was deleted then stays or may; null for InnoDB.
 */
function partKept(at: string, engine: string | null): { words: string; stay: string } | null {
  if (transactional(engine)) return null
  if (engine !== null && NOT_UNDONE.has(engine.toLowerCase())) {
    return {
      words: `${at} is stored by ${engine}, which can’t undo part of a statement`,
      stay: 'stay',
    }
  }
  return {
    words: `${at} is stored by ${engine ?? 'an engine the server doesn’t name'}, which may not undo part of a statement`,
    stay: 'may stay',
  }
}

/**
 * What Done says of a DELETE that didn't run, or may not have: InnoDB undoes one stopped at its
 * time limit; another engine keeps what it deleted before it stopped, and the table's rows as
 * they were read back are said.
 */
export function stoppedNotes(
  at: string,
  engine: string | null,
  error: { errno: number } | undefined,
  left: DropLeft,
): DropNote[] {
  const limit = error?.errno === 1317 ? 'It was stopped at its time limit. ' : ''
  const kept = partKept(at, engine)
  if (!kept) {
    return limit
      ? [
          {
            message: `${limit}${engine} undoes what a stopped DELETE did, which takes time too: rows come back as it does.`,
          },
        ]
      : []
  }
  const rows = left.rows ? `, and it has ${rowsOf(left.rows)} now` : ''
  return [
    {
      message: `${limit}${kept.words}: the rows it deleted before ${limit ? 'then' : 'it stopped'} ${kept.stay} deleted${rows}.`,
    },
  ]
}

function rowsOf({ count, exact }: DropRows): string {
  const rows = `${count.toLocaleString('en')} ${count === 1 ? 'row' : 'rows'}`
  return exact ? rows : `about ${rows}`
}

/** A table whose rows a DELETE of the emptied table removes, and the keys by which they go. */
export interface Reached {
  database: string
  table: string
  /** The keys from the emptied table to this one, the first referring to it; none for itself. */
  path: Key[]
}

/** A key that refers to a table whose rows go, as the Review reads it. */
export interface Referring {
  key: Key
  /** The table it refers to. */
  parent: Reached
  /** Its own table, where that one's rows go too: the emptied table, or one the cascade reaches. */
  child: Reached | null
  /** Whether its own table has a row, as far as the login reads it; null where it can't tell. */
  rows: boolean | null
}

/** What a DELETE of every row of a table does to the rows of the tables whose keys refer to it. */
export interface Cascade {
  /** The emptied table. */
  root: Reached
  /** Each key that refers to a table whose rows go, level by level. */
  keys: Referring[]
  /** A way of ON DELETE CASCADE `CASCADE_LEVELS` keys deep or more, from the emptied table out. */
  deep: Key[] | null
  /** Keys of two tables or more that refer to each other round a circle, each with ON DELETE CASCADE. */
  circle: Key[] | null
  /** The login may DELETE there and may not DROP: Delete is its only way to empty the table. */
  deleteOnly: boolean
}

/**
 * The Review's notes for the keys a DELETE meets, followed from table to table, database to
 * database: the rows that go with ON DELETE CASCADE, by which keys; those set to NULL; a key that
 * holds them where it has rows, which the server refuses the DELETE for, all of it; a key between
 * rows that both go, which InnoDB checks row by row; and a cascade past InnoDB's levels.
 */
export function cascadeNotes(cascade: Cascade): DropNote[] {
  const notes: DropNote[] = []
  const deepest = ` the cascade goes past InnoDB’s ${CASCADE_LEVELS} levels and the server refuses the DELETE, all of it.`
  for (const { key, parent, child, rows } of cascade.keys) {
    const self = child === parent
    const from = (rule: string) =>
      `${tableOf(key)} refers to ${parent === cascade.root ? 'it' : tableOf(parent)} (${key.constraint})${rule}`
    const by = parent === cascade.root ? '' : ` ${goesBy(parent)}`
    if (key.onDelete === 'CASCADE') {
      if (self) {
        notes.push({
          message: `${tableOf(key)} refers to itself (${key.constraint}) with ON DELETE CASCADE: where its rows refer to each other ${CASCADE_LEVELS} deep or more,${deepest}${by}`,
        })
      } else if (child && child.path.at(-1) === key) {
        notes.push({
          message: by
            ? `${from(' with ON DELETE CASCADE')}: its rows that refer to a row that goes go too.${by}`
            : `${from(' with ON DELETE CASCADE')}: its rows that refer to a row go too.`,
        })
      }
    } else if (key.onDelete === 'SET NULL') {
      if (child !== cascade.root && !self) {
        notes.push({
          message: `${from(' with ON DELETE SET NULL')}: its rows that refer to a row${by ? ' that goes' : ''} keep nothing there, NULL.${by}`,
        })
      }
    } else if (rows !== false) {
      const has = rows ? ' and has rows' : ''
      if (child === null) {
        notes.push({
          refusal: true,
          message: `${from(has)}: the server refuses the DELETE, all of it, if any of its rows refers to a row${by ? ' that goes' : ''}.${by}`,
        })
        continue
      }
      const order =
        ': InnoDB checks that key row by row, so the server may refuse the DELETE (1451) where a row goes before one that refers to it.'
      if (self) {
        const only =
          child === cascade.root && cascade.deleteOnly
            ? ' Delete is the only choice for this login, as Truncate needs DROP; where the server refuses, nothing is deleted.'
            : ''
        notes.push({
          refusal: true,
          message: `${tableOf(key)} refers to itself (${key.constraint})${has}${order}${only}${by}`,
        })
      } else {
        const of = child === cascade.root ? 'It' : tableOf(key)
        notes.push({
          refusal: true,
          message: `${of} refers to ${parent === cascade.root ? 'it' : tableOf(parent)} (${key.constraint})${has}, and rows of both go${order}${by}${child === cascade.root ? '' : ` ${goesBy(child)}`}`,
        })
      }
    }
  }
  if (cascade.circle) {
    notes.push({
      message: `${chain(cascade.circle, cascade.root)}, each with ON DELETE CASCADE, round a circle: where rows refer round it ${CASCADE_LEVELS} deep or more,${deepest}`,
    })
  } else if (cascade.deep) {
    const last = cascade.deep.at(-1)!
    notes.push({
      message: `${tableOf(last)} is ${cascade.deep.length} keys away by ON DELETE CASCADE: ${chain(cascade.deep, cascade.root)}. Where rows refer that far,${deepest}`,
    })
  }
  return notes
}

/** How a table's rows go: by which keys, from it back to the emptied table. */
function goesBy(reached: Reached): string {
  const each = reached.path.length > 1 ? ', each' : ''
  return `Rows of ${tableOf(reached)} go as ${chain(reached.path, null)}${each} with ON DELETE CASCADE.`
}

/**
 * Keys in a sentence, the last first: `a` refers to `b` (k2), and `b` refers to it (k1). The
 * emptied table is "it": what the first key refers to, or `root`, wherever it is named.
 */
function chain(keys: readonly Key[], root: { database: string; table: string } | null): string {
  const isRoot = (database: string, table: string, last: boolean) =>
    root ? database === root.database && table === root.table : last
  const parts = [...keys].reverse().map((key, i, all) => {
    const from = isRoot(key.database, key.table, false) ? 'it' : tableOf(key)
    const to = isRoot(key.toDatabase, key.to, i === all.length - 1)
    return `${from} refers to ${to ? 'it' : inDatabase(key.toDatabase, key.to)} (${key.constraint})`
  })
  const said =
    parts.length > 1 ? `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}` : parts[0]!
  return said.startsWith('it ') ? `It ${said.slice('it '.length)}` : said
}

function tableOf(table: { database: string; table: string }): string {
  return inDatabase(table.database, table.table)
}

/** A table's or a database's rows, about: the server's guesses, added up. */
export function aboutRows(items: readonly Item[]): DropRows | null {
  const known = items.filter((item) => item.kind !== 'view' && item.rows !== null)
  if (!known.length)
    return items.some((item) => item.kind !== 'view') ? null : { count: 0, exact: true }
  return { count: known.reduce((sum, item) => sum + item.rows!, 0), exact: false }
}

/** Its size, added up; null where nothing of it is known. */
export function bytesOf(items: readonly Item[]): number | null {
  const known = items.filter((item) => item.bytes !== null)
  return known.length ? known.reduce((sum, item) => sum + item.bytes!, 0) : null
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${n} ${word}s`
}
