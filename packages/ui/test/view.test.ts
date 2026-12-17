import { describe, expect, it } from 'vitest'
import { EMPTY_TABS, tabsReducer, type Tab } from '../src/tabs.ts'
import { chooseView, chosenView, placeOfTab, tabsForSwitch, VIEW_KEY } from '../src/view.ts'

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

/** Storage a private window blocks: every call throws. */
const blocked: Storage = new Proxy({} as Storage, {
  get() {
    throw new DOMException('The operation is insecure.', 'SecurityError')
  },
})

describe('the view shown', () => {
  it('is the host’s default until the person chooses, and Tabbed where the host says nothing', () => {
    expect(chosenView(undefined, storage())).toBe('tabbed')
    expect(chosenView('classic', storage())).toBe('classic')
    expect(chosenView('tabbed', storage())).toBe('tabbed')
  })

  it('is the person’s own choice, whatever the host’s default', () => {
    expect(chosenView('classic', storage({ [VIEW_KEY]: 'tabbed' }))).toBe('tabbed')
    expect(chosenView('tabbed', storage({ [VIEW_KEY]: 'classic' }))).toBe('classic')
  })

  it('is the host’s default where what is kept is no view', () => {
    for (const kept of ['', 'Classic', 'classic ', 'pages', '{"view":"classic"}', 'null']) {
      expect(chosenView('classic', storage({ [VIEW_KEY]: kept })), kept).toBe('classic')
      expect(chosenView(undefined, storage({ [VIEW_KEY]: kept })), kept).toBe('tabbed')
    }
  })

  it('is Tabbed for a host default that is no view', () => {
    for (const given of ['Classic', 'grid', 1, null, {}, ['classic']]) {
      expect(chosenView(given, storage())).toBe('tabbed')
    }
  })

  it('survives storage that throws, and none at all', () => {
    expect(chosenView('classic', blocked)).toBe('classic')
    expect(chosenView(undefined, undefined)).toBe('tabbed')
    expect(() => chooseView('classic', blocked)).not.toThrow()
  })

  it('is kept once chosen, under one key for the whole app', () => {
    const kept = storage()
    chooseView('classic', kept)
    expect(kept.getItem(VIEW_KEY)).toBe('classic')
    expect(kept.length).toBe(1)
    expect(chosenView('tabbed', kept)).toBe('classic')
  })
})

describe('a switch between the views', () => {
  const table = (schema: string, name: string, view?: 'data' | 'structure'): Tab => ({
    id: `table:${schema}.${name}`,
    kind: 'table',
    schema,
    table: name,
    ...(view ? { view } : {}),
  })

  it('opens Classic at the table in front, on what it shows; else at the sidebar’s schema', () => {
    expect(placeOfTab(table('shop', 'orders'), 'shop')).toEqual({
      schema: 'shop',
      table: 'orders',
      tab: null,
    })
    expect(placeOfTab(table('shop', 'orders', 'structure'), 'shop').tab).toBe('structure')
    const editor: Tab = { id: 'query:1', kind: 'query', title: 'Query 1', sql: '' }
    expect(placeOfTab(editor, 'blog')).toEqual({ schema: 'blog', table: null, tab: null })
    expect(placeOfTab(null, null)).toEqual({ schema: null, table: null, tab: null })
  })

  it('opens Tabbed with its tabs, one for each table with staged edits, and Classic’s table in front', () => {
    const before = tabsReducer(EMPTY_TABS, { type: 'new-query' })
    const after = tabsForSwitch(before, { schema: 'shop', table: 'orders', tab: 'structure' }, [
      { schema: 'shop', table: 'items' },
    ])
    expect(after.tabs.map((t) => t.id)).toEqual([
      'query:1',
      'table:shop.items',
      'table:shop.orders',
    ])
    expect(after.active).toBe('table:shop.orders')
    expect(after.tabs.at(-1)).toMatchObject({ view: 'structure' })
  })

  it('keeps the tab that was in front where Classic was at no table', () => {
    const before = tabsReducer(EMPTY_TABS, { type: 'new-query' })
    const after = tabsForSwitch(before, { schema: 'shop', table: null, tab: null }, [
      { schema: 'shop', table: 'items' },
    ])
    expect(after.active).toBe('query:1')
    expect(tabsForSwitch(EMPTY_TABS, null, [{ schema: 's', table: 't' }]).active).toBe('table:s.t')
  })
})
