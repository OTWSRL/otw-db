import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../src/api.ts'

const sent: { url: string; body: unknown }[] = []
/** What each call gave fetch beside its URL and body. */
const given: RequestInit[] = []

function answer(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({
        url,
        body: init.body === undefined ? undefined : JSON.parse(init.body as string),
      })
      given.push(init)
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    }),
  )
}

afterEach(() => {
  sent.length = 0
  given.length = 0
  vi.unstubAllGlobals()
})

describe('createApi on another database', () => {
  it('names the database on every call that reads or runs something', async () => {
    answer({ tables: [], info: {}, table: {}, count: 1, rows: [], columns: [] })
    const api = createApi({ api: '/db/api' }, () => {}, 'arena_live')
    await api.tables('main')
    await api.info('main')
    await api.table('main', 'arena', 'matches')
    await api.rows({ connection: 'main', schema: 'arena', table: 'matches', limit: 10, offset: 0 })
    await api.count({ connection: 'main', schema: 'arena', table: 'matches' })
    await api.query('main', 'SELECT 1', 'q1')
    await api.apply({ connection: 'main', schema: 'arena', table: 'matches', changes: [] })
    expect(sent.map((s) => s.url)).toEqual([
      '/db/api/tables?connection=main&database=arena_live',
      '/db/api/info?connection=main&database=arena_live',
      '/db/api/table?connection=main&schema=arena&name=matches&database=arena_live',
      '/db/api/rows',
      '/db/api/count',
      '/db/api/query',
      '/db/api/apply',
    ])
    expect(sent.slice(3).map((s) => (s.body as { database: string }).database)).toEqual(
      Array(4).fill('arena_live'),
    )
  })

  it('lists connections, the server’s databases and cancels without one', async () => {
    answer({ connections: [], current: 'postgres', databases: [], canceled: true })
    const api = createApi({ api: '/db/api' }, () => {}, 'arena_live')
    await api.connections()
    await api.databases('main')
    await api.cancel('q1')
    expect(sent).toEqual([
      { url: '/db/api/connections', body: undefined },
      { url: '/db/api/databases?connection=main', body: undefined },
      { url: '/db/api/cancel', body: { queryId: 'q1' } },
    ])
  })

  it('sends no database for the connection’s own', async () => {
    answer({ tables: [] })
    await createApi({ api: '/db/api' }, () => {}).tables('main')
    expect(sent.map((s) => s.url)).toEqual(['/db/api/tables?connection=main'])
  })
})

describe('createApi for an import', () => {
  const request = {
    connection: 'shop',
    database: 'shop',
    confirm: 'shop',
    file: { name: 'dump.sql', size: 10, statements: 1 },
  }

  // The dialog cuts import-start when it has waited long enough: the request is let go of, not
  // left to hang behind a proxy that never answers.
  it('gives import-start the signal it is given', async () => {
    answer({ import: 'a'.repeat(32) })
    const signal = new AbortController().signal
    await createApi({ api: '/db/api' }, () => {}, 'arena_live').importStart(request, signal)
    expect(sent).toEqual([{ url: '/db/api/import-start', body: request }])
    expect(given[0]!.signal).toBe(signal)
  })

  // A window that never had the import's id ends the viewer's open one: the server finds it by
  // who asks, and never by a database or an id sent along.
  it('ends the viewer’s open import by `current`, with no id and no database', async () => {
    answer({ done: 3, rolledBack: true, since: 2 })
    const signal = new AbortController().signal
    const api = createApi({ api: '/db/api' }, () => {}, 'arena_live')
    expect(await api.importEndOpen('shop', signal)).toEqual({ done: 3, rolledBack: true, since: 2 })
    expect(sent).toEqual([
      { url: '/db/api/import-end', body: { connection: 'shop', current: true } },
    ])
    expect(given[0]).toMatchObject({ method: 'POST', signal })
  })
})

describe('createApi for the New dialog', () => {
  it('asks what may be made, and plans and runs a create, none taking the database the API is on', async () => {
    answer({ may: {}, statements: [], plan: 'p', notes: [], outcomes: [] })
    const api = createApi({ api: '/db/api' }, () => {}, 'arena_live')
    const make = { kind: 'database' as const, name: 'shop2', collation: 'utf8mb4_bin' }
    await api.createOptions('main')
    await api.createOptions('main', true)
    await api.createPlan({ connection: 'main', make, dryRun: true })
    await api.createRun({ connection: 'main', make, plan: 'p' })
    expect(sent).toEqual([
      { url: '/db/api/create-options?connection=main', body: undefined },
      { url: '/db/api/create-options?connection=main&lists=1', body: undefined },
      { url: '/db/api/create', body: { connection: 'main', make, dryRun: true } },
      { url: '/db/api/create', body: { connection: 'main', make, plan: 'p' } },
    ])
  })
})
