import { describe, expect, it } from 'vitest'
import { SCRIPT_MAX_BYTES, SCRIPT_MAX_STATEMENTS } from '../../core/src/script/protocol.ts'
import { ApiError, type QueryResult, type ScriptEndLine } from '../src/api.ts'
import {
  commandOf,
  GO_LIMITS,
  outcomeLabel,
  rowBudget,
  runSummary,
  shownAfter,
  stopNote,
  tooBig,
  transactionNote,
  type Outcome,
} from '../src/outcomes.ts'

const statement = (text: string) => ({ text, from: 0, to: text.length })

function ran(text: string, result: Partial<QueryResult> & { rowCount?: number; kept?: boolean }) {
  const rows = result.rows ?? []
  return {
    state: 'ran',
    statement: statement(text),
    result: {
      columns: [],
      rows,
      truncated: false,
      durationMs: 1,
      command: '',
      affectedRows: null,
      rowCount: rows.length,
      kept: true,
      ...result,
    },
  } satisfies Outcome
}

const failed = (text: string, code = 'query-failed'): Outcome => ({
  state: 'failed',
  statement: statement(text),
  error: new ApiError(400, code, 'no'),
})
const notRun = (text: string): Outcome => ({ state: 'not-run', statement: statement(text) })

describe('a result tab’s name', () => {
  it('numbers the statement and names its command, with the rows it returned', () => {
    const select = ran('SELECT * FROM t', {
      command: 'SELECT',
      columns: [{ name: 'a', type: 'int' }],
      rows: Array.from({ length: 20 }, () => ['1']),
    })
    expect(outcomeLabel(select, 0)).toBe('1 SELECT · 20 rows')
    expect(outcomeLabel(ran('SELECT 1', { ...select.result, rows: [['1']], rowCount: 1 }), 4)).toBe(
      '5 SELECT · 1 row',
    )
  })

  it('says a result was cut at the row limit, and counts the rows of one whose rows weren’t kept', () => {
    const many = ran('SELECT * FROM t', {
      command: 'SELECT',
      columns: [{ name: 'a', type: 'int' }],
      rows: Array.from({ length: 1_000 }, () => ['1']),
      truncated: true,
    })
    expect(outcomeLabel(many, 0)).toBe('1 SELECT · 1,000+ rows')
    const counted = ran('SELECT * FROM t', {
      command: 'SELECT',
      columns: [{ name: 'a', type: 'int' }],
      rows: [],
      rowCount: 12,
      kept: false,
    })
    expect(outcomeLabel(counted, 1)).toBe('2 SELECT · 12 rows')
  })

  it('says how many rows a write changed, none included, and nothing of a statement that changes no rows', () => {
    expect(outcomeLabel(ran('UPDATE t SET a = 1', { command: 'UPDATE', affectedRows: 3 }), 1)).toBe(
      '2 UPDATE · 3 affected',
    )
    expect(outcomeLabel(ran('DELETE FROM t', { command: 'DELETE', affectedRows: 0 }), 0)).toBe(
      '1 DELETE · 0 affected',
    )
    expect(
      outcomeLabel(ran('INSERT INTO t VALUES (1)', { command: 'INSERT', affectedRows: 1 }), 0),
    ).toBe('1 INSERT · 1 affected')
    // MySQL answers 0 rows for DDL, PostgreSQL nothing: neither is worth a word.
    expect(
      outcomeLabel(ran('CREATE TABLE t (a int)', { command: 'CREATE', affectedRows: 0 }), 2),
    ).toBe('3 CREATE')
    expect(outcomeLabel(ran('SET @x = 1', { command: 'SET', affectedRows: null }), 0)).toBe('1 SET')
  })

  it('takes the command from the statement where the database gave none', () => {
    expect(outcomeLabel(ran('  use shop', { command: '' }), 0)).toBe('1 USE')
  })

  it('names the command a comment for versions holds, MySQL’s and MariaDB’s, as the server runs it', () => {
    expect(outcomeLabel(ran('/*!40101 SET NAMES utf8mb4 */', { command: '' }), 0)).toBe('1 SET')
    expect(
      outcomeLabel(ran('/*!40101 SET @saved := 9 */', { command: '', affectedRows: 0 }), 4),
    ).toBe('5 SET')
    expect(
      outcomeLabel(
        ran('/*M! SELECT 5 AS m */', {
          command: '',
          columns: [{ name: 'm', type: 'bigint' }],
          rows: [['5']],
        }),
        0,
      ),
    ).toBe('1 SELECT · 1 row')
    expect(outcomeLabel(ran('/*M!100100 SELECT 5 */', { command: '' }), 0)).toBe('1 SELECT')
    expect(outcomeLabel(ran('-- why\n/*!50003 CREATE TRIGGER t1 */', { command: '' }), 0)).toBe(
      '1 CREATE',
    )
    // A comment of any other kind is passed over.
    expect(outcomeLabel(ran('/* a */ /*!*/ DO 1', { command: '' }), 0)).toBe('1 DO')
    expect(commandOf(ran('/*!40101 SET NAMES utf8mb4 */', { command: '' }))).toBe('SET')
  })

  it('marks a failure, a statement stopped by Cancel, and those never run', () => {
    expect(outcomeLabel(failed('SELECT nope'), 2)).toBe('⚠ 3 failed')
    expect(outcomeLabel(failed('SELECT SLEEP(9)', 'canceled'), 2)).toBe('⚠ 3 canceled')
    expect(outcomeLabel(notRun('SELECT 4'), 3)).toBe('4 not run')
  })
})

describe('a run’s summary', () => {
  it('counts what ran of all, and where it stopped', () => {
    const outcomes = [
      ran('SELECT 1', { command: 'SELECT' }),
      ran('SELECT 2', { command: 'SELECT' }),
      failed('SELECT nope'),
      notRun('SELECT 4'),
      notRun('SELECT 5'),
    ]
    expect(runSummary(outcomes, 120)).toBe('3 of 5 ran · 120 ms · stopped at 3')
  })

  it('says all ran when they did', () => {
    expect(runSummary([ran('SELECT 1', {}), ran('SELECT 2', {})], 1_234)).toBe(
      '2 of 2 ran · 1,234 ms',
    )
  })

  it('names the statement a run stopped before, when it stopped between two', () => {
    expect(runSummary([ran('SELECT 1', {}), notRun('SELECT 2')], 9)).toBe(
      '1 of 2 ran · 9 ms · stopped at 2',
    )
  })
})

describe('the result shown when a run ends', () => {
  it('is the failure, or else the last statement that ran', () => {
    expect(shownAfter([ran('SELECT 1', {}), failed('x'), notRun('SELECT 3')])).toBe(1)
    expect(shownAfter([ran('SELECT 1', {}), ran('SELECT 2', {}), notRun('SELECT 3')])).toBe(1)
    expect(shownAfter([ran('SELECT 1', {}), ran('SELECT 2', {})])).toBe(1)
    expect(shownAfter([notRun('SELECT 1')])).toBe(0)
  })
})

describe('what a run says of a transaction it left open', () => {
  const end = (more: Partial<ScriptEndLine>): ScriptEndLine => ({
    type: 'end',
    ran: 4,
    why: 'failed',
    transaction: 'none',
    durationMs: 9,
    ...more,
  })

  it('says it was committed after the last statement, and rolled back after a stop', () => {
    expect(transactionNote(end({ why: 'done', transaction: 'committed' }))).toBe(
      'The statements left a transaction open: committed.',
    )
    expect(transactionNote(end({ transaction: 'rolled-back', by: 'run', stoppedAt: 4 }))).toBe(
      'The statements left a transaction open: rolled back, since they didn’t all run.',
    )
    expect(
      transactionNote(end({ transaction: 'rolled-back', by: 'run', stoppedAt: 4, since: 2 })),
    ).toBe(
      'The statements left a transaction open: rolled back, since they didn’t all run. Statements 2 to 3 are not kept.',
    )
    expect(transactionNote(end({ transaction: 'none' }))).toBeNull()
  })

  it('says the server rolled it back itself, and which statements are not kept', () => {
    expect(
      transactionNote(end({ transaction: 'rolled-back', by: 'server', stoppedAt: 4, since: 1 })),
    ).toBe(
      'The server rolled back the transaction when statement 4 failed: statements 1 to 3 are not kept.',
    )
    expect(
      transactionNote(end({ transaction: 'rolled-back', by: 'server', stoppedAt: 3, since: 2 })),
    ).toBe(
      'The server rolled back the transaction when statement 3 failed: statement 2 is not kept.',
    )
    expect(transactionNote(end({ transaction: 'rolled-back', by: 'server', stoppedAt: 4 }))).toBe(
      'The server rolled back the transaction when statement 4 failed.',
    )
    expect(
      transactionNote(
        end({
          why: 'done',
          ran: 3,
          transaction: 'rolled-back',
          by: 'server',
          since: 1,
          error: 'insert or update on table "c" violates foreign key constraint "c_pid_fkey"',
        }),
      ),
    ).toBe(
      'The server refused the COMMIT at the end and rolled the transaction back: statements 1 to 3 are not kept. (insert or update on table "c" violates foreign key constraint "c_pid_fkey")',
    )
  })

  it('says only that it is not known what was kept, with why where there is a why', () => {
    expect(transactionNote(end({ transaction: 'unknown' }))).toBe(
      'Whether the transaction the statements left open was kept is not known.',
    )
    expect(transactionNote(end({ transaction: 'unknown', error: 'Connection lost' }))).toBe(
      'Whether the transaction the statements left open was kept is not known. (Connection lost)',
    )
  })
})

describe('what a run stopped between two statements says', () => {
  it('says what stopped it, and before which statement', () => {
    expect(stopNote('canceled', 81)).toBe('Canceled before statement 81.')
    expect(stopNote('time', 5)).toBe('Stopped before statement 5: the Go reached its time limit.')
    expect(stopNote('closed', 2)).toBe('Stopped before statement 2: the tool was closed.')
  })
})

describe('the rows a Go a statement at a time keeps', () => {
  it('keeps ten times the row limit in all, as the server does, and past it a result’s count alone', () => {
    const keep = rowBudget(4)
    const rows = (n: number) => Array.from({ length: n }, (_, i) => [String(i)])
    const result = (n: number): QueryResult => ({
      columns: [{ name: 'i', type: 'int' }],
      rows: rows(n),
      truncated: n === 4,
      durationMs: 1,
      command: 'SELECT',
      affectedRows: null,
    })
    const kept = [4, ...Array(11).fill(4)].map((n) => keep(result(n)))
    expect(kept.map((r) => [r.kept, r.rowCount, r.rows.length])).toEqual([
      ...Array(10).fill([true, 4, 4]),
      [false, 4, 0],
      [false, 4, 0],
    ])
    // A smaller one that still fits is kept, as on the server.
    const small = rowBudget(4)
    expect([39, 2, 1].map((n) => small(result(n)).kept)).toEqual([true, false, true])
  })
})

describe('what one Go takes', () => {
  it('is what the server takes: 1,000 statements and 4 MiB', () => {
    expect(GO_LIMITS).toEqual({ statements: SCRIPT_MAX_STATEMENTS, bytes: SCRIPT_MAX_BYTES })
  })

  it('says why a Go is too big for one run, counting bytes as UTF-8', () => {
    expect(tooBig(Array(1_000).fill(statement('SELECT 1')))).toBeNull()
    expect(tooBig(Array(1_001).fill(statement('SELECT 1')))).toBe(
      'A Go runs 1,000 statements at most: Import SQL runs more.',
    )
    // Two bytes a character: 2 MiB of them is 4 MiB, and one more is past it.
    expect(tooBig([statement('é'.repeat(2_097_152))])).toBeNull()
    expect(tooBig([statement('é'.repeat(2_097_152)), statement('x')])).toBe(
      'A Go runs 4 MiB of statements at most: Import SQL runs more.',
    )
  })
})
