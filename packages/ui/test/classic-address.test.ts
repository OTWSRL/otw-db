import { describe, expect, it } from 'vitest'
import { addressOf, moveOf, readAddress, samePage, type Address } from '../src/address.ts'

/*
 * Classic view names where it is in the address, after a `?`, so that a reload and the browser's
 * Back and Forward come back to the same page. The part before it reads as it always has: an
 * address written before there were places means what it meant.
 */

const HOSTILE = [
  'odd name',
  'a/b',
  'a?b',
  'a#b',
  'a&b=c',
  '100%',
  '%41',
  'a+b',
  'line\nbreak',
  'tab\there',
  'Ünïcödé 名前 🚀',
  ' leading and trailing ',
  '‮evil',
  '__proto__',
  'constructor',
]

describe('the address of a place in Classic view', () => {
  it.each(HOSTILE)('round-trips a database, schema and table named %j', (name) => {
    const address: Address = {
      connection: 'main',
      database: name,
      place: { schema: name, table: name, tab: 'structure' },
    }
    const hash = addressOf(address)
    // Nothing of a name is ever written raw where it would end a part: one `?`, no `#`.
    expect(hash.split('?')).toHaveLength(2)
    expect(hash).not.toContain('#')
    expect(readAddress(`#${hash}`)).toEqual(address)
  })

  it('reads the addresses written before places as before: no place', () => {
    expect(readAddress('#main')).toEqual({ connection: 'main', database: null })
    expect(readAddress('#main/archive')).toEqual({ connection: 'main', database: 'archive' })
    expect(readAddress('#main/archive').place).toBeUndefined()
    expect(readAddress('#main/odd%20name%2Fx%2541')).toEqual({
      connection: 'main',
      database: 'odd name/x%41',
    })
  })

  it('writes no place for the server’s page on its first tab: the address is as Tabbed view’s', () => {
    const page = { schema: null, table: null, tab: null }
    expect(addressOf({ connection: 'main', database: null, place: page })).toBe('main')
    expect(addressOf({ connection: 'main', database: 'archive', place: page })).toBe('main/archive')
    expect(addressOf({ connection: 'main', database: null, place: { ...page, tab: 'sql' } })).toBe(
      'main?tab=sql',
    )
  })

  it('names the level by what it holds: a schema, then a table in it', () => {
    expect(readAddress('#shop?schema=shop')).toEqual({
      connection: 'shop',
      database: null,
      place: { schema: 'shop', table: null, tab: null },
    })
    expect(readAddress('#shop?schema=shop&table=customers&tab=export').place).toEqual({
      schema: 'shop',
      table: 'customers',
      tab: 'export',
    })
  })

  it('takes no table without its schema, and empty names as none', () => {
    expect(readAddress('#shop?table=customers').place).toEqual({
      schema: null,
      table: null,
      tab: null,
    })
    expect(readAddress('#shop?schema=&table=&tab=').place).toEqual({
      schema: null,
      table: null,
      tab: null,
    })
    expect(
      addressOf({
        connection: 'shop',
        database: null,
        place: { schema: null, table: 'customers', tab: null },
      }),
    ).toBe('shop')
  })

  it('reads escapes that don’t decode, and repeated or unknown names, without throwing', () => {
    expect(readAddress('#main/%E0%A4%A?schema=%E0%A4%A&schema=again&x=1').database).toBeNull()
    const place = readAddress('#main?schema=a&schema=b&constructor=1&__proto__=2').place
    expect(place).toEqual({ schema: 'a', table: null, tab: null })
    expect(Object.getPrototypeOf(place)).toBe(Object.prototype)
  })
})

describe('a move of the address', () => {
  const at = (hash: string) => readAddress(hash)

  it('takes the workspace away for another connection, another database, or the list', () => {
    expect(moveOf(at('#main/archive?schema=public'), at('#main?schema=public'))).toBe('leave')
    expect(moveOf(at('#main'), at('#local'))).toBe('leave')
    expect(moveOf(at('#main'), at(''))).toBe('leave')
  })

  it('moves it to another page for another schema or table, and to none for another tab', () => {
    expect(moveOf(at('#main?tab=sql'), at('#main?schema=public&table=users'))).toBe('page')
    expect(moveOf(at('#main?schema=a'), at('#main?schema=b'))).toBe('page')
    expect(moveOf(at('#main?schema=a&table=t'), at('#main?schema=a&table=t&tab=sql'))).toBeNull()
    expect(moveOf(at('#main'), at('#main?tab=sql'))).toBeNull()
    expect(moveOf(at('#main'), at('#main'))).toBeNull()
  })

  it('tells pages apart by schema and table only, whatever their names', () => {
    expect(samePage(null, { schema: null, table: null, tab: 'sql' })).toBe(true)
    expect(
      samePage({ schema: 'a.b', table: 'c', tab: null }, { schema: 'a', table: 'b.c', tab: null }),
    ).toBe(false)
    expect(samePage(undefined, null)).toBe(true)
  })
})
