import { afterEach, describe, expect, inject, it, vi } from 'vitest'
import type { DbAdmin } from '../src/index.ts'

/*
 * When a Go's code is loaded. In a file of its own: the test loads the core afresh, and nothing
 * else should run on what that leaves.
 */

function call(path: string, body?: unknown): Request {
  return new Request(`http://example.com/db/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      host: 'example.com',
      'x-db-admin': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

describe('the code of the SQL editor’s Go', () => {
  const admins: DbAdmin[] = []

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    vi.doUnmock('../src/script/api.ts')
    vi.resetModules()
  })

  it('is not loaded before a Go is sent: not by the tables, a query, a Cancel or close()', async () => {
    const loaded: string[] = []
    vi.doMock('../src/script/api.ts', async (original) => {
      loaded.push('script')
      return original()
    })
    vi.resetModules()
    const core = await import('../src/index.ts')
    const admin = core.createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: inject('mysqlUrl'), access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    admins.push(admin)
    const listed = await admin.fetch(call('/connections'))
    expect(await listed.json()).toMatchObject({ connections: [{ capabilities: { script: true } }] })
    expect((await admin.fetch(call('/tables?connection=main'))).status).toBe(200)
    expect(
      (await admin.fetch(call('/query', { connection: 'main', sql: 'SELECT 1' }))).status,
    ).toBe(200)
    expect((await admin.fetch(call('/cancel', { queryId: 'nobody' }))).status).toBe(200)
    await admin.close()
    expect(loaded).toEqual([])
    const again = core.createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: inject('mysqlUrl'), access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    admins.push(again)
    const run = await again.fetch(
      call('/script?connection=main', { statements: ['SELECT 1'], scriptId: 'lazy1' }),
    )
    expect(run.status).toBe(200)
    await run.text()
    expect(loaded).toEqual(['script'])
  })
})
