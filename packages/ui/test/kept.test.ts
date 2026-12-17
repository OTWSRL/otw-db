import { describe, expect, it } from 'vitest'
import { NOTHING_STAGED, stagedReducer } from '../src/edits.ts'
import { EMPTY_TABS, saveTabs, type Tab } from '../src/tabs.ts'
import { tabsForSwitch } from '../src/view.ts'
import { keepSqlTexts, keepTabs } from '../src/workspace/kept.ts'
import { closedBy, rereadOf } from '../src/workspace/model.tsx'
import { createWork, tableKey } from '../src/workspace/work.ts'

/*
 * What a workspace keeps above both views for its life, as `work` keeps staged edits: Tabbed
 * view's tabs, and Classic's SQL texts. The browser's storage is where they persist, as before
 * the views were two; where it keeps nothing, they last as long as the page. Every drop's
 * aftermath reaches the tabs, whichever view showed the drop.
 */

/** A Storage of the person's browser, as a Map. */
function storage(entries: Record<string, string> = {}) {
  const kept = new Map(Object.entries(entries))
  const store: Storage = {
    get length() {
      return kept.size
    },
    clear: () => kept.clear(),
    getItem: (key) => kept.get(key) ?? null,
    key: (i) => [...kept.keys()][i] ?? null,
    removeItem: (key) => void kept.delete(key),
    setItem: (key, value) => void kept.set(key, String(value)),
  }
  return { store, kept }
}

/** Storage that is full: it reads, and every write throws. */
function full(): Storage {
  const { store } = storage()
  return {
    ...store,
    getItem: store.getItem,
    setItem: () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    },
  }
}

/** Storage a private window blocks: every call throws. */
const blocked: Storage = new Proxy({} as Storage, {
  get() {
    throw new DOMException('The operation is insecure.', 'SecurityError')
  },
})

const edits = (changes: number) => {
  let staged = NOTHING_STAGED
  for (let i = 0; i < changes; i++) staged = stagedReducer(staged, { type: 'add' })
  return { staged, undo: [] }
}

const tableTabs = (tabs: readonly Tab[]) =>
  tabs.flatMap((t) => (t.kind === 'table' ? [`${t.schema}.${t.table}`] : []))

describe('Tabbed view’s tabs, kept above both views', () => {
  it('start as the browser saved them, and are saved as they change', () => {
    const { store, kept } = storage()
    saveTabs('shop', { tabs: [], active: null, queries: 3 }, store)
    const tabs = keepTabs('shop', createWork(), store)
    expect(tabs.state().queries).toBe(3)
    tabs.dispatch({ type: 'open-table', schema: 'shop', table: 'orders' })
    expect(JSON.parse(kept.get('otw-db:tabs:shop')!).tabs).toHaveLength(1)
  })

  it('last as long as the page, SQL text and all, where the browser keeps nothing', () => {
    for (const store of [full(), blocked, undefined]) {
      const tabs = keepTabs('shop', createWork(), store)
      tabs.dispatch({ type: 'open-table', schema: 'shop', table: 'orders' })
      tabs.dispatch({ type: 'new-query' })
      const query = tabs.state().tabs.at(-1)!
      tabs.dispatch({ type: 'edit-sql', id: query.id, sql: 'SELECT 42' })
      // A switch to Classic and back reads them from here, not from storage.
      const after = tabsForSwitch(tabs.state(), null, [])
      expect(tableTabs(after.tabs)).toEqual(['shop.orders'])
      expect(after.tabs.find((t) => t.kind === 'query')).toMatchObject({ sql: 'SELECT 42' })
    }
  })

  it('give each table with edits staged in Classic a tab, where the browser keeps nothing', () => {
    const work = createWork()
    work.keep(tableKey('shop', 'items'), edits(1))
    const tabs = keepTabs('shop', work, blocked)
    tabs.set(tabsForSwitch(tabs.state(), null, work.staged()))
    expect(tableTabs(tabs.state().tabs)).toEqual(['shop.items'])
    expect(work.changes()).toBe(1)
  })

  it('forget a table’s staged edits when its tab closes, and keep those of tabs still open', () => {
    const work = createWork()
    const tabs = keepTabs('shop', work, storage().store)
    tabs.dispatch({ type: 'open-table', schema: 'shop', table: 'orders' })
    tabs.dispatch({ type: 'open-table', schema: 'shop', table: 'items' })
    work.keep(tableKey('shop', 'orders'), edits(2))
    work.keep(tableKey('shop', 'items'), edits(1))
    tabs.dispatch({ type: 'close', id: tabs.state().tabs[0]!.id })
    expect(work.edits(tableKey('shop', 'orders'))).toBeUndefined()
    expect(work.changes()).toBe(1)
  })

  it('tell their listeners of a change, and of none where nothing changed', () => {
    const tabs = keepTabs('shop', createWork(), storage().store)
    let told = 0
    const stop = tabs.subscribe(() => told++)
    tabs.dispatch({ type: 'activate', id: 'nothing' })
    tabs.dispatch({ type: 'new-query' })
    stop()
    tabs.dispatch({ type: 'new-query' })
    expect(told).toBe(1)
  })
})

describe('a drop’s aftermath, whichever view showed it', () => {
  const orders = { kind: 'table' as const, database: 'shop', name: 'orders' }
  const listed = (names: string[]) =>
    names.map((name) => ({
      schema: 'shop',
      name,
      kind: 'table' as const,
      estimatedRows: null,
      bytes: null,
    }))

  /** A Tabbed tab on shop.orders, then Classic at shop.items: what a drop there leaves of it. */
  function droppedInClassic(closed: ReturnType<typeof closedBy>) {
    const tabs = keepTabs('shop', createWork(), storage().store)
    tabs.dispatch({ type: 'open-table', schema: 'shop', table: 'orders' })
    tabs.dispatch({ type: 'open-table', schema: 'shop', table: 'logs' })
    if (closed) tabs.dispatch({ type: 'close-tables', ...closed })
    return tabs
  }

  it('closes the tab of a table the server says went', () => {
    const tabs = droppedInClassic(closedBy(orders, { what: 'all' }))
    const back = tabsForSwitch(tabs.state(), { schema: 'shop', table: null, tab: null }, [])
    expect(tableTabs(back.tabs)).toEqual(['shop.logs'])
  })

  it('closes every tab of a database that went, and those of what a part of it took', () => {
    const database = { kind: 'database' as const, database: 'shop' }
    expect(tableTabs(droppedInClassic(closedBy(database, { what: 'all' })).state().tabs)).toEqual(
      [],
    )
    const part = droppedInClassic(closedBy(database, { what: 'part', keep: ['logs'] }))
    expect(tableTabs(part.state().tabs)).toEqual(['shop.logs'])
  })

  it('closes nothing for a drop that took nothing, or an emptying', () => {
    expect(closedBy(orders, { what: 'none' })).toBeNull()
    expect(closedBy({ ...orders, kind: 'empty' }, { what: 'all' })).toBeNull()
  })

  it('closes, where what the drop did isn’t known, the tabs of what the sidebar read again no longer lists', () => {
    const tabs = droppedInClassic(closedBy(orders, { what: 'unknown' }))
    expect(tableTabs(tabs.state().tabs)).toEqual(['shop.orders', 'shop.logs'])
    // Classic's place, elsewhere, counts as open too.
    const open = [
      ...tabs.state().tabs,
      { id: 'here', kind: 'table' as const, schema: 'shop', table: 'items' },
    ]
    const after = rereadOf(
      { target: orders, gone: { what: 'unknown' } },
      open,
      listed(['logs', 'items']),
      ['shop'],
    )
    expect(after).toEqual({ listed: false, close: ['orders'] })
    tabs.dispatch({ type: 'close-tables', schema: 'shop', tables: after.close })
    expect(tableTabs(tabsForSwitch(tabs.state(), null, []).tabs)).toEqual(['shop.logs'])
  })
})

describe('Classic’s SQL texts, kept above both views', () => {
  const server = { schema: null, table: null, tab: 'sql' }
  const orders = { schema: 'shop', table: 'orders', tab: 'sql' }
  const select = 'SELECT * FROM `shop`.`orders` LIMIT 100;'

  it('save nothing for a tab that was only opened, and drop what was saved once the text is its default again', () => {
    const { store, kept } = storage()
    const texts = keepSqlTexts('shop', store)
    expect(texts.text(orders, select)).toBe(select)
    texts.set(orders, select, select)
    expect(kept.size).toBe(0)
    texts.set(orders, 'SELECT 1', select)
    expect([...kept.values()]).toEqual(['SELECT 1'])
    expect(keepSqlTexts('shop', store).text(orders, select)).toBe('SELECT 1')
    texts.set(orders, select, select)
    expect(kept.size).toBe(0)
    expect(texts.text(orders, select)).toBe(select)
  })

  it('read a page’s text from the browser once, however often it is asked for, saved or not', () => {
    const { store } = storage({
      [`otw-db:classic-sql:shop:${JSON.stringify(['shop', null])}`]: 'SELECT 1',
    })
    const reads: string[] = []
    const counted = new Proxy(store, {
      get: (target, key) =>
        key === 'getItem'
          ? (name: string) => {
              reads.push(name)
              return target.getItem(name)
            }
          : Reflect.get(target, key),
    })
    const texts = keepSqlTexts('shop', counted)
    const saved = { schema: 'shop', table: null, tab: 'sql' }
    const unsaved = { schema: 'depot', table: null, tab: 'sql' }
    for (let i = 0; i < 3; i++) {
      expect(texts.text(saved, '')).toBe('SELECT 1')
      expect(texts.text(unsaved, '')).toBe('')
    }
    expect(reads).toHaveLength(2)
    // What is written after is what it says, without asking the browser again.
    texts.set(unsaved, 'SELECT 2', '')
    expect(texts.text(unsaved, '')).toBe('SELECT 2')
    expect(reads).toHaveLength(2)
  })

  it('add a statement after what was written, a blank line between, and in place of a default nobody wrote', () => {
    const texts = keepSqlTexts('shop', storage().store)
    texts.set(server, 'SELECT SLEEP(20);', '')
    texts.add(server, 'CREATE TABLE `depot`.`t` (id INT);', '')
    expect(texts.text(server, '')).toBe('SELECT SLEEP(20);\n\nCREATE TABLE `depot`.`t` (id INT);')
    texts.add(orders, 'CREATE TABLE `shop`.`u` (id INT);', select)
    expect(texts.text(orders, select)).toBe('CREATE TABLE `shop`.`u` (id INT);')
  })

  it('forget the texts of what a drop took: a table’s, or a database’s every page', () => {
    const { store, kept } = storage()
    const texts = keepSqlTexts('shop', store)
    const items = { schema: 'shop', table: 'items', tab: 'sql' }
    const database = { schema: 'shop', table: null, tab: 'sql' }
    for (const place of [server, orders, items, database]) texts.set(place, 'SELECT 1', '')
    texts.forgetClosed({ schema: 'shop', tables: ['orders'] })
    expect(texts.text(orders, select)).toBe(select)
    expect(texts.text(items, '')).toBe('SELECT 1')
    expect(kept.size).toBe(3)
    texts.forgetClosed({ schema: 'shop' })
    expect(texts.text(items, '')).toBe('')
    expect(texts.text(database, '')).toBe('')
    expect(texts.text(server, '')).toBe('SELECT 1')
    expect(kept.size).toBe(1)
  })

  it('last as long as the page where the browser keeps nothing', () => {
    const texts = keepSqlTexts('shop', blocked)
    texts.set(orders, 'SELECT 2', select)
    expect(texts.text(orders, select)).toBe('SELECT 2')
  })
})

describe('the tabs saved for a connection', () => {
  it('are none for a scope with nothing kept', () => {
    expect(keepTabs('other', createWork(), storage().store).state()).toEqual(EMPTY_TABS)
  })
})
