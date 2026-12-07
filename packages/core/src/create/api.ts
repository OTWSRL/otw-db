import { createHash } from 'node:crypto'
import { DbAdminError } from '../errors.ts'
import {
  allows,
  createMay,
  creatableNames,
  grantsReader,
  passesOn,
  privilegesFor,
  readingOf,
  unlistedOf,
  unlistedPrivileges,
  type GrantReading,
  type Privileges,
} from '../import/grants.ts'
import type {
  Access,
  AuditEvent,
  ConnectionConfig,
  CreateAudit,
  Driver,
  Importer,
  Viewer,
} from '../types.ts'
import {
  asListed,
  collationsInOrder,
  readCharacterSet,
  readFacts,
  readGrants,
  readSchemata,
  readSettings,
  readTables,
  type CreateFacts,
} from './mysql-facts.ts'
import type * as Sql from './mysql-sql.ts'
import type * as Table from './mysql-table.ts'
import {
  columnTypesOf,
  nameLimits,
  passwordDoubt,
  passwordError,
  privilegesOf,
} from './mysql-words.ts'
import type {
  CreateDone,
  CreateLists,
  CreateMake,
  CreateMay,
  CreateNote,
  CreateOptions,
  CreateOutcome,
  CreatePlan,
  CreateTable,
} from './protocol.ts'

/*
 * The create endpoints, loaded on their first use: a host whose viewers never open New never
 * loads this. The browser sends fields, the server writes every statement (mysql-sql.ts), from
 * what the server says of itself (mysql-facts.ts), and runs them on an import's connection of
 * their own: `SET NAMES utf8mb4`, one statement a query, errors as answers, a kill at the time
 * limit. The request's abort signal is never handed on: a run that started finishes, and is
 * logged, whoever is left to hear it.
 *
 * An error status means nothing was sent: every refusal comes before the first statement goes.
 * Once one has gone, the answer is 200 with what became of each, whatever fails after it, so
 * that the browser never takes a run that made something for one that didn't.
 */

/** What an endpoint gets from the handler: the connection it reached, and who asks. */
export interface CreateContext {
  connection: ConnectionConfig
  access: Access
  db: Driver
  viewer: Viewer
  record(event: Omit<AuditEvent, 'at'>): Promise<void>
  /** How long one statement may run, in milliseconds: the tool's limit. */
  timeoutMs: number
}

/** Where the process keeps how many creates run on each connection, for every copy of this code. */
const REGISTRY = Symbol.for('otw-db.creates')
/** Creates that run at once on one connection, all viewers together. */
const AT_ONCE = 2
/** A plan: a SHA-256, in hex. */
const PLAN = /^[0-9a-f]{64}$/
/** "Query execution was interrupted": the kill at the time limit, after which it isn't known what ran. */
const INTERRUPTED = 1317
/** The client's "Lost connection to MySQL server during query". */
const LOST = 2013
/**
 * What a table's run adds to its own session's sql_mode, the rest kept (NO_BACKSLASH_ESCAPES,
 * ANSI_QUOTES): a server whose own isn't strict makes what the tool didn't foresee otherwise,
 * unsaid (a VARCHAR too long, a TEXT), where a strict one refuses it.
 */
const STRICT = "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',STRICT_ALL_TABLES')"
const NOTHING: CreateMay = { database: false, user: false, table: false }

// Loaded on the first dry run: the options never need them; a table's, on the first of a table.
let sqlModule: Promise<typeof Sql> | undefined
const builders = () => (sqlModule ??= import('./mysql-sql.ts'))
let tableModule: Promise<typeof Table> | undefined
const tableBuilders = () => (tableModule ??= import('./mysql-table.ts'))

/**
 * What the New dialog may offer, from SHOW GRANTS and the settings that say how the server reads
 * it, the same for the toolbar's New as for the dialog. With `lists`, when it opens, what its
 * forms offer to choose from too, read from the server's own rows.
 */
export async function options(ctx: CreateContext, lists: boolean): Promise<CreateOptions> {
  creatable(ctx)
  if (!lists) {
    const [grants, settings] = await Promise.all([
      readGrants(ctx.db, ctx.timeoutMs),
      readSettings(ctx.db, ctx.timeoutMs),
    ])
    if (!grants.lines) return unreadable(ctx, grants.why)
    const reading = readingOf(settings)
    // A database the login may create by its name alone may be there already: asked of those only.
    const names = creatableNames(grants.lines, reading)
    const listed = names?.length ? await readSchemata(ctx.db, ctx.timeoutMs, names) : []
    return { may: mayOf(ctx, grants.lines, reading, listed) }
  }
  const facts = await readFacts(ctx.db, ctx.timeoutMs, 'every')
  const offered = listsOf(ctx, facts)
  if (facts.grants === null) return { ...unreadable(ctx, facts.unreadable!), lists: offered }
  return { may: mayOf(ctx, facts.grants, readingOf(facts), facts.schemata), lists: offered }
}

/**
 * What the forms offer: the collations; the databases, each with what the login may do and pass
 * on there by its grants (nothing, where they couldn't be read), and the most it may in one not
 * made yet; the privileges a user may be granted; where the tool's login comes from, a new
 * user's host by default; the names alone it may create databases of, where its grants say so;
 * and the types a table's column may have. A connection pinned to its own database lists that
 * one alone.
 */
function listsOf(ctx: CreateContext, facts: CreateFacts): CreateLists {
  const privileges = privilegesOf(facts.product, facts.version)
  const names = privileges.map((p) => p.name)
  /** What the login may do and pass on of `privileges`, by what it has somewhere. */
  const held = (there: Privileges | null) => {
    if (there === null) return { privileges: [], grantable: [] }
    const may = names.filter((p) => allows(there, p))
    return { privileges: may, grantable: may.filter((p) => passesOn(there, p)) }
  }
  const reading = readingOf(facts)
  // The grants read once, for every database: a login may be granted on each of thousands.
  const read = facts.grants === null ? null : grantsReader(facts.grants, reading)
  const at = facts.user.lastIndexOf('@')
  const exact = facts.grants === null ? null : creatableNames(facts.grants, reading)
  const creatable = exact === null ? [] : unlistedOf(exact, facts.schemata, reading)
  // A connection pinned to its own database offers that one alone.
  const own = pinnedTo(ctx)
  const shown =
    own === null
      ? facts.schemata
      : facts.schemata.filter((name) => name === asListed(facts.schemata, own, reading.ignoreCase))
  return {
    product: facts.product,
    version: facts.version,
    characterSet: facts.characterSet,
    collations: collationsInOrder(facts),
    databases: shown.map((name) => {
      const characterSet = facts.characterSets.get(name)
      return {
        name,
        ...held(read === null ? null : read(name)),
        ...(characterSet ? { characterSet } : {}),
      }
    }),
    unlisted: held(
      facts.grants === null ? null : unlistedPrivileges(facts.grants, facts.schemata, reading),
    ),
    privileges,
    login: { user: facts.user.slice(0, at), host: facts.user.slice(at + 1) },
    skipNameResolve: facts.skipNameResolve,
    most: nameLimits(facts.product),
    ...(creatable.length ? { creatable } : {}),
    types: columnTypesOf(facts.product, facts.version),
  }
}

/**
 * A dry run's statements, or their run. In this order, each before anything after it is asked:
 * the viewer may write; the connection isn't pinned away from what is made; the request's shape
 * and the names the tool won't send; a place among the connection's creates, taken with nothing
 * awaited between the look and the taking and given back however it ends; what the server says
 * of itself; then, for a run, the statements built again and held against the plan shown, and
 * only then a connection of their own.
 */
export async function create(
  ctx: CreateContext,
  body: Record<string, unknown>,
): Promise<CreatePlan | CreateDone> {
  creatable(ctx)
  const kind = kindOf(body.make)
  const fields = body.make as Record<string, unknown>
  refusePin(ctx, kind, fields.database)
  const sql = await builders()
  const table = kind === 'table' ? await tableBuilders() : null
  const make =
    kind === 'user'
      ? sql.userMake(fields)
      : table
        ? table.tableMake(fields)
        : sql.databaseMake(fields)
  const asked = requestOf(body, make, sql)
  const release = takePlace(ctx)
  try {
    const facts = await readFacts(ctx.db, ctx.timeoutMs, { names: namesIn(make) })
    const built: Built =
      make.kind === 'user'
        ? sql.planUser(make, facts)
        : make.kind === 'table'
          ? await planned(ctx, make, facts, table!)
          : { ...sql.planDatabase(make, facts), secret: null }
    const plan = planOf(built.statements)
    if (asked.dryRun) return { statements: built.statements, plan, notes: built.notes }
    if (asked.plan !== plan) {
      throw new DbAdminError(
        'The statements are not the ones shown: review them again.',
        409,
        'plan-changed',
      )
    }
    return await run(ctx, make, built, facts, asked.password, sql)
  } finally {
    release()
  }
}

/**
 * A table's statement, built from what the server lists: its database, its character set, and
 * the tables there by its name. A string holding a backslash is written as the SQL editor's
 * session reads it, and, where the run's own connection reads it otherwise, sent as that one does.
 */
async function planned(
  ctx: CreateContext,
  make: CreateTable,
  facts: CreateFacts,
  table: typeof Table,
): Promise<Built> {
  const database = asListed(facts.schemata, make.database, facts.lowerCaseTableNames !== 0)
  if (
    pinnedTo(ctx) !== null &&
    facts.lowerCaseTableNames === 0 &&
    make.database !== pinnedTo(ctx)
  ) {
    throw onlyOwn(ctx, 'table')
  }
  const [tables, databaseCharacterSet] =
    database === undefined
      ? [[], null]
      : await Promise.all([
          readTables(ctx.db, ctx.timeoutMs, database, make.name),
          readCharacterSet(ctx.db, ctx.timeoutMs, database),
        ])
  const all = { ...facts, tables, databaseCharacterSet }
  const { statements, notes, escapes } = table.planTable(make, all)
  return {
    statements,
    notes,
    secret: null,
    ...(escapes
      ? {
          sentFor: (noBackslashEscapes: boolean) =>
            table.planTable(make, all, noBackslashEscapes).statements,
        }
      : {}),
  }
}

/** A create's statements as shown, what the Review says, and where a password goes in them. */
interface Built {
  statements: string[]
  notes: CreateNote[]
  secret: Sql.Secret | null
  /**
   * The statements as a session reads them with NO_BACKSLASH_ESCAPES, or without: where a string
   * in them holds a backslash, which the two read otherwise.
   */
  sentFor?: (noBackslashEscapes: boolean) => string[]
}

/**
 * The databases a create's facts are read for: the one made, those a user is granted on, the one
 * a table goes in.
 */
function namesIn(make: CreateMake): string[] {
  if (make.kind === 'database') return [make.name]
  if (make.kind === 'table') return [make.database]
  return [...(make.database ? [make.name] : []), ...make.grants.map((row) => row.database)]
}

/**
 * The database a connection pinned to its own is pinned to, as its URL names it ('' where it
 * names none); null where the connection isn't pinned.
 */
function pinnedTo(ctx: CreateContext): string | null {
  if (ctx.connection.databases !== 'one') return null
  try {
    return decodeURIComponent(
      new URL(ctx.connection.url.replace(/^mariadb:/i, 'mysql:')).pathname.slice(1),
    )
  } catch {
    return ''
  }
}

/**
 * Refuses what a connection pinned to its own database makes elsewhere: a database, a login, or
 * a table in another database. Its own is matched ignoring case here, as the server may compare
 * names so; the build, which knows how it does, asks for its exact name where it doesn't.
 */
function refusePin(ctx: CreateContext, kind: CreateMake['kind'], database: unknown): void {
  const own = pinnedTo(ctx)
  if (own === null) return
  const inside =
    kind === 'table' &&
    typeof database === 'string' &&
    own !== '' &&
    database.toLowerCase() === own.toLowerCase()
  if (!inside) throw onlyOwn(ctx, kind)
}

function onlyOwn(ctx: CreateContext, kind: CreateMake['kind']): DbAdminError {
  const what = kind === 'user' ? 'login' : kind === 'table' ? 'table in another' : 'other'
  return new DbAdminError(
    `Connection "${ctx.connection.name}" opens its own database only: it makes no ${what}.`,
    400,
    'one-database',
  )
}

/** Refuses a viewer who may not write, and a connection nothing can be made on. */
function creatable(ctx: CreateContext): void {
  if (ctx.access !== 'write') {
    throw new DbAdminError(
      `Creating needs write access, and connection "${ctx.connection.name}" is read-only.`,
      403,
      'read-only',
    )
  }
  if (typeof ctx.db.importer !== 'function') {
    throw new DbAdminError(
      `Connection "${ctx.connection.name}" can’t create databases here: creating is for MySQL and MariaDB.`,
      400,
      'no-create',
    )
  }
}

/**
 * What the grants allow, `listed` being the databases the server lists of those the login may
 * create by name alone; on a connection pinned to its own database, a table there and nothing else.
 */
function mayOf(
  ctx: CreateContext,
  grants: readonly string[],
  reading: GrantReading,
  listed: readonly string[],
): CreateMay {
  const own = pinnedTo(ctx)
  if (own === null) return createMay(grants, reading, listed)
  const table = own !== '' && allows(privilegesFor(grants, own, reading), 'CREATE')
  return { database: false, user: false, table }
}

/**
 * Nothing, where the grants couldn't be read, and why; on a pinned connection, which makes no
 * database whatever its grants, nothing and nothing to say, so that no New is offered there.
 */
function unreadable(ctx: CreateContext, why: string): CreateOptions {
  if (ctx.connection.databases === 'one') return { may: NOTHING }
  return { may: NOTHING, unreadable: `The login’s grants couldn’t be read: ${why}` }
}

/** What to make, by its kind: a database or a user. */
function kindOf(make: unknown): CreateMake['kind'] {
  if (typeof make !== 'object' || make === null || Array.isArray(make)) {
    throw bad('"make" is what to make: { kind, … }.')
  }
  const { kind } = make as { kind?: unknown }
  if (kind !== 'database' && kind !== 'user' && kind !== 'table') {
    throw bad('"make.kind" is what to make: database, user or table.')
  }
  return kind
}

/**
 * The rest of the request: a dry run, or a run with the plan it was shown, and a user's password.
 * A password comes with a user's run alone: a dry run's answer is shown and may be logged by
 * whatever stands between, and holds none.
 */
function requestOf(
  body: Record<string, unknown>,
  make: CreateMake,
  sql: typeof Sql,
): { dryRun: true } | { dryRun: false; plan: string; password: string | null } {
  const { dryRun = false, plan, password } = body
  if (typeof dryRun !== 'boolean') throw bad('"dryRun" is true or false.')
  if (make.kind !== 'user' && password !== undefined) {
    throw bad(`A ${make.kind} takes no "password".`)
  }
  if (dryRun) {
    if (password !== undefined) {
      throw bad('A dry run takes no "password": it goes with the run alone, which shows none.')
    }
    return { dryRun }
  }
  if (typeof plan !== 'string' || !PLAN.test(plan)) throw bad('To run, send the dry run’s "plan".')
  return { dryRun, plan, password: make.kind === 'user' ? sql.passwordOf(password) : null }
}

/** What a run sends back, and the statements built for it must have. */
function planOf(statements: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(statements)).digest('hex')
}

/**
 * Takes one of the connection's places for a create, or refuses; the answer gives it back,
 * once. Two createDbAdmins may give one name to two servers: a place is one server's.
 */
function takePlace(ctx: CreateContext): () => void {
  const running = ((globalThis as { [REGISTRY]?: Map<string, number> })[REGISTRY] ??= new Map())
  const url = createHash('sha256').update(ctx.connection.url).digest('hex')
  const key = JSON.stringify([ctx.connection.name, url])
  const taken = running.get(key) ?? 0
  if (taken >= AT_ONCE) {
    throw new DbAdminError(
      `Connection "${ctx.connection.name}" has ${taken} creates running, the most it takes at once. Try again in a moment.`,
      409,
      'create-limit',
    )
  }
  running.set(key, taken + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    const left = (running.get(key) ?? 1) - 1
    if (left > 0) running.set(key, left)
    else running.delete(key)
  }
}

/**
 * Logs every statement as it is sent, then sends them in order on a connection of their own,
 * stopping at the first that isn't known to have run; logs each outcome; and reads the database
 * made back as the server lists it, for the sidebar to open. It throws only when the connection
 * can't be had, or made ready, before anything is sent.
 *
 * A user's password goes into its statement here, for the connection's own quoting, and nowhere
 * else: what is logged and answered is the statement shown, `<password>` and all, and the
 * server's words for a refusal of it are never passed on (they quote it). A table's statement
 * runs in a strict session: what the server would otherwise make other than shown, it refuses.
 */
async function run(
  ctx: CreateContext,
  make: CreateMake,
  built: Built,
  facts: CreateFacts,
  password: string | null,
  sql: typeof Sql,
): Promise<CreateDone> {
  const { statements, secret } = built
  const started = performance.now()
  const start = { step: 'start', make: make.kind } as const
  let importer: Importer | undefined
  let sending: string[]
  try {
    importer = await ctx.db.importer!()
    if (make.kind === 'table') await strict(importer, ctx.timeoutMs)
    sending = await sendingOf(importer, built, password, sql)
  } catch (error) {
    if (importer) await close(importer)
    // Nothing was sent: logged as shown, none of it run.
    const notRun = statements.map((statement): CreateOutcome => ({ statement, state: 'not-run' }))
    await log(ctx, start, notRun.map(({ statement }) => `${statement};\n`).join(''))
    await logEnd(ctx, make, notRun, started, (error as Error).message)
    throw error
  }
  // The text as the server gets it, but the password, which stays `<password>` as shown.
  const logged = sending.map((text, i) => (i === secret?.at ? statements[i]! : text))
  // In the log before the first is sent: what ran is never more than what it says.
  await log(ctx, start, logged.map((s) => `${s};\n`).join(''))
  // Sent from here: the answer is what became of each statement, whatever fails after.
  const { outcomes, unsent } = await send(
    importer,
    statements,
    sending,
    secret?.at ?? -1,
    ctx.timeoutMs,
  )
  const refused = outcomes.find((outcome) => outcome.error)?.error
  await logEnd(
    ctx,
    make,
    outcomes.map((outcome, i) => ({ ...outcome, statement: logged[i]! })),
    started,
    refused
      ? `ERROR ${refused.errno} (${refused.code}): ${refused.message}`
      : unsent && `Not sent: ${unsent}`,
  )
  if (make.kind === 'table') {
    if (outcomes[0]?.state !== 'ran') return { outcomes }
    return { outcomes, ...(await tableReadBack(ctx, make, facts)) }
  }
  const made = madeAt(make)
  if (made === -1 || outcomes[made]?.state !== 'ran') return { outcomes }
  return { outcomes, ...(await readBack(ctx, make.name, facts)) }
}

/**
 * The statements as they are sent, quoted as the connection's session reads strings now
 * (NO_BACKSLASH_ESCAPES or not), which the server is asked, not told: the password in its own,
 * and a table's strings where one holds a backslash.
 */
async function sendingOf(
  importer: Importer,
  { statements, secret, sentFor }: Built,
  password: string | null,
  sql: typeof Sql,
): Promise<string[]> {
  if (secret && password !== null) {
    const { noBackslashEscapes } = await importer.state()
    return statements.map((statement, i) =>
      i === secret.at ? sql.sentStatement(secret, password, noBackslashEscapes) : statement,
    )
  }
  if (!sentFor) return statements
  return sentFor((await importer.state()).noBackslashEscapes)
}

/**
 * Adds STRICT_ALL_TABLES to the session a table's statement runs in, for that run alone: what the
 * tool didn't foresee (a row too long, a VARCHAR a character set holds fewer of) is refused, as on
 * a strict server, where a server whose own sql_mode isn't strict would make it otherwise, unsaid.
 * Nothing of the table is sent where the session won't take it.
 */
async function strict(importer: Importer, timeoutMs: number): Promise<void> {
  const { error } = await importer.run(STRICT, { timeoutMs })
  if (error) {
    throw new DbAdminError(
      `The run’s connection took no STRICT_ALL_TABLES (ERROR ${error.errno} (${error.code}): ${error.message}), so nothing was sent.`,
      502,
      'connection-failed',
    )
  }
}

/** Which statement makes a database, the sidebar's to show: -1 where none does. */
function madeAt(make: Exclude<CreateMake, CreateTable>): number {
  if (make.kind === 'database') return 0
  return make.database ? 1 : -1
}

/**
 * The table made, read again as the server lists it, with its database: a server with
 * lower_case_table_names keeps its own case. A read that fails is said, not thrown.
 */
async function tableReadBack(
  ctx: CreateContext,
  make: CreateTable,
  facts: CreateFacts,
): Promise<Pick<CreateDone, 'database' | 'table' | 'notes'>> {
  const ignoreCase = facts.lowerCaseTableNames !== 0
  const database = asListed(facts.schemata, make.database, ignoreCase)!
  try {
    const listed = await readTables(ctx.db, ctx.timeoutMs, database, make.name)
    const table = asListed(listed, make.name, ignoreCase)
    return table === undefined ? {} : { database, table }
  } catch (error) {
    console.error('otw-db: a table was made, and its name could not be read back', error)
    const why = error instanceof Error ? error.message : String(error)
    return { notes: [{ message: `Its name couldn’t be read back as the server lists it: ${why}` }] }
  }
}

/**
 * The name made, read again as the server lists it now: a server with lower_case_table_names
 * keeps its own. A read that fails is said, not thrown: the database was made all the same.
 */
async function readBack(
  ctx: CreateContext,
  name: string,
  facts: CreateFacts,
): Promise<Pick<CreateDone, 'database' | 'notes'>> {
  try {
    const listed = await readSchemata(ctx.db, ctx.timeoutMs, name)
    const database = asListed(listed, name, facts.lowerCaseTableNames !== 0)
    return database === undefined ? {} : { database }
  } catch (error) {
    console.error('otw-db: a create ran, and its name could not be read back', error)
    const why = error instanceof Error ? error.message : String(error)
    return { notes: [{ message: `Its name couldn’t be read back as the server lists it: ${why}` }] }
  }
}

/**
 * The statements in order on an import's connection, each one query: `sending[i]` sent, and
 * answered for as `shown[i]`. The first that the server refused, or that may or may not have
 * run, is the last sent. It never throws: a statement with no answer is in doubt, and one the
 * importer refused to send, its connection gone before it, is not run. `unsent` says why that
 * one wasn't sent.
 */
async function send(
  importer: Importer,
  shown: string[],
  sending: string[],
  secret: number,
  timeoutMs: number,
): Promise<{ outcomes: CreateOutcome[]; unsent?: string }> {
  const outcomes: CreateOutcome[] = []
  let unsent: string | undefined
  try {
    for (const [i, statement] of shown.entries()) {
      if (unsent !== undefined || outcomes.some((outcome) => outcome.state !== 'ran')) {
        outcomes.push({ statement, state: 'not-run' })
        continue
      }
      try {
        outcomes.push(await sent(importer, statement, sending[i]!, i === secret, timeoutMs))
      } catch (error) {
        unsent = (error as Error).message
        outcomes.push({ statement, state: 'not-run' })
      }
    }
  } finally {
    await close(importer)
  }
  return unsent === undefined ? { outcomes } : { outcomes, unsent }
}

/**
 * One statement's outcome: whatever the server answered, or in doubt where it couldn't. Of the
 * statement that holds a password, the error's number and SQLSTATE alone are kept, with the
 * tool's own words for it. It throws only where the importer sent nothing (its error says
 * `unsent`): the server changed nothing, and it is not run.
 */
async function sent(
  importer: Importer,
  shown: string,
  sending: string,
  secret: boolean,
  timeoutMs: number,
): Promise<CreateOutcome> {
  try {
    const result = await importer.run(sending, { timeoutMs })
    if (!result.error) return { statement: shown, state: 'ran' }
    const { errno, code, message } = result.error
    const state = errno === INTERRUPTED ? 'in-doubt' : 'refused'
    const words = !secret
      ? message
      : state === 'in-doubt'
        ? passwordDoubt(errno)
        : passwordError(errno)
    return { statement: shown, state, error: { errno, code, message: words } }
  } catch (error) {
    if ((error as { unsent?: unknown } | null)?.unsent === true) throw error
    // No answer came: the connection went under it.
    const message = secret ? passwordDoubt(LOST) : (error as Error).message
    return { statement: shown, state: 'in-doubt', error: { errno: LOST, code: 'HY000', message } }
  }
}

/** Closes a create's connection; a close that fails is logged, as nothing waits on it. */
async function close(importer: Importer): Promise<void> {
  await importer.end().catch((error: unknown) => {
    console.error('otw-db: a create’s connection could not be closed', error)
  })
}

/** The end of a run in the audit log: each statement's outcome, and the first refusal. */
function logEnd(
  ctx: CreateContext,
  make: CreateMake,
  outcomes: CreateOutcome[],
  started: number,
  error: string | undefined,
): Promise<void> {
  return log(
    ctx,
    { step: 'end', make: make.kind, outcomes: outcomes.map((outcome) => outcome.state) },
    outcomes.map(({ statement, state }) => `${statement}; -- ${state}\n`).join(''),
    {
      durationMs: Math.round(performance.now() - started),
      ...(error === undefined ? {} : { error }),
    },
  )
}

function log(
  ctx: CreateContext,
  create: CreateAudit,
  statement: string,
  more: { durationMs?: number; error?: string } = {},
): Promise<void> {
  return ctx.record({
    viewer: ctx.viewer.id,
    connection: ctx.connection.name,
    action: 'create',
    statement,
    durationMs: 0,
    ...more,
    create,
  })
}

function bad(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'bad-request')
}
