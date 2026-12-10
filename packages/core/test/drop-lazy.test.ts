import { afterEach, describe, expect, inject, it, vi } from 'vitest'
import type { DbAdmin } from '../src/index.ts'

/*
 * When a drop's code is loaded. In a file of its own: the test loads the core afresh, and nothing
 * else should run on what that leaves.
 */

const DROP_MODULES = ['api', 'mysql-facts', 'mysql-drop']
const OTHERS = ['../src/create/api.ts', '../src/import/api.ts', '../src/script/api.ts']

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

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('the drop code, in a tool over %s', (_product, key) => {
  const admins: DbAdmin[] = []

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    for (const module of DROP_MODULES) vi.doUnmock(`../src/drop/${module}.ts`)
    for (const module of OTHERS) vi.doUnmock(module)
    vi.doUnmock('../src/statements.ts')
    vi.resetModules()
  })

  it('is not loaded before a drop endpoint is called, and loads nothing of New’s, an import’s or a Go’s', async () => {
    const loaded: string[] = []
    for (const module of DROP_MODULES) {
      vi.doMock(`../src/drop/${module}.ts`, async (original) => {
        loaded.push(module)
        return original()
      })
    }
    for (const module of OTHERS) {
      vi.doMock(module, async (original) => {
        loaded.push(module)
        return original()
      })
    }
    vi.doMock('../src/statements.ts', async (original) => {
      loaded.push('statements')
      return original()
    })
    vi.resetModules()
    const core = await import('../src/index.ts')
    const admin = core.createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: inject(key), access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    admins.push(admin)
    const listed = await admin.fetch(call('/connections'))
    expect(await listed.json()).toMatchObject({ connections: [{ capabilities: { drop: true } }] })
    expect((await admin.fetch(call('/tables?connection=main'))).status).toBe(200)
    await admin.close()
    expect(loaded).toEqual([])
    const again = core.createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: inject(key), access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: false,
      ui: false,
    })
    admins.push(again)
    const options = await again.fetch(call('/drop-options?connection=main&database=conf'))
    expect(options.status, await options.clone().text()).toBe(200)
    expect([...loaded].sort()).toEqual(['api', 'mysql-drop', 'mysql-facts', 'statements'])
    const dry = await again.fetch(
      call('/drop', {
        connection: 'main',
        drop: { kind: 'database', database: 'otw_dr_lazy' },
        dryRun: true,
      }),
    )
    // The server lists no such database: refused, and nothing else loaded for it.
    expect(dry.status).toBe(400)
    expect([...loaded].sort()).toEqual(['api', 'mysql-drop', 'mysql-facts', 'statements'])
  })
})
