import { createHash } from 'node:crypto'
import { DbAdminError } from './errors.ts'
import type { ConnectionConfig, Importer } from './types.ts'

/*
 * Statements the tool writes itself and runs on an import's connection of their own, as New and
 * Drop do: a place among the connection's runs, the plan a run is held to, and what became of
 * each statement sent. Loaded with the first of their endpoints, never before.
 */

/** A plan: a SHA-256, in hex. */
export const PLAN = /^[0-9a-f]{64}$/
/** "Query execution was interrupted": the kill at the time limit, after which it isn't known what ran. */
export const INTERRUPTED = 1317
/** The client's "Lost connection to MySQL server during query". */
export const LOST = 2013

/**
 * What became of a statement: `ran`; `refused`, with the server's error; `not-run`, after one
 * that was refused or in doubt, or never sent, its connection lost before it; `in-doubt`, sent
 * and stopped at the time limit or under a lost connection, so whether it ran is not known.
 */
export type State = 'ran' | 'refused' | 'not-run' | 'in-doubt'

export interface Outcome {
  statement: string
  state: State
  error?: { errno: number; code: string; message: string }
}

/**
 * The tool's own words for an error of a statement whose server's words can't be passed on (they
 * quote a password): by its number, and whether it is in doubt or refused.
 */
export type Words = (errno: number, state: 'in-doubt' | 'refused') => string

/** What a run sends back, and the statements built for it must have. */
export function planOf(statements: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(statements)).digest('hex')
}

/** How many runs of one kind may run at once on a connection, all viewers together. */
const AT_ONCE = 2

/**
 * Takes one of the connection's places for a run of `kind` (`creates`, `drops`), or refuses with
 * `code`; the answer gives it back, once. Two createDbAdmins may give one name to two servers: a
 * place is one server's. The count is the process's, for every copy of this code.
 */
export function takePlace(connection: ConnectionConfig, kind: string, code: string): () => void {
  const registry = Symbol.for(`otw-db.${kind}`)
  const running = ((globalThis as { [key: symbol]: Map<string, number> | undefined })[registry] ??=
    new Map())
  const url = createHash('sha256').update(connection.url).digest('hex')
  const key = JSON.stringify([connection.name, url])
  const taken = running.get(key) ?? 0
  if (taken >= AT_ONCE) {
    throw new DbAdminError(
      `Connection "${connection.name}" has ${taken} ${kind} running, the most it takes at once. Try again in a moment.`,
      409,
      code,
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
 * The database the connection's URL names, as the server is given it ('' where it names none):
 * the one every connection the tool opens for it selects.
 */
export function urlDatabase(connection: ConnectionConfig): string {
  try {
    return decodeURIComponent(
      new URL(connection.url.replace(/^mariadb:/i, 'mysql:')).pathname.slice(1),
    )
  } catch {
    return ''
  }
}

/**
 * The database a connection pinned to its own is pinned to, as its URL names it ('' where it
 * names none); null where the connection isn't pinned.
 */
export function pinnedTo(connection: ConnectionConfig): string | null {
  return connection.databases === 'one' ? urlDatabase(connection) : null
}

/**
 * The statements in order on an import's connection, each one query: `sending[i]` sent, and
 * answered for as `shown[i]`. The first that the server refused, or that may or may not have
 * run, is the last sent. It never throws: a statement with no answer is in doubt, and one the
 * importer refused to send, its connection gone before it, is not run. `unsent` says why that
 * one wasn't sent. The connection is closed at the end, however it ends.
 *
 * `words[i]`, where given, is said of statement i's error in place of the server's own.
 */
export async function send(
  importer: Importer,
  shown: readonly string[],
  sending: readonly string[],
  timeoutMs: number,
  words: ReadonlyMap<number, Words> = new Map(),
): Promise<{ outcomes: Outcome[]; unsent?: string }> {
  const outcomes: Outcome[] = []
  let unsent: string | undefined
  try {
    for (const [i, statement] of shown.entries()) {
      if (unsent !== undefined || outcomes.some((outcome) => outcome.state !== 'ran')) {
        outcomes.push({ statement, state: 'not-run' })
        continue
      }
      try {
        outcomes.push(await sent(importer, statement, sending[i]!, timeoutMs, words.get(i)))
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
 * One statement's outcome: whatever the server answered, or in doubt where it couldn't. With
 * `words`, the error's number and SQLSTATE alone are kept, with the tool's own words for it. It
 * throws only where the importer sent nothing (its error says `unsent`): the server changed
 * nothing, and it is not run.
 */
async function sent(
  importer: Importer,
  shown: string,
  sending: string,
  timeoutMs: number,
  words: Words | undefined,
): Promise<Outcome> {
  try {
    const result = await importer.run(sending, { timeoutMs })
    if (!result.error) return { statement: shown, state: 'ran' }
    const { errno, code, message } = result.error
    const state = errno === INTERRUPTED ? 'in-doubt' : 'refused'
    return {
      statement: shown,
      state,
      error: { errno, code, message: words?.(errno, state) ?? message },
    }
  } catch (error) {
    if ((error as { unsent?: unknown } | null)?.unsent === true) throw error
    // No answer came: the connection went under it.
    const message = words?.(LOST, 'in-doubt') ?? (error as Error).message
    return { statement: shown, state: 'in-doubt', error: { errno: LOST, code: 'HY000', message } }
  }
}

/** Closes a run's connection; a close that fails is logged, as nothing waits on it. */
export async function close(importer: Importer): Promise<void> {
  await importer.end().catch((error: unknown) => {
    console.error('otw-db: a run’s connection could not be closed', error)
  })
}
