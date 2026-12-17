import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/*
 * What the docs and the changeset say of Classic view wraps at 100 columns, as prettier wraps the
 * code (printWidth): prettier keeps prose as it is written, so a line left long stays long.
 */

const repo = new URL('../../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, repo), 'utf8')

/** The changeset, while there is one: a release takes it into the packages' changelogs. */
const changeset = () =>
  existsSync(new URL('.changeset/classic-view.md', repo)) ? read('.changeset/classic-view.md') : ''

/** The lines of `text` longer than 100 characters, with their numbers. */
const long = (text: string, first = 1) =>
  text
    .split('\n')
    .flatMap((line, i) => ([...line].length > 100 ? [`${first + i}: ${line.slice(0, 50)}…`] : []))

describe('what is written of Classic view', () => {
  it('wraps at 100 columns in the changeset', () => {
    expect(long(changeset())).toEqual([])
  })

  it('gives a size in the changeset, if any, as about so much: no figure that goes stale', () => {
    // A release note stays as it was released, while the script grows with each change after it.
    const unsaid = changeset().replace(/\(about [^)]*\)/g, '')
    expect(unsaid.match(/[^.\n]*\d[\d.,]* ?[KM]B[^.\n]*/g) ?? []).toEqual([])
  })

  it('wraps at 100 columns in the README’s section', () => {
    const readme = read('README.md')
    const from = readme.indexOf('\n## Classic view\n')
    const to = readme.indexOf('\n## ', from + 1)
    expect(from).toBeGreaterThan(-1)
    const first = readme.slice(0, from).split('\n').length + 1
    expect(long(readme.slice(from + 1, to), first)).toEqual([])
  })
})
