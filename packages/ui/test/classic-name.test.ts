import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/*
 * The second layout's name is "Classic view", and nothing of another tool is copied into it or
 * named for it: not in its code, its stylesheet, its tests, nor in what the docs and the
 * changeset say of it. (The importer's notes on the dumps other tools write are another matter,
 * and stay as they are.) The names it never uses are known here by their SHA-256 alone, so that
 * this file names them no more than the others do.
 */

const repo = new URL('../../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, repo), 'utf8')

/** Another tool's name, and its short form. */
const NEVER = new Set([
  'c447c6fc675bdcf9229d1a968ffea442a007cbda363e3e81f3783a09c05d9d85',
  '9d68f3c249043ddcdc96aae629ecbe04928338695864837a47f945dd0cfe5e20',
])

/** The words of `text` that are such a name, whatever their case. */
const named = (text: string) =>
  (text.match(/[a-z]+/gi) ?? []).filter((word) =>
    NEVER.has(createHash('sha256').update(word.toLowerCase()).digest('hex')),
  )

/** Classic view's own files, and those made for it. */
const OWN = [
  ...readdirSync(new URL('packages/ui/src/classic/', repo)).map(
    (f) => `packages/ui/src/classic/${f}`,
  ),
  ...readdirSync(new URL('packages/ui/test/', repo))
    .filter((f) => f.startsWith('classic-') || f === 'view.test.ts')
    .map((f) => `packages/ui/test/${f}`),
  'packages/ui/src/view.ts',
  'packages/ui/src/workspace/ClassicOnDemand.tsx',
  'e2e/classic.spec.ts',
  // While there is one: a release takes it into the packages' changelogs, read below.
  ...['.changeset/classic-view.md'].filter((path) => existsSync(new URL(path, repo))),
]

/** A Markdown file's section under `heading`, to the next heading of its level or above. */
function section(markdown: string, heading: string): string {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.startsWith(`## ${heading}`))
  const end = lines.findIndex((line, i) => i > start && /^#{1,2} /.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

/** The paragraphs of a Markdown file that speak of Classic view. */
const ofClassic = (markdown: string) =>
  markdown.split(/\n\s*\n/).filter((paragraph) => /classic view/i.test(paragraph))

describe('Classic view’s name', () => {
  it('names no other tool in its code, its stylesheet and its tests', () => {
    expect(OWN.length).toBeGreaterThan(20)
    expect(OWN.filter((path) => named(read(path)).length)).toEqual([])
  })

  it('names none in what the docs say of it, nor in the option that chooses it', () => {
    const readme = read('README.md')
    const plan = read('docs/plan.md')
    const option = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*view\?: UiView/.exec(
      read('packages/core/src/handler.ts'),
    )
    const said = [
      section(readme, 'Classic view'),
      ...ofClassic(readme),
      section(plan, 'Classic view'),
      ...ofClassic(read('packages/ui/README.md')),
      ...ofClassic(read('packages/core/README.md')),
      ...ofClassic(read('packages/ui/CHANGELOG.md')),
      // The option's own words, as a host's editor shows them.
      option![1]!,
    ]
    expect(said.every((text) => text.length > 0)).toBe(true)
    expect(said.filter((text) => named(text).length)).toEqual([])
  })
})
