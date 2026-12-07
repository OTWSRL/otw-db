import { describe, expect, it } from 'vitest'
import { reached, sources } from './sources.ts'

/*
 * The New dialog and its forms are one file of the built app, fetched when New is first opened:
 * most visits make nothing, and PostgreSQL and SQLite never do. That holds only while nothing in
 * the first script takes their code with a plain import, and what they share with other files is
 * all in the first script: code they share with another file fetched later (the import dialog,
 * the SQL editor) would be split into a file of its own, a second fetched with the dialog. The
 * browser tests count the scripts.
 */

const DIALOG = 'workspace/CreateDialog.tsx'
const ENTRY = 'main.tsx'

/** The dialog's own code: the dialog, and what is under create/. */
const isOwn = (name: string) => name === DIALOG || name.startsWith('create/')

describe('the New dialog’s code', () => {
  it('is read here from the files the app has, and the dialog takes all of create/', () => {
    expect(sources.has(DIALOG)).toBe(true)
    const own = [...sources.keys()].filter((name) => name.startsWith('create/')).sort()
    expect(own).toEqual([
      'create/DatabaseForm.tsx',
      'create/Done.tsx',
      'create/Review.tsx',
      'create/TableForm.tsx',
      'create/UserForm.tsx',
      'create/collations.ts',
      'create/password.ts',
      'create/table.ts',
      'create/user.ts',
    ])
    expect([...reached(DIALOG)].filter((name) => name.startsWith('create/')).sort()).toEqual(own)
  })

  it('takes of others only what the first script has: nothing of the editor’s or the import’s', () => {
    const files = [...reached(DIALOG)]
    const packages = new Set(files.flatMap((name) => sources.get(name)!.packages))
    expect([...packages].sort()).toEqual(['react'])
    const first = reached(ENTRY)
    expect(files.filter((name) => !isOwn(name) && !first.has(name))).toEqual([])
    expect(files.filter((name) => sources.get(name)!.onDemand.length > 0)).toEqual([])
  })

  it('reaches the first script by no plain import: only its own files take its code', () => {
    const takers = [...sources]
      .filter(([name, imports]) => !isOwn(name) && imports.files.some(isOwn))
      .map(([name]) => name)
    expect(takers).toEqual([])
  })

  it('is fetched in one place, when New is first opened', () => {
    const fetchers = [...sources]
      .filter(([, imports]) => imports.onDemand.some(isOwn))
      .map(([name, imports]) => [name, imports.onDemand])
    expect(fetchers).toEqual([['workspace/CreateOnDemand.tsx', [DIALOG]]])
  })
})
