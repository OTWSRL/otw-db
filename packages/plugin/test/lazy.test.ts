import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// A site imports the plugin's entry when it boots and its admin entry with every admin screen.
// Whatever they import comes along, so they import next to nothing: the engine, the drivers and
// the browser app's files load on the first request to the tool. This keeps it so.
const imports = (file: string) =>
  [
    ...readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').matchAll(
      /^import (type )?[^'"]*?from '([^']+)'/gms,
    ),
  ]
    .filter(([, typeOnly]) => !typeOnly)
    .map(([, , from]) => from)

describe('what the plugin loads before the Database screen is opened', () => {
  it('its entry: the CMS’s SDK and the route table, four lines that import nothing', () => {
    expect(imports('index.ts')).toEqual(['@otwdesign/sdk', '@otwdesign/db-core/routes'])
    const routes = readFileSync(new URL('../../core/src/routes.ts', import.meta.url), 'utf8')
    expect(routes).not.toMatch(/^import /m)
  })

  it('its admin entry: the names of the app’s two files, not the files', () => {
    expect(imports('admin.tsx')).toEqual([
      '@otwdesign/db-ui/entry',
      '@otwdesign/sdk',
      'react',
      './index',
    ])
  })

  it('the engine, the drivers and the app’s files: imported inside a function', () => {
    const entry = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    for (const name of ['@otwdesign/db-core', 'pg', 'pg-cursor']) {
      expect(entry).toContain(`import('${name}')`)
    }
    expect(entry).not.toContain('@otwdesign/db-ui')
  })
})
