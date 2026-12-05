import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DbAdminError } from '../src/errors.ts'
import { batchLast, batchNumbers } from '../src/import/frames.ts'
import {
  IMPORT_BODY_MS,
  type ImportEndRequest,
  type ImportFailedLine,
  type ImportLimits,
  type ImportStatus,
} from '../src/import/protocol.ts'
import type { AuditEvent, DbAdminOptions, ImportAudit } from '../src/index.ts'
import type { ImportError } from '../src/types.ts'

/*
 * The rules of the protocol that are more than a shape. Those that are code run here. Those that
 * are types are written out as the server would answer them, so `pnpm typecheck` refuses a
 * protocol that can't say them: vitest itself doesn't look at types.
 */

function refused(run: () => unknown, message: string): void {
  let error: unknown
  try {
    run()
  } catch (thrown) {
    error = thrown
  }
  expect(error).toBeInstanceOf(DbAdminError)
  expect((error as DbAdminError).message).toBe(message)
  expect((error as DbAdminError).status).toBe(400)
  expect((error as DbAdminError).code).toBe('bad-request')
}

describe('which statements a batch is', () => {
  it('is its frames in the file’s order, from `start`', () => {
    expect(batchNumbers({ start: 1, count: 3 })).toEqual([1, 2, 3])
    expect(batchLast({ start: 1, count: 3 })).toBe(3)
    expect(batchNumbers({ start: 6_593, count: 1 })).toEqual([6_593])
    expect(batchLast({ start: 6_593, count: 1 })).toBe(6_593)
    expect(batchNumbers({ start: 41, count: 1_000 })).toHaveLength(1_000)
    expect(batchLast({ start: 41, count: 1_000 })).toBe(1_040)
  })

  it('steps over a refused statement left out: the one that failed, and the next ones sent', () => {
    // Statement 7 failed with what ran before it kept: 7 is the next, and is left out.
    expect(batchNumbers({ start: 7, count: 3, skip: 7 })).toEqual([8, 9, 10])
    expect(batchLast({ start: 7, count: 3, skip: 7 })).toBe(10)
  })

  it('runs a rolled-back transaction again from its first statement, less the one that failed', () => {
    // The transaction opened at 4, statement 7 met a deadlock, and the server is back at 3:
    // skip runs 4 to 6 again, then goes on from 8.
    expect(batchNumbers({ start: 4, count: 5, skip: 7 })).toEqual([4, 5, 6, 8, 9])
    expect(batchLast({ start: 4, count: 5, skip: 7 })).toBe(9)
    // The batch may end just before it: it still counts as done with the batch.
    expect(batchNumbers({ start: 4, count: 3, skip: 7 })).toEqual([4, 5, 6])
    expect(batchLast({ start: 4, count: 3, skip: 7 })).toBe(7)
  })

  it('takes a batch that only leaves a statement out, with nothing to run', () => {
    // The file's last statement failed, or the one after a skipped statement did.
    expect(batchNumbers({ start: 7, count: 0, skip: 7 })).toEqual([])
    expect(batchLast({ start: 7, count: 0, skip: 7 })).toBe(7)
  })

  it('refuses to leave out a statement the batch doesn’t reach, or one before it', () => {
    // The plan's first rule, start = skip + 1, would skip a statement that is already behind.
    refused(
      () => batchNumbers({ start: 8, count: 3, skip: 7 }),
      "A batch of statements 8 to 11 can't leave out statement 7.",
    )
    refused(
      () => batchNumbers({ start: 4, count: 2, skip: 7 }),
      "A batch of statements 4 to 6 can't leave out statement 7.",
    )
    refused(
      () => batchLast({ start: 4, count: 2, skip: 7 }),
      "A batch of statements 4 to 6 can't leave out statement 7.",
    )
    for (const skip of [0, -1, 7.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => batchNumbers({ start: 7, count: 3, skip }), String(skip)).toThrow(DbAdminError)
    }
  })

  it('refuses a batch of no statements unless it leaves one out, and one of more than 1,000', () => {
    refused(
      () => batchNumbers({ start: 1, count: 0 }),
      'A batch holds 1 to 1,000 statements, not 0.',
    )
    refused(
      () => batchNumbers({ start: 1, count: 1_001 }),
      'A batch holds 1 to 1,000 statements, not 1,001.',
    )
    refused(
      () => batchNumbers({ start: 1, count: 1_001, skip: 1 }),
      'A batch that leaves a statement out holds 0 to 1,000 statements, not 1,001.',
    )
    refused(
      () => batchLast({ start: 1, count: -1, skip: 1 }),
      'A batch that leaves a statement out holds 0 to 1,000 statements, not -1.',
    )
    refused(
      () => batchNumbers({ start: 1, count: 1.5 }),
      'A batch holds 1 to 1,000 statements, not 1.5.',
    )
  })

  it('refuses a start that isn’t a statement’s number', () => {
    for (const start of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      refused(
        () => batchNumbers({ start, count: 1 }),
        `A batch starts at a statement's number, 1 or more, not ${start.toLocaleString('en')}.`,
      )
    }
    // The last number a batch can reach is still one the server can count to.
    const last = Number.MAX_SAFE_INTEGER - 1_000
    expect(batchLast({ start: last, count: 1_000, skip: Number.MAX_SAFE_INTEGER })).toBe(
      Number.MAX_SAFE_INTEGER,
    )
    expect(() => batchNumbers({ start: last + 1, count: 1 })).toThrow(DbAdminError)
  })
})

describe('what import-status can say', () => {
  it('is how the session reads strings, so a batch after a cut stream is split right', () => {
    // A `mode` line that never arrived: the next batch is split under these, not the old ones.
    const idle = {
      state: 'idle',
      done: 12,
      inTransaction: false,
      noBackslashEscapes: true,
      ansiQuotes: false,
      characterSet: 'utf8mb4',
      database: 'shop',
    } satisfies ImportStatus
    expect(Object.keys(idle)).toContain('noBackslashEscapes')
    // @ts-expect-error A status that doesn't say them leaves the browser to guess.
    const silent: ImportStatus = { state: 'idle', done: 12, inTransaction: false }
    expect(silent.state).toBe('idle')
  })

  it('is how long the choice after a failure still has, not a time on the server’s clock', () => {
    const paused = {
      state: 'failed',
      done: 3,
      failure: {
        n: 7,
        error: { errno: 1213, code: '40001', message: 'Deadlock found' },
        state: 'rolled-back',
      },
      inTransaction: false,
      since: 4,
      noBackslashEscapes: false,
      ansiQuotes: false,
      characterSet: 'utf8mb4',
      database: 'shop',
      pauseLeftMs: 90_000,
    } satisfies ImportStatus
    expect(paused.pauseLeftMs).toBe(90_000)
    const clock: ImportStatus = {
      ...paused,
      // @ts-expect-error The browser's clock isn't the server's: a time on one means nothing on the other.
      pauseEndsAt: Date.now() + 90_000,
    }
    expect(clock.state).toBe('failed')
  })

  it('is a failure the import ended on, when what was rolled back can’t be run again', () => {
    const line = {
      type: 'failed',
      n: 7,
      error: { errno: 1205, code: 'HY000', message: 'Lock wait timeout exceeded' },
      state: 'rolled-back',
      done: 3,
      since: 4,
      ended: true,
    } satisfies ImportFailedLine
    const status = {
      state: 'ended',
      done: 3,
      failure: { n: line.n, error: line.error, state: line.state },
      inTransaction: false,
      since: 4,
      noBackslashEscapes: true,
      ansiQuotes: false,
      characterSet: 'utf8mb4',
      database: 'shop',
    } satisfies ImportStatus
    expect(status.failure.n).toBe(7)
  })

  it('is a failure after which it is not known what was kept, and the import is over', () => {
    // A CALL ended the transaction and failed: committed inside, or rolled back in a handler.
    const line = {
      type: 'failed',
      n: 7,
      error: { errno: 1062, code: '23000', message: 'Duplicate entry' },
      state: 'unknown',
      // Statements 4 to 6 are neither counted as done nor offered again.
      done: 3,
      since: 4,
      ended: true,
    } satisfies ImportFailedLine
    const status = {
      state: 'ended',
      done: 3,
      failure: { n: line.n, error: line.error, state: line.state },
      inTransaction: false,
      since: 4,
      noBackslashEscapes: false,
      ansiQuotes: false,
      characterSet: 'utf8mb4',
      database: 'shop',
    } satisfies ImportStatus
    expect(status.failure.state).toBe('unknown')
    // @ts-expect-error What became of them is one of four answers, and "kept" is none of them.
    const guessed: ImportFailedLine = { ...line, state: 'kept' }
    expect(guessed.type).toBe('failed')
  })

  it('is a statement the import refused and never sent, after which the transaction is as it was', () => {
    const line = {
      type: 'failed',
      n: 7,
      error: {
        errno: 1235,
        code: '42000',
        message: 'The session reads statements as gbk…',
        unsent: true,
      },
      state: 'uncommitted',
      done: 6,
      since: 4,
    } satisfies ImportFailedLine
    expect(line.error.unsent).toBe(true)
    const said = { errno: 1062, code: '23000', message: 'Duplicate entry' }
    // @ts-expect-error Said of a refusal that wasn't sent, and left out of the server's own: never false.
    const sent: ImportError = { ...said, unsent: false }
    expect(sent.errno).toBe(1062)
  })
})

describe('what import-status says of an import the server is ending', () => {
  it('is that it is, with the failure it ended on, and never a choice', () => {
    // The batch is over and the connection not yet closed: `failed` would offer try again and skip.
    const closing = {
      state: 'running',
      ending: true,
      done: 3,
      failure: {
        n: 7,
        error: { errno: 1062, code: '23000', message: 'Duplicate entry' },
        state: 'unknown',
      },
      inTransaction: true,
      since: 4,
      noBackslashEscapes: false,
      ansiQuotes: false,
      characterSet: 'utf8mb4',
      database: 'shop',
    } satisfies ImportStatus
    expect(closing).not.toHaveProperty('pauseLeftMs')
    // @ts-expect-error It is ending or it isn't: an import that goes on says nothing of it.
    const going: ImportStatus = { ...closing, state: 'idle', ending: false }
    expect(going.state).toBe('idle')
  })

  it('is where the transaction began, once it has ended on a failure that left it unknown what was kept', () => {
    const ended = {
      state: 'ended',
      done: 3,
      failure: {
        n: 7,
        error: { errno: 1213, code: '40001', message: 'ERROR 1213 (40001)' },
        state: 'unknown',
      },
      inTransaction: false,
      // Statements 4 to 6 are the ones to look for in the tables.
      since: 4,
      noBackslashEscapes: false,
      ansiQuotes: false,
      characterSet: 'utf8mb4',
      database: 'shop',
    } satisfies ImportStatus
    expect(ended.since).toBe(4)
  })
})

describe('what import-end is sent', () => {
  it('is the import’s id, or that it is the viewer’s open one, and never both', () => {
    const byId = { connection: 'main', import: 'f'.repeat(32) } satisfies ImportEndRequest
    const open = { connection: 'main', current: true } satisfies ImportEndRequest
    expect(Object.keys(byId)).toEqual(['connection', 'import'])
    expect(Object.keys(open)).toEqual(['connection', 'current'])
    // @ts-expect-error Which import, if they differ? One name for it.
    const both: ImportEndRequest = { connection: 'main', import: 'f'.repeat(32), current: true }
    // @ts-expect-error Nothing names an import here.
    const neither: ImportEndRequest = { connection: 'main' }
    // @ts-expect-error It says so or is left out: there is no "not the current one".
    const not: ImportEndRequest = { connection: 'main', current: false }
    expect([both, neither, not]).toHaveLength(3)
  })
})

describe('the protocol’s limits', () => {
  it('give a batch’s body two minutes to arrive, and say so to the browser', () => {
    expect(IMPORT_BODY_MS).toBe(120_000)
    const limits = {
      batchBytes: 4_194_304,
      batchStatements: 1_000,
      statementBytes: 4_194_300,
      heartbeatMs: 10_000,
      bodyMs: IMPORT_BODY_MS,
      statementTimeoutMs: 1_800_000,
      idleMs: 300_000,
      pauseMs: 120_000,
    } satisfies ImportLimits
    expect(limits.bodyMs).toBeLessThan(limits.idleMs)
  })
})

describe('what the audit log is told of an import', () => {
  const event = (detail: ImportAudit, statement = ''): AuditEvent => ({
    at: '2026-12-04T10:00:00.000Z',
    viewer: 'ana',
    connection: 'main',
    database: 'shop',
    action: 'import',
    statement,
    durationMs: 0,
    import: detail,
  })

  it('is its start, with the file; each batch, twice; and its end', () => {
    const file = { name: 'shop.sql.gz', size: 1_024, statements: 9 }
    const trail = [
      event({ step: 'start', thread: 41, file }),
      event({ step: 'batch', thread: 41, start: 1, count: 6 }, 'CREATE TABLE t (id int);\n'),
      event({ step: 'batch', thread: 41, start: 1, count: 6, ended: 'failed', done: 5 }),
      event({ step: 'batch', thread: 41, start: 6, count: 3, skip: 6 }, 'DO 0;\n'),
      event({ step: 'batch', thread: 41, start: 6, count: 3, skip: 6, ended: 'done', done: 9 }),
      event({ step: 'end', thread: 41, why: 'asked', done: 9, rolledBack: false }),
    ]
    expect(trail.map((e) => e.import?.step)).toEqual([
      'start',
      'batch',
      'batch',
      'batch',
      'batch',
      'end',
    ])
    // A statement left out is in the log: nothing else says it never ran.
    const skipped = trail.flatMap((e) => (e.import?.step === 'batch' ? [e.import.skip] : []))
    expect(skipped).toEqual([undefined, undefined, 6, 6])
  })

  it('says an import ended because the request that opened it had gone: not that it sat idle', () => {
    const end = event({ step: 'end', thread: 41, why: 'unheard', done: 0, rolledBack: false })
    expect(end.import).toMatchObject({ why: 'unheard' })
    // @ts-expect-error One word for each reason: "gone" is none of them.
    const other: ImportAudit = { step: 'end', thread: 41, why: 'gone', done: 0, rolledBack: false }
    expect(other.step).toBe('end')
  })

  it('needs a start to name the file, and a batch to say which statements', () => {
    // @ts-expect-error The file's name, size and statements are what import-start is sent them for.
    const start: ImportAudit = { step: 'start', thread: 41 }
    // @ts-expect-error A batch without its place in the file can't be matched to the file.
    const batch: ImportAudit = { step: 'batch', thread: 41 }
    // @ts-expect-error An end says how far the import got.
    const end: ImportAudit = { step: 'end', thread: 41, why: 'idle' }
    expect([start.step, batch.step, end.step]).toEqual(['start', 'batch', 'end'])
  })
})

describe('the names an import adds to the API', () => {
  const exported = (file: string): string[] =>
    [
      ...readFileSync(new URL(file, import.meta.url), 'utf8').matchAll(
        /^export (?:interface|type|const|function|class) (\w+)/gm,
      ),
    ].map(([, name]) => name!)

  /** One is the other with a letter taken out: `ImportsOptions` and `ImportOptions`. */
  const oneLetterApart = (a: string, b: string): boolean =>
    a.length === b.length + 1 && [...a].some((_, i) => a.slice(0, i) + a.slice(i + 1) === b)

  it('has no two a letter apart, which read as one', () => {
    const names = [
      '../src/types.ts',
      '../src/import/protocol.ts',
      '../src/import/frames.ts',
      '../src/handler.ts',
      '../src/body.ts',
    ].flatMap(exported)
    expect(names).toContain('ImportOptions')
    const alike = names.flatMap((a) =>
      names.filter((b) => oneLetterApart(a, b)).map((b) => `${a} and ${b}`),
    )
    expect(alike).toEqual([])
  })

  it('keeps the host’s settings in DbAdminOptions, as `backups` is', () => {
    const options = {
      authorize: () => null,
      connections: [],
      imports: { statementTimeoutMs: 1_800_000, idleMs: 300_000, pauseMs: 120_000, perDriver: 2 },
    } satisfies DbAdminOptions
    expect(Object.keys(options.imports)).toHaveLength(4)
  })
})
