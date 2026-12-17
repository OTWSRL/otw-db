import { describe, expect, it } from 'vitest'
import { reached, sources } from './sources.ts'

/*
 * Classic view is one file of the built app, fetched when it first shows: a visit in Tabbed view,
 * the default, downloads none of it. That holds only while nothing in the first script takes its
 * code with a plain import, and what it shares with other files is all in the first script: code
 * it shared with another file fetched later (the editor, New, Import, Drop) would be split into a
 * file of its own, a second fetched with it. The browser tests count the scripts.
 */

const ENTRY = 'main.tsx'
const FRAME = 'classic/Classic.tsx'

/** Classic's own code: what is under classic/. */
const isOwn = (name: string) => name.startsWith('classic/') && /\.tsx?$/.test(name)

describe('Classic view’s code', () => {
  it('is read here from the files the app has, and the frame takes all of classic/', () => {
    expect(sources.has(FRAME)).toBe(true)
    const own = [...sources.keys()].filter(isOwn).sort()
    expect(own.length).toBeGreaterThan(3)
    expect([...reached(FRAME)].filter(isOwn).sort()).toEqual(own)
  })

  it('takes of others only what the first script has: nothing of the editor’s or the dialogs’', () => {
    const files = [...reached(FRAME)].filter((name) => /\.tsx?$/.test(name))
    const packages = new Set(files.flatMap((name) => sources.get(name)!.packages))
    expect([...packages].sort()).toEqual([
      '@otwdesign/db-core/format',
      '@tanstack/react-virtual',
      'react',
      // flushSync, in the model both views share: the first script has react-dom to draw at all.
      'react-dom',
    ])
    const first = reached(ENTRY)
    expect(files.filter((name) => !isOwn(name) && !first.has(name))).toEqual([])
    for (const dialog of [
      'workspace/Editor.tsx',
      'workspace/CreateDialog.tsx',
      'workspace/ImportDialog.tsx',
      'workspace/DropDialog.tsx',
    ]) {
      expect(files, dialog).not.toContain(dialog)
    }
  })

  it('reaches the first script by no plain import: only its own files take its code', () => {
    const takers = [...sources]
      .filter(([name, imports]) => !isOwn(name) && imports.files.some(isOwn))
      .map(([name, imports]) => [name, imports.files.filter(isOwn)])
    expect(takers).toEqual([])
    // The stylesheet is the one thing of classic/ the first script takes: its look, not its code.
    expect(sources.get(ENTRY)!.files).toContain('classic/classic.css')
  })

  it('is fetched in one place, when Classic view first shows', () => {
    const fetchers = [...sources]
      .filter(([, imports]) => imports.onDemand.some(isOwn))
      .map(([name, imports]) => [name, imports.onDemand])
    expect(fetchers).toEqual([['workspace/ClassicOnDemand.tsx', [FRAME]]])
  })
})
