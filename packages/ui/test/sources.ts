import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/*
 * What each file of the app takes code from, as its source writes it: for the tests of what the
 * build puts in which file. The build is not run here; the imports are read instead.
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url))

export interface Imports {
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

/** Every file of the app's source, by its path under src/, with what it imports. */
export const sources = new Map<string, Imports>(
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

/** Every file whose code comes with `name`'s by plain imports, itself included. */
export function reached(name: string, seen = new Set<string>()): Set<string> {
  if (seen.has(name)) return seen
  seen.add(name)
  for (const file of sources.get(name)?.files ?? []) reached(file, seen)
  return seen
}
