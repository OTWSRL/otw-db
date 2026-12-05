import { createHash, randomBytes } from 'node:crypto'
import { readBytes } from '../body.ts'
import { DbAdminError } from '../errors.ts'
import type {
  Access,
  AuditEvent,
  ConnectionConfig,
  Driver,
  ImportAudit,
  ImportAuditBatch,
  ImportAuditEnd,
  ImportClosed,
  Importer,
  ImportError,
  ImportSession,
  Viewer,
} from '../types.ts'
import { auditParts } from './audit.ts'
import { readsAs } from './charsets.ts'
import { batchLast, batchNumbers, decodeFrames } from './frames.ts'
import { privilegesIn } from './grants.ts'
import {
  IMPORT_BATCH_BYTES,
  IMPORT_BATCH_STATEMENTS,
  IMPORT_BODY_MS,
  IMPORT_HEARTBEAT_MS,
  IMPORT_STATEMENT_BYTES,
  type ImportBatch,
  type ImportDoneLine,
  type ImportEnded,
  type ImportFailedLine,
  type ImportFailureState,
  type ImportLimits,
  type ImportLine,
  type ImportLostLine,
  type ImportOptions,
  type ImportStarted,
  type ImportStatus,
  type ImportStoppedLine,
} from './protocol.ts'

/*
 * The import endpoints, loaded on their first use: a host that never imports never loads this.
 *
 * An import is one connection the server holds, from import-start to its end, and what the
 * server knows of it: how far it is, what its session is, what failed. All of that is in one
 * registry for the whole process, which every createDbAdmin in it shares: a host that builds
 * its handler again (the CMS does, when settings change) still finds the imports the last one
 * opened. Nothing of a file is kept beyond the batch that is running.
 */

/** The host's settings for imports, each with its default filled in. */
export interface ImportSettings {
  statementTimeoutMs: number
  idleMs: number
  pauseMs: number
  perDriver: number
}

/** What an endpoint gets from the handler: the connection it reached, and who asks. */
export interface ImportContext {
  connection: ConnectionConfig
  access: Access
  db: Driver
  viewer: Viewer
  record(event: Omit<AuditEvent, 'at'>): Promise<void>
  settings: ImportSettings
  /** The time limit of the tool's own statements: the list of databases, the grants. */
  timeoutMs: number
  /** The createDbAdmin that asks: its `close()` ends the imports it opened. */
  owner: object
}

/** The timers an import's limits run on. A test puts its own in their place, to pass minutes at once. */
export interface ImportClock {
  /** Milliseconds since any fixed moment. */
  now(): number
  /** Runs `run` once, `ms` from now, unless the function it answers with is called first. */
  after(ms: number, run: () => void): () => void
}

const SYSTEM_CLOCK: ImportClock = {
  now: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    // A limit that is still counting keeps no process alive that is otherwise done.
    timer.unref()
    return () => clearTimeout(timer)
  },
}

/** Where the registry is: on the process, so every copy of this module finds the same one. */
const REGISTRY = Symbol.for('otw-db.imports')
/** An import's id: 128 random bits, in hex. Anything else is not looked up. */
const ID = /^[0-9a-f]{32}$/
/** How long the way an import ended is remembered, in milliseconds: an hour. */
const KEPT_MS = 3_600_000
const MINUTE_MS = 60_000
/** A number in a URL: digits, and few enough to be read as one. */
const DIGITS = /^\d{1,16}$/
/** The server's own databases, which no file is imported into. */
const SYSTEM_DATABASES: ReadonlySet<string> = new Set([
  'mysql',
  'information_schema',
  'performance_schema',
  'sys',
])
/** The databases listed at most. */
const MAX_DATABASES = 10_000
/** The longest name MySQL gives a database, in characters. */
const DATABASE_NAME_CHARS = 64
/** The longest name of a file that is logged, in characters. */
const FILE_NAME_CHARS = 255
/**
 * The name this session logged in with, as PROCESSLIST has it: USER() without its host, which
 * is what follows the last @ (a name can hold one, a host can't).
 */
const OWN_LOGIN =
  "LEFT(USER(), CHAR_LENGTH(USER()) - CHAR_LENGTH(SUBSTRING_INDEX(USER(), '@', -1)) - 1)"
/**
 * The SQLSTATE class that says a transaction was rolled back. A deadlock is 40001, and so is a
 * commit that a server in a cluster refuses because another server's conflicts with it; MySQL's
 * group replication says 40000 for that.
 */
const ROLLED_BACK_CLASS = '40'
/**
 * The errors a statement that commits first was seen to fail with after that commit held, with
 * what ran before it kept: errors of its own work, such as a table that exists or doesn't, a
 * definition the server refuses, a privilege the login lacks, data an ALTER can't convert. Each
 * was seen so on MySQL 8.4 or on MariaDB 11.4, inside START TRANSACTION and with autocommit off,
 * and means the same on the other. Only after one of these is a transaction that is gone known
 * to be committed.
 *
 * What is known is listed, and not what a failed commit is answered with: that has no end. The
 * engine's 1180, a replication hook's 3100, the waits for a backup's lock (1205, 1317, 1969), a
 * read-only server's 1290, 1105 from MySQL's commit and from MariaDB's Galera (past its
 * write-set limit), Galera's 1235 and 1047, the binary log's 1026 and 1024, a file's own numbers
 * below 100, and whatever a plugin or a cluster adds. Each server rolls the transaction back
 * then. After an error on neither list, whether what ran was kept is not known.
 */
const AFTER_COMMIT: ReadonlySet<number> = new Set([
  ...[1005, 1007, 1008, 1044, 1049, 1050, 1051, 1054, 1060, 1061, 1062, 1067, 1068, 1071],
  ...[1072, 1075, 1090, 1091, 1118, 1138, 1141, 1142, 1146, 1147, 1166, 1170, 1171, 1227],
  ...[1264, 1265, 1286, 1292, 1304, 1305, 1347, 1359, 1360, 1366, 1370, 1396, 1410, 1418],
  ...[1419, 1451, 1452, 1537, 1539, 1701, 1824, 1826],
])
/**
 * The same, of one server alone, by its product: past 1900 the two number their errors apart,
 * and a number of one may be another error on the other, or none.
 */
const AFTER_COMMIT_ON: Readonly<Record<string, ReadonlySet<number>>> = {
  MySQL: new Set([3503, 3730, 3734, 3780, 3819]),
  MariaDB: new Set([4025, 4092]),
}
/**
 * Errors a failed commit is known to be answered with, beside those of class 40, though not all
 * of them (see AFTER_COMMIT). When a statement that commits first fails with one of these and
 * a transaction is open after it, that is not taken for the one that was open before. A failed
 * commit rolls back on both servers (ha_commit_trans), so none is open after one; these are
 * doubted all the same, as class 40 is. Never a reason to call anything kept.
 */
const COMMIT_FAILED: ReadonlySet<number> = new Set([1180, 3100, 1205, 1317, 1969, 1290])
/** A SQLSTATE: five digits and capitals. */
const SQLSTATE = /^[0-9A-Z]{5}$/
/** The SQLSTATE of an error that has none of its own. */
const NO_SQLSTATE = 'HY000'
/** White space as the server skips it before and between a statement's words. */
const GAP = '[ \\t\\n\\r\\f\\v]'
/**
 * Statements that can't commit, by their first word: after one of these, a transaction still
 * open is the one that was open before it, and none that is open was begun after a commit.
 * Anything else may have committed on its way and begun anew (a second START TRANSACTION,
 * COMMIT AND CHAIN, a CALL), and nothing in the server's answer tells. The list only ever
 * makes the import more careful: it decides what may be run again, never what may run.
 *
 * SET is not on it, for two reasons. It can commit: with autocommit turned on, as SET PASSWORD,
 * and on MariaDB as SET STATEMENT … FOR, which runs any statement after it. And what it sets
 * (the character set, the time zone, the sql_mode, a variable) stays set when the transaction
 * around it is undone, so the statements from there would be read otherwise a second time.
 */
const STAYS_WITHIN = new RegExp(
  `^${GAP}*(?:INSERT|REPLACE|UPDATE|DELETE|SELECT|DO|SAVEPOINT|RELEASE|USE)(?![A-Za-z0-9_$])`,
  'i',
)
/** Where a word ends, as the server reads one: letters, digits, _ and $ go on, and all beyond ASCII. */
const WORD_END = '(?![A-Za-z0-9_$\\u0080-\\uffff])'
/** A user's or a host's name, bare or in quotes of any kind. */
const ACCOUNT_PART = '(?:`[^`]*`|\'[^\']*\'|"[^"]*"|[A-Za-z0-9_$.%-]+)'
/** What CREATE and ALTER may say between themselves and what they make or change. */
const MADE_HOW = [
  `OR${GAP}+REPLACE`,
  `ALGORITHM${GAP}*=${GAP}*[A-Za-z]+`,
  `DEFINER${GAP}*=${GAP}*(?:CURRENT_USER${GAP}*\\(${GAP}*\\)|${ACCOUNT_PART}(?:@${ACCOUNT_PART})?)`,
  `SQL${GAP}+SECURITY${GAP}+[A-Za-z]+`,
  'UNIQUE',
  'FULLTEXT',
  'SPATIAL',
].join('|')
/** What CREATE, ALTER and DROP commit for. TEMPORARY is not among them: such a table commits nothing. */
const MADE = 'DATABASE|SCHEMA|TABLE|INDEX|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT|USER'
/**
 * Statements that commit what is open before they do anything of their own, by their first
 * words: when one of these fails and the transaction that was open is gone, it was committed,
 * unless that commit itself is what failed. None of them runs statements of the file's
 * choosing, so nothing else can have rolled it back. Only an error known to come from the
 * statement's own work after that commit (see `cameAfterCommit`) says it held: after any other,
 * whether the transaction was committed is not known.
 *
 * Only what is sure to be one is on it, each kind seen to commit before it fails on MySQL and
 * on MariaDB. Anything else that ended the transaction (a CALL, an EXECUTE, a COMMIT that
 * failed, a statement behind a comment, a CREATE AGGREGATE FUNCTION, which no server was seen
 * to commit for) may have rolled it back, and is not taken at its word.
 */
const COMMITS_FIRST = new RegExp(
  `^${GAP}*(?:` +
    [
      `(?:CREATE|ALTER)(?:${GAP}+(?:${MADE_HOW})${WORD_END})*${GAP}+(?:${MADE})`,
      `DROP${GAP}+(?:${MADE}|TABLES)`,
      `RENAME${GAP}+(?:TABLES?|USER)`,
      `LOCK${GAP}+TABLES?`,
      'TRUNCATE',
      'GRANT',
      'REVOKE',
    ].join('|') +
    `)${WORD_END}`,
  'i',
)
/**
 * SET with what it sets right behind it: a variable's name or @, a word like GLOBAL or NAMES.
 * It can't roll back, for it runs no statement. It can commit (see STAYS_WITHIN), but then the
 * server ends the transaction with it: after every SET that commits that was tried (autocommit
 * turned on, SET PASSWORD) none was open, on MySQL 8.4 and MariaDB 11.4. So with a transaction
 * open after it, it committed nothing. MariaDB's SET STATEMENT … FOR runs any statement, and is
 * not this; nor is a SET with a comment behind it, which may hide that word.
 */
const ONLY_SETS = new RegExp(`^${GAP}*SET${GAP}+(?!STATEMENT${WORD_END})[A-Za-z_@\`]`, 'i')
/** What START TRANSACTION may say of the transaction it opens. */
const HOW = `(?:WITH${GAP}+CONSISTENT${GAP}+SNAPSHOT|READ${GAP}+(?:ONLY|WRITE))`
/**
 * Statements that open a transaction and do nothing else, from first character to last: BEGIN,
 * BEGIN WORK, and START TRANSACTION with its own words. Whole, because what follows the word
 * decides: MariaDB's BEGIN NOT ATOMIC starts a block of statements of any kind.
 */
const OPENS = new RegExp(
  `^${GAP}*(?:BEGIN(?:${GAP}+WORK)?|START${GAP}+TRANSACTION(?:${GAP}+${HOW}(?:${GAP}*,${GAP}*${HOW})*)?)${GAP}*$`,
  'i',
)

/** How an import ended, kept for a while after it. */
interface Kept {
  id: string
  /** When it ended, on the registry's clock. */
  at: number
  status: ImportStatus
  ended: ImportEnded
}

interface Registry {
  /** The open imports, by id. */
  open: Map<string, OpenImport>
  /** Who has a place, a viewer on a connection: from before the import opens until it has closed. */
  viewers: Set<string>
  /** How many places are taken on each connection. */
  connections: Map<string, number>
  /** How each viewer's last import on a connection ended. */
  ended: Map<string, Kept>
  /** How often each createDbAdmin has closed: an import that opens across a close is not kept. */
  closes: WeakMap<object, number>
  clock: ImportClock
}

function registry(): Registry {
  const shared = globalThis as { [REGISTRY]?: Registry }
  return (shared[REGISTRY] ??= {
    open: new Map(),
    viewers: new Set(),
    connections: new Map(),
    ended: new Map(),
    closes: new WeakMap(),
    clock: SYSTEM_CLOCK,
  })
}

/**
 * Puts `clock` in the place of the system's timers for every import started from now on, in the
 * whole process; with none, puts the system's back. For tests of the limits.
 */
export function setImportClock(clock?: ImportClock): void {
  registry().clock = clock ?? SYSTEM_CLOCK
}

/** What an import is bound to: its viewer, and the connection by name and by where it leads. */
interface Binding {
  /** The viewer on the connection. */
  key: string
  /** The connection, whoever asks. */
  connection: string
}

function bindingOf(ctx: ImportContext): Binding {
  // Two createDbAdmins may give one name to two servers: an import is one server's.
  const url = createHash('sha256').update(ctx.connection.url).digest('hex')
  return {
    key: JSON.stringify([ctx.viewer.id, ctx.connection.name, url]),
    connection: JSON.stringify([ctx.connection.name, url]),
  }
}

/** What the Import SQL dialog shows first: the server, its databases, what the login may do. */
export async function options(ctx: ImportContext): Promise<ImportOptions> {
  importable(ctx)
  const info = await ctx.db.info()
  const names = await databasesOf(ctx, info.database)
  const grants = await grantsOf(ctx)
  return {
    product: info.product,
    version: info.version,
    database: names.includes(info.database) ? info.database : null,
    databases: names.map((name) => ({
      name,
      privileges: grants ? privilegesIn(grants, name) : null,
    })),
    limits: limitsOf(ctx.settings),
    current: currentOf(bindingOf(ctx).key),
  }
}

/**
 * Opens an import: a connection of its own, with the database selected, the database's name as
 * the person typed it checked against what the server says is selected.
 *
 * The viewer's place and one of the connection's are taken first, with nothing awaited between
 * the look and the taking, so no number of requests at once gets past them; and given back
 * whatever then refuses.
 */
export async function start(
  ctx: ImportContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ImportStarted> {
  importable(ctx)
  const request = startRequest(body)
  const binding = bindingOf(ctx)
  const closes = registry().closes.get(ctx.owner) ?? 0
  const release = takePlaces(ctx, binding)
  try {
    if (request.previousThread !== undefined) await endedOnServer(ctx, request.previousThread)
    const own = ctx.connection.databases === 'one' ? (await ctx.db.info()).database : ''
    if (!(await databasesOf(ctx, own)).includes(request.database)) {
      throw new DbAdminError(
        `There’s no database "${request.database}" to import into on connection "${ctx.connection.name}".`,
        404,
        'unknown-database',
      )
    }
    const importer = await ctx.db.importer!({ idleMs: ctx.settings.idleMs })
    try {
      const session = await importer.use(request.database)
      if (request.confirm !== session.database) {
        throw new DbAdminError(
          `To import, send the database’s name, "${session.database}", as "confirm".`,
          400,
          'unconfirmed',
        )
      }
      // Its createDbAdmin closed meanwhile, and its driver with it: this connection too.
      if ((registry().closes.get(ctx.owner) ?? 0) !== closes) {
        throw new DbAdminError('The tool was closed while the import opened.', 409, 'closed')
      }
      const opened = new OpenImport(ctx, binding, importer, request.database, session, release)
      await opened.began(request.file)
      // The request went while the import opened: its id reaches nobody, so nothing could ever
      // ask after it or end it. It would hold its connection until its idle time is over.
      if (signal?.aborted) {
        await opened.end('unheard')
        throw unheard()
      }
      return {
        import: opened.id,
        thread: importer.target.thread,
        sqlMode: importer.target.sqlMode,
        noBackslashEscapes: session.noBackslashEscapes,
        ansiQuotes: session.ansiQuotes,
        characterSet: session.characterSet,
        database: session.database,
        limits: limitsOf(ctx.settings),
      }
    } catch (error) {
      await importer.end().catch(() => {})
      throw error
    }
  } catch (error) {
    release()
    throw error
  }
}

/**
 * One batch of an import's statements. Everything that can refuse it from what the server
 * holds is looked at first, in one step with nothing awaited, and the import is marked busy in
 * that same step: only then is the body read. The answer's lines follow the batch, which runs
 * to its end whether or not anyone reads them.
 */
export async function run(ctx: ImportContext, request: Request): Promise<Response> {
  const found = lookup(ctx, new URL(request.url).searchParams.get('import'))
  if (!found.open) throw closed()
  const batch = batchOf(new URL(request.url).searchParams)
  const refused = found.open.claim(batch)
  if (refused) throw new DbAdminError(refused.message, 409, refused.code)
  let statements: string[]
  try {
    statements = batch.count
      ? decodeFrames(
          await readBytes(request, IMPORT_BATCH_BYTES, 'A batch of statements', IMPORT_BODY_MS),
          batch.count,
        )
      : []
  } catch (error) {
    found.open.unclaim()
    throw error
  }
  const answer = found.open.accept(batch, statements)
  if (!answer) throw closed()
  return answer
}

/** Where an import is, from what the server holds: nothing is asked of its connection. */
export async function status(ctx: ImportContext, id: unknown): Promise<ImportStatus> {
  const found = lookup(ctx, id)
  return found.open ? found.open.status() : found.kept.status
}

/**
 * Ends an import: what runs is stopped, what is open is rolled back, the connection closed.
 *
 * The import is named by its id, or it is the viewer's open one on the connection (`current`).
 * That is for a window that never had the id, or lost it with its page: without it, an import
 * whose dialog is gone would hold its connection, and that connection's locks, until its idle
 * time is over. Both ways end it the same.
 */
export async function end(ctx: ImportContext, body: Record<string, unknown>): Promise<ImportEnded> {
  if (body.current !== undefined) return ownOpen(ctx, body).end('asked')
  const found = lookup(ctx, body.import)
  return found.open ? found.open.end('asked') : found.kept.ended
}

/** Ends every import `owner`, a createDbAdmin, opened: its drivers are about to close. */
export async function close(owner: object): Promise<void> {
  const { open, closes } = registry()
  closes.set(owner, (closes.get(owner) ?? 0) + 1)
  await Promise.all([...open.values()].filter((o) => o.owner === owner).map((o) => o.end('closed')))
}

/** Refuses a viewer who may not write, and a connection no file can be imported into. */
function importable(ctx: ImportContext): void {
  if (ctx.access !== 'write') {
    throw new DbAdminError(
      `Importing needs write access, and connection "${ctx.connection.name}" is read-only.`,
      403,
      'read-only',
    )
  }
  if (typeof ctx.db.importer !== 'function') {
    throw new DbAdminError(
      `Connection "${ctx.connection.name}" can't take an SQL file here: imports are for MySQL and MariaDB.`,
      400,
      'no-imports',
    )
  }
}

/**
 * The viewer's import with this id on this connection: the open one, which this request then
 * counts as a sign of life for, or how it ended. Anything else is one refusal: an id nobody
 * has, another viewer's, another connection's.
 */
function lookup(
  ctx: ImportContext,
  id: unknown,
): { open: OpenImport; kept?: undefined } | { open?: undefined; kept: Kept } {
  importable(ctx)
  const { key } = bindingOf(ctx)
  if (typeof id === 'string' && ID.test(id)) {
    const open = registry().open.get(id)
    if (open?.key === key) {
      open.touch(ctx)
      return { open }
    }
    const kept = keptFor(key)
    if (kept?.id === id) return { kept }
  }
  throw unknownImport()
}

/**
 * The viewer's open import on this connection, for a request that names it by `current` and
 * not by its id. It is found by who asks and never by what they send, so it is never another
 * viewer's; with none open, the refusal is the one for an id nobody has.
 */
function ownOpen(ctx: ImportContext, body: Record<string, unknown>): OpenImport {
  importable(ctx)
  if ((body.current !== true && body.current !== 1) || body.import !== undefined) {
    throw bad(
      'To end your open import on the connection without its id, send "current": true and no "import"; with its id, send "import" alone.',
    )
  }
  const open = openFor(bindingOf(ctx).key)
  if (!open) throw unknownImport()
  open.touch(ctx)
  return open
}

function unknownImport(): DbAdminError {
  return new DbAdminError(
    'There’s no such import. It may have ended more than an hour ago, or the server has restarted since it began.',
    404,
    'unknown-import',
  )
}

/**
 * Why an import can't take a batch now (409). The import says it in words and the endpoint
 * throws it: an import may have been opened by another copy of this code in the process, whose
 * errors the handler that asks would not know for its own.
 */
interface Refusal {
  code: string
  message: string
}

const ENDED: Refusal = { code: 'import-ended', message: 'The import has ended.' }

/** What import-start answers when nobody is left to hear it, for the log of whoever serves it. */
function unheard(): DbAdminError {
  return new DbAdminError(
    'The request for the import had gone before the import was open, and nothing could have named it: it was ended.',
    409,
    ENDED.code,
  )
}

function closed(): DbAdminError {
  return new DbAdminError(ENDED.message, 409, ENDED.code)
}

/** How the viewer's last import on the connection ended, for as long as that is remembered. */
function keptFor(key: string): Kept | undefined {
  const { ended, clock } = registry()
  const kept = ended.get(key)
  if (kept && clock.now() - kept.at >= KEPT_MS) ended.delete(key)
  return ended.get(key)
}

/** The viewer's open import on the connection. */
function openFor(key: string): OpenImport | undefined {
  for (const open of registry().open.values()) if (open.key === key) return open
  return undefined
}

/** The viewer's open import on the connection, or how the last one ended; never its id. */
function currentOf(key: string): ImportStatus | null {
  return openFor(key)?.status() ?? keptFor(key)?.status ?? null
}

/**
 * Takes the viewer's place on the connection and one of the connection's, or refuses. The
 * answer gives both back, once.
 */
function takePlaces(ctx: ImportContext, binding: Binding): () => void {
  const { viewers, connections } = registry()
  const name = ctx.connection.name
  if (viewers.has(binding.key)) {
    throw new DbAdminError(placeTaken(binding.key, name), 409, 'import-open')
  }
  const taken = connections.get(binding.connection) ?? 0
  if (taken >= ctx.settings.perDriver) {
    throw new DbAdminError(
      `Connection "${name}" has ${taken} ${taken === 1 ? 'import' : 'imports'} open, the most it takes at once. Try again when one has ended.`,
      409,
      'import-limit',
    )
  }
  viewers.add(binding.key)
  connections.set(binding.connection, taken + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    viewers.delete(binding.key)
    const left = (connections.get(binding.connection) ?? 1) - 1
    if (left > 0) connections.set(binding.connection, left)
    else connections.delete(binding.connection)
  }
}

/**
 * Why the viewer's place on connection `name` is taken, and when it is free again. The dialog
 * that started the import may be gone, reloaded or closed: its viewer is told how long the
 * import still has when nothing is done, and that ending it frees the place at once.
 */
function placeTaken(key: string, name: string): string {
  const left = openFor(key)?.closesInMs()
  // The place is held from before the import opens until after it has closed.
  if (left === undefined) {
    return `An import of yours is opening or closing on connection "${name}". Ask again in a moment.`
  }
  const minutes = Math.max(1, Math.ceil(left / MINUTE_MS))
  return `You already have an import open on connection "${name}". It closes by itself in about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} if nothing asks after it. To start another now, end that one first.`
}

function limitsOf(settings: ImportSettings): ImportLimits {
  return {
    batchBytes: IMPORT_BATCH_BYTES,
    batchStatements: IMPORT_BATCH_STATEMENTS,
    statementBytes: IMPORT_STATEMENT_BYTES,
    heartbeatMs: IMPORT_HEARTBEAT_MS,
    bodyMs: IMPORT_BODY_MS,
    statementTimeoutMs: settings.statementTimeoutMs,
    idleMs: settings.idleMs,
    pauseMs: settings.pauseMs,
  }
}

/**
 * The databases a file can be imported into: the server's list as the login sees it, empty
 * ones too, without the server's own; or the connection's own alone (`own`), when it is pinned
 * to it.
 */
async function databasesOf(ctx: ImportContext, own: string): Promise<string[]> {
  const mine = (name: string) => !SYSTEM_DATABASES.has(name)
  if (ctx.connection.databases === 'one') return own && mine(own) ? [own] : []
  const { rows } = await ctx.db.query(
    'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME',
    { access: 'read', maxRows: MAX_DATABASES, timeoutMs: ctx.timeoutMs },
  )
  return rows.flatMap(([name]) => (name && mine(name) ? [name] : []))
}

/**
 * Refuses (409) while the database server still runs a statement on `thread`: the connection
 * of an import this process no longer knows, because the tool restarted under it. Its statement
 * runs on with nobody to hear its answer, and the same file begun again would run beside it.
 *
 * Only a connection of this login that is running something counts. One whose client has gone
 * never sleeps: the server ends it once it has nothing to run. A sleeping one with that number
 * is someone else's, numbered anew after the database server itself restarted, and may sleep
 * for good. So may the connection this is asked on have that number, and it is running this.
 */
async function endedOnServer(ctx: ImportContext, thread: number): Promise<void> {
  const { rows } = await ctx.db.query(
    `SELECT COUNT(*) FROM information_schema.PROCESSLIST
     WHERE ID = ${thread} AND ID <> CONNECTION_ID() AND COMMAND <> 'Sleep' AND USER = ${OWN_LOGIN}`,
    { access: 'read', maxRows: 1, timeoutMs: ctx.timeoutMs },
  )
  if (rows[0]?.[0] === '0') return
  throw new DbAdminError(
    `The server is still running a statement of your last import, on its connection ${thread}. A new import can start when that has ended.`,
    409,
    'import-thread',
  )
}

/** The lines of the login's SHOW GRANTS; null when the server won't say. */
async function grantsOf(ctx: ImportContext): Promise<string[] | null> {
  try {
    const { rows } = await ctx.db.query('SHOW GRANTS', {
      access: 'read',
      maxRows: MAX_DATABASES,
      timeoutMs: ctx.timeoutMs,
    })
    return rows.flatMap(([line]) => (line ? [line] : []))
  } catch (error) {
    console.error(`otw-db: could not read the grants of "${ctx.connection.name}"`, error)
    return null
  }
}

/**
 * What import-start was sent, checked: the database, the name typed, the file for the log, and
 * the server's connection of an earlier import, when the browser had one that went unknown.
 */
function startRequest(body: Record<string, unknown>) {
  const { database, confirm, previousThread } = body
  if (typeof database !== 'string' || !database || database.length > DATABASE_NAME_CHARS) {
    throw bad('"database" is the name of the database to import into.')
  }
  // It goes into a statement as its digits: nothing but a whole number gets that far.
  if (
    previousThread !== undefined &&
    (!Number.isSafeInteger(previousThread) || (previousThread as number) < 1)
  ) {
    throw bad(
      '"previousThread" is the "thread" an earlier import-start answered with, a whole number.',
    )
  }
  const file = body.file as { name?: unknown; size?: unknown; statements?: unknown } | null
  if (typeof file !== 'object' || file === null) throw bad('"file" says which file is imported.')
  const { name, size, statements } = file
  if (typeof name !== 'string' || !name || name.length > FILE_NAME_CHARS) {
    throw bad(`"file.name" is the file’s name, ${FILE_NAME_CHARS} characters at most.`)
  }
  if (!Number.isSafeInteger(size) || (size as number) < 0) {
    throw bad('"file.size" is the file’s size in bytes.')
  }
  if (!Number.isSafeInteger(statements) || (statements as number) < 1) {
    throw bad('"file.statements" is how many statements the file holds, 1 or more.')
  }
  return {
    database,
    confirm,
    previousThread: previousThread as number | undefined,
    file: { name, size: size as number, statements: statements as number },
  }
}

/** A batch as import-run's URL says it is, and how it was split. */
interface Batch extends ImportBatch {
  noBackslashEscapes: boolean
  ansiQuotes: boolean
}

function batchOf(params: URLSearchParams): Batch {
  const batch: Batch = {
    start: numberIn(params, 'start'),
    count: numberIn(params, 'count'),
    ...(params.has('skip') ? { skip: numberIn(params, 'skip') } : {}),
    noBackslashEscapes: bitIn(params, 'nbe'),
    ansiQuotes: bitIn(params, 'aq'),
  }
  // Refuses (400) the numbers no batch has.
  batchLast(batch)
  return batch
}

function numberIn(params: URLSearchParams, name: string): number {
  const value = params.get(name) ?? ''
  if (!DIGITS.test(value)) throw bad(`"${name}" is a whole number.`)
  return Number(value)
}

function bitIn(params: URLSearchParams, name: string): boolean {
  const value = params.get(name)
  if (value !== '0' && value !== '1') throw bad(`"${name}" is 0 or 1.`)
  return value === '1'
}

/** The line a batch ends on. Its type is how the batch ended, as the audit log says it too. */
type LastLine = ImportDoneLine | ImportFailedLine | ImportLostLine | ImportStoppedLine

/** A refused statement, as the import remembers it until a choice is made. */
interface Failure {
  n: number
  error: ImportError
  state: ImportFailureState
  /** The transaction's first statement, with `uncommitted`, `rolled-back` and `unknown`. */
  since?: number
  /** When it failed, on the registry's clock: the choice's time counts from here. */
  at: number
}

/**
 * The answer to import-run, as the batch writes it. The batch only ever writes: a reader that
 * has gone is noted here, and nothing of it reaches the batch.
 */
class Lines {
  readonly #encoder = new TextEncoder()
  #controller!: ReadableStreamDefaultController<Uint8Array>
  #gone = false
  readonly #stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      this.#controller = controller
    },
    cancel: () => {
      this.#gone = true
    },
  })

  write(line: ImportLine): void {
    if (this.#gone) return
    try {
      this.#controller.enqueue(this.#encoder.encode(`${JSON.stringify(line)}\n`))
    } catch {
      this.#gone = true
    }
  }

  /** A line that only says the batch is alive: left out when the last one is still unread. */
  beat(line: ImportLine): void {
    if (!this.#gone && (this.#controller.desiredSize ?? 0) > 0) this.write(line)
  }

  close(): void {
    if (this.#gone) return
    this.#gone = true
    try {
      this.#controller.close()
    } catch {
      // Its reader went first.
    }
  }

  response(): Response {
    return new Response(this.#stream, {
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        // A proxy that holds lines back to fill a buffer, or to compress, hides a batch that runs.
        // And no cache, the browser's own included, keeps an answer whose errors can quote the
        // file. The Chromium that Playwright brings (156) lists such a streamed answer as a
        // cancelled request though it was read to its end; Google Chrome (158) doesn't, and
        // that is no reason to let it be stored.
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      },
    })
  }
}

/** One import, from when its connection has the database selected until it has closed. */
class OpenImport {
  readonly id = randomBytes(16).toString('hex')
  readonly key: string
  readonly owner: object
  readonly #importer: Importer
  readonly #settings: ImportSettings
  readonly #release: () => void
  /** What every audit event of it says: who, on which connection, into which database. */
  readonly #about: Pick<AuditEvent, 'viewer' | 'connection' | 'database'>
  /** The audit log of the createDbAdmin that last asked for it. */
  #record: ImportContext['record']
  /** The number of the last statement done or left out. */
  #done = 0
  /** The session as the server last said it is. */
  #session: ImportSession
  /**
   * The number of the statement that opened the transaction that is open, or the earliest it
   * can have begun at (see `#committedSince`).
   */
  #since: number | undefined
  /** The session as it was just before that statement. */
  #opened: ImportSession | undefined
  /**
   * A statement from `#since` on can't be sent again to do what it first did: a SET, whose
   * setting a rollback leaves; one that may have committed; one that opened the transaction and
   * may have done more than open it; or the transaction was open before the import's first.
   * What a rollback undid is then not offered again. Said anew by each statement that opens a
   * transaction, and of no meaning while none is open.
   */
  #mixed = false
  /**
   * A statement from `#since` on may have committed on its way, and begun another transaction:
   * anything but a plain statement (STAYS_WITHIN), a SET (ONLY_SETS), and as the transaction's
   * first a statement that only opens it (OPENS) or one that commits first (what it commits is
   * from before it). The open transaction may then be a later one than began at `#since`, and
   * what ran from there committed in part: nothing tells where that commit was, so nothing from
   * `#since` is called undone. Said anew with `#mixed`.
   */
  #committedSince = false
  /** Statements the server refused, until each is done or left out. */
  readonly #refused = new Set<number>()
  #failure: Failure | undefined
  /** A batch has the import: from before its body is read until its last line is written. */
  #busy = false
  #batch: Promise<void> | null = null
  /** The statement the server is being waited on for, and since when. */
  #running: { n: number; at: number } | undefined
  /** The import is ending: no further statement starts. */
  #stopping = false
  #ending: Promise<ImportEnded> | null = null
  /** The connection went, other than by the import's end. */
  #lost = false
  /** A statement that got no answer: whether it finished is the connection's end to say. */
  #unanswered: number | undefined
  /** A refused statement's session could not be asked: what it left open is not known. */
  #unknown = false
  /** When the last request for it came, on the registry's clock: its idle time counts from here. */
  #asked = 0
  #stopIdle = () => {}
  #stopPause = () => {}

  constructor(
    ctx: ImportContext,
    binding: Binding,
    importer: Importer,
    database: string,
    session: ImportSession,
    release: () => void,
  ) {
    this.key = binding.key
    this.owner = ctx.owner
    this.#importer = importer
    this.#settings = ctx.settings
    this.#release = release
    this.#about = { viewer: ctx.viewer.id, connection: ctx.connection.name, database }
    this.#record = ctx.record
    this.#session = session
    // Open already as the import begins: whatever the file adds to it goes with it. Nothing
    // of the file opened it, so nothing of the file can open it again as it was.
    if (session.inTransaction) {
      this.#since = 1
      this.#opened = session
      this.#mixed = true
    }
    registry().open.set(this.id, this)
    importer.onLost(() => {
      this.#lost = true
      // A batch that runs still has an answer to hear, and ends the import itself after it.
      if (!this.#batch) void this.end('lost')
    })
    this.#rest()
  }

  /** Writes the import's first audit event: nothing of the file has run. */
  async began(file: { name: string; size: number; statements: number }): Promise<void> {
    await this.#log(
      `import of ${JSON.stringify(file.name)} (${file.size} bytes, ${file.statements} statements)`,
      { step: 'start', thread: this.#importer.target.thread, file },
    )
  }

  /** A request for it that passed every check: its browser is still there. */
  touch(ctx: ImportContext): void {
    this.#record = ctx.record
    this.#rest()
  }

  /** Starts the time the import may sit with no request for it, from now. */
  #rest(): void {
    this.#stopIdle()
    if (this.#ending) return
    const { clock } = registry()
    this.#asked = clock.now()
    this.#stopIdle = clock.after(this.#settings.idleMs, () => void this.end('idle'))
  }

  /**
   * How long it stays open at most if no request comes for it, in milliseconds: until its idle
   * time is over, or the time for the choice after a failure, whichever is first. Undefined once
   * it is ending: its place is then free as soon as its connection has closed.
   */
  closesInMs(): number | undefined {
    if (this.#ending) return undefined
    const { idleMs, pauseMs } = this.#settings
    const idle = this.#asked + idleMs
    const closes = this.#failure ? Math.min(idle, this.#failure.at + pauseMs) : idle
    return closes - registry().clock.now()
  }

  /**
   * Takes the import for `batch`, or says why it can't have it, from what is held in memory
   * alone: no other batch has it, the batch starts at the next statement, it was split as the
   * session reads strings now, and what it leaves out is a statement the server refused.
   */
  claim(batch: Batch): Refusal | null {
    if (this.#ending) return ENDED
    if (this.#busy) {
      return {
        code: 'import-busy',
        message: 'The import is running a batch. Ask import-status where it is.',
      }
    }
    if (batch.start !== this.#done + 1) {
      return {
        code: 'import-position',
        message: `The import’s next statement is ${this.#done + 1}, not ${batch.start}.`,
      }
    }
    const { noBackslashEscapes, ansiQuotes } = this.#session
    if (batch.noBackslashEscapes !== noBackslashEscapes || batch.ansiQuotes !== ansiQuotes) {
      return {
        code: 'import-mode',
        message:
          'The batch was split under another sql_mode than the import’s session has now. Ask import-status, and split it again.',
      }
    }
    if (batch.skip !== undefined && !this.#refused.has(batch.skip)) {
      return {
        code: 'import-skip',
        message: `Statement ${batch.skip} can’t be left out: the server didn’t refuse it.`,
      }
    }
    this.#busy = true
    return null
  }

  /** Lets go of the import for a batch whose body was refused: nothing of it ran. */
  unclaim(): void {
    this.#busy = false
  }

  /**
   * Starts the batch whose body has arrived whole, and answers with its lines as they come;
   * null when the import was closed while the body arrived.
   */
  accept(batch: Batch, statements: readonly string[]): Response | null {
    this.#busy = !this.#ending
    if (this.#ending) return null
    // The choice after a failure is made: its time is over.
    this.#stopPause()
    this.#failure = undefined
    const lines = new Lines()
    this.#batch = this.#run(batch, statements, lines)
    return lines.response()
  }

  status(): ImportStatus {
    const { clock } = registry()
    // Once it is ending, no batch is taken and no choice is waited for: to say `failed` or
    // `idle` would offer what `claim` then refuses. How it ended can be said when it has.
    const ending = this.#ending !== null
    const state = this.#batch || ending ? 'running' : this.#failure ? 'failed' : 'idle'
    const since = this.#since ?? this.#failure?.since
    const { n, error, state: became, at } = this.#failure ?? {}
    return {
      state,
      done: this.#done,
      ...(this.#running
        ? { running: { n: this.#running.n, ms: Math.round(clock.now() - this.#running.at) } }
        : {}),
      ...(n === undefined ? {} : { failure: { n, error: error!, state: became! } }),
      inTransaction: this.#session.inTransaction,
      ...(since === undefined ? {} : { since }),
      ...this.#reading(),
      ...(state === 'failed'
        ? { pauseLeftMs: Math.max(0, Math.round(at! + this.#settings.pauseMs - clock.now())) }
        : {}),
      ...(ending ? { ending: true as const } : {}),
    }
  }

  /** The session's reading, as the server last heard it: see protocol.ts. */
  #reading() {
    const { noBackslashEscapes, ansiQuotes, characterSet, database } = this.#session
    return { noBackslashEscapes, ansiQuotes, characterSet, database }
  }

  /**
   * Ends the import, once, whoever asks first: no further statement starts, what runs is
   * stopped and waited for, what is open is rolled back and the connection is closed.
   */
  end(why: ImportAuditEnd['why']): Promise<ImportEnded> {
    this.#ending ??= this.#close(why)
    return this.#ending
  }

  async #close(why: ImportAuditEnd['why']): Promise<ImportEnded> {
    this.#stopping = true
    this.#stopIdle()
    this.#stopPause()
    const batch = this.#batch
    let ended: ImportEnded = { done: this.#done, rolledBack: this.#session.inTransaction }
    try {
      const how = await this.#importer.end().catch((error: unknown): ImportClosed => {
        console.error('otw-db: an import’s connection could not be closed', error)
        return { transaction: 'abandoned', inDoubt: true }
      })
      // The batch has heard its statement's end by now, and writes its last line.
      await batch
      ended = this.#ended(how)
    } finally {
      const { open, ended: kept, clock } = registry()
      open.delete(this.id)
      this.#release()
      for (const [key, old] of kept) if (clock.now() - old.at >= KEPT_MS) kept.delete(key)
      kept.set(this.key, {
        id: this.id,
        at: clock.now(),
        status: this.#closedStatus(why, ended),
        ended,
      })
    }
    const { done, rolledBack, doubt } = ended
    await this.#log(`import ended (${why}) after statement ${done}`, {
      step: 'end',
      thread: this.#importer.target.thread,
      why,
      done,
      rolledBack,
      ...(doubt === undefined ? {} : { doubt }),
    })
    return ended
  }

  /**
   * How far the import got, from how its connection closed. Only a rollback the server took is
   * known. Where the connection went without one, the server undoes what was open on it: that
   * is whatever was open as far as this import last heard, and after a refused statement it
   * could not ask about, it counts as one.
   *
   * What was rolled back is said to be from `#since` only when that is where the transaction
   * began: after a statement in it that may have committed, statements from there may be kept.
   */
  #ended(how: ImportClosed): ImportEnded {
    const rolledBack =
      how.transaction === 'rolled-back' ||
      (how.transaction === 'abandoned' && (this.#session.inTransaction || this.#unknown))
    const doubt = how.inDoubt ? this.#unanswered : undefined
    const since = rolledBack && !this.#committedSince ? this.#since : undefined
    return {
      done: this.#done,
      rolledBack,
      ...(since === undefined ? {} : { since }),
      ...(doubt === undefined ? {} : { doubt }),
    }
  }

  /**
   * What is remembered of the import once it has closed: where it got to and how it ended, in
   * numbers. Nothing of the file is among them, so the error is kept without its message.
   *
   * After a failure that undid the transaction, or left it unknown whether it was kept, `since`
   * is where those statements begin, as the failure said; otherwise it is the end's.
   */
  #closedStatus(why: ImportAuditEnd['why'], ended: ImportEnded): ImportStatus {
    const { n, error, state } = this.#failure ?? {}
    const since =
      state === 'rolled-back' || state === 'unknown' ? this.#failure!.since : ended.since
    return {
      state: why === 'lost' ? 'lost' : 'ended',
      done: ended.done,
      ...(n === undefined ? {} : { failure: { n, error: numbersOf(error!), state: state! } }),
      inTransaction: false,
      ...(since === undefined ? {} : { since }),
      ...this.#reading(),
      ...(ended.rolledBack ? { rolledBack: true } : {}),
      ...(ended.doubt === undefined ? {} : { doubt: ended.doubt }),
    }
  }

  /**
   * One batch, from its first audit event to its last line. It is the import's and not the
   * request's: nothing a browser does, and nothing here, can stop it short of the import's end.
   * It never rejects.
   */
  async #run(batch: Batch, statements: readonly string[], lines: Lines): Promise<void> {
    const { clock } = registry()
    const started = clock.now()
    const tally = { rows: 0, error: undefined as string | undefined }
    let last: LastLine
    lines.write({ type: 'accepted', start: batch.start, count: batch.count })
    try {
      // In the log before the first of them is sent: what ran is never more than what it says.
      for (const event of this.#events(batch, statements)) {
        await this.#log(event.statement, event.detail)
      }
      last = await this.#statements(batch, statements, lines, tally)
    } catch (error) {
      console.error('otw-db: an import’s batch stopped on an error of the tool’s own', error)
      tally.error = (error as Error).message
      this.#lost = true
      last = { type: 'lost', done: this.#done }
    }
    try {
      // Its result too, whether or not anyone still reads the answer.
      await this.#log(
        `statements ${batch.start} to ${batchLast(batch)} of the import: ${last.type}`,
        {
          ...this.#detail(batch.start, batch.count, batch.skip),
          ended: last.type,
          done: this.#done,
        },
        {
          durationMs: Math.round(clock.now() - started),
          rows: tally.rows,
          ...(tally.error === undefined ? {} : { error: tally.error }),
        },
      )
    } finally {
      // Let go before the last line is written: whoever reads it may send the next batch at once.
      this.#batch = null
      this.#busy = false
      // The time for the choice starts once the choice can be made.
      if (this.#failure && !this.#stopping) this.#pause()
      lines.write(last)
      lines.close()
      if (this.#lost) void this.end('lost')
    }
  }

  /** Starts the time the choice after a failure may take. */
  #pause(): void {
    const { clock } = registry()
    this.#failure!.at = clock.now()
    this.#stopPause = clock.after(this.#settings.pauseMs, () => void this.end('pause'))
  }

  /** The batch's statements as its audit events hold them, each naming the statements it has. */
  #events(batch: Batch, statements: readonly string[]) {
    const numbers = batchNumbers(batch)
    // Read as the session reads them: the batch's word for that was held against the server's.
    return auditParts(statements, batch).map((part) => {
      const start = part.from === 0 ? batch.start : numbers[part.from]!
      const skip =
        batch.skip !== undefined && batch.skip >= start && batch.skip <= start + part.count
          ? batch.skip
          : undefined
      return {
        statement: part.statement || `statement ${batch.skip} left out`,
        detail: this.#detail(start, part.count, skip),
      }
    })
  }

  #detail(start: number, count: number, skip: number | undefined): ImportAuditBatch {
    return {
      step: 'batch',
      thread: this.#importer.target.thread,
      start,
      count,
      ...(skip === undefined ? {} : { skip }),
    }
  }

  /** Runs the batch's statements in turn, and answers with the line the batch ends on. */
  async #statements(
    batch: Batch,
    statements: readonly string[],
    lines: Lines,
    tally: { rows: number; error: string | undefined },
  ): Promise<LastLine> {
    const numbers = batchNumbers(batch)
    this.#leaveOut(batch.skip)
    for (const [i, sql] of statements.entries()) {
      const n = numbers[i]!
      const before = this.#session
      const watched = this.#watch(n, lines)
      let result
      try {
        result = await this.#importer.run(sql, { timeoutMs: this.#settings.statementTimeoutMs })
      } catch (error) {
        // No answer came for it: whether it finished is for the connection's end to say.
        this.#unanswered = n
        tally.error = (error as Error).message
        return this.#stopping ? { type: 'stopped', done: this.#done } : this.#gone(true)
      } finally {
        watched.end()
      }
      if (result.error) {
        tally.error = result.error.message
        return this.#refusedAt(n, sql, result.error, before)
      }
      // Counted here, when its result has arrived and before any line says so.
      this.#done = n
      this.#refused.delete(n)
      this.#leaveOut(batch.skip)
      tally.rows += result.affected
      lines.write({
        type: 'statement',
        n,
        affected: result.affected,
        warnings: result.warnings,
        rows: result.rows,
        ms: watched.ms(),
      })
      if (result.lost) {
        tally.error = result.lost.message
        return this.#gone(false)
      }
      const { inTransaction, noBackslashEscapes, ansiQuotes, database, characterSet } = result
      const after = { inTransaction, noBackslashEscapes, ansiQuotes, database, characterSet }
      // One that commits first ended the transaction that was open: one open after it began in it.
      this.#ran(n, sql, before, after, !before.inTransaction || COMMITS_FIRST.test(sql))
      if (!sameReading(before, after)) {
        // The rest was split and checked as the session no longer reads it: none of it is sent.
        lines.write({ type: 'mode', after: n, ...this.#reading() })
        break
      }
    }
    return {
      type: 'done',
      done: this.#done,
      inTransaction: this.#session.inTransaction,
      ...(this.#since === undefined ? {} : { since: this.#since }),
    }
  }

  /** Counts the statement a batch leaves out as done, once those before it are. */
  #leaveOut(skip: number | undefined): void {
    if (skip !== this.#done + 1) return
    this.#done = skip
    this.#refused.delete(skip)
  }

  /**
   * Marks statement `n` as the one the server is waited on for, and writes a line every ten
   * seconds for as long as it is.
   */
  #watch(n: number, lines: Lines) {
    const { clock } = registry()
    const at = clock.now()
    const ms = () => Math.round(clock.now() - at)
    this.#running = { n, at }
    let stop = () => {}
    const beat = () => {
      stop = clock.after(IMPORT_HEARTBEAT_MS, () => {
        lines.beat({ type: 'beat', n, ms: ms() })
        beat()
      })
    }
    beat()
    return {
      ms,
      end: () => {
        stop()
        this.#running = undefined
      },
    }
  }

  /**
   * The session after statement `n` ran or was refused, and with it where the open transaction
   * began, and what can still be told of what that transaction holds. `began` says that a
   * transaction open after `n` began in it: none was open before, or `n` committed that one.
   */
  #ran(n: number, sql: string, before: ImportSession, after: ImportSession, began: boolean): void {
    const plain = STAYS_WITHIN.test(sql)
    const sets = ONLY_SETS.test(sql)
    if (!after.inTransaction) this.#since = this.#opened = undefined
    else if (began) {
      this.#since = n
      this.#opened = before
      // Opened by something that only opens, or by a plain statement, it can be sent again.
      this.#mixed = !OPENS.test(sql) && !plain
      this.#committedSince = this.#mixed && !sets && !COMMITS_FIRST.test(sql)
    } else if (!plain) {
      this.#mixed = true
      if (!sets) this.#committedSince = true
    }
    this.#session = after
  }

  /**
   * Statement `n` was refused by the import itself, and never sent (`unsent`): the server changed
   * nothing. What ran before it is as it was, and a transaction that was open is still open, so
   * the import waits for a choice, whatever kind of statement it is.
   */
  #unsentAt(n: number, error: ImportError): ImportFailedLine {
    this.#refused.add(n)
    const state = this.#session.inTransaction ? 'uncommitted' : 'committed'
    const since = state === 'uncommitted' ? this.#since : undefined
    const first = since === undefined ? {} : { since }
    this.#failure = { n, error, state, ...first, at: registry().clock.now() }
    return { type: 'failed', n, error, state, done: this.#done, ...first }
  }

  /**
   * Statement `n` was refused. An error says nothing of the transaction it ran in, so the
   * server is asked, and what it says decides what became of the statements before:
   * - nothing was sent: the import refused it itself (`unsent`), and the server changed nothing.
   *   They are as they were, and the server isn't asked;
   * - a transaction is open, after a statement that can't have rolled one back: they ran and are
   *   not committed, or the statement committed them and they are kept. Either way they count,
   *   and the open one is counted from where the one before began. One of a kind that commits
   *   first was only seen to fail and leave one open when the server refused it before its
   *   commit (a syntax error, a collation it doesn't know), on MySQL and on MariaDB: it
   *   committed nothing. Nothing says so, though, and as it may have, nothing from there is
   *   called undone after it (`#committedSince`). Not when its error is one a failed commit is
   *   answered with (`mayBeTheCommit`): that is the next case;
   * - a transaction is open, after anything else: it may be another than the one that was open.
   *   A procedure can roll back, begin anew and pass its error on, and the server only says
   *   that one is open, not which. They are neither counted nor run again;
   * - the transaction is gone after a statement that can't have committed it: they are undone,
   *   whatever the error's number, and the import is back before the transaction's first
   *   statement. Unless a statement since that first may have committed on its way: then some
   *   of them may be kept, and it is not known which, as below;
   * - the transaction is gone after a statement of a kind that commits first: they are kept,
   *   if the error is one known to come after that commit (`cameAfterCommit`). After any other,
   *   that commit may be what failed, and it is the next case;
   * - the transaction is gone after anything else: the statement may have committed it or rolled
   *   it back, and nothing the server says tells which. The error's number doesn't either: a
   *   procedure can commit and then fail as a deadlock does. They are neither counted nor run
   *   again;
   * - none was open: each was committed as it ran.
   *
   * What was undone is offered to be run again only when that is sure to do what it first did.
   * Otherwise, and whenever what was kept is not known, the import ends with the failure.
   */
  async #refusedAt(
    n: number,
    sql: string,
    error: ImportError,
    before: ImportSession,
  ): Promise<LastLine> {
    if (error.unsent === true) return this.#unsentAt(n, error)
    let after: ImportSession
    try {
      after = await this.#importer.state()
    } catch {
      this.#unknown = true
      // What its connection's end rolls back may have begun within this statement.
      if (!STAYS_WITHIN.test(sql) && !ONLY_SETS.test(sql)) this.#committedSince = true
      return this.#stopping ? { type: 'stopped', done: this.#done } : this.#gone(false)
    }
    this.#refused.add(n)
    const since = this.#since
    const plain = STAYS_WITHIN.test(sql)
    const commitsFirst = before.inTransaction && COMMITS_FIRST.test(sql)
    const gone = before.inTransaction && !after.inTransaction
    // Gone after a statement that can't commit is undone, whatever the error's number: the
    // server rolls back on more of them than say so (a lock table that is full, for one).
    // After any other statement no number says so: what it names may have come after a commit.
    // And only what is in the transaction that was open is undone, which may have begun later.
    const undone = gone && plain && !this.#committedSince
    // Open before and open after is the same transaction only if nothing rolled back between:
    // one that commits first was refused before its commit, unless its error may be a commit's.
    const swapped =
      before.inTransaction &&
      after.inTransaction &&
      !(plain || (commitsFirst && !mayBeTheCommit(error)) || ONLY_SETS.test(sql))
    // A rollback is never called kept, and a commit never rolled back: only a statement that
    // commits before it runs has kept them, and only with an error known to come after that.
    const kept = gone && commitsFirst && cameAfterCommit(error, this.#importer.target.product)
    const unknown = swapped || (gone && !undone && !kept)
    // What a rollback undid can be run again only if it is known what that was, and if it would
    // be read as it first was: a rollback undoes rows and nothing of the session, so under what
    // a later statement set these would be other statements, or go into another database.
    const over = unknown || (undone && (this.#mixed || !sameReading(this.#opened!, after)))
    if (undone || unknown) this.#done = since! - 1
    // Open before and after, it is the one that was open, from `since` on, whatever the kind.
    this.#ran(n, sql, before, after, !before.inTransaction)
    const state = unknown
      ? 'unknown'
      : after.inTransaction
        ? 'uncommitted'
        : undone
          ? 'rolled-back'
          : 'committed'
    const first = state === 'uncommitted' ? this.#since : undone || unknown ? since : undefined
    const at = registry().clock.now()
    this.#failure = { n, error, state, ...(first === undefined ? {} : { since: first }), at }
    // Its end rolls back what is open, the transaction a statement left in the other's place too.
    if (over) void this.end('failed')
    return {
      type: 'failed',
      n,
      error,
      state,
      done: this.#done,
      ...(first === undefined ? {} : { since: first }),
      ...(over ? { ended: true as const } : {}),
    }
  }

  /**
   * The connection went under the batch: the import is over. `unanswered` says the statement
   * that ran got no answer, and then the connection's end says whether it is in doubt.
   */
  async #gone(unanswered: boolean): Promise<ImportLostLine> {
    this.#lost = true
    const how = unanswered
      ? await this.#importer
          .end()
          .catch((): ImportClosed => ({ transaction: 'abandoned', inDoubt: true }))
      : null
    return {
      type: 'lost',
      done: this.#done,
      ...(how?.inDoubt && this.#unanswered !== undefined ? { doubt: this.#unanswered } : {}),
    }
  }

  #log(
    statement: string,
    detail: ImportAudit,
    more: { durationMs?: number; rows?: number; error?: string } = {},
  ): Promise<void> {
    return this.#record({
      ...this.#about,
      action: 'import',
      statement,
      durationMs: 0,
      ...more,
      import: detail,
    })
  }
}

/**
 * An error by its numbers alone, as the `mysql` client begins its line, and whether it was sent.
 * The server's message quotes the statement it refused and the values in it ("near '…'",
 * "Duplicate entry '…'"), and those are the file's.
 */
function numbersOf({ errno, code, unsent }: ImportError): ImportError {
  const number = Number.isSafeInteger(errno) ? errno : 0
  const state = SQLSTATE.test(code) ? code : NO_SQLSTATE
  return {
    errno: number,
    code: state,
    message: `ERROR ${number} (${state})`,
    ...(unsent === true ? { unsent } : {}),
  }
}

/**
 * Whether the error of a statement that commits first is one this server was seen to give only
 * after that commit held: on AFTER_COMMIT, or on its own list. Never with a SQLSTATE that says
 * a transaction was rolled back: no error on the lists has one, so a number that comes with it
 * is some other error. After any other, that commit may be what failed, and then everything
 * before the statement is undone.
 */
function cameAfterCommit({ errno, code }: ImportError, product: string): boolean {
  if (code.startsWith(ROLLED_BACK_CLASS)) return false
  return AFTER_COMMIT.has(errno) || AFTER_COMMIT_ON[product]?.has(errno) === true
}

/**
 * Whether the error is one a failed commit is known to be answered with: its SQLSTATE says a
 * transaction was rolled back (a server in a cluster refuses a commit that another server's
 * conflicts with), or it is one of COMMIT_FAILED.
 */
function mayBeTheCommit({ errno, code }: ImportError): boolean {
  return code.startsWith(ROLLED_BACK_CLASS) || COMMIT_FAILED.has(errno)
}

/**
 * Whether statements split, checked and sent under `then` would be read the same under `now`:
 * cut where they were, the same of them sent, into the same database.
 */
function sameReading(then: ImportSession, now: ImportSession): boolean {
  return (
    then.noBackslashEscapes === now.noBackslashEscapes &&
    then.ansiQuotes === now.ansiQuotes &&
    readsAs(then.characterSet) === readsAs(now.characterSet) &&
    then.database === now.database
  )
}

function bad(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'bad-request')
}
