import { describe, expect, it } from 'vitest'
import { reached, sources } from './sources.ts'

/*
 * The Drop and Empty dialog is one file of the built app, fetched when a sidebar's menu first asks
 * for it: most visits drop nothing, and PostgreSQL and SQLite never do. That holds only while
 * nothing in the first script takes its code with a plain import, and what it shares with other
 * files is all in the first script: code it shared with another file fetched later (New, the
 * import dialog, the SQL editor) would be split into a file of its own, a second fetched with it.
 * The browser tests count the scripts.
 */

const DIALOG = 'workspace/DropDialog.tsx'
const ENTRY = 'main.tsx'

describe('the Drop dialog’s code', () => {
  it('takes of others only what the first script has: nothing of New’s, the editor’s or the import’s', () => {
    expect(sources.has(DIALOG)).toBe(true)
    const files = [...reached(DIALOG)]
    const packages = new Set(files.flatMap((name) => sources.get(name)!.packages))
    expect([...packages].sort()).toEqual(['react'])
    const first = reached(ENTRY)
    expect(files.filter((name) => name !== DIALOG && !first.has(name))).toEqual([])
    expect(files.filter((name) => sources.get(name)!.onDemand.length > 0)).toEqual([])
    // What shows the server's text, the sidebar's menus use too.
    expect(first.has('clean.ts')).toBe(true)
  })

  it('reaches the first script by no plain import: the sidebar and the workspace take its types alone', () => {
    const takers = [...sources]
      .filter(([name, imports]) => name !== DIALOG && imports.files.includes(DIALOG))
      .map(([name]) => name)
    expect(takers).toEqual([])
  })

  it('is fetched in one place, when a menu first asks for it', () => {
    const fetchers = [...sources]
      .filter(([, imports]) => imports.onDemand.includes(DIALOG))
      .map(([name, imports]) => [name, imports.onDemand])
    expect(fetchers).toEqual([['workspace/DropOnDemand.tsx', [DIALOG]]])
  })
})
