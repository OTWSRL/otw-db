import { describe, expect, it } from 'vitest'
import type { TableSummary } from '../src/api.ts'
import { firstSchema, schemaShown } from '../src/workspace/Workspace.tsx'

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
