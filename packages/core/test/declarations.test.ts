import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/*
 * A host's type checker reads every declaration file its imports reach, unless it runs with
 * skipLibCheck. One of ours that names a package the host need not have installed (mysql2 on a
 * PostgreSQL host, pg on a SQLite one) fails that host's build with "Cannot find module". The
 * workspace hides it, where every package's devDependencies are installed, and the packed check
 * finds it only after everything else has run.
 *
 * So the declarations are made here as the build makes them, and read from each entry a host can
 * import, for the packages they name.
 */

const PACKAGES = fileURLToPath(new URL('../..', import.meta.url))

interface Manifest {
  name: string
  exports: Record<string, { types?: string }>
  dependencies?: Record<string, string>
}

/** The packages whose declarations `tsc` writes: the others ship source, or declarations by hand. */
const built = readdirSync(PACKAGES).filter((folder) =>
  existsSync(join(PACKAGES, folder, 'tsconfig.build.json')),
)

/** The package's declaration files by path, as `tsc -p tsconfig.build.json` writes them. */
function declarationsOf(dir: string): Map<string, string> {
  const config = ts.getParsedCommandLineOfConfigFile(
    join(dir, 'tsconfig.build.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (problem) => fail([problem]) },
  )!
  const program = ts.createProgram(config.fileNames, config.options)
  const files = new Map<string, string>()
  const { diagnostics } = program.emit(
    undefined,
    (name, text) => files.set(resolve(name), text),
    undefined,
    true,
  )
  if (diagnostics.length) fail(diagnostics)
  return files
}

function fail(problems: readonly ts.Diagnostic[]): never {
  throw new Error(
    problems.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'),
  )
}

/** Every module a declaration file names: imports, re-exports, `import('…')` types, references. */
function namedIn(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const names = source.typeReferenceDirectives.map((reference) => reference.fileName)
  const visit = (node: ts.Node): void => {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isModuleDeclaration(node)
        ? ts.isModuleDeclaration(node)
          ? node.name
          : node.moduleSpecifier
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
          ? node.argument.literal
          : ts.isExternalModuleReference(node)
            ? node.expression
            : undefined
    if (specifier && ts.isStringLiteral(specifier)) names.push(specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

/** The package of a module's name: `mysql2/promise` is mysql2's, `@scope/name/entry` is `@scope/name`'s. */
function packageOf(specifier: string): string {
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/')
}

/**
 * What the declarations reached from `entry` name outside the package, each with the files that
 * name it. A file of the package that is named and was not written is among them: a host would
 * not find it either.
 */
function outside(files: Map<string, string>, entry: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const seen = new Set<string>()
  const note = (name: string, by: string) => found.set(name, (found.get(name) ?? new Set()).add(by))
  const read = (file: string, by: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    const text = files.get(file)
    if (text === undefined) return void note(`${file} (not written)`, by)
    for (const specifier of namedIn(file, text)) {
      // The build keeps a relative name's `.ts`, and writes the file as `.d.ts`.
      if (specifier.startsWith('.')) {
        read(resolve(dirname(file), specifier).replace(/(?<!\.d)\.ts$/, '.d.ts'), file)
      } else {
        note(specifier, file)
      }
    }
  }
  read(entry, 'package.json')
  return found
}

describe('the reader of a declaration file', () => {
  it('finds a module however the file names it', () => {
    const text = `/// <reference types="a" />
import type * as B from 'b/promise'
import type { C } from '@scope/c/entry'
export { d } from './d.ts'
export type * from 'e'
import F = require('f')
export declare function g(): import('g').G
declare module 'h' {}
export declare const local: string`
    expect(namedIn('x.d.ts', text).sort()).toEqual(
      ['./d.ts', '@scope/c/entry', 'a', 'b/promise', 'e', 'f', 'g', 'h'].sort(),
    )
    expect(['b/promise', '@scope/c/entry', 'e'].map(packageOf)).toEqual(['b', '@scope/c', 'e'])
  })
})

describe.each(built)('the declarations a host’s type checker reads from packages/%s', (folder) => {
  const dir = join(PACKAGES, folder)
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest
  const entries = Object.values(manifest.exports).flatMap(({ types }) => (types ? [types] : []))

  it('name only Node’s own modules and the packages that come with this one', () => {
    expect(entries.length).toBeGreaterThan(0)
    const files = declarationsOf(dir)
    const installed = new Set(Object.keys(manifest.dependencies ?? {}))
    const missing = entries.flatMap((entry) =>
      [...outside(files, join(dir, entry))]
        .filter(([name]) => !isBuiltin(name) && !installed.has(packageOf(name)))
        .map(([name, by]) =>
          `${entry} reaches ${name} in ${[...by].join(', ')}`.replaceAll(dir, '.'),
        ),
    )
    expect(missing).toEqual([])
  }, 120_000)
})
