import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createDbAdmin, type DbAdminOptions } from '../src/index.ts'

/*
 * A host sets `imports` from what the READMEs say it takes. A range written there that isn't the
 * one createDbAdmin() enforces is found when a deploy throws at start.
 */

const GUIDES = ['../../../README.md', '../README.md']
/** "each a whole number from 1 to 2,147,483,647", over a line's end too. */
const RANGE = /each a whole number from ([\d,]+) to ([\d,]+)/

const withImports = (imports: DbAdminOptions['imports']) => () =>
  void createDbAdmin({ connections: [], authorize: () => null, imports })

describe.each(GUIDES)('what %s says `imports` takes', (guide) => {
  const text = readFileSync(new URL(guide, import.meta.url), 'utf8').replace(/\s+/g, ' ')
  const [, low, high] = (RANGE.exec(text) ?? []).map((number) => Number(number.replaceAll(',', '')))

  it('is the range createDbAdmin() takes, and its message gives', () => {
    expect([low, high], 'the range the guide gives').toEqual([
      expect.any(Number),
      expect.any(Number),
    ])
    for (const name of ['statementTimeoutMs', 'idleMs', 'pauseMs', 'perDriver'] as const) {
      expect(withImports({ [name]: low }), `${name}: ${low}`).not.toThrow()
      expect(withImports({ [name]: high }), `${name}: ${high}`).not.toThrow()
      for (const outside of [low! - 1, high! + 1]) {
        expect(withImports({ [name]: outside }), `${name}: ${outside}`).toThrow(
          `imports.${name} is a whole number from ${low} to ${high}, not ${outside}.`,
        )
      }
    }
  })
})
