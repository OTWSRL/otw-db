import { afterEach, describe, expect, inject, it, vi } from 'vitest'
import type { DbAdmin } from '../src/index.ts'

/*
 * When a create's code is loaded. In a file of its own: the test loads the core afresh, and
 * nothing else should run on what that leaves.
 */

const CREATE_MODULES = ['api', 'mysql-facts', 'mysql-sql', 'mysql-table']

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
])('the create code, in a tool over %s', (_product, key) => {
  const admins: DbAdmin[] = []

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    for (const module of CREATE_MODULES) vi.doUnmock(`../src/create/${module}.ts`)
    vi.doUnmock('../src/import/api.ts')
    vi.resetModules()
  })

  it('is not loaded before a create endpoint is called, its statements’ not before the first dry run, a table’s not before the first of a table', async () => {
    const loaded: string[] = []
    for (const module of CREATE_MODULES) {
      vi.doMock(`../src/create/${module}.ts`, async (original) => {
        loaded.push(module)
        return original()
      })
    }
    vi.doMock('../src/import/api.ts', async (original) => {
      loaded.push('import')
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
    expect(await listed.json()).toMatchObject({ connections: [{ capabilities: { create: true } }] })
    expect((await admin.fetch(call('/tables?connection=main'))).status).toBe(200)
    await admin.close()
    expect(loaded).toEqual([])
    expect((await admin.fetch(call('/create-options?connection=main'))).status).toBe(200)
    expect([...loaded].sort()).toEqual(['api', 'mysql-facts'])
    const dry = await admin.fetch(
      call('/create', {
        connection: 'main',
        make: { kind: 'database', name: 'otw_cr_lazy', collation: 'utf8mb4_bin' },
        dryRun: true,
      }),
    )
    expect(dry.status, await dry.clone().text()).toBe(200)
    // An import's code is another's: a create never loads it.
    expect([...loaded].sort()).toEqual(['api', 'mysql-facts', 'mysql-sql'])
    const table = await admin.fetch(
      call('/create', {
        connection: 'main',
        make: {
          kind: 'table',
          database: 'conf',
          name: 'otw_cr_lazy',
          columns: [{ name: 'id', type: 'INT', nullable: false, default: { kind: 'none' } }],
          primaryKey: ['id'],
        },
        dryRun: true,
      }),
    )
    expect(table.status, await table.clone().text()).toBe(200)
    expect([...loaded].sort()).toEqual(['api', 'mysql-facts', 'mysql-sql', 'mysql-table'])
  })
})
