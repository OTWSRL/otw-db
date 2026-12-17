import { describe, expect, it } from 'vitest'
import type { TableSummary } from '../src/api.ts'
import { rowKey, treeKey, treeRows, type TreeInput, type TreeRow } from '../src/classic/tree.ts'

/*
 * Classic view's navigation: every schema (MySQL's databases, empty ones too), the connection's
 * own first, each opened to its tables and views, from the catalog already read. The rows are a
 * flat list a window of which is drawn, so a database of thousands of tables costs what's seen.
 */

const table = (schema: string, name: string, kind = 'table') =>
  ({ schema, name, kind, estimatedRows: null, bytes: null }) as TableSummary

const input = (given: Partial<TreeInput> = {}): TreeInput => ({
  tables: [
    table('shop', 'orders'),
    table('shop', 'best_sellers', 'view'),
    table('shop', 'customers'),
    table('depot', 'crates'),
  ],
  schemas: ['archive', 'depot', 'shop'],
  first: 'shop',
  expanded: new Set(),
  filter: '',
  offersNew: false,
  makesTablesIn: new Set(),
  ...given,
})

const said = (rows: readonly TreeRow[]) =>
  rows.map((row) =>
    row.kind === 'item'
      ? `  ${row.table.name}`
      : row.kind === 'schema'
        ? `${row.expanded ? '▾' : '▸'} ${row.schema}`
        : row.kind === 'new'
          ? `${row.level === 2 ? '  ' : ''}+ New`
          : '  (empty)',
  )

describe('the navigation’s tree', () => {
  it('lists every schema, the connection’s own first, the others in their order', () => {
    expect(said(treeRows(input()))).toEqual(['▸ shop', '▸ archive', '▸ depot'])
    expect(said(treeRows(input({ first: null })))).toEqual(['▸ archive', '▸ depot', '▸ shop'])
    // A first the server doesn't list is not made up.
    expect(said(treeRows(input({ first: 'gone' })))).toEqual(['▸ archive', '▸ depot', '▸ shop'])
  })

  it('opens a schema to its tables, then its views, each kind in the catalog’s order', () => {
    expect(said(treeRows(input({ expanded: new Set(['shop']) })))).toEqual([
      '▾ shop',
      '  orders',
      '  customers',
      '  best_sellers',
      '▸ archive',
      '▸ depot',
    ])
  })

  it('says an open schema is empty, or offers New at its head where New is offered', () => {
    expect(said(treeRows(input({ expanded: new Set(['archive']) })))).toEqual([
      '▸ shop',
      '▾ archive',
      '  (empty)',
      '▸ depot',
    ])
    expect(
      said(
        treeRows(
          input({
            expanded: new Set(['archive']),
            offersNew: true,
            makesTablesIn: new Set(['archive']),
          }),
        ),
      ),
    ).toEqual(['+ New', '▸ shop', '▾ archive', '  + New', '▸ depot'])
  })

  it('offers New under a schema only where the login may make a table in it', () => {
    const open = new Set(['archive', 'depot'])
    const rows = treeRows(
      input({ expanded: open, offersNew: true, makesTablesIn: new Set(['depot']) }),
    )
    expect(said(rows)).toEqual([
      '+ New',
      '▸ shop',
      '▾ archive',
      '  (empty)',
      '▾ depot',
      '  + New',
      '  crates',
    ])
  })

  it('filters by name, whatever the case: a schema that matches whole, else the items that match, open', () => {
    expect(said(treeRows(input({ filter: 'CUST' })))).toEqual(['▾ shop', '  customers'])
    expect(said(treeRows(input({ filter: 'dep' })))).toEqual(['▸ depot'])
    expect(said(treeRows(input({ filter: 'dep', expanded: new Set(['depot']) })))).toEqual([
      '▾ depot',
      '  crates',
    ])
    expect(said(treeRows(input({ filter: 'zzz' })))).toEqual([])
    // No New while filtering: what shows is what matches.
    expect(said(treeRows(input({ filter: 'o', offersNew: true })))).not.toContain('+ New')
  })

  it('says each row’s level, and where it stands among its siblings', () => {
    const rows = treeRows(
      input({ expanded: new Set(['shop']), offersNew: true, makesTablesIn: new Set(['shop']) }),
    )
    expect(rows.map((r) => [r.level, r.at, r.size])).toEqual([
      [1, 1, 4],
      [1, 2, 4],
      [2, 1, 4],
      [2, 2, 4],
      [2, 3, 4],
      [2, 4, 4],
      [1, 3, 4],
      [1, 4, 4],
    ])
  })

  it('keys each row apart, whatever the names, and takes names like what every object has', () => {
    const odd = input({
      tables: [table('__proto__', 'constructor', 'toString'), table('a', 'b"c'), table('a"', 'b')],
      schemas: ['__proto__', 'a', 'a"'],
      first: 'constructor',
      expanded: new Set(['__proto__', 'a', 'a"']),
    })
    const rows = treeRows(odd)
    expect(new Set(rows.map(rowKey)).size).toBe(rows.length)
    expect(said(rows)).toEqual(['▾ __proto__', '  constructor', '▾ a', '  b"c', '▾ a"', '  b'])
  })

  it('takes a schema of 5,000 tables at once, and filters it in no time', () => {
    const tables = Array.from({ length: 5_000 }, (_, i) => table('big', `t_${i}`))
    const big = input({
      tables,
      schemas: ['big', 'shop'],
      first: 'big',
      expanded: new Set(['big']),
    })
    const started = performance.now()
    const rows = treeRows(big)
    const filtered = treeRows({ ...big, filter: '_4999' })
    const took = performance.now() - started
    expect(rows).toHaveLength(5_002)
    expect(said(filtered)).toEqual(['▾ big', '  t_4999'])
    expect(took).toBeLessThan(100)
  })
})

describe('the tree’s keys', () => {
  const rows = treeRows(input({ expanded: new Set(['shop']) }))

  it('move a row with the arrows, and to the ends with Home and End', () => {
    expect(treeKey(rows, 0, 'ArrowDown')).toEqual({ to: 1 })
    expect(treeKey(rows, 5, 'ArrowDown')).toEqual({ to: 5 })
    expect(treeKey(rows, 0, 'ArrowUp')).toEqual({ to: 0 })
    expect(treeKey(rows, 3, 'Home')).toEqual({ to: 0 })
    expect(treeKey(rows, 0, 'End')).toEqual({ to: 5 })
  })

  it('open a schema with Right, or go into it; close it with Left, or go up to it', () => {
    expect(treeKey(rows, 0, 'ArrowRight')).toEqual({ to: 1 })
    expect(treeKey(rows, 4, 'ArrowRight')).toEqual({ to: 4, toggle: 'archive' })
    expect(treeKey(rows, 0, 'ArrowLeft')).toEqual({ to: 0, toggle: 'shop' })
    expect(treeKey(rows, 2, 'ArrowLeft')).toEqual({ to: 0 })
    expect(treeKey(rows, 4, 'ArrowLeft')).toEqual({ to: 4 })
  })

  it('leave other keys alone, and start at the top where nothing has the focus yet', () => {
    expect(treeKey(rows, 0, 'a')).toBeNull()
    expect(treeKey(rows, 99, 'ArrowDown')).toEqual({ to: 0 })
    expect(treeKey([], 0, 'ArrowDown')).toBeNull()
  })
})
