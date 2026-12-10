import { describe, expect, it } from 'vitest'
import type { TableSummary } from '../src/api.ts'
import type { Tab } from '../src/tabs.ts'
import { heldIn, sidebarSaid } from '../src/workspace/DropDialog.tsx'
import { kindsOf, unlistedAfter } from '../src/workspace/Workspace.tsx'

/*
 * After a drop whose answer was lost, or that the server couldn't read back, what the sidebar
 * lists once it is read again decides: the tabs of what it no longer lists close, item by item,
 * and nothing else does. And what a database still holds after a drop it refused partway, and
 * what closed of it after an answer that was lost, are counted by kind.
 */

const table = (schema: string, name: string, kind = 'table') =>
  ({ schema, name, kind }) as TableSummary
const tab = (schema: string, name: string): Tab => ({
  id: `table:${schema}.${name}`,
  kind: 'table',
  schema,
  table: name,
})
const editor: Tab = { id: 'query:1', kind: 'query', title: 'Query 1', sql: 'SELECT 1' }

describe('the tabs that close after a lost answer', () => {
  const tabs = [tab('shop', 'gone'), tab('shop', 'kept'), tab('depot', 'gone'), editor]

  it('are a table’s or a view’s the sidebar no longer lists, and no other', () => {
    const now = [table('shop', 'kept'), table('depot', 'gone')]
    expect(
      unlistedAfter({ kind: 'table', database: 'shop', name: 'gone' }, tabs, now, [
        'depot',
        'shop',
      ]),
    ).toEqual({ listed: false, tables: ['gone'] })
    expect(
      unlistedAfter({ kind: 'view', database: 'shop', name: 'kept' }, tabs, now, ['depot', 'shop']),
    ).toEqual({ listed: true, tables: [] })
    // Gone, with no tab of it open.
    expect(
      unlistedAfter({ kind: 'table', database: 'shop', name: 'other' }, tabs, now, ['shop']),
    ).toEqual({ listed: false, tables: [] })
  })

  it('are none for a table emptied, whatever the sidebar lists', () => {
    expect(unlistedAfter({ kind: 'empty', database: 'shop', name: 'gone' }, tabs, [], [])).toEqual({
      listed: true,
      tables: [],
    })
  })

  it('are, for a database, each of its items the sidebar no longer lists, or all where it lists the database no more', () => {
    // MariaDB dropped part of it before it refused: `gone` went, `kept` stayed.
    expect(
      unlistedAfter(
        { kind: 'database', database: 'shop' },
        tabs,
        [table('shop', 'kept'), table('depot', 'gone')],
        ['depot', 'shop'],
      ),
    ).toEqual({ listed: true, tables: ['gone'] })
    expect(
      unlistedAfter(
        { kind: 'database', database: 'shop' },
        tabs,
        [table('depot', 'gone')],
        ['depot'],
      ),
    ).toEqual({ listed: false, tables: ['gone', 'kept'] })
    // Where the server lists no schemas, those of its tables are the list.
    expect(
      unlistedAfter(
        { kind: 'database', database: 'shop' },
        tabs,
        [table('shop', 'kept')],
        undefined,
      ),
    ).toEqual({ listed: true, tables: ['gone'] })
  })
})

describe('what a database still holds, by kind', () => {
  const items = (...kinds: ('table' | 'view')[]) =>
    kinds.map((kind, i) => ({ name: `n${i}`, kind }))

  it('counts its tables and its views apart', () => {
    expect(heldIn(items('table'), 1)).toBe('1 table')
    expect(heldIn(items('table', 'table', 'view'), 3)).toBe('2 tables and 1 view')
    expect(heldIn(items('view', 'view'), 2)).toBe('2 views')
    expect(heldIn([], 0)).toBe('no table or view')
  })

  it('counts them together where it lists only the first of them', () => {
    expect(heldIn(items('table', 'view'), 60)).toBe('60 tables and views')
  })
})

describe('the tabs that closed after a lost answer to a database’s drop, as Done says them', () => {
  const said = (...kinds: ('table' | 'view')[]) =>
    sidebarSaid(
      'database',
      'the database',
      { read: true, listed: true, closed: kinds.map((kind) => ({ kind })) },
      true,
    )
  const before = (closed: string) =>
    `The sidebar was read again, and still lists the database, without ${closed}: those tabs closed.`

  it('counts the tables and the views apart', () => {
    expect(said('table', 'view')).toBe(before('1 table and 1 view whose tabs were open'))
    expect(said('view', 'table', 'table')).toBe(before('2 tables and 1 view whose tabs were open'))
    expect(said('table', 'table')).toBe(before('2 tables whose tabs were open'))
    expect(said('view', 'view', 'view')).toBe(before('3 views whose tabs were open'))
  })

  it('names one by its kind', () => {
    expect(said('table')).toBe(
      'The sidebar was read again, and still lists the database, without a table whose tab was open: that tab closed.',
    )
    expect(said('view')).toBe(
      'The sidebar was read again, and still lists the database, without a view whose tab was open: that tab closed.',
    )
    expect(said()).toBe('The sidebar was read again, and still lists the database.')
  })

  it('takes each one’s kind from what the sidebar listed before', () => {
    const listed = [
      table('shop', 'orders'),
      table('shop', 'totals', 'view'),
      table('depot', 'orders', 'view'),
    ]
    expect(kindsOf('shop', ['orders', 'totals', 'unknown'], listed)).toEqual([
      { kind: 'table' },
      { kind: 'view' },
      { kind: 'table' },
    ])
  })
})
