import { describe, expect, it } from 'vitest'
import {
  dropTakesPage,
  initialSql,
  keepPageSize,
  pageOf,
  PAGE_SIZES,
  placeAfterClose,
  placeAfterDatabaseGone,
  placeTabs,
  readPageSize,
  selectOf,
  tabsOf,
  type Offers,
} from '../src/classic/place.ts'
import { keepSqlTexts } from '../src/workspace/kept.ts'
import { rereadOf } from '../src/workspace/model.tsx'
import type { TableSummary } from '../src/api.ts'

/** A Storage of the person's browser, as a Map. */
function storage(entries: Record<string, string> = {}): Storage {
  const kept = new Map(Object.entries(entries))
  return {
    get length() {
      return kept.size
    },
    clear: () => kept.clear(),
    getItem: (key) => kept.get(key) ?? null,
    key: (i) => [...kept.keys()][i] ?? null,
    removeItem: (key) => void kept.delete(key),
    setItem: (key, value) => void kept.set(key, String(value)),
  }
}
const blocked: Storage = new Proxy({} as Storage, {
  get() {
    throw new DOMException('The operation is insecure.', 'SecurityError')
  },
})

const NONE: Offers = { imports: false, creates: false, backups: false, drops: false }
const MYSQL: Offers = { imports: true, creates: true, backups: false, drops: true }
const POSTGRES: Offers = { imports: false, creates: false, backups: true, drops: false }
const ids = (level: Parameters<typeof tabsOf>[0], offers: Offers) =>
  tabsOf(level, offers).map((t) => t.id)

describe('the tabs of each level', () => {
  it('are only those whose feature the connection and its viewer have', () => {
    expect(ids('server', NONE)).toEqual(['databases', 'sql'])
    expect(ids('server', MYSQL)).toEqual(['databases', 'sql', 'import', 'new'])
    expect(ids('schema', NONE)).toEqual(['structure', 'sql'])
    expect(ids('schema', MYSQL)).toEqual(['structure', 'sql', 'import', 'operations'])
    expect(ids('schema', POSTGRES)).toEqual(['structure', 'sql', 'backup'])
    expect(ids('table', NONE)).toEqual(['browse', 'structure', 'sql', 'export'])
    expect(ids('table', MYSQL)).toEqual(['browse', 'structure', 'sql', 'export', 'operations'])
  })

  it('open the existing dialogs for Import, New and Back up and restore, which are no pages', () => {
    const dialogs = tabsOf('schema', { ...MYSQL, backups: true }).filter((t) => t.dialog)
    expect(dialogs.map((t) => [t.id, t.dialog])).toEqual([
      ['import', 'import'],
      ['backup', 'backup'],
    ])
    expect(tabsOf('server', MYSQL).find((t) => t.id === 'new')?.dialog).toBe('new')
  })

  it('show the page the address names, else the level’s first: never a dialog, nor one not offered', () => {
    const at = (schema: string | null, table: string | null, tab: string | null) => ({
      schema,
      table,
      tab,
    })
    expect(pageOf(null, NONE)).toBe('databases')
    expect(pageOf(at(null, null, 'sql'), NONE)).toBe('sql')
    expect(pageOf(at('shop', null, null), MYSQL)).toBe('structure')
    expect(pageOf(at('shop', null, 'operations'), MYSQL)).toBe('operations')
    expect(pageOf(at('shop', null, 'operations'), NONE)).toBe('structure')
    expect(pageOf(at('shop', null, 'import'), MYSQL)).toBe('structure')
    expect(pageOf(at('shop', 't', 'export'), NONE)).toBe('export')
    expect(pageOf(at('shop', 't', 'constructor'), NONE)).toBe('browse')
  })
})

describe('where the place goes after a drop', () => {
  const orders = { schema: 'shop', table: 'orders', tab: 'operations' }
  const shop = { schema: 'shop', table: null, tab: 'operations' }

  it('goes from a table that went to its database’s Structure', () => {
    expect(placeAfterClose(orders, { schema: 'shop', tables: ['orders'] })).toEqual({
      schema: 'shop',
      table: null,
      tab: null,
    })
  })

  it('stays at a table that didn’t go: another one, another database, one a partial drop kept', () => {
    expect(placeAfterClose(orders, { schema: 'shop', tables: ['items'] })).toBe(orders)
    expect(placeAfterClose(orders, { schema: 'depot', tables: ['orders'] })).toBe(orders)
    expect(placeAfterClose(orders, { schema: 'shop', keep: ['orders'] })).toBe(orders)
  })

  it('goes up from a table of a database that went whole, or that a partial drop didn’t keep', () => {
    expect(placeAfterClose(orders, { schema: 'shop' })).toEqual({
      schema: 'shop',
      table: null,
      tab: null,
    })
    expect(placeAfterClose(orders, { schema: 'shop', keep: ['items'] })?.table).toBeNull()
  })

  it('goes from anywhere in a database that is gone to the server’s page, and stays elsewhere', () => {
    expect(placeAfterDatabaseGone(orders, 'shop')).toBeNull()
    expect(placeAfterDatabaseGone(shop, 'shop')).toBeNull()
    expect(placeAfterDatabaseGone(orders, 'depot')).toBe(orders)
    expect(placeAfterDatabaseGone(null, 'shop')).toBeNull()
    // A database page stays put when only its tables close.
    expect(placeAfterClose(shop, { schema: 'shop' })).toBe(shop)
  })

  it('stays where it is after an emptying, or a drop the server ran none of', () => {
    const emptied = rereadOf(
      { target: { kind: 'empty', database: 'shop', name: 'orders' }, gone: { what: 'all' } },
      placeTabs(orders),
      [],
      ['shop'],
    )
    expect(emptied.close).toEqual([])
    const none = rereadOf(
      { target: { kind: 'table', database: 'shop', name: 'orders' }, gone: { what: 'none' } },
      placeTabs(orders),
      [],
      ['shop'],
    )
    expect(none).toEqual({ listed: true, close: [] })
  })

  it('in doubt, follows what the tree read again no longer lists', () => {
    const target = { kind: 'table' as const, database: 'shop', name: 'orders' }
    const listed = [{ schema: 'shop', name: 'orders', kind: 'table' }] as TableSummary[]
    const gone = rereadOf({ target, gone: { what: 'unknown' } }, placeTabs(orders), [], ['shop'])
    expect(gone).toEqual({ listed: false, close: ['orders'] })
    expect(placeAfterClose(orders, { schema: 'shop', tables: gone.close })?.table).toBeNull()
    const there = rereadOf({ target, gone: { what: 'unknown' } }, placeTabs(orders), listed, [
      'shop',
    ])
    expect(there).toEqual({ listed: true, close: [] })
    const database = rereadOf(
      { target: { kind: 'database', database: 'shop' }, gone: { what: 'unknown' } },
      placeTabs(orders),
      [],
      ['depot'],
    )
    expect(database).toEqual({ listed: false, close: ['orders'] })
  })

  it('is known before the drop where it would take the page shown, which a running Go stops with', () => {
    const table = { kind: 'table' as const, database: 'shop', name: 'orders' }
    expect(dropTakesPage(orders, table)).toBe(true)
    expect(dropTakesPage(orders, { ...table, kind: 'view' })).toBe(true)
    expect(dropTakesPage(orders, { kind: 'database', database: 'shop' })).toBe(true)
    expect(dropTakesPage(shop, { kind: 'database', database: 'shop' })).toBe(true)
    // An emptying, another table or database, or a table dropped from its database's page.
    expect(dropTakesPage(orders, { ...table, kind: 'empty' })).toBe(false)
    expect(dropTakesPage(orders, { ...table, name: 'items' })).toBe(false)
    expect(dropTakesPage(orders, { ...table, database: 'depot' })).toBe(false)
    expect(dropTakesPage(orders, { kind: 'database', database: 'depot' })).toBe(false)
    expect(dropTakesPage(shop, table)).toBe(false)
    expect(dropTakesPage(null, { kind: 'database', database: 'shop' })).toBe(false)
  })
})

describe('Browse’s rows per page', () => {
  it('step from 25, the first, to 500', () => {
    expect(PAGE_SIZES).toEqual([25, 50, 100, 250, 500])
    expect(readPageSize(storage())).toBe(25)
  })

  it('are the person’s last choice, and 25 for anything else kept, or storage that throws', () => {
    const kept = storage()
    keepPageSize(250, kept)
    expect(readPageSize(kept)).toBe(250)
    keepPageSize(7, kept)
    expect(readPageSize(kept)).toBe(250)
    for (const odd of ['7', '1000', '25.5', 'x', '']) {
      expect(readPageSize(storage({ 'otw-db:classic:rows': odd })), odd).toBe(25)
    }
    expect(readPageSize(blocked)).toBe(25)
    expect(() => keepPageSize(50, blocked)).not.toThrow()
  })
})

describe('a table’s SQL tab', () => {
  it('starts with a select of the table, its names quoted for the driver', () => {
    expect(selectOf('postgres', 'public', 'users')).toBe(
      'SELECT * FROM "public"."users" LIMIT 100;',
    )
    expect(selectOf('sqlite', 'main', 'a"b')).toBe('SELECT * FROM "main"."a""b" LIMIT 100;')
    expect(selectOf('mysql', 'shop', 'odd`name')).toBe(
      'SELECT * FROM `shop`.`odd``name` LIMIT 100;',
    )
  })

  it('writes no select for a name that wouldn’t show as it is, and none off a table’s page', () => {
    const at = (schema: string, table: string | null) => ({ schema, table, tab: 'sql' })
    expect(initialSql('mysql', at('shop', 'orders'))).toBe(
      'SELECT * FROM `shop`.`orders` LIMIT 100;',
    )
    for (const [schema, table] of [
      ['shop', 'evil\u202etxt.exe'],
      ['sh\u200bop', 'orders'],
      ['shop', 'two\nlines'],
    ]) {
      expect(initialSql('postgres', at(schema!, table!)), JSON.stringify(table)).toBe('')
    }
    expect(initialSql('mysql', at('shop', null))).toBe('')
    expect(initialSql('mysql', null)).toBe('')
  })

  it('keeps its text per connection and place, apart whatever the names', () => {
    const kept = storage()
    keepSqlTexts('main', kept).set({ schema: 'a.b', table: 'c', tab: 'sql' }, 'one', '')
    keepSqlTexts('main', kept).set({ schema: 'a', table: 'b.c', tab: null }, 'two', '')
    keepSqlTexts('main/archive', kept).set(null, 'three', '')
    const main = keepSqlTexts('main', kept)
    expect(main.text({ schema: 'a.b', table: 'c', tab: null }, '')).toBe('one')
    expect(main.text({ schema: 'a', table: 'b.c', tab: 'sql' }, '')).toBe('two')
    expect(keepSqlTexts('main/archive', kept).text(null, '')).toBe('three')
    expect(main.text(null, 'none')).toBe('none')
    expect(keepSqlTexts('main', blocked).text(null, 'none')).toBe('none')
    expect(() => keepSqlTexts('main', blocked).set(null, 'x', '')).not.toThrow()
  })
})
