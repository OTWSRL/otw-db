import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import viteConfig from '../vite.config.ts'

/*
 * The app takes the core's code three ways: the type checker by tsconfig's paths, the build by
 * vite's aliases, and these tests by the core's package.json. One that names another file, or
 * none, isn't seen until the built app runs the server's code or fails to load.
 */

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const json = (path: string) => JSON.parse(readFileSync(file(path), 'utf8')) as unknown

const core = json('../../core/package.json') as {
  name: string
  exports: Record<string, Record<string, string>>
}
const paths = (json('../tsconfig.json') as { compilerOptions: { paths: Record<string, string[]> } })
  .compilerOptions.paths
const aliases = viteConfig.resolve?.alias as Record<string, string>

/** Every module of the core the app's source names, with whether it takes more than types. */
function taken(): { specifier: string; code: boolean }[] {
  const sources = readdirSync(file('../src'), { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => readFileSync(file(`../src/${name}`), 'utf8'))
  return sources.flatMap((source) =>
    [
      ...source.matchAll(
        /^(import|export)\s+(type\s)?[^'"]*?from\s+['"](@otwdesign\/db-core[^'"]*)['"]/gm,
      ),
    ].map(([, , typesOnly, specifier]) => ({ specifier: specifier!, code: !typesOnly })),
  )
}

describe('what the app takes from the core', () => {
  it('is code only from entries the build finds in the core’s source', () => {
    const code = [...new Set(taken().flatMap((t) => (t.code ? [t.specifier] : [])))]
    expect(code).toContain(`${core.name}/format`)
    expect(code.filter((specifier) => !(specifier in aliases))).toEqual([])
  })

  it.each(['format', 'import'])(
    'finds %s at one file, for the type checker, the build and the tests',
    (entry) => {
      const source = core.exports[`./${entry}`]?.['@otwdesign/source']
      expect(source, 'the core’s package.json').toBeDefined()
      const tested = file(`../../core/${source}`)
      expect(existsSync(tested)).toBe(true)
      const specifier = `${core.name}/${entry}`
      expect(paths[specifier], 'tsconfig.json').toHaveLength(1)
      expect(file(`../${paths[specifier]![0]}`), 'tsconfig.json').toBe(tested)
      expect(aliases[specifier], 'vite.config.ts').toBe(tested)
      // Where the built core has it, for whoever installs the packages.
      expect(core.exports[`./${entry}`]).toMatchObject({
        types: source!.replace(/^\.\/src\//, './dist/').replace(/\.ts$/, '.d.ts'),
        default: source!.replace(/^\.\/src\//, './dist/').replace(/\.ts$/, '.js'),
      })
    },
  )

  it('takes the bare name for types alone: the build would read it as the server’s entry', () => {
    expect(aliases[core.name]).toBeUndefined()
    expect(taken().filter((t) => t.specifier === core.name && t.code)).toEqual([])
    expect(paths[core.name]).toEqual(['../core/src/browser.ts'])
  })
})
