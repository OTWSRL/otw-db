import { describe, expect, it } from 'vitest'
import { reached, sources } from './sources.ts'

/*
 * The Import SQL dialog and all that reads, checks and sends a file are one file of the built
 * app, fetched when the dialog first opens. That holds only while nothing in the first script
 * takes their code with a plain import, and they take nothing of the SQL editor's (CodeMirror):
 * either would move code between the files. The splitter is shared with the SQL editor, which
 * cuts MySQL's statements with it: the build puts it in a small file of its own, fetched with
 * whichever of the two comes first. The build is not run here; the imports the source writes are
 * read instead. The browser tests count the scripts.
 */

const DIALOG = 'workspace/ImportDialog.tsx'

/** The dialog's own code: the dialog, and what is under import/. */
const isOwn = (name: string) => name === DIALOG || name.startsWith('import/')

describe('the import dialog’s code', () => {
  it('is read here from the files the app has', () => {
    expect(sources.has(DIALOG)).toBe(true)
    expect([...sources.keys()].filter((name) => name.startsWith('import/')).sort()).toEqual([
      'import/check.ts',
      'import/clean.ts',
      'import/head.ts',
      'import/lex.ts',
      'import/run.ts',
      'import/source.ts',
      'import/summary.ts',
    ])
    // The dialog takes all of them, so they are one file with it.
    expect([...reached(DIALOG)].filter((name) => name.startsWith('import/')).sort()).toEqual(
      [...sources.keys()].filter((name) => name.startsWith('import/')).sort(),
    )
  })

  it('takes nothing of the SQL editor’s: no CodeMirror, and not the editor', () => {
    const files = [...reached(DIALOG)]
    const packages = new Set(files.flatMap((name) => sources.get(name)!.packages))
    expect([...packages].sort()).toEqual(['@otwdesign/db-core/import', 'react'])
    expect(files).not.toContain('workspace/Editor.tsx')
    expect(files.filter((name) => sources.get(name)!.onDemand.length > 0)).toEqual([])
  })

  it('reaches the first script by no plain import: only its own files take its code, and the editor its splitter', () => {
    const takers = [...sources]
      .filter(([name, imports]) => !isOwn(name) && imports.files.some(isOwn))
      .map(([name, imports]) => [name, imports.files.filter(isOwn)])
    expect(takers).toEqual([['split.ts', ['import/lex.ts']]])
    expect(reached('main.tsx').has('split.ts')).toBe(false)
  })

  it('is fetched in one place, when the dialog is first opened', () => {
    const fetchers = [...sources]
      .filter(([, imports]) => imports.onDemand.some(isOwn))
      .map(([name, imports]) => [name, imports.onDemand])
    expect(fetchers).toEqual([['workspace/ImportOnDemand.tsx', [DIALOG]]])
  })
})
