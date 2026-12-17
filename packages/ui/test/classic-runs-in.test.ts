import { describe, expect, it } from 'vitest'
import type { TableSummary } from '../src/api.ts'
import { exampleIn, runsIn } from '../src/classic/runs-in.ts'

/*
 * Classic's SQL tab, at every level, says where its statements run before anything is typed: a
 * statement runs where the connection's session is, never in the database or schema the page is
 * for. Said from what the server answered (its info), in words true for the driver.
 */

const mysql = (database: string) => ({ kind: 'mysql' as const, info: { database } })

describe('where a SQL tab’s statements run', () => {
  it('is the connection’s own database on MySQL and MariaDB, at the server’s level and its own', () => {
    const said = runsIn({ ...mysql('shop'), schema: null, table: null })
    expect(said).toEqual({
      where: 'Runs in database shop: the connection’s own, as SELECT DATABASE() answers.',
      inFull: null,
    })
    expect(runsIn({ ...mysql('shop'), schema: 'shop', table: 'orders' }).inFull).toBeNull()
  })

  it('says, on another database’s page, that its names go in full, with an example of its own', () => {
    expect(runsIn({ ...mysql('shop'), schema: 'depot', table: 'stock' })).toEqual({
      where: 'Runs in database shop: the connection’s own, as SELECT DATABASE() answers.',
      inFull:
        'This is database depot’s page, not where its statements run: write depot’s names in full, such as `depot`.`stock`.',
    })
    // A database with no table yet: a name stands in for one.
    expect(runsIn({ ...mysql('shop'), schema: 'empty', table: null }).inFull).toContain(
      'such as `empty`.`name`.',
    )
  })

  it('says where the connection names no database', () => {
    expect(runsIn({ ...mysql(''), schema: null, table: null }).where).toBe(
      'Runs with no database selected: the connection names none, so SELECT DATABASE() answers NULL.',
    )
    expect(runsIn({ ...mysql(''), schema: 'depot', table: 'stock' }).inFull).toContain(
      'such as `depot`.`stock`.',
    )
  })

  it('is the open database on PostgreSQL, whose search_path it doesn’t guess; a schema’s names go in full', () => {
    const server = runsIn({
      kind: 'postgres',
      info: { database: 'blog' },
      schema: null,
      table: null,
    })
    expect(server).toEqual({
      where:
        'Runs in database blog. A name without its schema is looked up on the login’s search_path, which this page doesn’t read.',
      inFull: null,
    })
    // Even public: the path may not start there.
    expect(
      runsIn({ kind: 'postgres', info: { database: 'blog' }, schema: 'public', table: 'users' })
        .inFull,
    ).toBe(
      'This is schema public’s page: to reach its tables whatever that search_path is, write them in full, such as "public"."users".',
    )
  })

  it('is the file on SQLite, whose one schema is main', () => {
    expect(
      runsIn({ kind: 'sqlite', info: { database: 'notes.db' }, schema: 'main', table: 'notes' }),
    ).toEqual({
      where: 'Runs in notes.db, the connection’s file: its tables are main’s.',
      inFull: null,
    })
  })

  it('says it isn’t known yet until the server has answered', () => {
    expect(runsIn({ kind: 'mysql', info: null, schema: 'depot', table: null })).toEqual({
      where: 'Runs in …',
      inFull: null,
    })
  })

  it('quotes names for the driver and shows them cleaned: nothing that turns or hides the line', () => {
    const said = runsIn({ ...mysql('sh\u202eop'), schema: 'de`p\u200bot', table: 'ab' })
    expect(said.where).toContain('database sh\ufffdop:')
    expect(said.inFull).toContain('This is database de`p\ufffdot’s page')
    expect(`${said.where}${said.inFull}`).not.toMatch(/[\u202e\u200b\n]/)
    expect(runsIn({ ...mysql('shop'), schema: 'de`pot', table: 'ab' }).inFull).toContain(
      'such as `de``pot`.`ab`.',
    )
    const pg = runsIn({ kind: 'postgres', info: { database: 'b' }, schema: 'a"b', table: 'c' })
    expect(pg.inFull).toContain('such as "a""b"."c".')
  })

  it('gives no example of a name that doesn’t show as it is: a cleaned name is none to type', () => {
    expect(runsIn({ ...mysql('shop'), schema: 'depot', table: 'a\u202eb' }).inFull).toBe(
      'This is database depot’s page, not where its statements run: write depot’s names in full.',
    )
    expect(runsIn({ ...mysql('shop'), schema: 'de\u200bpot', table: 'stock' }).inFull).toBe(
      'This is database de\ufffdpot’s page, not where its statements run: write de\ufffdpot’s names in full.',
    )
    expect(runsIn({ ...mysql('shop'), schema: 'de\u200bpot', table: null }).inFull).not.toContain(
      'such as',
    )
    expect(
      runsIn({ kind: 'postgres', info: { database: 'b' }, schema: 'public', table: 'a\nb' }).inFull,
    ).toBe(
      'This is schema public’s page: to reach its tables whatever that search_path is, write them in full.',
    )
  })
})

describe('the table a SQL tab’s example names', () => {
  const item = (name: string, kind: TableSummary['kind'] = 'table', schema = 'depot') =>
    ({ schema, name, kind }) as TableSummary
  const tables = [
    item('a_view', 'view'),
    item('b\u202eturned'),
    item('c_stock'),
    item('d_items'),
    item('elsewhere', 'table', 'shop'),
  ]

  it('is the page’s table, where its name shows as it is', () => {
    expect(exampleIn(tables, 'depot', 'd_items')).toBe('d_items')
  })

  it('is else the schema’s first table, then its first item, in the catalog’s order', () => {
    expect(exampleIn(tables, 'depot', null)).toBe('c_stock')
    expect(exampleIn([item('a_view', 'view')], 'depot', null)).toBe('a_view')
    expect(exampleIn(tables, 'shop', null)).toBe('elsewhere')
  })

  it('passes over a name that doesn’t show as it is: the page’s, or the schema’s first', () => {
    expect(exampleIn(tables, 'depot', 'b\u202eturned')).toBe('c_stock')
    expect(exampleIn([item('b\u202eturned'), item('a_view', 'view')], 'depot', null)).toBe('a_view')
  })

  it('names one that doesn’t show where none there does, which then gives no example', () => {
    const none = [item('b\u202eturned'), item('z\u200bhidden')]
    const example = exampleIn(none, 'depot', null)
    expect(example).toBe('b\u202eturned')
    expect(runsIn({ ...mysql('shop'), schema: 'depot', table: example }).inFull).not.toContain(
      'such as',
    )
  })

  it('is none for a schema with nothing in it, or the server’s page: a word stands in', () => {
    expect(exampleIn(tables, 'empty', null)).toBeNull()
    expect(exampleIn(tables, null, null)).toBeNull()
    expect(runsIn({ ...mysql('shop'), schema: 'empty', table: null }).inFull).toContain(
      'such as `empty`.`name`.',
    )
  })
})
