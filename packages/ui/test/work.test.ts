import { describe, expect, it } from 'vitest'
import { NOTHING_STAGED, stagedReducer } from '../src/edits.ts'
import { lostBy } from '../src/workspace/Dialogs.tsx'
import { createWork, tableKey, whatGoes } from '../src/workspace/work.ts'

/*
 * What would be lost by leaving the workspace or switching its view: each table's staged edits,
 * kept above both views so that a switch finds them again, and the Go runs that a closing editor
 * stops.
 */

const edits = (changes: number) => {
  let staged = NOTHING_STAGED
  for (let i = 0; i < changes; i++) staged = stagedReducer(staged, { type: 'add' })
  return { staged, undo: [] }
}

describe('the work a workspace holds', () => {
  it('keeps each table’s edits apart, whatever the names', () => {
    const work = createWork()
    work.keep(tableKey('a.b', 'c'), edits(1))
    work.keep(tableKey('a', 'b.c'), edits(2))
    work.keep(tableKey('__proto__', 'constructor'), edits(3))
    expect(work.changes()).toBe(6)
    expect(work.staged()).toEqual([
      { schema: 'a.b', table: 'c', changes: 1 },
      { schema: 'a', table: 'b.c', changes: 2 },
      { schema: '__proto__', table: 'constructor', changes: 3 },
    ])
    expect(work.edits(tableKey('a', 'b.c'))?.staged.inserts).toHaveLength(2)
  })

  it('lists no table whose edits were all discarded or committed', () => {
    const work = createWork()
    work.keep(tableKey('shop', 'orders'), { staged: NOTHING_STAGED, undo: [edits(1).staged] })
    expect(work.staged()).toEqual([])
    expect(whatGoes(work, 'leave')).toBeNull()
  })

  it('forgets the edits of what a drop took: those tables, or a database but what it kept', () => {
    const work = createWork()
    for (const [s, t] of [
      ['shop', 'orders'],
      ['shop', 'items'],
      ['depot', 'orders'],
    ]) {
      work.keep(tableKey(s!, t!), edits(1))
    }
    work.forgetClosed({ schema: 'shop', tables: ['orders'] })
    expect(work.staged().map((t) => `${t.schema}.${t.table}`)).toEqual([
      'shop.items',
      'depot.orders',
    ])
    work.forgetClosed({ schema: 'depot', keep: ['orders'] })
    expect(work.changes()).toBe(2)
    work.forgetClosed({ schema: 'shop' })
    expect(work.staged().map((t) => `${t.schema}.${t.table}`)).toEqual(['depot.orders'])
  })

  it('tells its listeners of each change, and no more once they stop', () => {
    const work = createWork()
    let told = 0
    const stop = work.subscribe(() => told++)
    work.keep(tableKey('s', 't'), edits(1))
    work.running('query:1', 'go')
    work.running('query:1', 'go')
    work.running('query:1', null)
    stop()
    work.forget(tableKey('s', 't'))
    expect(told).toBe(3)
  })
})

describe('what a step would lose', () => {
  it('is nothing where nothing is staged and nothing runs', () => {
    expect(whatGoes(createWork(), 'leave')).toBeNull()
    expect(whatGoes(createWork(), 'switch')).toBeNull()
  })

  it('is the staged edits for leaving, and none for a switch, which the other view finds again', () => {
    const work = createWork()
    work.keep(tableKey('shop', 'orders'), edits(2))
    work.keep(tableKey('shop', 'items'), edits(1))
    expect(whatGoes(work, 'leave')).toEqual({ changes: 3, tables: 2, runs: 0, statements: 0 })
    expect(whatGoes(work, 'switch')).toBeNull()
  })

  it('is a running Go for either: its editor closes, and it stops', () => {
    const work = createWork()
    work.running('query:1', 'go')
    expect(whatGoes(work, 'switch')).toEqual({ changes: 0, tables: 0, runs: 1, statements: 0 })
    expect(whatGoes(work, 'leave')).toEqual({ changes: 0, tables: 0, runs: 1, statements: 0 })
  })

  it('is a statement Run statement runs, told apart from a Go', () => {
    const work = createWork()
    work.running('query:1', 'statement')
    expect(whatGoes(work, 'page')).toEqual({ changes: 0, tables: 0, runs: 0, statements: 1 })
    work.running('query:2', 'go')
    expect(whatGoes(work, 'page')).toEqual({ changes: 0, tables: 0, runs: 1, statements: 1 })
    work.running('query:1', null)
    expect(whatGoes(work, 'page')).toEqual({ changes: 0, tables: 0, runs: 1, statements: 0 })
  })

  it('is said in a sentence', () => {
    expect(lostBy({ changes: 1, tables: 1, runs: 0, statements: 0 })).toBe(
      '1 staged change in one table is not committed, and goes.',
    )
    expect(lostBy({ changes: 3, tables: 2, runs: 1, statements: 0 })).toBe(
      '3 staged changes in 2 tables are not committed, and go; a Go runs: it stops, and what it left open is rolled back.',
    )
    expect(lostBy({ changes: 0, tables: 0, runs: 2, statements: 0 })).toBe(
      '2 Go runs run: they stop, and what they left open is rolled back.',
    )
    expect(lostBy({ changes: 0, tables: 0, runs: 0, statements: 1 })).toBe(
      'A statement runs: it stops, and what it left open is rolled back.',
    )
    expect(lostBy({ changes: 0, tables: 0, runs: 1, statements: 2 })).toBe(
      'A Go runs: it stops, and what it left open is rolled back; 2 statements run: they stop, and what they left open is rolled back.',
    )
  })

  it('is said of the page’s runs, and when they stop, before a step that stops none itself', () => {
    expect(
      lostBy({ changes: 0, tables: 0, runs: 1, statements: 0 }, 'if the table is dropped'),
    ).toBe(
      'A Go runs on this page: it stops if the table is dropped, and what it left open is rolled back.',
    )
    expect(
      lostBy({ changes: 0, tables: 0, runs: 2, statements: 1 }, 'if the database is dropped'),
    ).toBe(
      '2 Go runs run on this page: they stop if the database is dropped, and what they left open is rolled back; a statement runs on this page: it stops if the database is dropped, and what it left open is rolled back.',
    )
  })
})
