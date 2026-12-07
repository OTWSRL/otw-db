import { describe, expect, it } from 'vitest'
import type { TableSummary } from '../src/api.ts'
import { firstSchema, schemaShown, schemasOf } from '../src/workspace/Workspace.tsx'

const table = (schema: string, name: string) => ({ schema, name }) as TableSummary

describe('the schema the sidebar shows', () => {
  it('is first the connection’s database, then public, then the first there is', () => {
    expect(firstSchema([table('blog', 'posts'), table('shop', 'orders')], 'shop')).toBe('shop')
    expect(firstSchema([table('blog', 'posts'), table('public', 'users')], 'shop')).toBe('public')
    expect(firstSchema([table('blog', 'posts')], 'shop')).toBe('blog')
    expect(firstSchema([], 'shop')).toBe('public')
  })

  it('stays the one that was chosen while that has tables, whatever else is there', () => {
    const tables = [table('blog', 'posts'), table('shop', 'orders')]
    expect(schemaShown('blog', tables, 'shop')).toBe('blog')
    expect(schemaShown(null, tables, 'shop')).toBe('shop')
  })

  it('is chosen again when the one shown has no table: a database that was empty, then filled', () => {
    // An empty MySQL database has no schema to show, so `public` stood in for one.
    expect(schemaShown('public', [table('shop', 'fruit')], 'shop')).toBe('shop')
    expect(schemaShown('gone', [table('blog', 'posts')], '')).toBe('blog')
    expect(schemaShown('public', [], 'shop')).toBe('public')
  })
})

describe('the schema the sidebar shows, where the server lists its databases (MySQL)', () => {
  const tables = [table('blog', 'posts')]

  it('lists them all, empty ones too, and those the tables name, once each, in order', () => {
    expect(schemasOf(tables, ['shop', 'blog'])).toEqual(['blog', 'shop'])
    expect(schemasOf([table('zoo', 'cages')], ['blog'])).toEqual(['blog', 'zoo'])
    expect(schemasOf(tables, undefined)).toEqual(['blog'])
  })

  it('is the connection’s database even while it is empty, never a made-up public', () => {
    expect(firstSchema(tables, 'shop', ['blog', 'shop'])).toBe('shop')
    expect(firstSchema([], 'shop', ['shop'])).toBe('shop')
    expect(firstSchema(tables, '', ['blog', 'shop'])).toBe('blog')
    expect(firstSchema([table('shop', 'orders')], '', ['blog', 'shop'])).toBe('shop')
    expect(firstSchema([], '', ['blog', 'shop'])).toBe('blog')
    expect(firstSchema([], '', [])).toBe('')
    expect(firstSchema([], 'gone', [])).toBe('')
  })

  it('stays on an empty database that was chosen, and leaves one that is gone', () => {
    expect(schemaShown('shop', tables, '', ['blog', 'shop'])).toBe('shop')
    expect(schemaShown('gone', tables, '', ['blog', 'shop'])).toBe('blog')
    expect(schemaShown('public', [], 'shop', ['shop'])).toBe('shop')
  })

  it('goes to a name it was asked to show, as the server lists it, ignoring case', () => {
    // lower_case_table_names: the server may list `Shop` made as `shop`, or the other way.
    expect(schemaShown('blog', tables, '', ['blog', 'Shop'], 'shop')).toBe('Shop')
    expect(schemaShown('blog', tables, '', ['blog', 'shop'], 'shop')).toBe('shop')
    expect(schemaShown('blog', tables, '', ['blog', 'shop', 'SHOP'], 'SHOP')).toBe('SHOP')
    // Not there (yet, or refused): as if nothing was asked.
    expect(schemaShown('blog', tables, '', ['blog'], 'shop')).toBe('blog')
  })
})
