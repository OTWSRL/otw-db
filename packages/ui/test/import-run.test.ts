import {
  batchLast,
  batchNumbers,
  decodeFrames,
  encodeFrames,
  readsAs,
  type ImportBatch,
  type ImportLimits,
  type ImportLine,
  type ImportStarted,
  type ImportStatus,
} from '@otwdesign/db-core/import'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi, ndjson } from '../src/api.ts'
import { checkImport, type ReadingFrom } from '../src/import/check.ts'
import { MySqlSplitter, type SplitMode } from '../src/import/lex.ts'
import {
  ImportRunner,
  KEPT_CHARS,
  KeptText,
  RUN_TIMING,
  type RunOptions,
  type RunOutcome,
  type RunProgress,
} from '../src/import/run.ts'
import { SourceError, textFrom } from '../src/import/source.ts'

const PLAIN: SplitMode = { noBackslashEscapes: false, ansiQuotes: false }
/** The session's reading as the server says it of an import that set nothing. */
const SAID = { ...PLAIN, characterSet: 'utf8mb4', database: 'shop' }
/** The same, once a routine has turned NO_BACKSLASH_ESCAPES on. */
const SAID_NO_ESCAPES = { ...SAID, noBackslashEscapes: true }

const LIMITS: ImportLimits = {
  batchBytes: 4_194_304,
  batchStatements: 1_000,
  statementBytes: 4_194_300,
  heartbeatMs: 10_000,
  bodyMs: 120_000,
  statementTimeoutMs: 1_800_000,
  idleMs: 300_000,
  pauseMs: 120_000,
}

/**
 * How a statement fails. `unknown` is a routine that passed an error on after its transaction
 * went: whether it committed inside or rolled back, the server can't tell. `unsent` is refused
 * by the importer without being sent (errno 1235), which changes nothing.
 */
type Failing = 'error' | 'deadlock' | 'deadlock-ended' | 'unknown' | 'lost' | 'unsent'

/** What the importer answers for a statement it refuses to send after the file set gbk. */
const UNSENT = {
  errno: 1235,
  code: '42000',
  message:
    'The statement holds text beyond ASCII, and the session reads statements as gbk, as the file set it.',
  unsent: true as const,
}

interface Run extends ImportBatch {
  nbe: number
  aq: number
  /** The statements of its body; none when it was refused before the body was read. */
  texts: string[]
  /** How long its body was, in bytes; null for none. */
  bytes: number | null
  url: string
  init: RequestInit
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status)

const page = (status: number, text = '<html><body><h1>Bad Gateway</h1></body></html>') =>
  new Response(text, { status, headers: { 'content-type': 'text/html' } })

const aborted = () => new DOMException('The request was aborted.', 'AbortError')

/**
 * The server's side of one import, as protocol.ts has it: it keeps the position, how the
 * session reads strings and whether a transaction is open, and answers import-run, import-status
 * and import-end from that. What a statement does is read from its first words.
 */
class Server {
  limits = LIMITS
  done = 0
  state: ImportStatus['state'] = 'idle'
  bits = { ...PLAIN }
  /** The rest of the session's reading: its character set, and the database selected. */
  session = { characterSet: 'utf8mb4', database: 'shop' as string | null }
  /** The open transaction's first statement. */
  since: number | undefined
  failure: (NonNullable<ImportStatus['failure']> & { since?: number }) | undefined
  /** How the import ended: whether a transaction was open, and since which statement. */
  closed: { rolledBack: boolean; since?: number } | undefined
  refused = new Set<number>()
  running: number | undefined
  /** Every import-run request, as it came. */
  runs: Run[] = []
  /** The text of every statement that ran, in the order they ran. */
  ran: string[] = []
  statuses = 0
  ends = 0
  /** Every request, in order, in a few words. */
  log: string[] = []
  /**
   * The position the browser was last given: by import-start (0), by the last line of the answer
   * to the batch it sent last, written while that answer was still being read, or by an
   * import-status since. Null once a batch is sent, until one of those says where that left it.
   */
  told: number | null = 0
  /** Batches that didn't start right after the position the browser was last given. */
  broken: string[] = []
  /** A proxy in front of the server takes no body longer than this, and answers 413 itself. */
  proxyBytes: number | undefined
  /** How long each body was that the proxy turned away. */
  turnedAway: number[] = []
  /** What happens to a statement instead of running, by its number: one entry a time it is sent. */
  failing = new Map<number, Failing[]>()
  /** The rows a statement says it changed, from its text. */
  affected: (text: string) => number = (text) => (/^insert/i.test(text) ? 1 : 0)
  /** Runs before each statement; a test waits in it for a statement that takes long. */
  before: (n: number, write: (line: ImportLine) => void) => Promise<void> | void = () => {}
  /** The answer's stream ends after this statement's line, and the batch goes on. */
  cutAfter: number | undefined
  /** The batch counts as running until just after its last line. */
  lingers = false
  /** Answers given instead of the next ones, each once; `proceed` is what would have been. */
  runAnswers: ((proceed: () => Response, init: RequestInit) => Response | Promise<Response>)[] = []
  statusAnswers: ((proceed: () => Response, init: RequestInit) => Response | Promise<Response>)[] =
    []
  endAnswers: ((proceed: () => Response, init: RequestInit) => Response | Promise<Response>)[] = []
  readonly #held: (() => void)[] = []

  started(): ImportStarted {
    const reading = { ...this.bits, ...this.session }
    return { import: 'imp-1', thread: 7, sqlMode: '', ...reading, limits: this.limits }
  }

  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    if (init.signal?.aborted) throw aborted()
    const url = new URL(input, 'http://db.test')
    const endpoint = url.pathname.replace('/api/', '')
    if (endpoint === 'import-run') {
      this.#sent(Number(url.searchParams.get('start')))
      const size = (init.body as Uint8Array | null | undefined)?.byteLength ?? 0
      if (this.proxyBytes !== undefined && size > this.proxyBytes) {
        this.turnedAway.push(size)
        return page(413, '<html><body><h1>413 Request Entity Too Large</h1></body></html>')
      }
      const run = () => this.#run(url, input, init)
      const answer = this.runAnswers.shift()
      return answer ? answer(run, init) : run()
    }
    if (endpoint === 'import-status') {
      this.statuses += 1
      const status = () => this.#status()
      const answer = this.statusAnswers.shift()
      return answer ? answer(status, init) : status()
    }
    if (endpoint === 'import-end') {
      this.ends += 1
      const end = () => this.#end()
      const answer = this.endAnswers.shift()
      return answer ? answer(end, init) : end()
    }
    return refusal(404, 'not-found', `No ${endpoint} here.`)
  }

  /**
   * Notes a batch that starts anywhere but after the position the browser was last given. A
   * batch whose answer it lost gave it none: only import-status does then.
   */
  #sent(start: number): void {
    if (this.told !== start - 1) {
      this.broken.push(`start ${start}, after hearing ${this.told ?? 'nothing'}`)
    }
    this.told = null
  }

  /** Holds statement `n` back until `release` is called, or the import is ended. */
  hold(n: number): { reached: Promise<void>; release: () => void } {
    let reached!: () => void
    let release!: () => void
    const waiting = new Promise<void>((resolve) => (release = resolve))
    const earlier = this.before
    this.before = async (at, write) => {
      await earlier(at, write)
      if (at !== n) return
      reached()
      this.#held.push(release)
      await waiting
    }
    return { reached: new Promise<void>((resolve) => (reached = resolve)), release }
  }

  #run(url: URL, input: string, init: RequestInit): Response {
    const p = url.searchParams
    const batch: ImportBatch = {
      start: Number(p.get('start')),
      count: Number(p.get('count')),
      ...(p.has('skip') ? { skip: Number(p.get('skip')) } : {}),
    }
    const body = init.body as Uint8Array | null | undefined
    const run: Run = {
      ...batch,
      nbe: Number(p.get('nbe')),
      aq: Number(p.get('aq')),
      texts: [],
      bytes: body ? body.byteLength : null,
      url: input,
      init,
    }
    this.runs.push(run)
    this.log.push(`run ${batch.start}+${batch.count}`)
    if (p.get('import') !== 'imp-1') return refusal(404, 'not-found', 'No such import.')
    if (this.state === 'ended' || this.state === 'lost') {
      return refusal(409, 'conflict', 'The import has ended.')
    }
    if (this.state === 'running') return refusal(409, 'busy', 'A batch of the import is running.')
    if (batch.start !== this.done + 1) {
      return refusal(409, 'conflict', `The next statement is ${this.done + 1}.`)
    }
    if (
      run.nbe !== Number(this.bits.noBackslashEscapes) ||
      run.aq !== Number(this.bits.ansiQuotes)
    ) {
      return refusal(409, 'conflict', 'The session reads strings another way now.')
    }
    if (batch.skip !== undefined && !this.refused.has(batch.skip)) {
      return refusal(409, 'conflict', `Statement ${batch.skip} wasn’t refused.`)
    }
    let numbers: number[]
    try {
      numbers = batchNumbers(batch)
      run.texts = batch.count > 0 ? decodeFrames(new Uint8Array(body!), batch.count) : []
    } catch (error) {
      const { status, code, message } = error as { status: number; code: string; message: string }
      return refusal(status, code, message)
    }
    this.state = 'running'
    this.failure = undefined
    return this.#stream(batch, numbers, run.texts, init.signal ?? undefined)
  }

  #stream(batch: ImportBatch, numbers: number[], texts: string[], signal?: AbortSignal): Response {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let open = true
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
    const close = () => {
      if (open) controller.close()
      open = false
    }
    signal?.addEventListener('abort', () => {
      if (open) controller.error(aborted())
      open = false
    })
    const write = (line: ImportLine) => {
      if (!open) return
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(line)}\n`))
      if ('done' in line) this.told = line.done
    }
    void this.#batch(batch, numbers, texts, write, close)
    return new Response(body, {
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
    })
  }

  async #batch(
    batch: ImportBatch,
    numbers: number[],
    texts: string[],
    write: (line: ImportLine) => void,
    close: () => void,
  ): Promise<void> {
    // How the session reads the file, as the server says it: a change ends the batch.
    const reading = () =>
      JSON.stringify([this.bits, readsAs(this.session.characterSet), this.session.database])
    const split = reading()
    const sameBits = () => split === reading()
    write({ type: 'accepted', start: batch.start, count: batch.count })
    if (batch.skip === batch.start) this.#leftOut(batch.skip)
    for (const [i, text] of texts.entries()) {
      const n = numbers[i]!
      if (!sameBits()) break
      this.running = n
      await this.before(n, write)
      if (this.state !== 'running') {
        write({ type: 'stopped', done: this.done })
        return close()
      }
      const failing = this.failing.get(n)?.shift()
      if (failing) {
        this.#fail(n, failing, write)
        return close()
      }
      this.#effect(n, text)
      this.ran.push(text)
      this.done = n
      if (batch.skip === n + 1) this.#leftOut(batch.skip)
      write({
        type: 'statement',
        n,
        affected: this.affected(text),
        warnings: 0,
        rows: 0,
        ms: 1,
      })
      if (this.cutAfter === n) close()
    }
    this.running = undefined
    if (!sameBits()) write({ type: 'mode', after: this.done, ...this.bits, ...this.session })
    else this.done = batchLast(batch)
    if (!this.lingers) this.state = 'idle'
    write({
      type: 'done',
      done: this.done,
      inTransaction: this.since !== undefined,
      ...(this.since === undefined ? {} : { since: this.since }),
    })
    if (this.lingers) {
      await new Promise((resolve) => setImmediate(resolve))
      this.state = 'idle'
    }
    close()
  }

  #leftOut(n: number): void {
    this.done = n
    this.refused.delete(n)
  }

  #fail(n: number, failing: Failing, write: (line: ImportLine) => void): void {
    this.running = undefined
    if (failing === 'lost') {
      this.state = 'lost'
      return write({ type: 'lost', done: this.done, doubt: n })
    }
    const error =
      failing === 'error'
        ? { errno: 1062, code: '23000', message: `Duplicate entry '${n}' for key 'PRIMARY'` }
        : failing === 'unsent'
          ? UNSENT
          : { errno: 1213, code: '40001', message: 'Deadlock found when trying to get lock' }
    /** The transaction that was open is gone with the failure. */
    const gone = failing !== 'error' && failing !== 'unsent' && this.since !== undefined
    const since = this.since
    const unknown = gone && failing === 'unknown'
    const state = unknown
      ? 'unknown'
      : gone
        ? 'rolled-back'
        : since === undefined
          ? 'committed'
          : 'uncommitted'
    this.done = gone ? since! - 1 : n - 1
    if (gone) this.since = undefined
    this.refused.add(n)
    const ended = failing === 'deadlock-ended' || unknown
    this.state = ended ? 'ended' : 'failed'
    this.failure = { n, error, state, ...(since === undefined ? {} : { since }) }
    write({
      type: 'failed',
      n,
      error,
      state,
      done: this.done,
      ...(since === undefined ? {} : { since }),
      ...(ended ? { ended: true as const } : {}),
    })
  }

  /** What a statement does to the session, by how it starts. */
  #effect(n: number, text: string): void {
    const mode = /^set\s+sql_mode\s*=\s*'([^']*)'/i.exec(text)
    if (mode) {
      this.bits = {
        noBackslashEscapes: mode[1]!.includes('NO_BACKSLASH_ESCAPES'),
        ansiQuotes: mode[1]!.includes('ANSI_QUOTES'),
      }
    }
    // A routine that sets the mode: nothing in the statement says so.
    if (/^call (quiet|breaks)\(\)/i.test(text)) this.bits.noBackslashEscapes = true
    const names = /^set names (\w+)$/i.exec(text)
    if (names) this.session.characterSet = names[1]!.toLowerCase()
    const use = /^use (\w+)$/i.exec(text)
    if (use) this.session.database = use[1]!
    if (/^(begin|start transaction)/i.test(text)) this.since ??= n
    if (/^(commit|rollback|create)/i.test(text)) this.since = undefined
  }

  #status(): Response {
    const { failure } = this
    const since = this.since ?? failure?.since
    const status: ImportStatus = {
      state: this.state,
      done: this.done,
      inTransaction: this.since !== undefined,
      ...this.bits,
      ...this.session,
      ...(this.state === 'running' && this.running !== undefined
        ? { running: { n: this.running, ms: 5_000 } }
        : {}),
      ...(failure ? { failure: { n: failure.n, error: failure.error, state: failure.state } } : {}),
      ...(since === undefined ? {} : { since }),
      ...(this.state === 'failed' ? { pauseLeftMs: 90_000 } : {}),
      ...this.closed,
    }
    if (this.state !== 'running') this.told = this.done
    this.log.push(`status ${this.state} ${this.done}`)
    return json(status)
  }

  #end(): Response {
    this.closed = {
      rolledBack: this.since !== undefined,
      ...(this.since === undefined ? {} : { since: this.since }),
    }
    const answer = { done: this.done, ...this.closed }
    this.since = undefined
    this.failure = undefined
    this.state = 'ended'
    this.log.push('end')
    for (const release of this.#held.splice(0)) release()
    return json(answer)
  }
}

/** The text in pieces of this many characters, as a file's text comes. */
async function* pieces(text: string, size = 1_000): AsyncGenerator<string, void, void> {
  for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size)
}

/** Polls quickly: these tests wait for nothing unless they say so. */
const FAST = { pollMs: 1, drainMs: 50 }

/** With the clock held, a test lets the runner's own times pass. */
const ITS_OWN_TIMES = { timing: {} }

let server: Server

beforeEach(() => {
  server = new Server()
  vi.stubGlobal('fetch', server.fetch)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  // Every batch started right after the position the server had last given the browser.
  expect(server.broken).toEqual([])
})

/** What a check of a file that sets nothing takes for each of its statements. */
const AS_OPENED: ReadingFrom[] = [{ from: 1, ...PLAIN, reads: 'alike', database: 'shop' }]

function importer(sql: string | AsyncIterable<string>, given: Partial<RunOptions> = {}) {
  const progress: RunProgress[] = []
  const runner = new ImportRunner({
    api: createApi({ api: '/api' }, () => {}),
    connection: 'main',
    started: server.started(),
    mariadb: false,
    text: typeof sql === 'string' ? pieces(sql) : sql,
    readings: AS_OPENED,
    onProgress: (now) => progress.push({ ...now }),
    timing: FAST,
    ...given,
  })
  return { runner, progress }
}

/** The readings a check of `sql` takes, as the dialog gives them to the runner. */
async function readingsOf(sql: string, mariadb = false): Promise<ReadingFrom[]> {
  const options = { mode: PLAIN, mariadb, version: '8.4.3', database: 'shop' }
  const checked = await checkImport(pieces(sql), { ...options, limits: LIMITS })
  return checked.readings
}

/**
 * The readings of the rest of `sql` from where the run paused, checked again under the server's
 * reading there, as the dialog does before it goes on.
 */
async function restOf(sql: string, paused: RunOutcome, mariadb = false): Promise<ReadingFrom[]> {
  if (paused.type !== 'reread') throw new Error(`The run didn’t pause: ${paused.type}`)
  const { point, session } = paused.reread
  const rest = { from: point, characterSet: session.characterSet, database: session.database }
  const options = { mode: session, mariadb, version: '8.4.3', database: 'shop', rest }
  const checked = await checkImport(textFrom(pieces(sql), point.offset), {
    ...options,
    limits: LIMITS,
  })
  return checked.readings
}

/** An import of `sql` as the dialog starts one: with what its check took. */
async function checkedImporter(sql: string, given: Partial<RunOptions> = {}) {
  return importer(sql, { readings: await readingsOf(sql, given.mariadb), ...given })
}

const starts = () => server.runs.map((run) => run.start)
const counts = () => server.runs.map((run) => run.count)

/** Waits, in real time, until something is so. */
async function until(so: () => boolean): Promise<void> {
  while (!so()) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** Lets everything that is ready run: streams take a few turns to hand a line on. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

/** With the clock held: lets this much time pass, and what it sets off run. */
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

function holdClock(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
}

function failed(outcome: RunOutcome) {
  if (outcome.type !== 'failed') throw new Error(`Expected a failure, got ${outcome.type}.`)
  return outcome.failure
}

describe('the server these tests play', () => {
  const send = (start: number) =>
    server.fetch(`/api/import-run?connection=main&import=imp-1&start=${start}&count=1&nbe=0&aq=0`, {
      method: 'POST',
      body: encodeFrames(['SELECT 1']) as Uint8Array<ArrayBuffer>,
    })

  it('notes a batch sent from a position nobody gave: after an answer that was cut, only import-status gives one', async () => {
    server.cutAfter = 1
    await (await send(1)).text()
    await settle()
    // The answer ended before its last line, and nothing was asked: the same batch again.
    await send(1)
    expect(server.broken).toEqual(['start 1, after hearing nothing'])
    server.broken = []
    await server.fetch('/api/import-status?connection=main&import=imp-1')
    await (await send(2)).text()
    // The last line of that answer said where the import is: the next batch may follow it.
    await send(3)
    expect(server.broken).toEqual([])
  })
})

describe('a batch of statements', () => {
  it('holds 1,000 of them at the most', async () => {
    const sql = Array.from({ length: 2_500 }, (_, i) => `SELECT ${i + 1};\n`).join('')
    const outcome = await importer(sql).runner.start()
    expect(outcome.type).toBe('finished')
    expect(starts()).toEqual([1, 1_001, 2_001])
    expect(counts()).toEqual([1_000, 1_000, 500])
    expect(server.ran).toHaveLength(2_500)
    expect(server.ran[2_499]).toBe('SELECT 2500')
  })

  it('holds 4 MiB at the most, the four bytes before each statement counted', async () => {
    // Three statements that make 4,194,304 bytes with their lengths: the whole of one batch.
    const statement = (bytes: number) => `SELECT ${'x'.repeat(bytes - 7)}`
    const exact = [1_398_097, 1_398_097, 1_398_098].map(statement)
    await importer(exact.join(';\n')).runner.start()
    expect(counts()).toEqual([3])
    expect(server.runs[0]!.bytes).toBe(4_194_304)
    expect(server.ran).toEqual(exact)
  })

  it('ends before the statement that would take it past 4 MiB by a byte', async () => {
    const statement = (bytes: number) => `SELECT ${'x'.repeat(bytes - 7)}`
    const over = [1_398_097, 1_398_097, 1_398_099].map(statement)
    const outcome = await importer(over.join(';\n')).runner.start()
    expect(outcome.type).toBe('finished')
    expect(counts()).toEqual([2, 1])
    expect(server.runs.map((run) => run.bytes)).toEqual([2_796_202, 1_398_103])
    expect(server.ran).toEqual(over)
  })

  it('ends right after a statement that names sql_mode, in a string or a comment too', async () => {
    await importer(
      "SELECT 1; SET sql_mode = ''; SELECT 2; SELECT 'SQL_MODE'; SELECT 3 /* sql_mode */; SELECT 4;",
    ).runner.start()
    expect(counts()).toEqual([2, 2, 1, 1])
    expect(server.runs.map((run) => run.texts.at(-1))).toEqual([
      "SET sql_mode = ''",
      "SELECT 'SQL_MODE'",
      'SELECT 3 /* sql_mode */',
      'SELECT 4',
    ])
  })

  it('keeps to smaller limits when the server gives them', async () => {
    server.limits = { ...LIMITS, batchStatements: 2, batchBytes: 40 }
    // 4 + 8 bytes each: three would fit by bytes, two may go; then one of 31 bytes goes alone.
    await importer(
      `SELECT 1; SELECT 2; SELECT 3; SELECT ${'4'.repeat(24)}; SELECT 5;`,
    ).runner.start()
    expect(counts()).toEqual([2, 1, 1, 1])
  })

  it('never takes more than the protocol’s limits, whatever the server gives', async () => {
    server.limits = { ...LIMITS, batchStatements: 5_000, batchBytes: 64_000_000 }
    const sql = Array.from({ length: 1_200 }, (_, i) => `SELECT ${i + 1};\n`).join('')
    await importer(sql).runner.start()
    expect(counts()).toEqual([1_000, 200])
  })

  it.each([0, -1, 2.5, Number.NaN, '5', undefined])(
    'takes the protocol’s limits when the server gives %s, which is none',
    async (none) => {
      const limit = none as number
      server.limits = { ...LIMITS, batchStatements: limit, batchBytes: limit, bodyMs: limit }
      server.limits.statementBytes = limit
      const sql = Array.from({ length: 1_200 }, (_, i) => `SELECT ${i + 1};\n`).join('')
      const outcome = await importer(sql).runner.start()
      expect(outcome.type).toBe('finished')
      expect(counts()).toEqual([1_000, 200])
      expect(server.statuses).toBe(0)
    },
  )

  it('goes as a POST of bytes, with what it is in the URL and nothing sent twice', async () => {
    await importer('SELECT 1; SELECT 2;').runner.start()
    const [run] = server.runs
    expect(run!.url).toBe('/api/import-run?connection=main&import=imp-1&start=1&count=2&nbe=0&aq=0')
    expect(run!.init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-db-admin': '1', 'content-type': 'application/octet-stream' },
    })
    expect(server.runs).toHaveLength(1)
  })

  // A request let go of after its answer shows as a failed one wherever requests are listed
  // (the browser's tools, a test's), though every statement in it ran.
  describe('leaves an answer that came to its end as a request that completed', () => {
    const cut = () => server.runs.map((run) => run.init.signal!.aborted)

    it('after `done` and `failed`', async () => {
      server.limits = { ...LIMITS, batchStatements: 2 }
      server.failing.set(4, ['error'])
      const { runner } = importer('SELECT 1; SELECT 2; SELECT 3; SELECT 4; SELECT 5;')
      expect(failed(await runner.start()).n).toBe(4)
      expect(await runner.skip()).toMatchObject({ type: 'finished' })
      expect(counts()).toEqual([2, 2, 1])
      expect(cut()).toEqual([false, false, false])
    })

    it('after `lost`', async () => {
      server.failing.set(2, ['lost'])
      const { runner } = importer('SELECT 1; SELECT 2; SELECT 3;')
      expect(await runner.start()).toMatchObject({ type: 'closed', state: 'lost' })
      expect(cut()).toEqual([false])
    })

    it('after `stopped`, when the import was ended from another window', async () => {
      const held = server.hold(2)
      const { runner } = importer('SELECT 1; SELECT 2; SELECT 3;')
      const running = runner.start()
      await held.reached
      await server.fetch('/api/import-end', { method: 'POST', body: '{}' })
      expect(await running).toMatchObject({ type: 'closed', state: 'ended', done: 1 })
      expect(cut()).toEqual([false])
    })

    it('and cuts one that doesn’t end after its last line', async () => {
      server.runAnswers.push(async (proceed, init) => {
        const lines = await proceed().text()
        const open = new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(lines))
            init.signal!.addEventListener('abort', () => stream.error(aborted()))
          },
        })
        return new Response(open)
      })
      const { runner } = importer('SELECT 1; SELECT 2;')
      expect(await runner.start()).toMatchObject({ type: 'finished' })
      expect(cut()).toEqual([true])
    })
  })
})

describe('a file that changes how its strings are read', () => {
  /** A string that ends in a backslash: whole only once a backslash is a plain character. */
  const NO_ESCAPES = [
    "SET sql_mode='NO_BACKSLASH_ESCAPES'",
    "INSERT INTO t VALUES ('C:\\')",
    "INSERT INTO t VALUES ('it''s; here\\')",
    "SELECT 'done'",
  ]

  it('is split under the new mode after the statement that set it', async () => {
    const outcome = await (await checkedImporter(`${NO_ESCAPES.join(';\n')};\n`)).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.ran).toEqual(NO_ESCAPES)
    expect(server.runs.map(({ start, count, nbe, aq }) => ({ start, count, nbe, aq }))).toEqual([
      { start: 1, count: 1, nbe: 0, aq: 0 },
      { start: 2, count: 3, nbe: 1, aq: 0 },
    ])
  })

  it('is split under ANSI_QUOTES when the file sets that', async () => {
    const statements = ["SET sql_mode='ANSI_QUOTES'", 'SELECT "a\\" FROM t', 'SELECT 2']
    const outcome = await (await checkedImporter(`${statements.join(';\n')};\n`)).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.ran).toEqual(statements)
    expect(server.runs[1]).toMatchObject({ start: 2, nbe: 0, aq: 1 })
  })

  it('goes back to plain strings when the file sets the mode back', async () => {
    const statements = [
      "SET sql_mode='NO_BACKSLASH_ESCAPES'",
      "SELECT 'a\\'",
      "SET sql_mode=''",
      "SELECT 'it\\'s; one'",
    ]
    await (await checkedImporter(`${statements.join(';\n')};\n`)).runner.start()
    expect(server.ran).toEqual(statements)
    expect(server.runs.map((run) => run.nbe)).toEqual([0, 1, 0])
  })

  it('has the rest of a batch split again when the server ends it early: a statement changed the mode with no word of it', async () => {
    // Read with backslash escapes, what follows the CALL is one statement; without, three.
    const sql = "CALL quiet();\nSELECT 'a\\'; SELECT 'b\\'; -- '\nSELECT 3;\n"
    const { runner } = await checkedImporter(sql)
    // The check took the CALL to change nothing: nothing more is sent before the rest is read again.
    const paused = await runner.start()
    expect(paused).toMatchObject({
      type: 'reread',
      reread: {
        from: 2,
        point: { statements: 1, line: 2 },
        session: SAID_NO_ESCAPES,
        assumed: { from: 1, ...PLAIN, reads: 'alike', database: 'shop' },
        pauseMs: 120_000,
      },
    })
    expect(paused).not.toHaveProperty('reread.skipped')
    expect(server.runs).toHaveLength(1)
    const outcome = await runner.goOn(await restOf(sql, paused))
    expect(outcome.type).toBe('finished')
    expect(server.runs[0]).toMatchObject({ start: 1, count: 2, nbe: 0 })
    expect(server.runs[0]!.texts[1]).toBe("SELECT 'a\\'; SELECT 'b\\'; -- '\nSELECT 3")
    expect(server.runs[1]).toMatchObject({ start: 2, count: 3, nbe: 1 })
    expect(server.ran).toEqual(['CALL quiet()', "SELECT 'a\\'", "SELECT 'b\\'", 'SELECT 3'])
  })

  it('keeps the text of a batch until the server calls it done, however much more was read since', async () => {
    const sql = `CALL quiet();\nSELECT 'a\\'; SELECT 'b\\'; -- '\nSELECT 3;\n${'SELECT 4;\n'.repeat(20)}`
    const { runner } = importer(pieces(sql, 5), { readings: await readingsOf(sql) })
    const outcome = await runner.goOn(await restOf(sql, await runner.start()))
    expect(outcome.type).toBe('finished')
    expect(server.runs[0]).toMatchObject({ start: 1, count: 22, nbe: 0 })
    expect(server.runs[1]).toMatchObject({ start: 2, count: 23, nbe: 1 })
    expect(server.ran.slice(0, 5)).toEqual([
      'CALL quiet()',
      "SELECT 'a\\'",
      "SELECT 'b\\'",
      'SELECT 3',
      'SELECT 4',
    ])
    expect(server.ran).toHaveLength(24)
  })

  it('is split under what import-status says, when the answer was cut before it said the mode', async () => {
    server.cutAfter = 1
    const outcome = await (
      await checkedImporter("SET sql_mode='NO_BACKSLASH_ESCAPES';\nSELECT 'a\\';\nSELECT 2;\n")
    ).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.statuses).toBe(1)
    expect(server.runs[1]).toMatchObject({ start: 2, count: 2, nbe: 1 })
    expect(server.ran).toEqual(["SET sql_mode='NO_BACKSLASH_ESCAPES'", "SELECT 'a\\'", 'SELECT 2'])
  })

  it('splits a statement held over for the next batch again, when the mode changed before it', async () => {
    // The CALL fills the batch, so the statement after it waits for the next one.
    server.limits = { ...LIMITS, batchBytes: 20 }
    const sql = "CALL quiet();\nSELECT 'a\\'; SELECT 2; -- '\n"
    const { runner } = await checkedImporter(sql)
    const outcome = await runner.goOn(await restOf(sql, await runner.start()))
    expect(outcome.type).toBe('finished')
    expect(server.ran).toEqual(['CALL quiet()', "SELECT 'a\\'", 'SELECT 2'])
    expect(counts()).toEqual([1, 1, 1])
  })
})

describe('a file the server reads otherwise than its check took it to', () => {
  /**
   * What the check took to set ANSI_QUOTES, and what follows: a name, a DROP and a comment read
   * so, one string read without it.
   */
  const QUOTED = `SET sql_mode='ANSI_QUOTES';\nSELECT 1 AS "a\\"; DROP TABLE t; -- ";\nSELECT 2;\n`

  it('sends nothing more after a skip the check read on from as if it ran: the run pauses for the rest', async () => {
    server.failing.set(1, ['error'])
    const { runner } = await checkedImporter(QUOTED)
    expect(failed(await runner.start()).n).toBe(1)
    const paused = await runner.skip()
    expect(paused).toMatchObject({
      type: 'reread',
      reread: {
        from: 2,
        point: { statements: 1, line: 2 },
        session: SAID,
        assumed: { from: 2, ...PLAIN, ansiQuotes: true, reads: 'alike', database: 'shop' },
        skipped: 1,
        pauseMs: 120_000,
      },
      leftOut: 1,
    })
    // The skip went to the server by itself; no statement after it did.
    expect(server.runs.map(({ start, count, skip }) => ({ start, count, skip }))).toEqual([
      { start: 1, count: 1, skip: undefined },
      { start: 1, count: 0, skip: 1 },
    ])
    expect(server.ran).toEqual([])
    // Nothing chooses the import on but the rest: stopped, nothing more runs.
    expect(() => runner.retry()).toThrow('hasn’t failed')
    expect(() => runner.skip()).toThrow('hasn’t failed')
    expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 1 } })
    expect(server.runs).toHaveLength(2)
  })

  it('goes on with the rest checked again from where it paused, and nothing before that', async () => {
    server.failing.set(1, ['error'])
    const { runner } = await checkedImporter(QUOTED)
    await runner.start()
    const paused = await runner.skip()
    // The rest only: a check from the top would not start where the run is.
    await expect(() => runner.goOn(AS_OPENED)).toThrow('checked from statement 2')
    const rest = await restOf(QUOTED, paused)
    expect(rest[0]).toMatchObject({ from: 2, ...PLAIN, reads: 'alike' })
    expect(await runner.goOn(rest)).toMatchObject({ type: 'finished', leftOut: 1 })
    // Under the server's reading the double quotes hold a string: two statements, as checked again.
    expect(server.ran).toEqual(['SELECT 1 AS "a\\"; DROP TABLE t; -- "', 'SELECT 2'])
    expect(() => runner.goOn(rest)).toThrow('The import is over.')
  })

  it('is kept open while it waits, and gives way to how it ended when another window ends it', async () => {
    server.failing.set(1, ['error'])
    const { runner } = await checkedImporter(QUOTED)
    await runner.start()
    expect((await runner.skip()).type).toBe('reread')
    const asked = server.statuses
    await expect(runner.touch()).resolves.toBeNull()
    expect(server.statuses).toBe(asked + 1)
    await server.fetch('/api/import-end', { method: 'POST', body: '{}' })
    expect(await runner.touch()).toMatchObject({ type: 'closed', state: 'ended', done: 1 })
  })

  it('has the time the server still waits for the choice when it pauses before a try: the server ends the import then', async () => {
    server.failing.set(2, ['error'])
    server.before = (n) => {
      // The refused statement had changed the character set before it failed.
      if (n === 2) server.session.characterSet = 'gbk'
    }
    const { runner } = importer('SELECT 1;\nCALL sets_and_fails();\nSELECT 3;\n')
    expect(failed(await runner.start()).n).toBe(2)
    expect(await runner.retry()).toMatchObject({
      type: 'reread',
      reread: {
        from: 2,
        session: { ...SAID, characterSet: 'gbk' },
        assumed: { reads: 'alike' },
        pauseMs: 90_000,
      },
    })
    expect(server.runs).toHaveLength(1)
  })

  it('never holds in one batch statements the check took two readings for, and never pauses when the server reads them so', async () => {
    const sql =
      'SELECT 1;\nSET NAMES gbk;\nSELECT 2;\nSET NAMES utf8mb4;\nUSE other;\nSELECT 3;\nSELECT 4;\n'
    const { runner } = await checkedImporter(sql)
    expect(await runner.start()).toMatchObject({ type: 'finished' })
    expect(server.runs.map(({ start, count }) => [start, count])).toEqual([
      [1, 2],
      [3, 2],
      [5, 1],
      [6, 2],
    ])
    expect(server.ran).toHaveLength(7)
  })

  it('pauses before the first statement the check said nothing of', async () => {
    const { runner } = importer('SELECT 1;\nSELECT 2;\n', {
      readings: [{ from: 2, ...PLAIN, reads: 'alike', database: 'shop' }],
    })
    expect(await runner.start()).toMatchObject({
      type: 'unknown',
      message:
        'The file’s check said nothing of statement 1, so it isn’t sent. The import can only be stopped here.',
    })
    expect(server.runs).toHaveLength(0)
  })

  it('asks the server before it goes on after a failure, and pauses when the refused statement changed the reading', async () => {
    server.failing.set(1, ['error'])
    server.before = (n) => {
      if (n === 1) server.session.database = 'other'
    }
    const { runner } = importer('USE missing;\nSELECT 2;\n')
    await runner.start()
    expect(await runner.skip()).toMatchObject({
      type: 'reread',
      reread: {
        from: 2,
        skipped: 1,
        session: { database: 'other' },
        assumed: { database: 'shop' },
      },
    })
    expect(server.ran).toEqual([])
  })
})

describe('an answer that was lost', () => {
  const FIVE = 'SELECT 1; SELECT 2; SELECT 3; SELECT 4; SELECT 5;'

  it('is asked about, and the import goes on from where the server is: the batch is not sent again', async () => {
    server.limits = { ...LIMITS, batchStatements: 5 }
    server.cutAfter = 2
    server.before = async (n) => {
      // The batch goes on running, and is still at it the first time the browser asks.
      if (n === 4) await until(() => server.statuses > 0)
    }
    const { runner, progress } = importer(`${FIVE} SELECT 6; SELECT 7;`)
    const outcome = await runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.log).toEqual(['run 1+5', 'status running 3', 'status idle 5', 'run 6+2', 'end'])
    expect(server.ran).toHaveLength(7)
    expect(progress.some((now) => now.asking)).toBe(true)
    expect(progress.at(-1)).toMatchObject({ done: 7, asking: false })
  })

  it('is a batch sent again only when the server says it never ran', async () => {
    server.runAnswers.push(() => page(502))
    const outcome = await importer(FIVE).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.log).toEqual(['status idle 0', 'run 1+5', 'end'])
    expect(server.ran).toHaveLength(5)
  })

  it.each([
    ['a page from a proxy, sent as the answer', (text: string) => page(200, text)],
    ['a proxy’s error page', (text: string) => page(504, text)],
  ])('is not a statement’s failure when it is %s', async (_what, answer) => {
    // The batch ran all the same; what came back is a proxy’s page that talks of a failure.
    server.runAnswers.push((proceed) => {
      proceed()
      return answer(
        '<html>{"type":"failed","n":2}\n504 Gateway Time-out: statement 2 failed</html>',
      )
    })
    const outcome = await importer(FIVE).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.runs).toHaveLength(1)
    expect(server.statuses).toBeGreaterThan(0)
    expect(server.ran).toHaveLength(5)
  })

  it.each([
    ['isn’t JSON', 'accepted\n'],
    ['is JSON of no kind there is', '{"type":"finished","done":5}\n'],
    [
      'is a failure with no error in it',
      '{"type":"accepted","start":1,"count":5}\n{"type":"failed","n":1,"state":"committed","done":0}\n',
    ],
    [
      'is a failure whose error has text for its number',
      '{"type":"accepted","start":1,"count":5}\n{"type":"failed","n":1,"error":{"errno":"1062","code":"23000","message":"m"},"state":"committed","done":0}\n',
    ],
    [
      'is a failure in a state there isn’t',
      '{"type":"accepted","start":1,"count":5}\n{"type":"failed","n":1,"error":{"errno":1,"code":"x","message":"m"},"state":"kept","done":0}\n',
    ],
    [
      // Five lines for five statements, as there should be: but one of them is counted twice.
      'counts a statement the batch doesn’t have next',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      'is the failure of a statement the batch doesn’t have next',
      '{"type":"accepted","start":1,"count":5}\n{"type":"failed","n":4,"error":{"errno":1,"code":"x","message":"m"},"state":"committed","done":3}\n',
    ],
    [
      'has a number that is text',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":"5","inTransaction":false}\n',
    ],
    [
      // Everything after its first line is the answer to the batch that was sent.
      'accepts another batch than the one sent',
      '{"type":"accepted","start":6,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      // What the batch would end with: but nothing said it was taken.
      'starts with no word that the batch was taken',
      '{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      'says twice that the batch was taken',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      'accepts a batch of another size than the one sent',
      '{"type":"accepted","start":1,"count":4}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      'ends past the batch',
      '{"type":"accepted","start":1,"count":5}\n{"type":"done","done":9,"inTransaction":false}\n',
    ],
    [
      'says the mode changed after another statement than the batch ended at',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"mode","after":3,"noBackslashEscapes":true,"ansiQuotes":false,"characterSet":"utf8mb4","database":"shop"}\n{"type":"done","done":1,"inTransaction":false}\n',
    ],
    [
      'ends before its last statement with no word that the mode changed',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":1,"inTransaction":false}\n',
    ],
    [
      'ends before a statement whose line came',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":1,"inTransaction":false}\n',
    ],
    [
      'ends at its last statement with a line for only some',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      'says the mode changed after a statement before the last that ran',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"mode","after":1,"noBackslashEscapes":true,"ansiQuotes":false,"characterSet":"utf8mb4","database":"shop"}\n{"type":"done","done":1,"inTransaction":false}\n',
    ],
    [
      'says the mode changed before any statement ran',
      '{"type":"accepted","start":1,"count":5}\n{"type":"mode","after":0,"noBackslashEscapes":true,"ansiQuotes":false,"characterSet":"utf8mb4","database":"shop"}\n{"type":"done","done":0,"inTransaction":false}\n',
    ],
    [
      'goes on after it said the mode changed',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"mode","after":1,"noBackslashEscapes":true,"ansiQuotes":false,"characterSet":"utf8mb4","database":"shop"}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"mode","after":2,"noBackslashEscapes":true,"ansiQuotes":false,"characterSet":"utf8mb4","database":"shop"}\n{"type":"done","done":2,"inTransaction":false}\n',
    ],
    [
      'says a statement runs long that the batch isn’t at',
      '{"type":"accepted","start":1,"count":5}\n{"type":"beat","n":3,"ms":10000}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":false}\n',
    ],
    [
      'ends in a transaction that began after it',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":5,"inTransaction":true,"since":9}\n',
    ],
    [
      'is a failure that leaves the import before a statement that ran',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":3,"error":{"errno":1,"code":"x","message":"m"},"state":"committed","done":0}\n',
    ],
    [
      'is a failure that leaves the import past the statement that failed',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"uncommitted","done":2,"since":1}\n',
    ],
    [
      'is a failure in a transaction that began after it',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"uncommitted","done":1,"since":4}\n',
    ],
    [
      'is a rollback that doesn’t say where its transaction began',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"rolled-back","done":0}\n',
    ],
    [
      'is a rollback to another place than where its transaction began',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":3,"error":{"errno":1,"code":"x","message":"m"},"state":"rolled-back","done":1,"since":1}\n',
    ],
    [
      'is a rollback of a transaction that began after the statement that failed',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"rolled-back","done":3,"since":4}\n',
    ],
    [
      'is a failure whose transaction went nobody knows how, and that waits for a choice all the same',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"unknown","done":0,"since":1}\n',
    ],
    [
      'is a failure whose transaction went nobody knows how, with no word of where that began',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"unknown","done":0,"ended":true}\n',
    ],
    [
      'is a failure whose transaction went nobody knows how, and that counts statements of it as done',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"failed","n":2,"error":{"errno":1,"code":"x","message":"m"},"state":"unknown","done":1,"since":1,"ended":true}\n',
    ],
    [
      'says the connection went, at a statement the batch hasn’t reached',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"lost","done":3}\n',
    ],
    [
      'says the connection went, in doubt of a statement the batch isn’t at',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"lost","done":1,"doubt":4}\n',
    ],
    [
      'ends before a statement that ran, every one of them having had its line',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":3,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":4,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":5,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"done","done":3,"inTransaction":false}\n',
    ],
    [
      'ends, after the mode changed, at another statement than the last that ran',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"statement","n":2,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"mode","after":2,"noBackslashEscapes":true,"ansiQuotes":false,"characterSet":"utf8mb4","database":"shop"}\n{"type":"done","done":1,"inTransaction":false}\n',
    ],
    [
      'says the mode with no word of the character set or the database',
      '{"type":"accepted","start":1,"count":5}\n{"type":"statement","n":1,"affected":0,"warnings":0,"rows":0,"ms":1}\n{"type":"mode","after":1,"noBackslashEscapes":true,"ansiQuotes":false}\n{"type":"done","done":1,"inTransaction":false}\n',
    ],
    ['ends with nothing', ''],
  ])(
    'is an answer with a line that %s: only import-status says where the import is',
    async (_what, body) => {
      server.runAnswers.push((proceed) => {
        proceed()
        return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
      })
      const outcome = await importer(FIVE).runner.start()
      expect(outcome.type).toBe('finished')
      expect(server.log).toEqual(['run 1+5', 'status idle 5', 'end'])
    },
  )

  it.each([
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the server answers 500', () => refusal(500, 'failed', 'Something broke.')],
    ['the server refuses it', () => refusal(409, 'busy', 'A batch of the import is running.')],
  ])('is asked about when %s', async (_what, answer) => {
    server.runAnswers.push(answer)
    const outcome = await importer(FIVE).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.log).toEqual(['status idle 0', 'run 1+5', 'end'])
  })

  it('counts the 2 minutes from the last answer of import-status, not from the first time it asked', async () => {
    holdClock()
    server.cutAfter = 1
    const held = server.hold(3)
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    let outcome: RunOutcome | undefined
    void runner.start().then((result) => (outcome = result))
    await settle()
    // Three minutes of answers that the batch is running, then none.
    await pass(180_000)
    expect(server.statuses).toBe(61)
    for (let i = 0; i < 100; i += 1) server.statusAnswers.push(() => page(502))
    await pass(119_999)
    expect(outcome).toBeUndefined()
    await pass(3_000)
    expect(outcome).toMatchObject({ type: 'unknown' })
    held.release()
  })

  it('is one that says nothing for 30 seconds: import-status is then asked every 3 seconds, and nothing is sent', async () => {
    holdClock()
    const held = server.hold(2)
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    const running = runner.start()
    await settle()
    await pass(29_999)
    expect(server.statuses).toBe(0)
    await pass(1)
    expect(server.statuses).toBe(1)
    await pass(2_999)
    expect(server.statuses).toBe(1)
    await pass(1)
    expect(server.statuses).toBe(2)
    await pass(3_000)
    expect(server.statuses).toBe(3)
    expect(server.runs).toHaveLength(1)
    held.release()
    await pass(3_000)
    expect((await running).type).toBe('finished')
    expect(server.runs).toHaveLength(1)
    expect(server.ran).toHaveLength(5)
  })

  it('counts the 30 seconds from each line: a statement that runs long writes one every 10', async () => {
    holdClock()
    let beat!: (line: ImportLine) => void
    server.before = (n, write) => {
      if (n === 2) beat = write
    }
    const held = server.hold(2)
    const { runner, progress } = importer(FIVE, ITS_OWN_TIMES)
    const running = runner.start()
    await settle()
    for (let ms = 10_000; ms <= 40_000; ms += 10_000) {
      await pass(10_000)
      beat({ type: 'beat', n: 2, ms })
    }
    await pass(29_999)
    expect(progress.some((now) => now.asking)).toBe(false)
    await pass(1)
    expect(progress.at(-1)).toMatchObject({ asking: true, running: { n: 2, ms: 5_000 } })
    held.release()
    await pass(3_000)
    expect((await running).type).toBe('finished')
    expect(server.runs).toHaveLength(1)
  })

  it('gives a batch’s body its 2 minutes to arrive before the 30 seconds count', async () => {
    holdClock()
    let letGo = false
    server.runAnswers.push(
      (_proceed, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            letGo = true
            reject(aborted())
          })
        }),
    )
    const running = importer(FIVE, ITS_OWN_TIMES).runner.start()
    await settle()
    await pass(149_999)
    expect(letGo).toBe(false)
    // Asked three times by then, only to keep the import in use.
    expect(server.log).toEqual(['status idle 0', 'status idle 0', 'status idle 0'])
    await pass(1)
    // That request was let go of, and the server says the batch never ran.
    expect(letGo).toBe(true)
    expect(server.log.slice(3)).toEqual(['status idle 0', 'run 1+5', 'end'])
    expect((await running).type).toBe('finished')
  })

  it('gives up when import-status hasn’t answered for 2 minutes, and says so', async () => {
    holdClock()
    server.cutAfter = 2
    for (let i = 0; i < 100; i += 1) {
      server.statusAnswers.push(() => (i % 2 ? page(502) : Promise.reject(new TypeError('Failed'))))
    }
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    const running = runner.start()
    await settle()
    await pass(119_999)
    let outcome: RunOutcome | undefined
    void running.then((result) => (outcome = result))
    await settle()
    expect(outcome).toBeUndefined()
    await pass(3_000)
    expect(outcome).toEqual({
      type: 'unknown',
      message:
        'The server hasn’t said where the import is for 2 minutes. It may still be running: ask again, or stop it.',
      leftOut: 0,
    })
    // One every 3 seconds, and none after it gave up.
    expect(server.statuses).toBe(41)
    await pass(60_000)
    expect(server.statuses).toBe(41)
    expect(server.runs).toHaveLength(1)

    // Asked again, it goes on from where the server is.
    server.statusAnswers.length = 0
    const again = runner.retry()
    await settle()
    expect((await again).type).toBe('finished')
    expect(server.runs).toHaveLength(1)
  })

  it('doesn’t wait on an import-status that never answers: 30 seconds, and it is asked again', async () => {
    holdClock()
    server.cutAfter = 2
    server.statusAnswers.push(() => new Promise(() => {}))
    const running = importer(FIVE, ITS_OWN_TIMES).runner.start()
    await settle()
    expect(server.statuses).toBe(1)
    await pass(30_000)
    await pass(3_000)
    expect(server.statuses).toBe(2)
    expect((await running).type).toBe('finished')
  })

  it('stops asking at once when import-status refuses, with what the server said', async () => {
    server.cutAfter = 2
    server.statusAnswers.push(() => refusal(404, 'not-found', 'No such import on this server.'))
    const outcome = await importer(FIVE).runner.start()
    expect(outcome).toEqual({
      type: 'unknown',
      message: 'No such import on this server.',
      leftOut: 0,
    })
    expect(server.statuses).toBe(1)
  })

  it.each([408, 429])(
    'goes on asking when a proxy answers %i in import-status’s place: that is not the server’s no',
    async (status) => {
      server.cutAfter = 2
      server.statusAnswers.push(() => page(status))
      const outcome = await importer(FIVE).runner.start()
      expect(outcome.type).toBe('finished')
      expect(server.statuses).toBe(2)
      expect(server.runs).toHaveLength(1)
    },
  )

  it.each([
    ['of a state there isn’t', { state: 'done', done: 5, inTransaction: false, ...SAID }],
    ['with no word of how strings are read', { state: 'idle', done: 5, inTransaction: false }],
    [
      'with no word of its character set or its database',
      { state: 'idle', done: 5, inTransaction: false, ...PLAIN },
    ],
    [
      'with a database that is no name',
      { state: 'idle', done: 5, inTransaction: false, ...SAID, database: 7 },
    ],
    [
      'with a position that is no number',
      { state: 'idle', done: '5', inTransaction: false, ...SAID },
    ],
    ['that failed with no failure', { state: 'failed', done: 1, inTransaction: false, ...SAID }],
    [
      // Nothing is known of what such a failure kept: the server ends the import on it.
      'that waits for a choice on a failure whose transaction went nobody knows how',
      {
        state: 'failed',
        done: 0,
        inTransaction: false,
        ...SAID,
        failure: { n: 2, error: { errno: 1, code: 'x', message: 'm' }, state: 'unknown' },
        since: 1,
      },
    ],
  ])('takes an import-status %s as no answer', async (_what, status) => {
    server.cutAfter = 2
    server.statusAnswers.push(() => json(status))
    const outcome = await importer(FIVE).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.statuses).toBe(2)
    expect(server.runs).toHaveLength(1)
  })

  it('stops after three batches from the same statement that the server didn’t take, with its last word', async () => {
    for (let i = 0; i < 5; i += 1) {
      server.runAnswers.push(() =>
        refusal(413, 'too-large', 'A batch of statements is 4 MB at most.'),
      )
    }
    const { runner } = importer(FIVE)
    const outcome = await runner.start()
    expect(outcome).toEqual({
      type: 'unknown',
      message:
        'The server didn’t take the statements from 1 on, in 3 tries. The last time: A batch of statements is 4 MB at most.',
      leftOut: 0,
    })
    expect(server.runAnswers).toHaveLength(2)
    expect(server.statuses).toBe(3)

    // Asked again, it has three more tries.
    server.runAnswers.length = 1
    expect((await runner.retry()).type).toBe('finished')
    expect(server.ran).toHaveLength(5)
  })

  describe('because a proxy in front of the server calls the batch too large', () => {
    /** 100 statements of 100 bytes: 104 each in a batch. */
    const HUNDRED = Array.from({ length: 100 }, (_, i) => `SELECT ${String(i).padStart(93, '0')}`)

    it('is asked about, and the batches are half as large from then on, until they pass: more than three times if it takes that', async () => {
      server.limits = { ...LIMITS, batchBytes: 4_000 }
      server.proxyBytes = 200
      const outcome = await importer(`${HUNDRED.join(';\n')};\n`).runner.start()
      expect(outcome.type).toBe('finished')
      // 38 statements, then at most half the bytes each time: 19, 9, 4, 2, and the 1 that passes.
      expect(server.turnedAway).toEqual([3_952, 1_976, 936, 416, 208])
      expect(server.log.slice(0, 8)).toEqual([
        'status idle 0',
        'status idle 0',
        'status idle 0',
        'status idle 0',
        'status idle 0',
        'run 1+1',
        'run 2+1',
        'run 3+1',
      ])
      // Nothing ran twice, nothing was left out, and no batch after it is larger again.
      expect(server.ran).toEqual(HUNDRED)
      expect(counts()).toEqual(Array.from({ length: 100 }, () => 1))
      expect(server.statuses).toBe(5)
    })

    it('goes on with batches of more than one statement when half is small enough', async () => {
      server.limits = { ...LIMITS, batchBytes: 4_000 }
      server.proxyBytes = 2_000
      const outcome = await importer(`${HUNDRED.join(';\n')};\n`).runner.start()
      expect(outcome.type).toBe('finished')
      expect(server.turnedAway).toEqual([3_952])
      expect(counts()).toEqual([19, 19, 19, 19, 19, 5])
      expect(server.ran).toEqual(HUNDRED)
    })

    it('stops at a statement the proxy won’t take alone, sent once, and says what has to change', async () => {
      server.proxyBytes = 1_000
      const long = `SELECT '${'x'.repeat(1_500)}'`
      const { runner } = importer(`SELECT 1;\n${long};\nSELECT 3;\n`)
      expect(await runner.start()).toEqual({
        type: 'unknown',
        message:
          'A proxy in front of the server answered 413 to statement 2: with its length it is 1,513 bytes, and the proxy takes no request that large. It has to take 4,194,304 bytes for an import; nginx takes 1,048,576 unless its client_max_body_size says more.',
        leftOut: 0,
      })
      // All three first, 1,537 bytes; then the first alone, which passes; then the long one.
      expect(server.turnedAway).toEqual([1_537, 1_513])
      expect(server.ran).toEqual(['SELECT 1'])
      // Asked again, it is sent once more, and no more than that.
      expect((await runner.retry()).type).toBe('unknown')
      expect(server.turnedAway).toEqual([1_537, 1_513, 1_513])
      server.proxyBytes = undefined
      expect((await runner.retry()).type).toBe('finished')
      expect(server.ran).toEqual(['SELECT 1', long, 'SELECT 3'])
    })

    it('keeps its size when it is the API that says 413: that is not a proxy’s limit', async () => {
      server.runAnswers.push(() => refusal(413, 'too-large', 'A batch is 4 MB at most.'))
      const outcome = await importer(`${HUNDRED.join(';\n')};\n`).runner.start()
      expect(outcome.type).toBe('finished')
      expect(counts()).toEqual([100])
    })
  })

  it('keeps the import in use while a batch runs long: import-status every 45 seconds', async () => {
    holdClock()
    let beat!: (line: ImportLine) => void
    server.before = (n, write) => {
      if (n === 2) beat = write
    }
    const held = server.hold(2)
    const running = importer(FIVE, ITS_OWN_TIMES).runner.start()
    await settle()
    for (let ms = 5_000; ms <= 180_000; ms += 5_000) {
      await pass(5_000)
      beat({ type: 'beat', n: 2, ms })
      expect(server.statuses).toBe(Math.floor(ms / 45_000))
    }
    held.release()
    await settle()
    expect((await running).type).toBe('finished')
    // And not once the batch is over.
    const asked = server.statuses
    await pass(300_000)
    expect(server.statuses).toBe(asked)
    expect(server.runs).toHaveLength(1)
  })

  it('keeps in touch three times within the server’s idle limit, when a host set that short', async () => {
    expect(importer(FIVE, ITS_OWN_TIMES).runner.touchMs).toBe(45_000)
    server.limits = { ...LIMITS, idleMs: 30_000 }
    holdClock()
    const held = server.hold(2)
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    expect(runner.touchMs).toBe(10_000)
    const running = runner.start()
    await settle()
    await pass(29_000)
    expect(server.statuses).toBe(2)
    held.release()
    await settle()
    expect((await running).type).toBe('finished')
    // No limit to go by is the server's own five minutes.
    server.limits = { ...LIMITS, idleMs: Number.NaN }
    expect(importer(FIVE, ITS_OWN_TIMES).runner.touchMs).toBe(45_000)
  })

  it('asks import-status when told to keep an import in use that waits for a choice, and goes on as if it hadn’t', async () => {
    server.failing.set(2, ['error'])
    const { runner } = importer(FIVE)
    expect(failed(await runner.start()).n).toBe(2)
    expect(server.statuses).toBe(0)
    await expect(runner.touch()).resolves.toBeNull()
    await expect(runner.touch()).resolves.toBeNull()
    expect(server.statuses).toBe(2)
    // No answer, or a page from a proxy, is not the import's failure: the next asking is as good.
    server.statusAnswers.push(() => page(502))
    await expect(runner.touch()).resolves.toBeNull()
    expect(server.statuses).toBe(3)
    // Before anything more is sent, the server is asked once how its session reads the file now.
    expect((await runner.skip()).type).toBe('finished')
    expect(server.statuses).toBe(4)
    expect(server.ran).toEqual(['SELECT 1', 'SELECT 3', 'SELECT 4', 'SELECT 5'])
    // Over, there is nothing to keep.
    await runner.touch()
    expect(server.statuses).toBe(4)
  })

  it('leaves the choice when import-status says the import is over: another window ended it', async () => {
    server.failing.set(2, ['error'])
    const { runner } = importer(FIVE)
    expect(failed(await runner.start()).n).toBe(2)
    // Any window of the viewer's can end it.
    await server.fetch('/api/import-end', { method: 'POST', body: '{}' })
    expect(await runner.touch()).toEqual({
      type: 'closed',
      state: 'ended',
      done: 1,
      rolledBack: false,
      leftOut: 0,
    })
    expect(() => runner.retry()).toThrow('The import is over.')
    expect(() => runner.skip()).toThrow('The import is over.')
    // Over, there is nothing to keep, and a stop is answered with how it ended.
    await expect(runner.touch()).resolves.toBeNull()
    expect(await runner.stop()).toMatchObject({ type: 'closed', state: 'ended' })
    expect(server.ends).toBe(1)
  })

  it('leaves the choice when import-status says the connection went', async () => {
    server.failing.set(2, ['error'])
    const { runner } = importer(FIVE)
    await runner.start()
    server.state = 'lost'
    expect(await runner.touch()).toMatchObject({ type: 'closed', state: 'lost', done: 1 })
  })

  it('leaves what a choice made meanwhile hears: an import-status asked before it is not its to say', async () => {
    server.failing.set(2, ['error'])
    const { runner } = importer(FIVE)
    await runner.start()
    let answer!: (response: Response) => void
    server.statusAnswers.push(() => new Promise<Response>((resolve) => (answer = resolve)))
    const touching = runner.touch()
    await until(() => answer !== undefined)
    const going = runner.skip()
    answer(json({ state: 'ended', done: 1, inTransaction: false, ...SAID, rolledBack: false }))
    await expect(touching).resolves.toBeNull()
    expect((await going).type).toBe('finished')
  })

  it('asks nothing to keep an import the server said is over: its connection went', async () => {
    server.failing.set(2, ['lost'])
    const { runner } = importer(FIVE)
    expect((await runner.start()).type).toBe('closed')
    await runner.touch()
    expect(server.statuses).toBe(0)
    expect(server.ends).toBe(0)
  })

  it('asks nothing to keep an import that was asked to end: the server is to close it when nobody asks', async () => {
    server.failing.set(2, ['error'])
    const { runner } = importer(FIVE)
    await runner.start()
    server.endAnswers.push(() => refusal(403, 'forbidden', 'Signed out.'))
    expect(await runner.stop()).toMatchObject({ type: 'unknown', ending: 'stopped' })
    const asked = server.statuses
    await runner.touch()
    expect(server.statuses).toBe(asked)
  })

  it('waits for an answer to end before the next batch: until then the server may count it as running', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.lingers = true
    const outcome = await importer(FIVE).runner.start()
    expect(outcome.type).toBe('finished')
    expect(server.log).toEqual(['run 1+2', 'run 3+2', 'run 5+1', 'end'])
  })
})

describe('a statement that fails', () => {
  const TRANSACTION = [
    'CREATE TABLE t (id int)',
    'BEGIN',
    'INSERT INTO t VALUES (3)',
    'INSERT INTO t VALUES (4)',
    'INSERT INTO t VALUES (5)',
    'COMMIT',
    'SELECT 7',
  ]
  const sql = `${TRANSACTION.join(';\n')};\n`

  it('is given to whoever runs the import: which, where in the file, the server’s error, and how long the choice has', async () => {
    server.failing.set(4, ['error'])
    const { runner, progress } = importer(sql)
    expect(await runner.start()).toEqual({
      type: 'failed',
      failure: {
        n: 4,
        line: 4,
        head: 'INSERT INTO t VALUES (4)',
        error: { errno: 1062, code: '23000', message: "Duplicate entry '4' for key 'PRIMARY'" },
        state: 'uncommitted',
        done: 3,
        since: 2,
        pauseMs: 120_000,
        canGoOn: true,
      },
      leftOut: 0,
    })
    expect(progress.at(-1)).toMatchObject({ done: 3, affected: 1, running: null })
    expect(server.ends).toBe(0)
  })

  it('shows nothing of the file or the server’s message that could hide or turn its text', async () => {
    server.failing.set(1, ['error'])
    server.runAnswers.push(async (proceed) => {
      const text = await proceed().text()
      return new Response(text.replace('Duplicate entry', 'Near \\u202e\\u0000'), {
        headers: { 'content-type': 'application/x-ndjson' },
      })
    })
    const failure = failed(await importer(`SELECT '\u202e${'x'.repeat(300)}';`).runner.start())
    expect(failure.head).toBe(`SELECT '\ufffd${'x'.repeat(247)}…`)
    expect(failure.error.message).toBe("Near \ufffd\ufffd '1' for key 'PRIMARY'")
  })

  it('is sent again alone of what was sent before it, when what ran before is still there', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    expect(failed(await runner.start()).state).toBe('uncommitted')
    expect((await runner.retry()).type).toBe('finished')
    expect(server.runs.map(({ start, count }) => [start, count])).toEqual([
      [1, 7],
      [4, 4],
    ])
    expect(server.runs[1]!.texts[0]).toBe('INSERT INTO t VALUES (4)')
    expect(server.ran).toEqual(TRANSACTION)
    // The position came from the line that said it failed. Asked once: the refused statement
    // may have changed how the session reads the file, which no line says.
    expect(server.statuses).toBe(1)
  })

  it('is sent again when it was read with the batch before and waited for its own', async () => {
    // The INSERT doesn’t fit after the SELECT: it is read, and kept for the next batch.
    server.limits = { ...LIMITS, batchBytes: 20 }
    server.failing.set(2, ['error'])
    const { runner } = importer(pieces('SELECT 1;\nINSERT INTO t VALUES (2);\nSELECT 3;\n', 4))
    expect(failed(await runner.start())).toMatchObject({ n: 2, line: 2, done: 1, canGoOn: true })
    expect((await runner.retry()).type).toBe('finished')
    expect(server.ran).toEqual(['SELECT 1', 'INSERT INTO t VALUES (2)', 'SELECT 3'])
    expect(starts()).toEqual([1, 2, 2, 3])
  })

  it('is sent again from where it is when what ran before was committed', async () => {
    server.failing.set(7, ['error', 'error'])
    const { runner } = importer(sql)
    expect(failed(await runner.start())).toMatchObject({ n: 7, state: 'committed', done: 6 })
    expect(failed(await runner.retry())).toMatchObject({ n: 7, state: 'committed', done: 6 })
    expect((await runner.retry()).type).toBe('finished')
    expect(starts()).toEqual([1, 7, 7])
    expect(server.ran).toEqual(TRANSACTION)
  })

  it('has its whole transaction sent again when the server rolled that back: from the statement that opened it', async () => {
    server.failing.set(5, ['deadlock'])
    const { runner, progress } = importer(sql)
    const failure = failed(await runner.start())
    expect(failure).toMatchObject({ n: 5, state: 'rolled-back', done: 1, since: 2, canGoOn: true })
    // The rows of the two that ran are undone, and counted no more.
    expect(progress.at(-1)).toMatchObject({ done: 1, affected: 0 })
    expect((await runner.retry()).type).toBe('finished')
    expect(server.runs.map(({ start, count }) => [start, count])).toEqual([
      [1, 7],
      [2, 6],
    ])
    expect(server.runs[1]!.texts).toEqual(TRANSACTION.slice(1))
    expect(server.ran).toEqual([...TRANSACTION.slice(0, 4), ...TRANSACTION.slice(1)])
    expect(progress.at(-1)).toMatchObject({ done: 7, affected: 3 })
  })

  it('has a transaction that began batches ago sent again: its text is kept from where the server said it opened', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.failing.set(5, ['deadlock'])
    const { runner, progress } = importer(sql)
    expect(failed(await runner.start())).toMatchObject({ n: 5, done: 1, since: 2, canGoOn: true })
    expect(progress.at(-1)).toMatchObject({ done: 1, affected: 0, bytes: 23 })
    expect((await runner.retry()).type).toBe('finished')
    expect(starts()).toEqual([1, 3, 5, 2, 4, 6])
    expect(server.ran).toEqual([...TRANSACTION.slice(0, 4), ...TRANSACTION.slice(1)])
    expect(progress.at(-1)).toMatchObject({ done: 7, affected: 3 })
  })

  it('has its transaction sent again each time the server rolls it back, for as long as its text is held', async () => {
    server.failing.set(5, ['deadlock', 'deadlock'])
    // The file comes as one piece, longer than what is kept: none of it can be let go of.
    expect(sql.length).toBeGreaterThan(100)
    const { runner, progress } = importer(sql, { keepChars: 100 })
    expect(failed(await runner.start())).toMatchObject({ n: 5, done: 1, since: 2, canGoOn: true })
    expect(failed(await runner.retry())).toMatchObject({
      n: 5,
      state: 'rolled-back',
      done: 1,
      since: 2,
      canGoOn: true,
    })
    expect(progress.at(-1)).toMatchObject({ done: 1, bytes: 23, affected: 0 })
    expect((await runner.retry()).type).toBe('finished')
    expect(starts()).toEqual([1, 2, 2])
    expect(server.ran).toEqual([
      ...TRANSACTION.slice(0, 4),
      ...TRANSACTION.slice(1, 4),
      ...TRANSACTION.slice(1),
    ])
    expect(progress.at(-1)).toMatchObject({ done: 7, affected: 3 })
  })

  it('can’t have its transaction sent again when more of the file came since than is kept, and says so', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.failing.set(5, ['deadlock'])
    const { runner } = importer(pieces(sql, 10), { keepChars: 60 })
    const failure = failed(await runner.start())
    expect(failure).toMatchObject({ n: 5, state: 'rolled-back', done: 1, since: 2, canGoOn: false })
    expect(failure.whyNot).toBe(
      'The server rolled the file’s transaction back from statement 2. To run it again the file’s text from there on is needed, and no more than its last 60 characters are kept. The import can only be stopped here.',
    )
    expect(() => runner.retry()).toThrow('can’t go on')
    expect(() => runner.skip()).toThrow('can’t go on')
    expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 1 } })
    expect(starts()).toEqual([1, 3, 5])
  })

  it('counts as the server does when its transaction can’t be sent again: what was rolled back is counted no more', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.failing.set(5, ['deadlock'])
    const { runner, progress } = importer(pieces(sql, 10), { keepChars: 60 })
    expect(failed(await runner.start())).toMatchObject({ done: 1, since: 2, canGoOn: false })
    expect(progress).toContainEqual(expect.objectContaining({ done: 4, affected: 2, bytes: 76 }))
    // The CREATE alone still counts: the two rows of 3 and 4 are undone with their transaction.
    expect(progress.at(-1)).toEqual({
      done: 1,
      bytes: 23,
      affected: 0,
      warnings: 0,
      running: null,
      asking: false,
      leftOut: 0,
    })
    await runner.touch()
    expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 1 } })
    expect(progress.at(-1)).toMatchObject({ done: 1, bytes: 23, affected: 0 })
  })

  it('counts as the server does when import-status gives a rollback that can’t be sent again', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.failing.set(5, ['deadlock'])
    server.runAnswers.push(
      (proceed) => proceed(),
      (proceed) => proceed(),
      (proceed) => {
        proceed()
        return page(502)
      },
    )
    const { runner, progress } = importer(pieces(sql, 10), { keepChars: 60 })
    expect(failed(await runner.start())).toMatchObject({ n: 5, done: 1, since: 2, canGoOn: false })
    expect(progress.at(-1)).toMatchObject({ done: 1, bytes: 23, affected: 0, asking: false })
  })

  it('takes nothing off the count twice when the server gives the same place a second time', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.cutAfter = 6
    // A place the text is no longer held from: nothing can be sent from there.
    const back = () => json({ state: 'idle', done: 2, inTransaction: false, ...SAID })
    server.statusAnswers.push(back, back)
    const inserts = Array.from({ length: 6 }, (_, i) => `INSERT INTO t VALUES (${i + 1});\n`)
    const { runner, progress } = importer(inserts.join(''))
    expect((await runner.start()).type).toBe('unknown')
    // The two rows of the batch whose lines were read are counted no more.
    expect(progress.at(-1)).toMatchObject({ done: 2, affected: 4 })
    expect((await runner.retry()).type).toBe('unknown')
    expect(progress.at(-1)).toMatchObject({ done: 2, affected: 4 })
    await runner.stop()
  })

  it('keeps 33,554,432 characters for that unless told otherwise: 32 times 1,048,576', () => {
    expect(KEPT_CHARS).toBe(33_554_432)
  })

  it('is left out with skip=n when what ran before it stays: the batch starts at it and holds what follows', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    await runner.start()
    expect((await runner.skip()).type).toBe('finished')
    expect(server.runs[1]).toMatchObject({ start: 4, count: 3, skip: 4 })
    expect(server.runs[1]!.url).toBe(
      '/api/import-run?connection=main&import=imp-1&start=4&count=3&nbe=0&aq=0&skip=4',
    )
    expect(server.runs[1]!.texts).toEqual(TRANSACTION.slice(4))
    expect(server.ran).toEqual([...TRANSACTION.slice(0, 3), ...TRANSACTION.slice(4)])
  })

  it('is left out of its transaction sent again, when the server rolled that back', async () => {
    server.failing.set(5, ['deadlock'])
    const { runner } = importer(sql)
    await runner.start()
    expect((await runner.skip()).type).toBe('finished')
    expect(server.runs[1]).toMatchObject({ start: 2, count: 5, skip: 5 })
    expect(server.runs[1]!.texts).toEqual([...TRANSACTION.slice(1, 4), ...TRANSACTION.slice(5)])
    expect(server.ran).toEqual([
      ...TRANSACTION.slice(0, 4),
      ...TRANSACTION.slice(1, 4),
      ...TRANSACTION.slice(5),
    ])
  })

  it('is left out by the batch that reaches it, when the transaction sent again takes more than one', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.failing.set(5, ['deadlock'])
    const { runner } = importer(sql)
    await runner.start()
    expect((await runner.skip()).type).toBe('finished')
    expect(server.runs.slice(3).map(({ start, count, skip }) => ({ start, count, skip }))).toEqual([
      { start: 2, count: 2, skip: undefined },
      { start: 4, count: 2, skip: 5 },
      { start: 7, count: 1, skip: undefined },
    ])
    expect(server.runs[4]!.texts).toEqual(['INSERT INTO t VALUES (4)', 'COMMIT'])
  })

  it('is left out with a batch of no statements and no body when it is the file’s last', async () => {
    server.failing.set(7, ['error'])
    const { runner, progress } = importer(sql)
    await runner.start()
    expect(await runner.skip()).toMatchObject({ type: 'finished', ended: { done: 7 } })
    expect(server.runs[1]).toMatchObject({ start: 7, count: 0, skip: 7, bytes: null })
    expect(server.runs[1]!.init.headers).toEqual({ 'x-db-admin': '1' })
    expect(server.ran).toEqual(TRANSACTION.slice(0, 6))
    expect(progress.at(-1)).toMatchObject({ done: 7 })
  })

  it('is left out once: after it, each of two that failed goes with a batch of its own', async () => {
    server.failing.set(3, ['error'])
    server.failing.set(4, ['error', 'deadlock'])
    const { runner } = importer(sql)
    expect(failed(await runner.start()).n).toBe(3)
    expect(failed(await runner.skip()).n).toBe(4)
    // The second failure of 4 rolls the transaction back to 2: 3 is sent again, and fails no more.
    expect(failed(await runner.retry())).toMatchObject({ n: 4, state: 'rolled-back', done: 1 })
    expect((await runner.skip()).type).toBe('finished')
    expect(server.runs.at(-1)).toMatchObject({ start: 2, skip: 4 })
    expect(server.runs.at(-1)!.texts).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES (3)',
      'INSERT INTO t VALUES (5)',
      'COMMIT',
      'SELECT 7',
    ])
  })

  it('is left out by a batch of its own when another is left out just before it: one a batch', async () => {
    server.failing.set(5, ['deadlock'])
    const { runner } = importer(sql)
    expect(failed(await runner.start()).n).toBe(5)
    // Sent again without 5, the transaction now fails at 3.
    server.failing.set(3, ['error'])
    expect(failed(await runner.skip())).toMatchObject({ n: 3, state: 'uncommitted', done: 2 })
    expect((await runner.skip()).type).toBe('finished')
    expect(server.runs.slice(2).map(({ start, count, skip }) => ({ start, count, skip }))).toEqual([
      { start: 3, count: 1, skip: 3 },
      { start: 5, count: 2, skip: 5 },
    ])
    // 3 failed in the batch that left 5 out; 4 went alone, then what follows 5.
    expect(server.runs.slice(2).map((run) => run.texts)).toEqual([
      ['INSERT INTO t VALUES (4)'],
      ['COMMIT', 'SELECT 7'],
    ])
  })

  it('is sent again under how the server reads strings now, when it changed that before it failed', async () => {
    server.failing.set(1, ['error'])
    server.before = (n) => {
      // The routine set the mode, then failed.
      if (n === 1 && server.runs.length === 1) server.bits.noBackslashEscapes = true
    }
    const sql = "CALL breaks();\nSELECT 'a\\'; SELECT 2; -- '\n"
    const { runner } = importer(sql)
    expect(failed(await runner.start())).toMatchObject({ n: 1, state: 'committed' })
    // Asked before anything more is sent, the server says the session reads the file another
    // way now: the try waits for the rest to be checked again under that.
    const paused = await runner.retry()
    expect(paused).toMatchObject({
      type: 'reread',
      reread: { from: 1, session: SAID_NO_ESCAPES, pauseMs: 90_000 },
    })
    expect((await runner.goOn(await restOf(sql, paused))).type).toBe('finished')
    expect(server.log).toEqual(['run 1+2', 'status failed 0', 'status failed 0', 'run 1+3', 'end'])
    expect(server.ran).toEqual(['CALL breaks()', "SELECT 'a\\'", 'SELECT 2'])
  })

  it.each([
    ['the network failed', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a proxy answered for the server', () => page(502)],
  ])(
    'is given again, with the time the server says is left, when a try after it got no answer: %s',
    async (_what, answer) => {
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      // The try may have run and failed again: that is not for the runner to try once more.
      server.runAnswers.push(answer)
      expect(failed(await runner.retry())).toMatchObject({
        n: 4,
        done: 3,
        pauseMs: 90_000,
        line: 4,
      })
      expect(starts()).toEqual([1])
      expect((await runner.retry()).type).toBe('finished')
      expect(server.ran).toEqual(TRANSACTION)
    },
  )

  it.each([408, 429])(
    'is given again, and not sent once more, when a proxy answered %i to a try after it: the batch may have run',
    async (status) => {
      server.failing.set(4, ['error', 'error'])
      const { runner } = importer(sql)
      await runner.start()
      // The batch reached the server and failed at 4 again; the proxy answered in its place.
      server.runAnswers.push((proceed) => {
        proceed()
        return page(status)
      })
      expect(failed(await runner.retry())).toMatchObject({ n: 4, done: 3, pauseMs: 90_000 })
      expect(starts()).toEqual([1, 4])
      expect(server.ran).toEqual(TRANSACTION.slice(0, 3))
    },
  )

  it('is sent once more, in a smaller batch, when a proxy called the try after it too large: that one passed nothing on', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    await runner.start()
    // The four statements from 4 on are 78 bytes with their lengths.
    server.proxyBytes = 60
    expect((await runner.retry()).type).toBe('finished')
    expect(server.turnedAway).toEqual([78])
    expect(server.log.slice(1)).toEqual([
      'status failed 3',
      'status failed 3',
      'run 4+1',
      'run 5+2',
      'run 7+1',
      'end',
    ])
    expect(server.ran).toEqual(TRANSACTION)
  })

  it.each([
    ['the network failed', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a proxy answered for the server', () => page(502)],
  ])(
    'is run when it is sent again after a try to leave it out got no answer: %s',
    async (_what, answer) => {
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      server.runAnswers.push(answer)
      // The server never had the batch that left it out, and waits on the same failure.
      expect(failed(await runner.skip())).toMatchObject({ n: 4, done: 3, canGoOn: true })
      // The choice made now is the one that counts: nothing is left out.
      expect((await runner.retry()).type).toBe('finished')
      expect(server.runs.at(-1)!.url).toBe(
        '/api/import-run?connection=main&import=imp-1&start=4&count=4&nbe=0&aq=0',
      )
      expect(server.ran).toEqual(TRANSACTION)
    },
  )

  it('is run when it is sent again after the server didn’t take the batch that left it out, in three tries', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    await runner.start()
    for (let i = 0; i < 3; i += 1) {
      server.runAnswers.push(() => refusal(409, 'busy', 'A batch of the import is running.'))
    }
    expect((await runner.skip()).type).toBe('unknown')
    // Asked where the import is, the server gives the failure again, for a choice of its own.
    expect(failed(await runner.retry())).toMatchObject({ n: 4, done: 3, canGoOn: true })
    expect((await runner.retry()).type).toBe('finished')
    expect(server.runs.at(-1)!.url).toBe(
      '/api/import-run?connection=main&import=imp-1&start=4&count=4&nbe=0&aq=0',
    )
    expect(server.ran).toEqual(TRANSACTION)
  })

  it('is left out when that is chosen after a try to run it again got no answer, and once when it is chosen twice', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    await runner.start()
    server.runAnswers.push(() => page(502))
    expect(failed(await runner.retry()).n).toBe(4)
    server.runAnswers.push(() => page(502))
    expect(failed(await runner.skip()).n).toBe(4)
    expect((await runner.skip()).type).toBe('finished')
    expect(server.runs.at(-1)).toMatchObject({ start: 4, count: 3, skip: 4 })
    expect(server.ran).toEqual([...TRANSACTION.slice(0, 3), ...TRANSACTION.slice(4)])
  })

  it('sends nothing when the import is stopped after a try to leave it out got no answer', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    await runner.start()
    server.runAnswers.push(() => page(502))
    expect(failed(await runner.skip()).n).toBe(4)
    expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 3 } })
    expect(starts()).toEqual([1])
  })

  it('stays left out further on when another statement of its transaction, sent again, fails and is tried again', async () => {
    server.failing.set(5, ['deadlock'])
    const { runner } = importer(sql)
    expect(failed(await runner.start())).toMatchObject({ n: 5, state: 'rolled-back', done: 1 })
    // Sent again without 5, the transaction now fails at 3, before the batch reaches 5.
    server.failing.set(3, ['error'])
    expect(failed(await runner.skip())).toMatchObject({ n: 3, state: 'uncommitted', done: 2 })
    expect((await runner.retry()).type).toBe('finished')
    // Trying 3 again takes back nothing that was chosen for 5.
    expect(server.runs.at(-1)).toMatchObject({ start: 3, count: 4, skip: 5 })
    expect(server.ran).toEqual([
      ...TRANSACTION.slice(0, 4),
      'BEGIN',
      ...TRANSACTION.slice(2, 4),
      ...TRANSACTION.slice(5),
    ])
  })

  it.each([
    ['read', false],
    ['lost, and import-status says it', true],
  ])(
    'is sent again with its transaction when the server rolled that back after leaving it out, and remembers it no more: the failure %s',
    async (_what, lost) => {
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      expect(failed(await runner.start())).toMatchObject({ n: 4, state: 'uncommitted', done: 3 })
      // The batch that leaves 4 out fails at 5, and the transaction they are in is undone.
      server.failing.set(5, ['deadlock'])
      if (lost) {
        server.runAnswers.push((proceed) => {
          proceed()
          return page(502)
        })
      }
      expect(failed(await runner.skip())).toMatchObject({ n: 5, state: 'rolled-back', done: 1 })
      // A batch that named 4 to leave out would be refused now: the server didn’t refuse it since.
      expect((await runner.retry()).type).toBe('finished')
      expect(server.runs.map(({ start, count, skip }) => ({ start, count, skip }))).toEqual([
        { start: 1, count: 7, skip: undefined },
        { start: 4, count: 3, skip: 4 },
        { start: 2, count: 6, skip: undefined },
      ])
      // Asked before the skip went on; then for the answer that was lost, which said the
      // session's reading too, or else before the try went on.
      expect(server.statuses).toBe(2)
    },
  )

  it.each([Number.NaN, '90000', -5, 0, undefined])(
    'has the 2 minutes a choice has when the server gives %s for that, which is no time',
    async (none) => {
      server.limits = { ...LIMITS, pauseMs: none as number }
      server.failing.set(1, ['error'])
      expect(failed(await importer('SELECT 1;').runner.start()).pauseMs).toBe(120_000)
    },
  )

  it('has those 2 minutes too when import-status gives it again with no time left to say', async () => {
    server.limits = { ...LIMITS, pauseMs: Number.NaN }
    server.failing.set(1, ['error'])
    const { runner } = importer('SELECT 1;')
    await runner.start()
    server.runAnswers.push(() => page(502))
    // The first is asked before the try is sent, the second after its answer was lost.
    server.statusAnswers.push(
      (proceed) => proceed(),
      async (proceed) => {
        const status = (await proceed().json()) as ImportStatus
        delete status.pauseLeftMs
        return json(status)
      },
    )
    expect(failed(await runner.retry()).pauseMs).toBe(120_000)
  })

  it('has the time the server gives for the choice, when that is one', async () => {
    server.limits = { ...LIMITS, pauseMs: 45_000 }
    server.failing.set(1, ['error'])
    expect(failed(await importer('SELECT 1;').runner.start()).pauseMs).toBe(45_000)
  })

  it('ends the import when the server says it ended on it', async () => {
    server.failing.set(5, ['deadlock-ended'])
    const { runner } = importer(sql)
    expect(await runner.start()).toEqual({
      type: 'closed',
      state: 'ended',
      done: 1,
      since: 2,
      failure: {
        n: 5,
        line: 5,
        head: 'INSERT INTO t VALUES (5)',
        error: { errno: 1213, code: '40001', message: 'Deadlock found when trying to get lock' },
        state: 'rolled-back',
      },
      leftOut: 0,
    })
    expect(() => runner.retry()).toThrow('is over')
    // Nothing is left to end.
    await runner.stop()
    expect(server.ends).toBe(0)
  })

  describe.each([
    ['in the batch its transaction began in', 1_000],
    ['batches after its transaction began', 2],
  ])('when its transaction went and nobody knows how, %s', (_when, batchStatements) => {
    const closed = {
      type: 'closed',
      state: 'ended',
      done: 1,
      since: 2,
      failure: {
        n: 5,
        line: 5,
        head: 'INSERT INTO t VALUES (5)',
        error: { errno: 1213, code: '40001', message: 'Deadlock found when trying to get lock' },
        state: 'unknown',
      },
      leftOut: 0,
    }
    /** The CREATE alone: whether 2 to 4 were kept is not known, and they aren’t counted. */
    const counted = {
      done: 1,
      bytes: 23,
      affected: 0,
      warnings: 0,
      running: null,
      asking: false,
      leftOut: 0,
    }

    beforeEach(() => {
      server.limits = { ...LIMITS, batchStatements }
      server.failing.set(5, ['unknown'])
    })

    it('ends the import, with no choice to make, and counts as the server does', async () => {
      const { runner, progress } = importer(sql)
      expect(await runner.start()).toEqual(closed)
      expect(progress).toContainEqual(expect.objectContaining({ done: 4, affected: 2 }))
      expect(progress.at(-1)).toEqual(counted)
      expect(() => runner.retry()).toThrow('is over')
      expect(() => runner.skip()).toThrow('is over')
      await runner.stop()
      expect(server.ends).toBe(0)
      expect(server.statuses).toBe(0)
      expect(server.ran).toEqual(TRANSACTION.slice(0, 4))
    })

    it('ends the import the same when only import-status says so', async () => {
      const through = (proceed: () => Response) => proceed()
      server.runAnswers.push(
        ...Array.from({ length: batchStatements === 2 ? 2 : 0 }, () => through),
      )
      server.runAnswers.push((proceed) => {
        proceed()
        return page(502)
      })
      const { runner, progress } = importer(sql)
      expect(await runner.start()).toEqual(closed)
      expect(server.statuses).toBeGreaterThan(0)
      expect(progress.at(-1)).toEqual(counted)
      expect(() => runner.retry()).toThrow('is over')
      expect(() => runner.skip()).toThrow('is over')
      expect(server.ran).toEqual(TRANSACTION.slice(0, 4))
    })
  })

  it('counts as the server does when the import ended on a rollback that isn’t offered again', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.failing.set(5, ['deadlock-ended'])
    const { runner, progress } = importer(sql)
    expect(await runner.start()).toMatchObject({ type: 'closed', state: 'ended', done: 1 })
    expect(progress.at(-1)).toMatchObject({ done: 1, bytes: 23, affected: 0 })
  })

  it('finds the import closed when the choice took longer than the server waits', async () => {
    server.failing.set(4, ['error'])
    const { runner } = importer(sql)
    await runner.start()
    // The pause ran out: the server rolled back what was open and closed the import.
    server.state = 'ended'
    server.since = undefined
    expect(await runner.retry()).toMatchObject({ type: 'closed', state: 'ended', done: 3 })
    // Asked before anything more was sent: nothing was.
    expect(starts()).toEqual([1])
  })

  describe('and is left out', () => {
    /** The batch reached the server and ran; a proxy answered in its place. */
    const ranUnseen = (proceed: () => Response) => {
      proceed()
      return page(502)
    }

    it('counts as left out once the server has gone past it: the line of the statement after it says so', async () => {
      server.failing.set(4, ['error'])
      const { runner, progress } = importer(sql)
      expect(await runner.start()).toMatchObject({ type: 'failed', leftOut: 0 })
      expect(progress.at(-1)).toMatchObject({ done: 3, leftOut: 0 })
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
      expect(progress.find(({ done }) => done === 5)).toMatchObject({ leftOut: 1 })
      expect(progress.at(-1)).toMatchObject({ done: 7, leftOut: 1 })
    })

    it('counts as left out by where import-status puts the import, when the answer of the batch that left it out was lost', async () => {
      server.failing.set(4, ['error'])
      const { runner, progress } = importer(sql)
      await runner.start()
      server.runAnswers.push(ranUnseen)
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
      expect(server.runs.map(({ start, skip }) => ({ start, skip }))).toEqual([
        { start: 1, skip: undefined },
        { start: 4, skip: 4 },
      ])
      expect(progress.at(-1)).toMatchObject({ done: 7, leftOut: 1 })
    })

    it('counts as left out from when import-status puts the import past it, before a line of any later batch', async () => {
      server.limits = { ...LIMITS, batchStatements: 2 }
      server.failing.set(4, ['error'])
      const { runner, progress } = importer(sql)
      await runner.start()
      server.runAnswers.push(ranUnseen)
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
      expect(server.log.slice(-4)).toEqual(['run 4+2', 'status idle 6', 'run 7+1', 'end'])
      // The batch of 5 and 6 left 4 out, and import-status alone said how far it got.
      expect(progress.findLast(({ done }) => done === 6)).toMatchObject({ leftOut: 1 })
    })

    it('counts as left out when it is the file’s last, and the batch that left it out held nothing else', async () => {
      server.failing.set(7, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
    })

    it('is not counted as left out when the try to leave it out never reached the server, and it ran after all', async () => {
      server.failing.set(4, ['error'])
      const { runner, progress } = importer(sql)
      await runner.start()
      server.runAnswers.push(() => page(502))
      expect(await runner.skip()).toMatchObject({ type: 'failed', leftOut: 0 })
      const outcome = await runner.retry()
      expect(outcome).toMatchObject({ type: 'finished', leftOut: 0 })
      // It was never left out, so it wasn’t sent again either: it ran when it was first tried again.
      expect(outcome).not.toHaveProperty('sentAgain')
      expect(server.ran).toEqual(TRANSACTION)
      expect(progress.map(({ leftOut }) => leftOut)).not.toContain(1)
    })

    it('is counted as left out once, when leaving it out took two tries', async () => {
      server.failing.set(4, ['error'])
      const { runner, progress } = importer(sql)
      await runner.start()
      server.runAnswers.push(() => page(502))
      expect(await runner.skip()).toMatchObject({ type: 'failed', leftOut: 0 })
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
      expect(progress.at(-1)).toMatchObject({ leftOut: 1 })
    })

    it('is counted for each of two that were left out, one batch after the other', async () => {
      server.failing.set(3, ['error'])
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      expect(await runner.skip()).toMatchObject({ type: 'failed', leftOut: 1, failure: { n: 4 } })
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 2 })
    })

    it.each([
      ['read', false],
      ['lost, and import-status says it', true],
    ])(
      'is said to go again, and counted as left out no more, when the server rolled back the transaction it was left out of: the failure %s',
      async (_what, lost) => {
        server.failing.set(4, ['error'])
        const { runner, progress } = importer(sql)
        await runner.start()
        // The batch that leaves 4 out fails at 5, and the transaction they are in is undone.
        server.failing.set(5, ['deadlock'])
        if (lost) server.runAnswers.push(ranUnseen)
        const undone = await runner.skip()
        expect(undone).toMatchObject({
          type: 'failed',
          leftOut: 0,
          failure: { n: 5, state: 'rolled-back', done: 1, since: 2, resends: [4] },
        })
        // Nothing was sent again yet: that is for the choice.
        expect(undone).not.toHaveProperty('sentAgain')
        expect(progress.at(-1)).toMatchObject({ done: 1, leftOut: 0 })
        // The server refuses 4 no more: it runs this time, and that is said.
        expect(await runner.retry()).toEqual({
          type: 'finished',
          ended: { done: 7, rolledBack: false },
          leftOut: 0,
          sentAgain: [4],
        })
        expect(server.ran.slice(-6)).toEqual(TRANSACTION.slice(1))
        expect(progress.at(-1)).toMatchObject({ done: 7, leftOut: 0 })
      },
    )

    it('is said to have gone again in the failure of a later statement, once it ran', async () => {
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      server.failing.set(5, ['deadlock'])
      await runner.skip()
      server.failing.set(7, ['error'])
      const outcome = await runner.retry()
      expect(outcome).toMatchObject({ type: 'failed', leftOut: 0, sentAgain: [4] })
      // 4 has run: going on from 7 sends nothing again that was left out.
      expect(failed(outcome)).toMatchObject({ n: 7, done: 6 })
      expect(failed(outcome)).not.toHaveProperty('resends')
    })

    it('is said to go again once more when its transaction is rolled back a second time', async () => {
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      server.failing.set(5, ['deadlock', 'deadlock'])
      await runner.skip()
      const again = await runner.retry()
      // 4 ran, and is undone with the rest: it is sent a third time when the import goes on.
      expect(again).toMatchObject({ type: 'failed', leftOut: 0, failure: { n: 5, resends: [4] } })
      expect(again).not.toHaveProperty('sentAgain')
      expect(await runner.retry()).toMatchObject({ type: 'finished', leftOut: 0, sentAgain: [4] })
    })

    it('is left out again, and not said to have gone again, when it fails again and that is chosen again', async () => {
      server.failing.set(4, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      server.failing.set(5, ['deadlock'])
      await runner.skip()
      server.failing.set(4, ['error'])
      const refused = await runner.retry()
      expect(refused).toMatchObject({ type: 'failed', leftOut: 0, failure: { n: 4, done: 3 } })
      // The failure is its own, with its own choice: it is not among what going on sends again.
      expect(failed(refused)).not.toHaveProperty('resends')
      const outcome = await runner.skip()
      expect(outcome).toMatchObject({ type: 'finished', leftOut: 1 })
      expect(outcome).not.toHaveProperty('sentAgain')
    })

    it('is not said to go again where the import can’t go on: the text of its transaction is no longer held', async () => {
      server.limits = { ...LIMITS, batchStatements: 2 }
      server.failing.set(4, ['error'])
      const { runner } = importer(pieces(sql, 10), { keepChars: 60 })
      expect(failed(await runner.start())).toMatchObject({ n: 4, done: 3, canGoOn: true })
      server.failing.set(5, ['deadlock'])
      const outcome = await runner.skip()
      expect(outcome).toMatchObject({
        type: 'failed',
        leftOut: 0,
        failure: { n: 5, state: 'rolled-back', done: 1, canGoOn: false },
      })
      // Only a stop is left: nothing is sent again, so nothing is said to be.
      expect(failed(outcome)).not.toHaveProperty('resends')
      expect(await runner.stop()).toMatchObject({ type: 'stopped', leftOut: 0 })
    })

    it('is counted in how the import ended, when it is stopped at a later failure', async () => {
      server.failing.set(4, ['error'])
      server.failing.set(7, ['error'])
      const { runner } = importer(sql)
      await runner.start()
      expect(await runner.skip()).toMatchObject({ type: 'failed', leftOut: 1, failure: { n: 7 } })
      expect(await runner.stop()).toEqual({
        type: 'stopped',
        ended: { done: 6, rolledBack: false },
        leftOut: 1,
      })
    })

    it('is counted no more when the server ended the import before it, on a rollback it doesn’t offer again', async () => {
      server.failing.set(4, ['error'])
      const { runner, progress } = importer(sql)
      await runner.start()
      // The batch that leaves 4 out fails at 5, and the server ends the import before 2.
      server.failing.set(5, ['deadlock-ended'])
      expect(await runner.skip()).toMatchObject({ type: 'closed', done: 1, since: 2, leftOut: 0 })
      expect(progress.at(-1)).toMatchObject({ done: 1, leftOut: 0 })
    })

    it('is counted by where import-end says the import ended, when it was stopped before any line said the server had gone past it', async () => {
      server.failing.set(4, ['error'])
      const held = server.hold(5)
      const { runner } = importer(sql)
      await runner.start()
      const skipping = runner.skip()
      await held.reached
      // The server has left 4 out and waits on 5: import-end says it ended after 4.
      expect(await runner.stop()).toEqual({
        type: 'stopped',
        ended: { done: 4, rolledBack: true, since: 2 },
        leftOut: 1,
      })
      expect(await skipping).toMatchObject({ type: 'stopped', leftOut: 1 })
    })

    it('is never counted past the statement said to be done: import-end moves that with it', async () => {
      server.failing.set(4, ['error'])
      const held = server.hold(5)
      const { runner, progress } = importer(sql)
      await runner.start()
      const skipping = runner.skip()
      await held.reached
      await runner.stop()
      await skipping
      // CREATE, BEGIN and the two INSERTs, the one left out among them, and no rows of that one.
      expect(progress.at(-1)).toEqual({
        done: 4,
        bytes: 76,
        affected: 1,
        warnings: 0,
        running: null,
        asking: false,
        leftOut: 1,
      })
      // At no time did it say more were left out than came before the statement it called done.
      expect(progress.filter(({ done, leftOut }) => leftOut > 0 && done < 4)).toEqual([])
    })
  })

  describe('and is given by import-status', () => {
    const error = { errno: 1213, code: '40001', message: 'Deadlock found when trying to get lock' }
    const status = (said: Partial<ImportStatus>, failure: NonNullable<ImportStatus['failure']>) =>
      json({ inTransaction: false, ...SAID, ...said, failure })

    it.each<
      [string, Partial<ImportStatus>, 'rolled-back' | 'uncommitted' | 'committed' | 'unknown']
    >([
      [
        'says its transaction was rolled back, and not from where',
        { state: 'failed', done: 1 },
        'rolled-back',
      ],
      [
        'puts the import elsewhere than before the transaction it says was rolled back',
        { state: 'failed', done: 3, since: 2 },
        'rolled-back',
      ],
      [
        'puts the import elsewhere than before the statement, with what ran before it kept',
        { state: 'failed', done: 1 },
        'committed',
      ],
      [
        'puts the import elsewhere than before the statement, in a transaction that is open',
        { state: 'failed', done: 1, since: 2, inTransaction: true },
        'uncommitted',
      ],
      [
        'has its transaction begin after it',
        { state: 'failed', done: 4, since: 6, inTransaction: true },
        'uncommitted',
      ],
      [
        'ended on it with its transaction gone nobody knows how, and puts the import elsewhere than before that',
        { state: 'ended', done: 4, since: 2 },
        'unknown',
      ],
      [
        'ended on it with its transaction rolled back, and not from where',
        { state: 'ended', done: 1 },
        'rolled-back',
      ],
    ])(
      'is not taken from a status that %s: the server is asked again',
      async (_what, said, state) => {
        server.failing.set(5, ['deadlock'])
        server.runAnswers.push((proceed) => {
          proceed()
          return page(502)
        })
        server.statusAnswers.push(() => status(said, { n: 5, error, state }))
        const { runner } = importer(sql)
        // What the server then says is as a line would have it: before the transaction it undid.
        expect(failed(await runner.start())).toMatchObject({
          n: 5,
          state: 'rolled-back',
          done: 1,
          since: 2,
          canGoOn: true,
        })
        expect(server.statuses).toBe(2)
      },
    )

    it('is taken while a batch still runs, for what it says is running: nothing else is read from it then', async () => {
      server.cutAfter = 1
      server.before = async (n) => {
        if (n === 3) await until(() => server.statuses > 0)
      }
      // The batch that met the failure is still ending: where that leaves the import comes after.
      server.statusAnswers.push(() =>
        status(
          { state: 'running', done: 2, running: { n: 3, ms: 7_000 } },
          {
            n: 3,
            error,
            state: 'rolled-back',
          },
        ),
      )
      const { runner, progress } = importer('SELECT 1; SELECT 2; SELECT 3;')
      expect((await runner.start()).type).toBe('finished')
      expect(progress).toContainEqual(
        expect.objectContaining({ done: 2, running: { n: 3, ms: 7_000 }, asking: true }),
      )
    })
  })

  describe('and was not sent: the importer refused it, and the server changed nothing', () => {
    it('leaves what ran before it kept, outside a transaction, and can be skipped', async () => {
      server.failing.set(7, ['unsent'])
      const { runner } = importer(sql)
      expect(failed(await runner.start())).toEqual({
        n: 7,
        line: 7,
        head: 'SELECT 7',
        error: UNSENT,
        state: 'committed',
        done: 6,
        pauseMs: 120_000,
        canGoOn: true,
      })
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
    })

    it('leaves the transaction it was in open, from the same statement, with nothing undone', async () => {
      server.failing.set(4, ['unsent'])
      const { runner, progress } = importer(sql)
      expect(failed(await runner.start())).toMatchObject({
        n: 4,
        error: UNSENT,
        state: 'uncommitted',
        done: 3,
        since: 2,
        canGoOn: true,
      })
      expect(progress.at(-1)).toMatchObject({ done: 3, affected: 1 })
      expect(await runner.skip()).toMatchObject({ type: 'finished', leftOut: 1 })
      expect(server.ran).toEqual(TRANSACTION.filter((_, i) => i !== 3))
    })

    it.each([
      ['rolled back', { state: 'rolled-back', done: 1, since: 2 }],
      [
        'of a transaction nobody knows the fate of',
        { state: 'unknown', done: 1, since: 2, ended: true },
      ],
    ])(
      'is not taken from a line that calls it %s: what was not sent undid nothing',
      async (_what, said) => {
        server.failing.set(4, ['unsent'])
        server.runAnswers.push(async (proceed) => {
          const lines = (await proceed().text()).split('\n').map((line) => {
            const parsed = line ? (JSON.parse(line) as { type: string }) : null
            return parsed?.type === 'failed' ? JSON.stringify({ ...parsed, ...said }) : line
          })
          return new Response(lines.join('\n'), {
            headers: { 'content-type': 'application/x-ndjson' },
          })
        })
        const { runner } = importer(sql)
        // The server is asked, and says what it did: nothing.
        expect(failed(await runner.start())).toMatchObject({
          n: 4,
          state: 'uncommitted',
          done: 3,
          since: 2,
          canGoOn: true,
        })
        expect(server.statuses).toBe(1)
      },
    )

    it.each([
      ['rolled back', { state: 'failed', done: 1, since: 2 }, 'rolled-back'],
      [
        'of a transaction nobody knows the fate of',
        { state: 'ended', done: 1, since: 2 },
        'unknown',
      ],
    ] as const)('is not taken from import-status that calls it %s', async (_what, said, state) => {
      server.failing.set(4, ['unsent'])
      server.runAnswers.push((proceed) => {
        proceed()
        return page(502)
      })
      server.statusAnswers.push(() =>
        json({ inTransaction: false, ...SAID, ...said, failure: { n: 4, error: UNSENT, state } }),
      )
      const { runner } = importer(sql)
      expect(failed(await runner.start())).toMatchObject({ n: 4, state: 'uncommitted', done: 3 })
      expect(server.statuses).toBe(2)
    })

    it.each([false, 1, 'yes', null])(
      'is not taken from a line that says unsent is %s: true or nothing',
      async (unsent) => {
        server.failing.set(7, ['error'])
        server.runAnswers.push(async (proceed) => {
          const text = await proceed().text()
          return new Response(
            text.replace('"code":"23000"', `"code":"23000","unsent":${JSON.stringify(unsent)}`),
            {
              headers: { 'content-type': 'application/x-ndjson' },
            },
          )
        })
        const { runner } = importer(sql)
        expect(failed(await runner.start()).error).toEqual({
          errno: 1062,
          code: '23000',
          message: "Duplicate entry '7' for key 'PRIMARY'",
        })
        expect(server.statuses).toBe(1)
      },
    )
  })

  describe('and may have committed the transaction it failed in', () => {
    it.each([
      'CREATE TABLE u (id int)',
      'ALTER TABLE t ADD c int',
      'DROP TABLE t',
      'CREATE INDEX i ON t (id)',
      'TRUNCATE TABLE t',
      'LOCK TABLES t WRITE',
      "GRANT SELECT ON shop.* TO 'u'",
      // Of no kind head.ts has a name for, and none that can't.
      'RENAME TABLE t TO u',
      'DROP TRIGGER g',
      'CALL p()',
    ])('says so of %s: it is of a kind that commits first', async (statement) => {
      server.failing.set(3, ['error'])
      const failure = failed(await importer(`BEGIN; SELECT 2; ${statement};`).runner.start())
      expect(failure).toMatchObject({ n: 3, state: 'uncommitted', since: 1, mayCommit: true })
    })

    it.each([
      'INSERT INTO t VALUES (1)',
      'REPLACE INTO t VALUES (1)',
      'UPDATE t SET a = 1',
      'DELETE FROM t',
      'SELECT 1',
      'DO 1',
      'SAVEPOINT s',
      'SET @a = 1',
      'USE shop',
    ])('says nothing of the kind of %s, which can’t commit', async (statement) => {
      server.failing.set(3, ['error'])
      const failure = failed(await importer(`BEGIN; SELECT 2; ${statement};`).runner.start())
      expect(failure.state).toBe('uncommitted')
      expect(failure).not.toHaveProperty('mayCommit')
    })

    it.each([
      ['SET STATEMENT max_statement_time = 5 FOR CALL p()', true],
      ['SET STATEMENT max_statement_time = 5 FOR INSERT INTO t VALUES (1)', false],
    ])(
      'says so on MariaDB of a SET STATEMENT … FOR only when the statement after FOR may commit: %s',
      async (statement, mayCommit) => {
        server.failing.set(3, ['error'])
        const failure = failed(
          await importer(`BEGIN; SELECT 2; ${statement};`, { mariadb: true }).runner.start(),
        )
        expect(failure).toMatchObject({ n: 3, state: 'uncommitted' })
        expect(failure.mayCommit === true).toBe(mayCommit)
      },
    )

    it('says nothing of it for a statement that was not sent: nothing of it reached the server', async () => {
      server.failing.set(3, ['unsent'])
      const failure = failed(
        await importer('BEGIN; SELECT 2; CREATE TABLE u (id int);').runner.start(),
      )
      expect(failure).toMatchObject({ n: 3, state: 'uncommitted', error: UNSENT })
      expect(failure).not.toHaveProperty('mayCommit')
    })
  })

  it('is the last thing that ran when the connection went', async () => {
    server.failing.set(4, ['lost'])
    expect(await importer(sql).runner.start()).toEqual({
      type: 'closed',
      state: 'lost',
      done: 3,
      doubt: 4,
      leftOut: 0,
    })
  })
})

describe('stopping an import', () => {
  const FIVE = 'SELECT 1; SELECT 2; SELECT 3; SELECT 4; SELECT 5;'

  it('ends it through import-end, once, while a batch runs: at the statement the server is on', async () => {
    const held = server.hold(3)
    const { runner } = importer(FIVE)
    const running = runner.start()
    await held.reached
    const stopped = runner.stop()
    const again = runner.stop()
    expect(await stopped).toEqual({
      type: 'stopped',
      ended: { done: 2, rolledBack: false },
      leftOut: 0,
    })
    expect(await again).toBe(await stopped)
    expect(await running).toBe(await stopped)
    expect(server.ends).toBe(1)
    expect(server.ran).toHaveLength(2)
    expect(server.runs).toHaveLength(1)
    expect(await runner.stop()).toBe(await stopped)
    expect(server.ends).toBe(1)
  })

  it('ends it once after a failure, and says what was rolled back', async () => {
    server.failing.set(3, ['error'])
    const { runner } = importer('BEGIN; INSERT INTO t VALUES (2); INSERT INTO t VALUES (3);')
    await runner.start()
    expect(await runner.stop()).toEqual({
      type: 'stopped',
      ended: { done: 2, rolledBack: true, since: 1 },
      leftOut: 0,
    })
    expect(server.ends).toBe(1)
    expect(() => runner.retry()).toThrow('is over')
  })

  it('ends it once when the file is done: a transaction the file left open is rolled back', async () => {
    const { runner } = importer('BEGIN; INSERT INTO t VALUES (2);')
    const finished = await runner.start()
    expect(finished).toEqual({
      type: 'finished',
      ended: { done: 2, rolledBack: true, since: 1 },
      leftOut: 0,
    })
    expect(await runner.stop()).toBe(finished)
    expect(server.ends).toBe(1)
  })

  it('sends nothing more once asked, between two batches too', async () => {
    server.limits = { ...LIMITS, batchStatements: 1 }
    const { runner } = importer(FIVE, {
      onProgress: (now) => {
        if (now.done === 2) void runner.stop()
      },
    })
    expect(await runner.start()).toMatchObject({ type: 'stopped', ended: { done: 2 } })
    expect(server.runs).toHaveLength(2)
    expect(server.ends).toBe(1)
  })

  it('ends it while import-status is being asked about a batch whose answer was lost', async () => {
    server.cutAfter = 1
    server.hold(3)
    const { runner, progress } = importer(FIVE)
    const running = runner.start()
    await until(() => server.statuses >= 2)
    const stopped = await runner.stop()
    expect(stopped).toEqual({ type: 'stopped', ended: { done: 2, rolledBack: false }, leftOut: 0 })
    expect(progress.at(-1)).toMatchObject({ asking: false })
    expect(await running).toBe(stopped)
    const asked = server.statuses
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.statuses).toBe(asked)
    expect(server.ends).toBe(1)
    expect(server.runs).toHaveLength(1)
  })

  it('sends nothing more when asked while the file is being read', async () => {
    const reading: { runner?: ImportRunner } = {}
    async function* text() {
      yield 'SELECT 1; SEL'
      void reading.runner!.stop()
      yield 'ECT 2; SELECT 3;'
    }
    const { runner } = importer(text())
    reading.runner = runner
    expect(await runner.start()).toEqual({
      type: 'stopped',
      ended: { done: 0, rolledBack: false },
      leftOut: 0,
    })
    expect(server.runs).toHaveLength(0)
    expect(server.ends).toBe(1)
  })

  it('ends the run as the import ended, whatever the batch came to meanwhile', async () => {
    server.failing.set(3, ['error'])
    // The whole answer comes at once: the failure is read after stop was asked.
    server.runAnswers.push(async (proceed) => new Response(await proceed().text()))
    const { runner } = importer(FIVE, {
      onProgress: (now) => {
        if (now.done === 2) void runner.stop()
      },
    })
    const outcome = await runner.start()
    expect(outcome).toEqual({ type: 'stopped', ended: { done: 2, rolledBack: false }, leftOut: 0 })
    expect(await runner.stop()).toBe(outcome)
    expect(server.ends).toBe(1)
  })

  it('lets go of a batch’s answer at once, though the server says nothing more', async () => {
    holdClock()
    server.runAnswers.push((_proceed, init) => {
      const silent = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('{"type":"accepted","start":1,"count":5}\n'))
          init.signal!.addEventListener('abort', () => stream.error(aborted()))
        },
      })
      return new Response(silent)
    })
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    let outcome: RunOutcome | undefined
    void runner.start().then((result) => (outcome = result))
    await settle()
    void runner.stop()
    await settle()
    expect(outcome).toMatchObject({ type: 'stopped' })
  })

  it('asks import-status when import-end got no answer: the server may have ended it all the same', async () => {
    const held = server.hold(3)
    server.endAnswers.push((proceed) => {
      proceed()
      return page(504)
    })
    const { runner, progress } = importer(`BEGIN; ${FIVE}`)
    const running = runner.start()
    await held.reached
    expect(await runner.stop()).toEqual({
      type: 'stopped',
      ended: { done: 2, rolledBack: true, since: 1 },
      leftOut: 0,
    })
    expect(progress.some((now) => now.asking)).toBe(true)
    expect(progress.at(-1)).toMatchObject({ asking: false })
    expect(await running).toMatchObject({ type: 'stopped' })
    expect(server.ends).toBe(1)
  })

  it('asks import-status when what import-end answered isn’t how an import ended', async () => {
    server.failing.set(3, ['error'])
    server.endAnswers.push((proceed) => {
      proceed()
      return json({ ok: true })
    })
    const { runner } = importer(`BEGIN; ${FIVE}`)
    await runner.start()
    expect(await runner.stop()).toEqual({
      type: 'stopped',
      ended: { done: 2, rolledBack: true, since: 1 },
      leftOut: 0,
    })
    expect(server.statuses).toBe(1)
    expect(server.ends).toBe(1)
  })

  it('asks import-status when a proxy answered 429 in import-end’s place: the server may have ended it all the same', async () => {
    server.failing.set(3, ['error'])
    server.endAnswers.push((proceed) => {
      proceed()
      return page(429)
    })
    const { runner } = importer(`BEGIN; ${FIVE}`)
    await runner.start()
    expect(await runner.stop()).toEqual({
      type: 'stopped',
      ended: { done: 2, rolledBack: true, since: 1 },
      leftOut: 0,
    })
    expect(server.statuses).toBe(1)
    expect(server.ends).toBe(1)
  })

  it('says the request to end didn’t arrive when a proxy turned it away with 429, in no words of the proxy’s', async () => {
    server.failing.set(3, ['error'])
    server.endAnswers.push(() => page(429))
    const { runner } = importer(FIVE)
    await runner.start()
    expect(await runner.stop()).toEqual({
      type: 'unknown',
      message:
        'The request to stop didn’t reach the server. Stop again, or Stop and close. The server closes an import that nothing has asked about for 5 minutes.',
      ending: 'stopped',
      leftOut: 0,
    })
    expect(server.statuses).toBe(1)
    expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 2 } })
  })

  it('says so when the request to end never arrived, and ends it when asked again', async () => {
    server.failing.set(3, ['error'])
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const { runner } = importer(FIVE)
    await runner.start()
    expect(await runner.stop()).toEqual({
      type: 'unknown',
      message:
        'The request to stop didn’t reach the server. Stop again, or Stop and close. The server closes an import that nothing has asked about for 5 minutes.',
      ending: 'stopped',
      leftOut: 0,
    })
    expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 2 } })
    expect(server.ends).toBe(2)
  })

  it('sends nothing more of the file once asked to stop, though the request to end never arrived: only another stop is taken', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const { runner } = importer(FIVE, {
      onProgress: (now) => {
        if (now.done === 2) void runner.stop()
      },
    })
    // The import is open and idle at the server, with three statements of the file to come.
    expect(await runner.start()).toMatchObject({ type: 'unknown', ending: 'stopped' })
    expect(server.log).toEqual(['run 1+2', 'status idle 2'])
    expect(() => runner.retry()).toThrow('asked to end')
    expect(() => runner.skip()).toThrow('asked to end')
    expect(() => runner.start()).toThrow('asked to end')
    await settle()
    expect(server.log).toEqual(['run 1+2', 'status idle 2'])
    expect(await runner.stop()).toEqual({
      type: 'stopped',
      ended: { done: 2, rolledBack: false },
      leftOut: 0,
    })
    expect(server.runs).toHaveLength(1)
  })

  it('sends nothing more after a failure either, once a stop didn’t get through', async () => {
    server.failing.set(3, ['error'])
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const { runner } = importer(FIVE)
    await runner.start()
    expect(await runner.stop()).toMatchObject({ type: 'unknown', ending: 'stopped' })
    expect(() => runner.retry()).toThrow('asked to end')
    expect(() => runner.skip()).toThrow('asked to end')
    await settle()
    expect(server.runs).toHaveLength(1)
  })

  it('takes no start once it was stopped before the first batch, whatever came of the stop', async () => {
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const { runner } = importer(FIVE)
    expect(await runner.stop()).toMatchObject({ type: 'unknown', ending: 'stopped' })
    expect(() => runner.start()).toThrow('asked to end')
    await settle()
    expect(server.runs).toHaveLength(0)
  })

  it('never says to ask again when a stop found the network gone: it gives up after 2 minutes, and only another stop is taken', async () => {
    holdClock()
    const held = server.hold(3)
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    let ran: RunOutcome | undefined
    void runner.start().then((outcome) => (ran = outcome))
    await settle()
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    for (let i = 0; i < 100; i += 1) {
      server.statusAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    }
    let stopped: RunOutcome | undefined
    void runner.stop().then((outcome) => (stopped = outcome))
    await pass(119_999)
    expect(stopped).toBeUndefined()
    await pass(3_000)
    expect(stopped).toEqual({
      type: 'unknown',
      message:
        'The server hasn’t said that the import ended. Stop again, or Stop and close. The server closes an import that nothing has asked about for 5 minutes.',
      ending: 'stopped',
      leftOut: 0,
    })
    expect(ran).toBe(stopped)
    // The batch runs on at the server, and the network is back: nothing here sends it more.
    server.statusAnswers.length = 0
    held.release()
    await pass(60_000)
    expect(() => runner.retry()).toThrow('asked to end')
    expect(server.runs).toHaveLength(1)
    expect(server.statuses).toBe(41)
    let again: RunOutcome | undefined
    void runner.stop().then((outcome) => (again = outcome))
    await settle()
    expect(again).toEqual({ type: 'stopped', ended: { done: 5, rolledBack: false }, leftOut: 0 })
  })

  it('ends as finished when the file was done and its end got through only when asked again', async () => {
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const { runner } = importer(FIVE)
    expect(await runner.start()).toMatchObject({ type: 'unknown', ending: 'finished' })
    expect(() => runner.retry()).toThrow('asked to end')
    expect(await runner.stop()).toEqual({
      type: 'finished',
      ended: { done: 5, rolledBack: false },
      leftOut: 0,
    })
    expect(server.runs).toHaveLength(1)
    expect(server.ends).toBe(2)
  })

  it('doesn’t wait on an import-end that never answers: 4 and a half minutes, then import-status is asked once', async () => {
    holdClock()
    server.failing.set(3, ['error'])
    let letGo = false
    server.endAnswers.push(
      (_proceed, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            letGo = true
            reject(aborted())
          })
        }),
    )
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    void runner.start()
    await settle()
    let stopped: RunOutcome | undefined
    void runner.stop().then((outcome) => (stopped = outcome))
    await pass(269_999)
    expect(letGo).toBe(false)
    expect(stopped).toBeUndefined()
    expect(server.statuses).toBe(0)
    await pass(1)
    expect(letGo).toBe(true)
    expect(server.statuses).toBe(1)
    expect(stopped).toMatchObject({
      type: 'unknown',
      message: expect.stringContaining('The request to stop didn’t reach the server.'),
      ending: 'stopped',
    })
    await pass(60_000)
    expect(server.statuses).toBe(1)
    // Pressed again, it is another request, not the one that hung.
    let again: RunOutcome | undefined
    void runner.stop().then((outcome) => (again = outcome))
    await settle()
    expect(again).toMatchObject({ type: 'stopped', ended: { done: 2 } })
    expect(server.ends).toBe(2)
  })

  it('finds the import ended by an import-end that never answered', async () => {
    holdClock()
    server.failing.set(3, ['error'])
    server.endAnswers.push((proceed) => {
      proceed()
      return new Promise(() => {})
    })
    const { runner } = importer(FIVE, ITS_OWN_TIMES)
    void runner.start()
    await settle()
    let stopped: RunOutcome | undefined
    void runner.stop().then((outcome) => (stopped = outcome))
    await pass(270_000)
    expect(stopped).toEqual({ type: 'stopped', ended: { done: 2, rolledBack: false }, leftOut: 0 })
    expect(server.ends).toBe(1)
  })

  it('asks no longer than import-end had, when its answer was lost and the server goes on running the batch', async () => {
    holdClock()
    const held = server.hold(3)
    // A proxy answers for the server at once; the request to end never reached it.
    server.endAnswers.push(() => page(504))
    const { runner, progress } = importer(FIVE, ITS_OWN_TIMES)
    void runner.start()
    await settle()
    let stopped: RunOutcome | undefined
    void runner.stop().then((outcome) => (stopped = outcome))
    await pass(269_999)
    expect(stopped).toBeUndefined()
    expect(progress.at(-1)).toMatchObject({ asking: true, running: { n: 3 } })
    await pass(3_000)
    expect(stopped).toEqual({
      type: 'unknown',
      message:
        'The server hasn’t said that the import ended. Stop again, or Stop and close. The server closes an import that nothing has asked about for 5 minutes.',
      ending: 'stopped',
      leftOut: 0,
    })
    expect(progress.at(-1)).toMatchObject({ asking: false })
    const asked = server.statuses
    expect(asked).toBe(91)
    await pass(60_000)
    expect(server.statuses).toBe(asked)
    held.release()
  })

  it('says the 5 minutes an idle import has when the server gives no time for that', async () => {
    server.limits = { ...LIMITS, idleMs: 'soon' as unknown as number }
    server.failing.set(3, ['error'])
    server.endAnswers.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const { runner } = importer(FIVE)
    await runner.start()
    expect(await runner.stop()).toMatchObject({
      message: expect.stringContaining('nothing has asked about for 5 minutes.'),
    })
  })

  it('asks import-status no more once a stop comes between two askings', async () => {
    holdClock()
    server.cutAfter = 1
    server.hold(3)
    const { runner, progress } = importer(FIVE, ITS_OWN_TIMES)
    void runner.start()
    await settle()
    expect(server.statuses).toBe(1)
    server.endAnswers.push(() => new Promise(() => {}))
    void runner.stop()
    await settle()
    expect(progress.at(-1)).toMatchObject({ asking: false })
    await pass(60_000)
    expect(server.statuses).toBe(1)
  })

  it('says the server is asked no more as soon as a stop interrupts the asking', async () => {
    holdClock()
    server.cutAfter = 1
    server.hold(3)
    const { runner, progress } = importer(FIVE, ITS_OWN_TIMES)
    void runner.start()
    await settle()
    // Asked, and answered that the batch runs; the next asking never gets an answer.
    expect(progress.at(-1)).toMatchObject({ asking: true })
    server.statusAnswers.push(() => new Promise(() => {}))
    await pass(3_000)
    expect(server.statuses).toBe(2)
    server.endAnswers.push(() => new Promise(() => {}))
    void runner.stop()
    await settle()
    // Stop has no answer yet, and nothing is being asked: the request that hung was let go of.
    expect(progress.at(-1)).toMatchObject({ asking: false })
  })

  it('says what the server said when it refuses to end it', async () => {
    server.failing.set(3, ['error'])
    server.endAnswers.push(() => refusal(404, 'not-found', 'No such import on this server.'))
    const { runner } = importer(FIVE)
    await runner.start()
    expect(await runner.stop()).toEqual({
      type: 'unknown',
      message: 'No such import on this server.',
      ending: 'stopped',
      leftOut: 0,
    })
  })
})

describe('the file, as an import reads it', () => {
  it('is let go of, and the import ended, when it can’t be read on: nothing after that is sent', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    let released = false
    async function* text() {
      try {
        yield 'SELECT 1; SELECT 2; SELECT 3; SEL'
        throw new SourceError(
          'The file isn’t UTF-8: what is at byte offset 33 can’t be read as text.',
          33,
        )
      } finally {
        released = true
      }
    }
    const { runner } = importer(text())
    expect(await runner.start()).toEqual({
      type: 'unreadable',
      message: 'The file isn’t UTF-8: what is at byte offset 33 can’t be read as text.',
      ended: { done: 2, rolledBack: false },
      leftOut: 0,
    })
    expect(released).toBe(true)
    expect(server.log).toEqual(['run 1+2', 'end'])
  })

  it('is refused where the splitter refuses it, with the statement and the line: once the statements before that ran, and the server changed nothing about how it is read', async () => {
    const { runner } = importer("SELECT 1;\nSELECT 2;\nSELECT 'never closed;\n")
    expect(await runner.start()).toEqual({
      type: 'unreadable',
      message: 'The file ends inside a string that starts on line 3.',
      statement: 3,
      line: 3,
      ended: { done: 2, rolledBack: false },
      leftOut: 0,
    })
    expect(server.log).toEqual(['run 1+2', 'end'])
  })

  it('is refused at once where the splitter refuses it, when no statement was read before that', async () => {
    const { runner } = importer("SELECT 'never closed;\n")
    expect(await runner.start()).toMatchObject({ type: 'unreadable', statement: 1, line: 1 })
    expect(server.log).toEqual(['end'])
  })

  it('is read on when the statements before a place it can’t be split at change how it is read: a string that ends the file with a backslash', async () => {
    // With backslash escapes the string never ends; the routine turns them off, and says so nowhere.
    const sql = "CALL quiet();\nSELECT 'a\\';\nSELECT 2;\n"
    const { runner } = importer(sql)
    const paused = await runner.start()
    expect(paused).toMatchObject({ type: 'reread', reread: { from: 2, session: SAID_NO_ESCAPES } })
    const outcome = await runner.goOn(await restOf(sql, paused))
    expect(outcome.type).toBe('finished')
    expect(server.log).toEqual(['run 1+1', 'status idle 1', 'run 2+2', 'end'])
    expect(server.ran).toEqual(['CALL quiet()', "SELECT 'a\\'", 'SELECT 2'])
    expect(server.runs[1]).toMatchObject({ start: 2, nbe: 1 })
  })

  it('is read on when what is too long a statement under one reading is many under the server’s', async () => {
    server.limits = { ...LIMITS, statementBytes: 100 }
    const rest = Array.from({ length: 30 }, (_, i) => `SELECT ${i}`)
    const sql = `SELECT 0;\nCALL quiet();\nSELECT 'a\\';\n${rest.join(';\n')};\n`
    const { runner } = importer(pieces(sql, 7))
    const outcome = await runner.goOn(await restOf(sql, await runner.start()))
    expect(outcome.type).toBe('finished')
    expect(server.ran).toEqual(['SELECT 0', 'CALL quiet()', "SELECT 'a\\'", ...rest])
    expect(server.runs.map(({ start, nbe }) => [start, nbe])).toEqual([
      [1, 0],
      [3, 1],
    ])
  })

  it.each([
    ['still can’t be split', "SELECT 1;\nSELECT 'never closed;\n", 'unreadable'],
    [
      'can be, the way the server reads it now',
      "CALL quiet();\nSELECT 'a\\';\nSELECT 2;\n",
      'finished',
    ],
  ])(
    'asks nothing more of a splitter that has thrown, which by lex.ts is done: the text %s',
    async (_what, sql, outcome) => {
      const thrown = new WeakSet<MySqlSplitter>()
      const askedAfter: string[] = []
      for (const method of ['push', 'next', 'end', 'setMode'] as const) {
        const real = MySqlSplitter.prototype[method] as (...given: unknown[]) => unknown
        const watched = function (this: MySqlSplitter, ...given: unknown[]): unknown {
          if (thrown.has(this)) askedAfter.push(method)
          try {
            return real.apply(this, given)
          } catch (error) {
            thrown.add(this)
            throw error
          }
        }
        vi.spyOn(MySqlSplitter.prototype, method).mockImplementation(watched as never)
      }
      const { runner } = importer(sql)
      let result = await runner.start()
      if (result.type === 'reread') result = await runner.goOn(await restOf(sql, result))
      expect(result.type).toBe(outcome)
      expect(server.runs.length).toBeGreaterThan(0)
      expect(askedAfter).toEqual([])
    },
  )

  it('is read on under what import-status says, when the answer that would have said it was lost', async () => {
    server.cutAfter = 1
    const sql = "CALL quiet();\nSELECT 'a\\';\nSELECT 2;\n"
    const { runner } = importer(sql)
    const outcome = await runner.goOn(await restOf(sql, await runner.start()))
    expect(outcome.type).toBe('finished')
    expect(server.log).toEqual(['run 1+1', 'status idle 1', 'status idle 1', 'run 2+2', 'end'])
    expect(server.ran).toEqual(['CALL quiet()', "SELECT 'a\\'", 'SELECT 2'])
  })

  it('is refused all the same when a statement before the place failed and was sent again', async () => {
    server.failing.set(2, ['error'])
    const { runner } = importer("SELECT 1;\nSELECT 2;\nSELECT 'never closed;\n")
    expect(failed(await runner.start())).toMatchObject({ n: 2, done: 1, canGoOn: true })
    expect(await runner.retry()).toMatchObject({
      type: 'unreadable',
      statement: 3,
      ended: { done: 2 },
    })
    expect(server.log).toEqual(['run 1+2', 'status failed 1', 'run 2+1', 'end'])
  })

  it('is refused for a statement longer than the server takes', async () => {
    server.limits = { ...LIMITS, statementBytes: 100 }
    const outcome = await importer(`SELECT 1;\nSELECT '${'x'.repeat(200)}';\n`).runner.start()
    expect(outcome).toMatchObject({
      type: 'unreadable',
      message: 'Statement 2, which starts on line 2, is longer than 100 bytes.',
      statement: 2,
    })
  })

  it('is let go of when the import is over, however that came', async () => {
    let released = 0
    async function* text() {
      try {
        yield* pieces('SELECT 1; SELECT 2; SELECT 3;', 4)
      } finally {
        released += 1
      }
    }
    // The connection goes at the first statement, with most of the file still unread.
    server.limits = { ...LIMITS, batchStatements: 1 }
    server.failing.set(1, ['lost'])
    expect((await importer(text()).runner.start()).type).toBe('closed')
    await settle()
    expect(released).toBe(1)
  })

  it('is never held whole: the text of the batch on its way, and no more once that is done', async () => {
    server.limits = { ...LIMITS, batchStatements: 10 }
    const statements = Array.from({ length: 2_000 }, (_, i) => `INSERT INTO t VALUES (${i}, 'row')`)
    const sql = `${statements.join(';\n')};\n`
    let most = 0
    const reading: { runner?: ImportRunner } = {}
    async function* text() {
      for await (const piece of pieces(sql, 500)) {
        most = Math.max(most, reading.runner!.kept)
        yield piece
      }
    }
    const { runner } = importer(text())
    reading.runner = runner
    expect((await runner.start()).type).toBe('finished')
    expect(server.ran).toEqual(statements)
    expect(sql.length).toBeGreaterThan(60_000)
    // Ten statements of 35 characters, and the pieces they start and end in.
    expect(most).toBeLessThan(2_000)
    expect(runner.kept).toBeLessThan(500)
  })

  it('keeps no more of a long comment between two statements than of a short one', async () => {
    const sql = `SELECT 1;\n/* ${'-'.repeat(200_000)} */\nSELECT 2;\n-- ${'-'.repeat(200_000)}\nSELECT 3;\n`
    let most = 0
    const reading: { runner?: ImportRunner } = {}
    async function* text() {
      for await (const piece of pieces(sql, 500)) {
        most = Math.max(most, reading.runner!.kept)
        yield piece
      }
    }
    const { runner } = importer(text(), { keepChars: 5_000 })
    reading.runner = runner
    expect((await runner.start()).type).toBe('finished')
    expect(server.ran).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3'])
    expect(most).toBeLessThanOrEqual(5_500)
  })

  it('keeps a transaction’s text while it is open, and lets go of it when the server says it is over', async () => {
    server.limits = { ...LIMITS, batchStatements: 2 }
    const inserts = Array.from({ length: 40 }, (_, i) => `INSERT INTO t VALUES (${i})`)
    const sql = `BEGIN;\n${inserts.join(';\n')};\nCOMMIT;\nSELECT 1;\nSELECT 2;\nSELECT 3;\n`
    const kept: number[] = []
    const { runner } = importer(pieces(sql, 50), { onProgress: () => kept.push(runner.kept) })
    await runner.start()
    expect(Math.max(...kept)).toBeGreaterThan(inserts.join(';\n').length)
    expect(kept.at(-1)).toBeLessThan(100)
  })
})

describe('the server an import is for', () => {
  const sql = 'SELECT 1 /*M! ; SELECT 2 */;\n'

  it('is MySQL, where /*M! */ is a comment, when told so', async () => {
    await importer(sql, { mariadb: false }).runner.start()
    expect(server.ran).toEqual(['SELECT 1 /*M! ; SELECT 2 */'])
  })

  it('is MariaDB, where /*M! */ is code, when told so: after a mode change too', async () => {
    const file = `CALL quiet();\n${sql}`
    const { runner } = importer(file, { mariadb: true })
    await runner.goOn(await restOf(file, await runner.start(), true))
    expect(server.ran).toEqual(['CALL quiet()', 'SELECT 1 /*M!', 'SELECT 2 */'])
  })
})

describe('the text an import keeps', () => {
  it('is given from any place in it on, and lets go of the pieces before a place', () => {
    const kept = new KeptText()
    for (const piece of ['SELECT 1;', ' SELECT 2;', ' SELECT 3;']) kept.add(piece)
    expect(kept.chars).toBe(29)
    expect(kept.from(0)).toBe('SELECT 1; SELECT 2; SELECT 3;')
    expect(kept.from(10)).toBe('SELECT 2; SELECT 3;')
    expect(kept.from(19)).toBe(' SELECT 3;')
    kept.dropBefore(18)
    expect(kept.chars).toBe(20)
    expect(kept.from(10)).toBe('SELECT 2; SELECT 3;')
    kept.dropBefore(19)
    expect(kept.chars).toBe(10)
    expect(kept.from(20)).toBe('SELECT 3;')
    kept.add(' SELECT 4;')
    expect(kept.from(29)).toBe(' SELECT 4;')
    kept.dropBefore(1_000)
    expect(kept.chars).toBe(0)
    kept.add('SELECT 5;')
    expect(kept.from(39)).toBe('SELECT 5;')
  })

  it('is never given from a place it let go of: other text would be other statements', () => {
    const kept = new KeptText()
    kept.add('SELECT 1;')
    kept.add(' SELECT 2;')
    kept.dropBefore(9)
    expect(kept.from(8)).toBeNull()
    expect(kept.from(9)).toBe(' SELECT 2;')
  })
})

describe('what an import says of itself as it goes', () => {
  it('is the last statement done, the bytes and rows so far, and the statement that runs long', async () => {
    holdClock()
    let beat!: (line: ImportLine) => void
    server.before = (n, write) => {
      if (n === 2) beat = write
    }
    const held = server.hold(2)
    const { runner, progress } = importer(
      'INSERT INTO t VALUES (1); SELECT 2; INSERT INTO t VALUES (3);',
    )
    const running = runner.start()
    await settle()
    expect(progress.at(-1)).toEqual({
      done: 1,
      bytes: 24,
      affected: 1,
      warnings: 0,
      running: null,
      asking: false,
      leftOut: 0,
    })
    beat({ type: 'beat', n: 2, ms: 10_000 })
    await settle()
    expect(progress.at(-1)).toMatchObject({ done: 1, running: { n: 2, ms: 10_000 } })
    held.release()
    await settle()
    await running
    expect(progress.at(-1)).toEqual({
      done: 3,
      bytes: 56,
      affected: 2,
      warnings: 0,
      running: null,
      asking: false,
      leftOut: 0,
    })
  })

  describe('of the rows that were changed', () => {
    // As the servers report it: an ALTER that copies a table gives each of its rows as affected.
    beforeEach(() => {
      server.affected = () => 5
    })

    it.each([
      'INSERT INTO t VALUES (1)',
      'INSERT IGNORE INTO t SELECT * FROM u',
      '/*!40000 INSERT INTO t VALUES (1) */',
      'REPLACE INTO t VALUES (1)',
      'UPDATE t SET a = 1',
      'DELETE FROM t WHERE a = 1',
      "LOAD DATA LOCAL INFILE 'rows.csv' INTO TABLE t",
      // What its first words don’t tell apart from those: a routine can change rows, and says how many.
      'CALL fill_t()',
      'WITH old AS (SELECT 1) DELETE FROM t',
      // The rows a CREATE TABLE … SELECT writes, and none for a plain one: both servers say so.
      'CREATE TABLE u SELECT * FROM t',
      'CREATE TABLE IF NOT EXISTS u AS SELECT 1',
      'CREATE TABLE t (id int)',
    ])('counts what the server reports for %s', async (statement) => {
      const { runner, progress } = importer(`${statement};\n`)
      expect((await runner.start()).type).toBe('finished')
      expect(progress.at(-1)).toMatchObject({ done: 1, affected: 5 })
    })

    it.each([
      'ALTER TABLE t ADD PRIMARY KEY (id)',
      'ALTER TABLE t ENGINE=InnoDB',
      '/*!40000 ALTER TABLE t ENABLE KEYS */',
      '-- the keys\nALTER TABLE t MODIFY id int NOT NULL AUTO_INCREMENT',
      // On MyISAM, or with ALGORITHM=COPY, the server gives the rows of the table it copied.
      'CREATE INDEX i ON t (c)',
      'CREATE UNIQUE INDEX i ON t (c) ALGORITHM=COPY',
      'DROP INDEX i ON t',
      '/*!40000 DROP INDEX `PRIMARY` ON t ALGORITHM=COPY */',
      'CREATE OR REPLACE VIEW v AS SELECT 1',
      'DROP TABLE IF EXISTS t',
      'TRUNCATE TABLE t',
      'LOCK TABLES t WRITE',
      'UNLOCK TABLES',
      'SET NAMES utf8mb4',
      'USE shop',
      'START TRANSACTION',
      'COMMIT',
    ])('counts nothing of what the server reports for %s', async (statement) => {
      const { runner, progress } = importer(`${statement};\n`)
      expect((await runner.start()).type).toBe('finished')
      expect(progress.at(-1)).toMatchObject({ done: 1, affected: 0 })
    })

    it('is as mysqldump’s file of a MyISAM table has them: the rows it puts in, and none for the index made after', async () => {
      const dump = [
        'CREATE TABLE `logs` (`id` int NOT NULL, `at` int NOT NULL) ENGINE=MyISAM',
        'INSERT INTO `logs` VALUES (1, 10), (2, 20), (3, 30)',
        'CREATE INDEX `at` ON `logs` (`at`)',
        'CREATE TABLE `recent` SELECT * FROM `logs` WHERE `at` > 10',
      ]
      // As both servers report them: the index copies the table's three rows.
      server.affected = (text) => [0, 3, 3, 2][dump.indexOf(text)]!
      const { runner, progress } = importer(`${dump.join(';\n')};\n`)
      expect((await runner.start()).type).toBe('finished')
      expect(progress.at(-1)).toMatchObject({ done: 4, affected: 5 })
    })

    it('is as phpMyAdmin’s file has them: the rows of its INSERTs, and none for the ALTERs that add the keys after', async () => {
      const dump = [
        'CREATE TABLE `orders` (`id` int NOT NULL, `total` int NOT NULL)',
        'INSERT INTO `orders` (`id`, `total`) VALUES (1, 10), (2, 20)',
        'INSERT INTO `orders` (`id`, `total`) VALUES (3, 30)',
        'ALTER TABLE `orders` ADD PRIMARY KEY (`id`)',
        'ALTER TABLE `orders` MODIFY `id` int NOT NULL AUTO_INCREMENT, AUTO_INCREMENT=4',
      ]
      // The second ALTER copies the table, and the server gives its three rows as affected.
      server.affected = (text) => [0, 2, 1, 0, 3][dump.indexOf(text)]!
      const { runner, progress } = importer(`${dump.join(';\n')};\n`)
      expect((await runner.start()).type).toBe('finished')
      expect(progress.at(-1)).toMatchObject({ done: 5, affected: 3 })
    })

    it('takes off, with a transaction the server rolled back, what was counted for it and no more', async () => {
      const sql = [
        'INSERT INTO t VALUES (1)',
        'BEGIN',
        'INSERT INTO t VALUES (3)',
        'SET @seen = 1',
        'INSERT INTO t VALUES (5)',
        'COMMIT',
      ]
      server.failing.set(5, ['deadlock'])
      const { runner, progress } = importer(`${sql.join(';\n')};\n`)
      expect(failed(await runner.start())).toMatchObject({ n: 5, done: 1, since: 2 })
      expect(progress.find(({ done }) => done === 4)).toMatchObject({ affected: 10 })
      // The row statement of the transaction comes off: the SET was never among the rows.
      expect(progress.at(-1)).toMatchObject({ done: 1, affected: 5 })
      expect((await runner.retry()).type).toBe('finished')
      expect(progress.at(-1)).toMatchObject({ done: 6, affected: 15 })
    })
  })

  it('is what import-status says is running, while only that can be asked', async () => {
    server.cutAfter = 1
    server.before = async (n) => {
      if (n === 3) await until(() => server.statuses > 0)
    }
    const { runner, progress } = importer('SELECT 1; SELECT 2; SELECT 3;')
    await runner.start()
    expect(progress).toContainEqual({
      done: 2,
      bytes: 8,
      affected: 0,
      warnings: 0,
      running: { n: 3, ms: 5_000 },
      asking: true,
      leftOut: 0,
    })
    // What ran with no line seen is counted when the server says it is done.
    expect(progress.at(-1)).toMatchObject({ done: 3, bytes: 24, asking: false })
  })

  it('waits 30 seconds for a line, asks every 3, gives up after 2 minutes, keeps in touch every 45 and gives an end 4 and a half minutes, unless told otherwise', () => {
    expect(RUN_TIMING).toEqual({
      silenceMs: 30_000,
      pollMs: 3_000,
      giveUpMs: 120_000,
      touchMs: 45_000,
      drainMs: 2_000,
      endMs: 270_000,
    })
  })

  it('does one thing at a time, and nothing it wasn’t offered', async () => {
    const held = server.hold(1)
    const { runner } = importer('SELECT 1;')
    expect(() => runner.retry()).toThrow('hasn’t failed')
    const running = runner.start()
    expect(() => runner.start()).toThrow('already running')
    expect(() => runner.retry()).toThrow('already running')
    await held.reached
    held.release()
    await running
    expect(() => runner.start()).toThrow('is over')
    expect(() => runner.skip()).toThrow('is over')
  })

  it('starts once: after a failure there is retry, and no second start', async () => {
    server.failing.set(1, ['error'])
    const { runner } = importer('SELECT 1;')
    await runner.start()
    expect(() => runner.start()).toThrow('already started')
    expect(server.runs).toHaveLength(1)
  })
})

describe('the API’s calls for an import', () => {
  const api = () => createApi({ api: '/db/api' }, () => {}, 'another_database')
  let sent: { url: string; init: RequestInit }[]

  function answer(respond: () => Response) {
    sent = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url, init })
      return respond()
    })
  }

  it('ask what can be imported, start, ask where it is and end, none taking the database the API is on', async () => {
    answer(() => json({}))
    const file = { name: 'a.sql', size: 10, statements: 2 }
    await api().importOptions('main')
    await api().importStart({ connection: 'main', database: 'shop', confirm: 'shop', file })
    const letGo = new AbortController().signal
    await api().importStatus('main', 'imp 1', letGo)
    const letGoToo = new AbortController().signal
    await api().importEnd('main', 'imp 1', letGoToo)
    expect(sent[2]!.init.signal).toBe(letGo)
    expect(sent[3]!.init.signal).toBe(letGoToo)
    expect(sent.map(({ url, init }) => [init.method, url, init.body])).toEqual([
      ['GET', '/db/api/import-options?connection=main', undefined],
      [
        'POST',
        '/db/api/import-start',
        JSON.stringify({ connection: 'main', database: 'shop', confirm: 'shop', file }),
      ],
      ['GET', '/db/api/import-status?connection=main&import=imp+1', undefined],
      ['POST', '/db/api/import-end', JSON.stringify({ connection: 'main', import: 'imp 1' })],
    ])
  })

  const query = { connection: 'main', import: 'imp 1', start: 5, count: 1, nbe: 1, aq: 0 } as const

  it('send a batch once, whatever comes back: a server error is thrown on, not tried again', async () => {
    answer(() => refusal(503, 'failed', 'Try later.'))
    const body = new Uint8Array([0, 0, 0, 1, 65])
    await expect(api().importRun(query, body).next()).rejects.toMatchObject({
      status: 503,
      message: 'Try later.',
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe(
      '/db/api/import-run?connection=main&import=imp+1&start=5&count=1&nbe=1&aq=0',
    )
    expect(sent[0]!.init.body).toBe(body)
  })

  it('send a batch once when the network fails, too', async () => {
    sent = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url, init })
      throw new TypeError('Failed to fetch')
    })
    await expect(api().importRun(query, new Uint8Array(5)).next()).rejects.toThrow(
      'Failed to fetch',
    )
    expect(sent).toHaveLength(1)
  })

  it('give a batch’s answer a line at a time, and let go of it when told to', async () => {
    const controller = new AbortController()
    answer(
      () => new Response('{"type":"accepted","start":5,"count":1}\n{"type":"stopped","done":4}\n'),
    )
    const lines = []
    for await (const line of api().importRun(query, new Uint8Array(5), controller.signal)) {
      lines.push(line)
    }
    expect(lines).toEqual([
      { type: 'accepted', start: 5, count: 1 },
      { type: 'stopped', done: 4 },
    ])
    expect(sent[0]!.init.signal).toBe(controller.signal)
  })

  it('refuse a line of the answer longer than 65,536 characters, before more of it is kept', async () => {
    let pulled = 0
    answer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(stream) {
              pulled += 1
              stream.enqueue(new TextEncoder().encode('x'.repeat(16_384)))
            },
          }),
        ),
    )
    await expect(api().importRun(query, new Uint8Array(5)).next()).rejects.toThrow(
      'A line of the answer is longer than 65,536 characters.',
    )
    expect(pulled).toBeLessThan(8)
  })

  /** An answer whose text comes in these pieces. */
  function inPieces(texts: string[]) {
    answer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              for (const text of texts) stream.enqueue(new TextEncoder().encode(text))
              stream.close()
            },
          }),
        ),
    )
  }

  const padded = (chars: number) => `{"type":"beat","n":5,"ms":1,"pad":"${'x'.repeat(chars - 37)}"}`

  it('refuse a line longer than 65,536 characters that comes whole, its end with it', async () => {
    inPieces([`${padded(65_537)}\n{"type":"stopped","done":4}\n`])
    await expect(api().importRun(query, new Uint8Array(5)).next()).rejects.toThrow(
      'A line of the answer is longer than 65,536 characters.',
    )
  })

  it('refuse a line that a later piece takes past 65,536 characters and ends', async () => {
    const line = padded(65_537)
    inPieces([line.slice(0, 40_000), `${line.slice(40_000)}\n`])
    await expect(api().importRun(query, new Uint8Array(5)).next()).rejects.toThrow(
      'A line of the answer is longer than 65,536 characters.',
    )
  })

  it('refuse a last line longer than that, which nothing ends', async () => {
    inPieces([`{"type":"accepted","start":5,"count":1}\n${padded(65_537)}`])
    const lines = api().importRun(query, new Uint8Array(5))
    expect((await lines.next()).value).toEqual({ type: 'accepted', start: 5, count: 1 })
    await expect(lines.next()).rejects.toThrow('longer than 65,536 characters')
  })

  it('take a line of 65,536 characters, and many lines in one piece that are longer together', async () => {
    const line = padded(65_536)
    expect(line).toHaveLength(65_536)
    inPieces([`${line}\n${line}\n`, `${line}\n`, line])
    const lines = []
    for await (const one of api().importRun(query, new Uint8Array(5))) lines.push(one)
    expect(lines).toHaveLength(4)
    expect(lines[3]).toMatchObject({ type: 'beat', n: 5 })
  })

  it('say whether it was the API that refused, or something in front of it', async () => {
    const run = () => api().importRun(query, new Uint8Array(5)).next()
    answer(() => refusal(413, 'too-large', 'A batch of statements is 4 MB at most.'))
    await expect(run()).rejects.toMatchObject({ status: 413, code: 'too-large', ours: true })
    answer(() => page(413))
    await expect(run()).rejects.toMatchObject({
      status: 413,
      code: 'failed',
      message: 'The server answered 413.',
      ours: false,
    })
  })

  it.each([
    ['a text', { error: 'Payload too large' }],
    ['no code', { error: { message: 'Payload too large' } }],
    ['a message that is no text', { error: { code: 'too-large', message: { html: '<b>' } } }],
    ['a code that is no text', { error: { code: 413, message: 'Payload too large' } }],
    ['nothing', null],
  ])(
    'take a refusal whose error is %s as not the API’s, and nothing from it',
    async (_what, body) => {
      answer(() => json(body, 413))
      await expect(api().importStatus('main', 'imp 1')).rejects.toMatchObject({
        status: 413,
        code: 'failed',
        message: 'The server answered 413.',
        ours: false,
      })
    },
  )

  it('read a restore’s lines with no such limit, as before', async () => {
    const long = JSON.stringify({ type: 'progress', text: 'x'.repeat(100_000) })
    const lines = []
    for await (const line of ndjson(new Response(`${long}\n{"type":"done"}`))) lines.push(line)
    expect(lines).toHaveLength(2)
  })
})
