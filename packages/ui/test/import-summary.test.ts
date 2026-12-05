import { describe, expect, it } from 'vitest'
import type { ImportCheck, TableCount } from '../src/import/check.ts'
import { STATEMENT_KINDS, type StatementKind } from '../src/import/head.ts'
import type { Reread, RunFailure, RunOutcome, RunSkips } from '../src/import/run.ts'
import {
  choiceLine,
  clashes,
  clock,
  closedSentences,
  errorLine,
  keptAfter,
  mayGoOn,
  mayImport,
  missingPrivileges,
  overSentences,
  overTone,
  refusedLine,
  rereadLine,
  resendsLine,
  sameSplit,
  sentAgainLine,
  size,
  splitModeOf,
  took,
  unsentLine,
  unsentWarning,
  type Over,
} from '../src/import/summary.ts'

function table(name: string, counts: Partial<TableCount> = {}): TableCount {
  return { database: null, name, creates: 0, drops: 0, fills: 0, changes: 0, ...counts }
}

function kinds(counts: Partial<Record<StatementKind, number>>): Record<StatementKind, number> {
  return {
    ...(Object.fromEntries(STATEMENT_KINDS.map((kind) => [kind, 0])) as Record<
      StatementKind,
      number
    >),
    ...counts,
  }
}

function check(given: Partial<ImportCheck> = {}): ImportCheck {
  return {
    from: 1,
    statements: 3,
    bytes: 120,
    kinds: kinds({ insert: 3 }),
    tables: [],
    tablesUnlisted: 0,
    leaves: { total: 0, first: [] },
    refused: { total: 0, first: [] },
    modeUnread: { total: 0, first: [] },
    unsent: { total: 0, first: [] },
    readings: [{ from: 1, ...PLAIN, reads: 'alike', database: 'shop' }],
    stopped: null,
    ...given,
  }
}

const PLAIN = { noBackslashEscapes: false, ansiQuotes: false }

function failure(given: Partial<RunFailure>): RunFailure {
  return {
    n: 7,
    error: { errno: 1062, code: '23000', message: 'Duplicate entry' },
    state: 'committed',
    done: 6,
    pauseMs: 120_000,
    canGoOn: true,
    ...given,
  }
}

describe('what a file clashes with in the chosen database', () => {
  it('is a table it makes that is there already, and one it drops', () => {
    const found = clashes(
      [
        table('orders', { creates: 1, fills: 4 }),
        table('users', { drops: 1, creates: 1 }),
        table('logs', { drops: 1 }),
        table('new_here', { creates: 1 }),
        table('filled_only', { fills: 2 }),
      ],
      ['orders', 'users', 'logs', 'filled_only', 'untouched'],
    )
    expect(found).toEqual({
      total: 3,
      first: [
        { name: 'orders', what: 'exists' },
        { name: 'users', what: 'replaced' },
        { name: 'logs', what: 'dropped' },
      ],
    })
  })

  it('is none for a table of the same name in another database', () => {
    const found = clashes([table('orders', { database: 'other', creates: 1 })], ['orders'])
    expect(found).toEqual({ total: 0, first: [] })
  })

  it('compares a table’s name as it is shown: the file’s was made fit to show', () => {
    // The check replaced the zero-width space in the file's name; the server's still has it.
    const found = clashes([table('or�ders', { drops: 1 })], ['or​ders', 'orders'])
    expect(found.first).toEqual([{ name: 'or�ders', what: 'dropped' }])
  })

  it('takes a name for no other thing an object has: __proto__, constructor', () => {
    const found = clashes(
      [table('__proto__', { creates: 1 }), table('constructor', { drops: 1 })],
      [],
    )
    expect(found).toEqual({ total: 0, first: [] })
  })

  it('lists the first 100 and counts the rest', () => {
    const names = Array.from({ length: 150 }, (_, i) => `t${i}`)
    const found = clashes(
      names.map((name) => table(name, { drops: 1 })),
      names,
    )
    expect(found.total).toBe(150)
    expect(found.first).toHaveLength(100)
    expect(found.first[99]).toEqual({ name: 't99', what: 'dropped' })
  })
})

describe('what the login may not run', () => {
  it('is each privilege the file’s statements need and the grants don’t have', () => {
    const missing = missingPrivileges(
      kinds({
        'create-table': 2,
        'alter-table': 3,
        'drop-table': 1,
        truncate: 1,
        insert: 40,
        'lock-tables': 2,
        'create-trigger': 1,
      }),
      ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    )
    expect(missing).toEqual([
      { privilege: 'CREATE', statements: 2 },
      { privilege: 'DROP', statements: 2 },
      { privilege: 'ALTER', statements: 3 },
      { privilege: 'LOCK TABLES', statements: 2 },
      { privilege: 'TRIGGER', statements: 1 },
    ])
  })

  it('is nothing when the login has every privilege by name, or ALL PRIVILEGES', () => {
    const file = kinds({ 'create-table': 1, 'create-view': 1, 'create-procedure': 1, replace: 1 })
    expect(missingPrivileges(file, ['ALL PRIVILEGES'])).toEqual([])
    expect(
      missingPrivileges(file, ['CREATE', 'CREATE ROUTINE', 'CREATE VIEW', 'DELETE', 'INSERT']),
    ).toEqual([])
  })

  it('counts a statement under each privilege it needs: REPLACE inserts and deletes', () => {
    expect(missingPrivileges(kinds({ replace: 5, insert: 1 }), ['SELECT'])).toEqual([
      { privilege: 'INSERT', statements: 6 },
      { privilege: 'DELETE', statements: 5 },
    ])
  })

  it('is INDEX for an index made or dropped with a statement of its own', () => {
    expect(
      missingPrivileges(kinds({ 'create-index': 2, 'drop-index': 1 }), ['ALTER', 'CREATE']),
    ).toEqual([{ privilege: 'INDEX', statements: 3 }])
  })

  it('is not said when the grants couldn’t be read, and for kinds that need none here', () => {
    expect(missingPrivileges(kinds({ 'create-table': 1 }), null)).toBeNull()
    expect(
      missingPrivileges(kinds({ set: 3, 'start-transaction': 1, commit: 1, other: 9 }), []),
    ).toEqual([])
  })
})

describe('whether the import may start', () => {
  const ready = { check: check(), agreed: false, typed: 'shop', database: 'shop' }

  it('may, once the database’s name is typed as it is', () => {
    expect(mayImport(ready)).toBe(true)
    expect(mayImport({ ...ready, typed: 'Shop' })).toBe(false)
    expect(mayImport({ ...ready, typed: 'shop ' })).toBe(false)
    expect(mayImport({ ...ready, typed: '' })).toBe(false)
  })

  it('may not for a file the check stopped in, or with a statement an import doesn’t run', () => {
    const stopped = check({ stopped: { n: 2, line: 4, message: 'It ends inside a string.' } })
    expect(mayImport({ ...ready, check: stopped })).toBe(false)
    const xa = check({ refused: { total: 1, first: [{ n: 1, line: 1, message: 'XA' }] } })
    expect(mayImport({ ...ready, check: xa })).toBe(false)
  })

  it('may not for a file with no statement', () => {
    expect(mayImport({ ...ready, check: check({ statements: 0 }) })).toBe(false)
  })

  it('may not until the statements that leave the database are agreed to', () => {
    const leaves = check({
      leaves: { total: 1, first: [{ n: 1, line: 1, head: 'USE other', kind: 'use' }] },
    })
    expect(mayImport({ ...ready, check: leaves })).toBe(false)
    expect(mayImport({ ...ready, check: leaves, agreed: true })).toBe(true)
  })
})

describe('what is kept after a statement failed', () => {
  it('is everything before it, when nothing is open', () => {
    expect(keptAfter(failure({ state: 'committed' }))).toBe('What ran before statement 7 is kept.')
  })

  it('says what is in the file’s open transaction, and since which statement', () => {
    // A plain INSERT can't commit it.
    expect(keptAfter(failure({ state: 'uncommitted', since: 4 }))).toBe(
      'What ran from statement 4 on isn’t undone: it is in the file’s open transaction, not yet committed. What ran before statement 4 is kept.',
    )
  })

  it('says a failed statement of a kind that commits first may have committed that transaction', () => {
    // Never called undone, and not called uncommitted for sure either.
    expect(keptAfter(failure({ state: 'uncommitted', since: 4, mayCommit: true }))).toBe(
      'What ran from statement 4 on isn’t undone: it is in the file’s open transaction, not yet committed, unless statement 7 committed it before it failed. What ran before statement 4 is kept.',
    )
  })

  it('says of a statement that was not sent that nothing it did is in doubt: it did nothing', () => {
    const unsent = { errno: 1235, code: '42000', message: 'Not sent.', unsent: true as const }
    expect(
      keptAfter(failure({ state: 'uncommitted', since: 4, mayCommit: true, error: unsent })),
    ).toBe(
      'What ran from statement 4 on isn’t undone: it is in the file’s open transaction, not yet committed. What ran before statement 4 is kept.',
    )
    expect(keptAfter(failure({ state: 'committed', error: unsent }))).toBe(
      'What ran before statement 7 is kept.',
    )
  })

  it('calls a rollback undone when the server didn’t say from where, too', () => {
    expect(keptAfter(failure({ state: 'rolled-back' }))).toBe(
      'The server rolled the file’s transaction back: what ran in it is undone.',
    )
  })

  it('never calls a rollback kept: it says what was undone, and what trying again runs', () => {
    const said = keptAfter(failure({ state: 'rolled-back', since: 1_204, done: 1_203, n: 1_300 }))
    expect(said).toBe(
      'The server rolled the file’s transaction back: what ran from statement 1,204 on is undone, and what ran before it is kept. Trying again runs the file again from statement 1,204. Two things that can’t be put back that way: rows those statements put into tables without transactions (MyISAM, Aria), which the server kept, and user variables they set other than with SET.',
    )
    expect(said).not.toMatch(/ is kept\.$/)
  })

  it('offers no second try where the import can only be stopped: a dump that is one transaction, its text no longer held', () => {
    // START TRANSACTION is statement 2 of a 334 MB phpMyAdmin export; a deadlock came at 250,000.
    const said = keptAfter(
      failure({ state: 'rolled-back', since: 2, done: 1, n: 250_000, canGoOn: false }),
    )
    expect(said).toBe(
      'The server rolled the file’s transaction back: what ran from statement 2 on is undone, and what ran before it is kept. Not undone with it: rows those statements put into tables without transactions (MyISAM, Aria), which the server kept.',
    )
    // The notice beside it says the import can only be stopped.
    expect(said).not.toMatch(/again/i)
  })

  it('says it isn’t known what was kept, of a transaction the failed statement itself may have ended', () => {
    // The server ends such an import; should one ever wait for a choice, nothing is called kept.
    const said = keptAfter(failure({ state: 'unknown', since: 5, done: 4, n: 9, canGoOn: false }))
    expect(said).toBe(
      'Statement 9 failed inside a transaction the file had opened at statement 5, and the server can’t tell what became of that transaction. Whether statements 5 to 8 were kept is not known: look at the tables before importing again.',
    )
    expect(said).not.toMatch(/try|skip|rolled|undone|gone/i)
  })
})

describe('a statement the import refused without sending it', () => {
  const tooLong = {
    errno: 1153,
    code: '08S01',
    message:
      'The statement is 5000000 bytes, and this server takes 4194300 at most in one statement (its max_allowed_packet is 4194304).',
    unsent: true as const,
  }
  const misread = {
    errno: 1235,
    code: '42000',
    message:
      'The statement holds text beyond ASCII, and the session reads statements as gbk, as the file set it.',
    unsent: true as const,
  }

  it('is said to have been not sent, where a statement the server refused failed', () => {
    expect(refusedLine(failure({ n: 12, line: 30, error: misread }))).toBe(
      'Statement 12, on line 30 of the file, was not sent.',
    )
    expect(refusedLine(failure({ n: 12, error: misread }))).toBe('Statement 12 was not sent.')
    expect(refusedLine(failure({ n: 12, line: 30 }))).toBe(
      'Statement 12, on line 30 of the file, failed.',
    )
  })

  it('says why, as its error has it, and what can be done: a statement longer than the server takes', () => {
    expect(unsentLine(tooLong)).toBe(
      'It is longer than the server takes in one statement, so nothing of it reached the server, and nothing changed. Trying it again is refused the same way. To import it, raise the server’s max_allowed_packet and import the file again, or split the statement in the file.',
    )
  })

  it('says why, as its error has it, and what can be done: a character set the server would read it in otherwise', () => {
    expect(unsentLine(misread)).toBe(
      'The file set a character set in which the server would read this statement otherwise than this import checked it, so nothing of it reached the server, and nothing changed. Trying it again is refused the same way. To import it, have the file set utf8mb4 (SET NAMES utf8mb4) in place of that set, and import the file again.',
    )
  })

  it('says only that nothing reached the server, for a refusal of another number', () => {
    expect(unsentLine({ ...misread, errno: 1000 })).toBe(
      'Nothing of it reached the server, and nothing changed.',
    )
  })

  it('is said to have been not sent when the import closed on it', () => {
    expect(
      closedSentences({
        type: 'closed',
        state: 'ended',
        done: 11,
        failure: {
          n: 12,
          error: { ...misread, message: 'ERROR 1235 (42000)' },
          state: 'committed',
        },
      }),
    ).toEqual([
      'The server closed the import after statement 11.',
      'Statement 12 was not sent: ERROR 1235 (42000)',
    ])
  })
})

describe('what the check says of statements the import will refuse unsent', () => {
  const first = { n: 4, line: 9, head: "INSERT INTO t VALUES ('中')", set: 'gbk', setBy: 2 }

  it('names the first, the set and where the file set it, and says what to do', () => {
    expect(unsentWarning({ total: 1, first: [first] })).toBe(
      'Statement 4, on line 9, will be refused and not sent: statement 2 sets the character set gbk, in which the server would read text beyond ASCII otherwise than this check did, and statement 4 holds such text. Have the file set utf8mb4 (SET NAMES utf8mb4) instead.',
    )
  })

  it('counts the others', () => {
    expect(unsentWarning({ total: 3, first: [first] })).toMatch(
      /^Statement 4, on line 9, and 2 more will be refused and not sent: /,
    )
  })

  it('says the session read statements in that set already, when the check began after it was set', () => {
    const before = { n: first.n, line: first.line, head: first.head, set: first.set }
    expect(unsentWarning({ total: 1, first: [before] })).toMatch(
      /^Statement 4, on line 9, will be refused and not sent: the session reads statements in the character set gbk already, in which /,
    )
  })

  it('says that nothing is sent after swe7', () => {
    expect(unsentWarning({ total: 8, first: [{ ...first, set: 'swe7' }] })).toBe(
      'Statement 4, on line 9, and 7 more will be refused and not sent: statement 2 sets the character set swe7, in which the server would read even ASCII otherwise than this check did, so the import sends no statement after it. Have the file set utf8mb4 (SET NAMES utf8mb4) instead.',
    )
  })
})

describe('the rest of a file, checked again where the server reads it otherwise', () => {
  const reread: Reread = {
    from: 3,
    point: { statements: 2, offset: 40, line: 3, delimiter: ';' },
    session: { ...PLAIN, ansiQuotes: true, characterSet: 'utf8mb4', database: 'shop' },
    assumed: { ...PLAIN, reads: 'alike', database: 'shop' },
    pauseMs: 120_000,
  }

  it('says the statement was skipped that the check read on from as if it ran, and what differs', () => {
    expect(rereadLine({ ...reread, skipped: 2 })).toBe(
      'Statement 2 was skipped, and the check had read the statements after it as if it had run: the server’s session reads them otherwise. Now its sql_mode has ANSI_QUOTES, where the check took neither NO_BACKSLASH_ESCAPES nor ANSI_QUOTES. So nothing more was sent, and the rest of the file, from statement 3, was checked again as that session reads it. Read what it holds now: the import goes on only when you choose to go on.',
    )
  })

  it('says the server reads it otherwise, by its character set and its database, each cleaned to show', () => {
    const line = rereadLine({
      ...reread,
      session: { ...PLAIN, characterSet: 'gbk', database: 'o\u202eth' },
    })
    expect(line).toMatch(
      /^The server’s session reads the file from statement 3 on otherwise than the check took it to\. Now it reads statements as gbk, in which the import sends only statements that are all ASCII, where the check took a character set which reads the file’s text as it was checked; it has o\ufffdth selected, where the check took shop\. /,
    )
    expect(
      rereadLine({ ...reread, session: { ...reread.session, ...PLAIN, database: null } }),
    ).toContain('it has no database selected, where the check took shop')
  })

  it('may be gone on with only when it was read whole, holds nothing refused, and what leaves the database was agreed to', () => {
    expect(mayGoOn(check(), false, false)).toBe(true)
    const leaves = check({ leaves: { total: 1, first: [] } })
    expect(mayGoOn(leaves, false, false)).toBe(false)
    expect(mayGoOn(leaves, true, false)).toBe(true)
    // The session is in another database than the chosen one: that is agreed to too.
    expect(mayGoOn(check(), false, true)).toBe(false)
    expect(mayGoOn(check(), true, true)).toBe(true)
    const stopped = { n: 4, line: 4, message: 'never closed' }
    expect(mayGoOn(check({ stopped }), true, false)).toBe(false)
    expect(mayGoOn(check({ refused: { total: 1, first: [stopped] } }), true, false)).toBe(false)
  })
})

describe('what there is to choose after a failure', () => {
  it('is to try again, skip or stop, with how long the server waits for the choice', () => {
    expect(choiceLine({ canGoOn: true }, 119_400)).toBe(
      'Try it again, skip it and go on, or stop. The server waits 2:00 for the choice, then closes the import: its connection may hold locks on a live database.',
    )
  })

  it('is only to stop, where the import can’t go on: the countdown says so, and offers nothing', () => {
    const said = choiceLine({ canGoOn: false }, 61_000)
    expect(said).toBe(
      'The server waits 1:01, then closes the import itself: its connection may hold locks on a live database.',
    )
    expect(said).not.toMatch(/try|skip|choice/i)
    expect(choiceLine({ canGoOn: false }, -5)).toContain('waits 0:00,')
  })

  it('names the statements skipped before that going on sends again', () => {
    expect(resendsLine([4])).toBe(
      'Statement 4 was skipped before. The server rolled back the transaction it was in, and no longer takes it as one to skip: trying again, or skipping this one, sends it again.',
    )
    expect(resendsLine([4, 6, 1_009])).toBe(
      'Statements 4, 6 and 1,009 were skipped before. The server rolled back the transaction they were in, and no longer takes them as ones to skip: trying again, or skipping this one, sends them again.',
    )
    // Ten by number at the most, then how many more.
    expect(resendsLine(Array.from({ length: 12 }, (_, i) => i + 1))).toMatch(
      /^Statements 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more were skipped before\./,
    )
  })
})

/**
 * What the dialog knows when an import is over, with nothing said yet of how it ended: nothing
 * left out, unless the outcome says so.
 */
function over(outcome: RunOutcome & Partial<RunSkips>, given: Partial<Over> = {}): Over {
  return {
    outcome: { leftOut: 0, ...outcome },
    total: 6_592,
    affected: 12,
    warnings: 0,
    tookMs: 1_200,
    expired: false,
    waited: null,
    ...given,
  }
}

describe('how an import ended', () => {
  it('says how much was imported, when the file ran to its end and nothing was open', () => {
    const ended = { done: 9, rolledBack: false }
    expect(overSentences(over({ type: 'finished', ended }))).toEqual([
      'Imported 9 statements in 1.2 s: 12 rows changed, 0 warnings.',
    ])
    expect(overSentences(over({ type: 'finished', ended, leftOut: 1 }, { warnings: 2 }))).toEqual([
      'Imported 8 statements in 1.2 s: 12 rows changed, 2 warnings, 1 statement skipped.',
    ])
    expect(overTone({ type: 'finished', ended })).toBe('success')
  })

  // Skip was chosen for statements 4 and 6, inside a transaction a deadlock at 8 then undid.
  // Trying again sent the transaction again from its first statement, 4 and 6 with it.
  it('counts as skipped what the server left out, never what was chosen, and names what ran after all', () => {
    const ended = { done: 9, rolledBack: false }
    expect(overSentences(over({ type: 'finished', ended, leftOut: 0, sentAgain: [4, 6] }))).toEqual(
      [
        'Imported 9 statements in 1.2 s: 12 rows changed, 0 warnings.',
        'Statements 4 and 6 were skipped at first, and ran after all: they were sent again with the transaction the server rolled back.',
      ],
    )
    expect(overSentences(over({ type: 'finished', ended, leftOut: 2, sentAgain: [4] }))).toEqual([
      'Imported 7 statements in 1.2 s: 12 rows changed, 0 warnings, 2 statements skipped.',
      'Statement 4 was skipped at first, and ran after all: it was sent again with the transaction the server rolled back.',
    ])
    // However the import ended.
    const closed: RunOutcome & RunSkips = { type: 'closed', state: 'lost', done: 5, leftOut: 0 }
    expect(overSentences(over({ ...closed, sentAgain: [4] })).at(-1)).toBe(sentAgainLine([4]))
    const stopped: RunOutcome = { type: 'stopped', ended: { done: 5, rolledBack: false } }
    expect(overSentences(over({ ...stopped, sentAgain: [4] }))).toEqual([
      'Stopped after statement 5 of 6,592. What ran stays.',
      sentAgainLine([4]),
    ])
  })

  it('says a transaction the file left open was rolled back, as the mysql client does, and calls none of it imported', () => {
    const outcome: RunOutcome = { type: 'finished', ended: { done: 9, rolledBack: true, since: 3 } }
    const said = overSentences(over(outcome))
    expect(said).toEqual([
      'Ran 9 statements in 1.2 s: 0 warnings. Not all of what they did is kept.',
      'What ran before statement 3 stays.',
      'The file left a transaction open from statement 3: it was rolled back, as the mysql client does at the end of a file, and what statements 3 to 9 did in it is undone.',
      'The statements reported 12 rows changed, those undone among them.',
    ])
    expect(said.join(' ')).not.toMatch(/Imported|What ran stays/)
    // Not the green of an import that is all there.
    expect(overTone(outcome)).toBe('warning')
  })

  it('says so of a rollback the server gave no first statement for, and of one from the file’s first', () => {
    expect(
      overSentences(
        over({ type: 'finished', ended: { done: 9, rolledBack: true } }, { affected: 0 }),
      ),
    ).toEqual([
      'Ran 9 statements in 1.2 s: 0 warnings. Not all of what they did is kept.',
      'The file left a transaction open: it was rolled back, as the mysql client does at the end of a file, and what ran in it is undone.',
    ])
    // Nothing ran before the file's first statement: nothing is said to stay.
    expect(
      overSentences(over({ type: 'stopped', ended: { done: 1, rolledBack: true, since: 1 } })),
    ).toEqual([
      'Stopped after statement 1 of 6,592.',
      'The file had a transaction open from statement 1: it was rolled back, and what statement 1 did in it is undone.',
    ])
  })

  it('says what ran stays after a stop with nothing open, and names a statement in doubt', () => {
    const outcome: RunOutcome = { type: 'stopped', ended: { done: 2_999, rolledBack: false } }
    expect(overSentences(over(outcome))).toEqual([
      'Stopped after statement 2,999 of 6,592. What ran stays.',
    ])
    expect(
      overSentences(over({ type: 'stopped', ended: { done: 9, rolledBack: false, doubt: 10 } })),
    ).toEqual([
      'Stopped after statement 9 of 6,592. What ran stays.',
      'Statement 10 was running and would not stop: whether it finished isn’t known.',
    ])
    expect(overSentences(over(outcome, { expired: true }))[0]).toBe(
      'No choice was made in time, so the import was closed. Stopped after statement 2,999 of 6,592. What ran stays.',
    )
    expect(overTone(outcome)).toBe('warning')
  })

  it('says the time ran out, not that no choice was made, when stopping was all there was to choose', () => {
    const waited = failure({
      n: 250_000,
      state: 'rolled-back',
      since: 2,
      done: 1,
      canGoOn: false,
    })
    const outcome: RunOutcome = { type: 'stopped', ended: { done: 1, rolledBack: false } }
    const said = overSentences(over(outcome, { expired: true, waited }))
    expect(said[0]).toBe(
      'The import was closed when the time for it ran out. Stopped after statement 1 of 6,592.',
    )
    expect(said.join(' ')).not.toContain('No choice')
    // With a choice to make, it says none was made; and nothing of time when it was stopped by hand.
    expect(
      overSentences(over(outcome, { expired: true, waited: { ...waited, canGoOn: true } }))[0],
    ).toBe(
      'No choice was made in time, so the import was closed. Stopped after statement 1 of 6,592.',
    )
    expect(overSentences(over(outcome, { waited }))[0]).toBe('Stopped after statement 1 of 6,592.')
  })

  it('never calls a transaction kept that a stop rolled back: a dump that is one transaction, stopped partway', () => {
    // START TRANSACTION is statement 2 of a phpMyAdmin data-only export; Stop came at 3,000.
    const outcome: RunOutcome = {
      type: 'stopped',
      ended: { done: 2_999, rolledBack: true, since: 2 },
    }
    const said = overSentences(over(outcome))
    expect(said).toEqual([
      'Stopped after statement 2,999 of 6,592.',
      'What ran before statement 2 stays.',
      'The file had a transaction open from statement 2: it was rolled back, and what statements 2 to 2,999 did in it is undone.',
    ])
    expect(said.join(' ')).not.toContain('What ran stays')
    // The mysql client rolls back at a file's end, and this was no end of a file.
    expect(said.join(' ')).not.toContain('mysql client')
  })

  it('says nothing ran to stay when it was stopped before its first statement was done', () => {
    expect(overSentences(over({ type: 'stopped', ended: { done: 0, rolledBack: false } }))).toEqual(
      ['Stopped before statement 1 of 6,592 was done.'],
    )
  })

  it('still says what the server had rolled back, when it is stopped at the failure that undid it', () => {
    // Statement 1,300 hit a deadlock: the server undid 1,204 to 1,299 and is back at 1,203.
    const waited = failure({ n: 1_300, state: 'rolled-back', since: 1_204, done: 1_203 })
    const outcome: RunOutcome = { type: 'stopped', ended: { done: 1_203, rolledBack: false } }
    const said = overSentences(over(outcome, { waited }))
    expect(said).toEqual([
      'Stopped after statement 1,203 of 6,592.',
      'When statement 1,300 failed, the server rolled the file’s open transaction back: what ran in it is undone. It was open from statement 1,204 at the earliest, and what ran before that stays.',
    ])
    expect(said.join(' ')).not.toContain('What ran stays')
    // A failure that undid nothing leaves what ran: so does one the import went on from.
    expect(overSentences(over(outcome, { waited: failure({ n: 1_204, done: 1_203 }) }))).toEqual([
      'Stopped after statement 1,203 of 6,592. What ran stays.',
    ])
  })

  it('never calls a transaction kept that the end of a file it can’t read on rolled back', () => {
    const unreadable = { type: 'unreadable', message: 'A string never ends.' } as const
    expect(
      overSentences(
        over({
          ...unreadable,
          statement: 41,
          line: 97,
          ended: { done: 40, rolledBack: true, since: 12 },
        }),
      ),
    ).toEqual([
      'The file can’t be read on at statement 41, line 97: A string never ends.',
      'The import was closed after statement 40.',
      'What ran before statement 12 stays.',
      'The file had a transaction open from statement 12: it was rolled back, and what statements 12 to 40 did in it is undone.',
    ])
    expect(overSentences(over({ ...unreadable, ended: { done: 40, rolledBack: false } }))).toEqual([
      'The file can’t be read on: A string never ends.',
      'The import was closed after statement 40. What ran stays.',
    ])
    expect(overTone({ ...unreadable, ended: { done: 40, rolledBack: false } })).toBe('error')
  })

  it('says of an import the server closed on a failure that its transaction was rolled back', () => {
    // As the runner makes it of a `failed` line with `ended`: back before the transaction.
    const closed: RunOutcome & { type: 'closed' } = {
      type: 'closed',
      state: 'ended',
      done: 4,
      since: 5,
      failure: {
        n: 7,
        error: { errno: 1213, code: '40001', message: 'Deadlock found' },
        state: 'rolled-back',
      },
    }
    // Not "after statement 4": a server that closes the import there may only know the earliest
    // statement the transaction can have begun at, and statements after it may be committed.
    expect(closedSentences(closed)).toEqual([
      'The server closed the import after statement 7 failed.',
      'Statement 7 failed: ERROR 1213 (40001): Deadlock found',
      'When statement 7 failed, the server rolled the file’s open transaction back: what ran in it is undone. It was open from statement 5 at the earliest, and what ran before that stays.',
    ])
    expect(overSentences(over(closed))).toEqual(closedSentences(closed))
    expect(overTone(closed)).toBe('error')
    // The server said no first statement for it: none is named.
    expect(closedSentences({ ...closed, since: undefined }).at(-1)).toBe(
      'When statement 7 failed, the server rolled the file’s open transaction back: what ran in it is undone.',
    )
  })

  it('says it isn’t known what was kept, when the failed statement may have ended the file’s transaction either way', () => {
    // A CALL at statement 9, inside the transaction statement 5 opened: it may have committed.
    const closed: RunOutcome & { type: 'closed' } = {
      type: 'closed',
      state: 'ended',
      done: 4,
      since: 5,
      failure: {
        n: 9,
        error: { errno: 1644, code: '45000', message: 'No stock' },
        state: 'unknown',
      },
    }
    const said = closedSentences(closed)
    expect(said).toEqual([
      'The server closed the import when statement 9 failed.',
      'Statement 9 failed: ERROR 1644 (45000): No stock',
      'Statement 9 failed inside a transaction the file had opened at statement 5, and the server can’t tell what became of that transaction. Whether statements 5 to 8 were kept is not known: look at the tables before importing again.',
    ])
    // Neither kept nor undone is claimed, and nothing is offered: the import is over.
    expect(said.join(' ')).not.toMatch(/try|skip|stays|undone|rolled|gone|after statement 4/i)
    expect(overSentences(over(closed))).toEqual(said)
    expect(overTone(closed)).toBe('error')
    // One statement before it in the transaction, then none, then no first statement said.
    expect(closedSentences({ ...closed, done: 7, since: 8 }).at(-1)).toBe(
      'Statement 9 failed inside a transaction the file had opened at statement 8, and the server can’t tell what became of that transaction. Whether statement 8 was kept is not known: look at the tables before importing again.',
    )
    expect(closedSentences({ ...closed, done: 8, since: 9 }).at(-1)).toBe(
      'Statement 9 failed inside a transaction the file had opened at statement 9, and the server can’t tell what became of that transaction. Whether what ran in it was kept is not known: look at the tables before importing again.',
    )
    expect(closedSentences({ ...closed, since: undefined }).at(-1)).toBe(
      'Statement 9 failed inside a transaction the file had opened, and the server can’t tell what became of that transaction. Whether what ran in it was kept is not known: look at the tables before importing again.',
    )
    // A transaction open after it, which the import's end rolled back, may be another one: the
    // same is said, and no rollback of the file's own transaction is claimed.
    expect(closedSentences({ ...closed, rolledBack: true })).toEqual(said)
  })

  it('says of an import the server closed with a transaction open that it was rolled back', () => {
    // Nobody chose after statement 7 failed inside the transaction that statement 5 opened.
    expect(
      closedSentences({
        type: 'closed',
        state: 'ended',
        done: 6,
        rolledBack: true,
        since: 5,
        failure: failure({ state: 'uncommitted' }),
      }),
    ).toEqual([
      'The server closed the import after statement 6.',
      'Statement 7 failed: ERROR 1062 (23000): Duplicate entry',
      'What ran before statement 5 stays.',
      'The file had a transaction open from statement 5: it was rolled back, and what statements 5 to 6 did in it is undone.',
    ])
  })

  it('says of a lost connection which statement is in doubt', () => {
    expect(closedSentences({ type: 'closed', state: 'lost', done: 0, doubt: 1 })).toEqual([
      'The server lost the import’s connection to the database before any statement was done. What a transaction held open is undone.',
      'Statement 1 was running then: whether it finished isn’t known.',
    ])
    expect(closedSentences({ type: 'closed', state: 'lost', done: 12 })).toEqual([
      'The server lost the import’s connection to the database after statement 12. What a transaction held open is undone.',
    ])
  })
})

describe('the server’s error, as it is shown', () => {
  it('is written as the mysql client prints it', () => {
    expect(errorLine({ errno: 1062, code: '23000', message: 'Duplicate entry' })).toBe(
      'ERROR 1062 (23000): Duplicate entry',
    )
  })

  it('is its numbers once, when the numbers are all the server kept of it', () => {
    expect(errorLine({ errno: 1062, code: '23000', message: 'ERROR 1062 (23000)' })).toBe(
      'ERROR 1062 (23000)',
    )
  })
})

describe('how a session reads strings, by its sql_mode as the server writes it', () => {
  it('is plain for the servers’ own defaults, and for none', () => {
    const plain = { noBackslashEscapes: false, ansiQuotes: false }
    expect(splitModeOf('')).toEqual(plain)
    expect(
      splitModeOf('STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'),
    ).toEqual(plain)
  })

  it('has each of the two when its name is one of the modes, in any case', () => {
    expect(splitModeOf('REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ANSI')).toEqual({
      noBackslashEscapes: false,
      ansiQuotes: true,
    })
    expect(splitModeOf('no_backslash_escapes')).toEqual({
      noBackslashEscapes: true,
      ansiQuotes: false,
    })
    expect(splitModeOf('ANSI_QUOTES,NO_BACKSLASH_ESCAPES')).toEqual({
      noBackslashEscapes: true,
      ansiQuotes: true,
    })
  })

  it('takes no mode for one whose name only holds one of the two', () => {
    expect(splitModeOf('ANSI,XANSI_QUOTES,NO_BACKSLASH_ESCAPES_X')).toEqual({
      noBackslashEscapes: false,
      ansiQuotes: false,
    })
  })
})

describe('whether the file was checked as the session reads strings', () => {
  it('is so only when both things in sql_mode are the same', () => {
    const plain = { noBackslashEscapes: false, ansiQuotes: false }
    expect(sameSplit(plain, { ...plain })).toBe(true)
    expect(sameSplit(plain, { noBackslashEscapes: true, ansiQuotes: false })).toBe(false)
    expect(sameSplit(plain, { noBackslashEscapes: false, ansiQuotes: true })).toBe(false)
  })
})

describe('numbers as the dialog shows them', () => {
  it('shows a length in the unit that fits it: megabytes to one place', () => {
    expect(size(0)).toBe('0 B')
    expect(size(1_023)).toBe('1023 B')
    expect(size(1_024)).toBe('1 KB')
    expect(size(52_429)).toBe('51 KB')
    expect(size(1_572_864)).toBe('1.5 MB')
    expect(size(350_224_384)).toBe('334 MB')
    expect(size(5_368_709_120)).toBe('5,120 MB')
  })

  it('shows a countdown as minutes and seconds, never below zero', () => {
    expect(clock(120_000)).toBe('2:00')
    expect(clock(61_001)).toBe('1:02')
    expect(clock(9_000)).toBe('0:09')
    expect(clock(1)).toBe('0:01')
    expect(clock(0)).toBe('0:00')
    expect(clock(-5_000)).toBe('0:00')
  })

  it('shows how long something took in seconds, then minutes, then hours', () => {
    expect(took(400)).toBe('0.4 s')
    expect(took(59_949)).toBe('59.9 s')
    expect(took(60_000)).toBe('1 min 0 s')
    expect(took(754_000)).toBe('12 min 34 s')
    expect(took(3_723_000)).toBe('1 h 2 min')
  })
})
