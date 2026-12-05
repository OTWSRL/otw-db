import { afterEach, describe, expect, inject, it, vi } from 'vitest'
import type { DbAdmin, ImportStarted, ImportStatus } from '../src/index.ts'
import type { ImportLine } from '../src/import/protocol.ts'

/*
 * When an import's code is loaded, and what two copies of it in one process share. In a file of
 * its own: both tests load the core afresh, and nothing else should run on what that leaves.
 */

const IMPORT_MODULES = ['api', 'audit', 'grants', 'frames']
const FILE = { name: 'shop.sql', size: 1_024, statements: 9 }

function call(path: string, body?: unknown, bytes?: Uint8Array): Request {
  return new Request(`http://example.com/db/api${path}`, {
    method: body === undefined && !bytes ? 'GET' : 'POST',
    headers: {
      host: 'example.com',
      'x-db-admin': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(bytes ? { body: bytes as BodyInit } : {}),
  })
}

describe.each([
  ['MySQL', 'mysqlUrl' as const],
  ['MariaDB', 'mariadbUrl' as const],
])('the import code, in a tool over %s', (_product, key) => {
  const admins: DbAdmin[] = []
  /** The database the server's URL names: nothing is written to it. */
  const database = new URL(inject(key)).pathname.slice(1)

  /** A copy of the core loaded for this test alone, and a tool made by it. */
  async function freshTool() {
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
    return { core, admin }
  }

  const starting = () =>
    call('/import-start', { connection: 'main', database, confirm: database, file: FILE })

  afterEach(async () => {
    await Promise.all(admins.splice(0).map((admin) => admin.close()))
    for (const module of IMPORT_MODULES) vi.doUnmock(`../src/import/${module}.ts`)
    vi.doUnmock('../src/drivers/mysql-import.ts')
    vi.resetModules()
  })

  it('is not loaded before an import endpoint is called, and the connection’s not before one opens', async () => {
    const loaded: string[] = []
    for (const module of IMPORT_MODULES) {
      vi.doMock(`../src/import/${module}.ts`, async (original) => {
        loaded.push(module)
        return original()
      })
    }
    vi.doMock('../src/drivers/mysql-import.ts', async (original) => {
      loaded.push('mysql-import')
      return original()
    })
    const { admin } = await freshTool()
    const listed = await admin.fetch(call('/connections'))
    expect(await listed.json()).toMatchObject({ connections: [{ capabilities: { import: true } }] })
    expect((await admin.fetch(call('/tables?connection=main'))).status).toBe(200)
    // Closing a tool that never imported loads nothing either.
    await admin.close()
    expect(loaded).toEqual([])
    expect((await admin.fetch(call('/import-options?connection=main'))).status).toBe(200)
    expect([...loaded].sort()).toEqual(['api', 'audit', 'frames', 'grants'])
    const started = await admin.fetch(starting())
    expect(started.status).toBe(200)
    expect(loaded).toContain('mysql-import')
  })

  it('shares its imports with another copy of itself: one registry for the process', async () => {
    const one = await freshTool()
    // Its import code is loaded now, with the rest of this copy.
    const begun = await one.admin.fetch(starting())
    expect(begun.status, await begun.clone().text()).toBe(200)
    const started = (await begun.json()) as ImportStarted
    const two = await freshTool()
    expect(two.core.createDbAdmin).not.toBe(one.core.createDbAdmin)
    expect(two.core.DbAdminError).not.toBe(one.core.DbAdminError)

    const at = `connection=main&import=${started.import}`
    const status = await two.admin.fetch(call(`/import-status?${at}`))
    expect((await status.json()) as ImportStatus).toMatchObject({ state: 'idle', done: 0 })
    // The viewer's one place is taken, whichever copy is asked.
    const second = await two.admin.fetch(starting())
    expect(await second.json()).toMatchObject({ error: { code: 'import-open' } })
    // What the import itself refuses reaches this copy's handler as its own refusal, not a 500.
    const { encodeFrames } = await import('../src/import/frames.ts')
    const run = (start: number) =>
      two.admin.fetch(
        call(
          `/import-run?${at}&start=${start}&count=1&nbe=0&aq=0`,
          undefined,
          encodeFrames(['DO 0']),
        ),
      )
    const elsewhere = await run(7)
    expect(elsewhere.status).toBe(409)
    expect(await elsewhere.json()).toMatchObject({ error: { code: 'import-position' } })
    const lines = (await (await run(1)).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ImportLine)
    expect(lines.at(-1)).toEqual({ type: 'done', done: 1, inTransaction: false })
    const ended = await two.admin.fetch(
      call('/import-end', { connection: 'main', import: started.import }),
    )
    expect(await ended.json()).toEqual({ done: 1, rolledBack: false })
    // And the first copy hears of it.
    const after = await one.admin.fetch(call(`/import-status?${at}`))
    expect(await after.json()).toMatchObject({ state: 'ended', done: 1 })
  })
})
