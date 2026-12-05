import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/*
 * The Import SQL dialog and all that reads, splits, checks and sends a file are one file of the
 * built app, fetched when the dialog first opens. That holds only while nothing in the first
 * script takes their code with a plain import, and they take nothing of the SQL editor's
 * (CodeMirror): either would move code between the files, or make a fourth. The build is not
 * run here; the imports the source writes are read instead. The browser tests count the scripts.
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url))
const DIALOG = 'workspace/ImportDialog.tsx'

interface Imports {
  /** What the file takes code from with a plain import: other files of the app, by path. */
  files: string[]
  /** And packages, by name. */
  packages: string[]
  /** The files it fetches with import(). */
  onDemand: string[]
}

const STATIC =
  /^(?:import|export)\s+(type\s)?[^'"]*?from\s+['"]([^'"]+)['"]|^import\s+['"]([^'"]+)['"]/gm
const ON_DEMAND = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

const sources = new Map<string, Imports>(
  readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => [name.replaceAll('\\', '/'), importsOf(name)]),
)

function importsOf(name: string): Imports {
  const text = readFileSync(join(SRC, name), 'utf8')
  const here = (specifier: string) =>
    relative(SRC, resolve(dirname(join(SRC, name)), specifier)).replaceAll('\\', '/')
  const found: Imports = { files: [], packages: [], onDemand: [] }
  for (const [, typesOnly, from, bare] of text.matchAll(STATIC)) {
    const specifier = (from ?? bare)!
    if (typesOnly) continue
    if (specifier.startsWith('.')) found.files.push(here(specifier))
    else found.packages.push(specifier)
  }
  for (const [, specifier] of text.matchAll(ON_DEMAND)) found.onDemand.push(here(specifier!))
  return found
}

/** The dialog's own code: the dialog, and what is under import/. */
const isOwn = (name: string) => name === DIALOG || name.startsWith('import/')

/** Every file whose code comes with `name`'s, itself included. */
function reached(name: string, seen = new Set<string>()): Set<string> {
  if (seen.has(name)) return seen
  seen.add(name)
  for (const file of sources.get(name)?.files ?? []) reached(file, seen)
  return seen
}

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

  it('reaches the first script by no plain import: only its own files take its code', () => {
    const takers = [...sources]
      .filter(([name, imports]) => !isOwn(name) && imports.files.some(isOwn))
      .map(([name]) => name)
    expect(takers).toEqual([])
  })

  it('is fetched in one place, when the dialog is first opened', () => {
    const fetchers = [...sources]
      .filter(([, imports]) => imports.onDemand.some(isOwn))
      .map(([name, imports]) => [name, imports.onDemand])
    expect(fetchers).toEqual([['workspace/ImportOnDemand.tsx', [DIALOG]]])
  })
})
