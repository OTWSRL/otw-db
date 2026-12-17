import { describe, expect, it } from 'vitest'
import type { TableSummary } from '../src/api.ts'
import { completionOf } from '../src/classic/complete.ts'

/*
 * What Classic's SQL tab completes: only names that mean what the page says. A statement runs in
 * the connection's session, whatever page it is written on, so a name without its database goes
 * where the session is: offered as such only where that is the page's database; elsewhere names
 * go through their database or schema. And only names that show as they are: the editor shows
 * text as it is, so a name that turns the line or hides part of it isn't offered at all. Tabbed
 * view's completion is not this one: it stays as it was.
 */

const table = (schema: string, name: string): TableSummary => ({
  schema,
  name,
  kind: 'table',
  estimatedRows: null,
  bytes: null,
})

const SHOP = [table('shop', 'customers'), table('shop', 'orders'), table('depot', 'stock')]

/** The labels under each schema, as the editor lists them. */
function listed(namespace: unknown): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(namespace as Record<string, { children: { label: string }[] }>).map(
      ([key, level]) => [key, level.children.map((c) => c.label)],
    ),
  )
}

describe('what Classic’s SQL tab completes', () => {
  it('offers the session database’s names without it on its own page, and the server’s', () => {
    for (const schema of ['shop', null]) {
      const { namespace, defaultSchema } = completionOf({
        kind: 'mysql',
        tables: SHOP,
        own: 'shop',
        schema,
      })
      expect(defaultSchema).toBe('shop')
      expect(listed(namespace)).toEqual({ shop: ['customers', 'orders'], depot: ['stock'] })
    }
  })

  it('offers none without its database on another database’s page: there they go through it', () => {
    const { namespace, defaultSchema } = completionOf({
      kind: 'mysql',
      tables: SHOP,
      own: 'shop',
      schema: 'depot',
    })
    expect(defaultSchema).toBe('')
    expect(listed(namespace)).toEqual({ shop: ['customers', 'orders'], depot: ['stock'] })
    // Nor where the connection names no database: a name without one goes nowhere.
    expect(completionOf({ kind: 'mysql', tables: SHOP, own: '', schema: null }).defaultSchema).toBe(
      '',
    )
  })

  it('writes PostgreSQL’s names in full, whose search_path it doesn’t read; SQLite’s are main’s', () => {
    const blog = [table('public', 'users'), table('shop', 'products')]
    for (const schema of [null, 'public', 'shop']) {
      expect(
        completionOf({ kind: 'postgres', tables: blog, own: null, schema }).defaultSchema,
      ).toBe('')
    }
    const notes = completionOf({
      kind: 'sqlite',
      tables: [table('main', 'notes')],
      own: 'main',
      schema: 'main',
    })
    expect(notes.defaultSchema).toBe('main')
    expect(listed(notes.namespace)).toEqual({ main: ['notes'] })
  })

  it('leaves out every name that doesn’t show as it is, and the names in a schema that doesn’t', () => {
    const { namespace, defaultSchema } = completionOf({
      kind: 'mysql',
      tables: [
        table('shop', 'customers'),
        table('shop', 'evil\u202etxt'),
        table('shop', 'zero\u200bwidth'),
        table('shop', 'two\nlines'),
        table('s\u202ech', 'inside'),
      ],
      own: 'shop',
      schema: 'shop',
    })
    expect(listed(namespace)).toEqual({ shop: ['customers'] })
    expect(defaultSchema).toBe('shop')
    expect(JSON.stringify(namespace)).not.toMatch(/[\p{Cf}\n]/u)
    // The session's database itself: then nothing goes without its database.
    expect(
      completionOf({
        kind: 'mysql',
        tables: [table('s\u202ehop', 'customers')],
        own: 's\u202ehop',
        schema: null,
      }).defaultSchema,
    ).toBe('')
  })

  it('labels a long name cut short, and writes each whole, quoted where the driver needs it', () => {
    const long = 'x'.repeat(300)
    const sqlite = completionOf({
      kind: 'sqlite',
      tables: [table('main', long)],
      own: 'main',
      schema: null,
    })
    const [cut] = (sqlite.namespace as Record<string, { children: object[] }>).main!.children
    expect(cut).toEqual({ label: `${'x'.repeat(200)}…`, type: 'type', apply: long })

    const mysql = completionOf({
      kind: 'mysql',
      tables: [
        table('shop', 'my table'),
        table('shop', 'Orders'),
        table('shop', 'a`b'),
        table('shop', `my ${long}`),
      ],
      own: 'shop',
      schema: null,
    })
    // As the editor writes a name of its own: quoted unless it is lower case letters, digits, _.
    expect((mysql.namespace as Record<string, { children: object[] }>).shop!.children).toEqual([
      { label: 'my table', type: 'type', apply: '`my table`' },
      { label: 'Orders', type: 'type', apply: '`Orders`' },
      { label: 'a`b', type: 'type', apply: '`a``b`' },
      { label: `my ${'x'.repeat(197)}…`, type: 'type', apply: `\`my ${long}\`` },
    ])
    // PostgreSQL folds a name it isn't given quoted to lower case: one with a capital is quoted.
    const pg = completionOf({
      kind: 'postgres',
      tables: [table('public', 'Users'), table('public', 'users')],
      own: null,
      schema: null,
    })
    expect((pg.namespace as Record<string, { children: object[] }>).public!.children).toEqual([
      { label: 'Users', type: 'type', apply: '"Users"' },
      { label: 'users', type: 'type' },
    ])
  })

  it('keeps a schema whose name holds a dot one name, offered as it is', () => {
    const { namespace } = completionOf({
      kind: 'postgres',
      tables: [table('a.b', 't')],
      own: null,
      schema: null,
    })
    expect(namespace).toEqual({
      'a\\.b': {
        self: { label: 'a.b', type: 'type', apply: '"a.b"' },
        children: [{ label: 't', type: 'type' }],
      },
    })
  })
})
