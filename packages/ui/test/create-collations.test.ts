import { describe, expect, it } from 'vitest'
import { collationChoices } from '../src/create/collations.ts'

/** As create-options lists them: the server's own first, then its set's, then the rest by set. */
const LISTS = {
  product: 'MySQL',
  version: '8.4.3',
  characterSet: 'utf8mb4',
  collations: [
    { name: 'utf8mb4_0900_ai_ci', characterSet: 'utf8mb4' },
    { name: 'utf8mb4_bin', characterSet: 'utf8mb4' },
    { name: 'ascii_bin', characterSet: 'ascii' },
    { name: 'latin1_bin', characterSet: 'latin1' },
    { name: 'latin1_swedish_ci', characterSet: 'latin1' },
  ],
}

describe('the collations the Database form offers', () => {
  it('are the server’s own character set’s, its own collation first, until every set is asked for', () => {
    expect(collationChoices(LISTS, false, 'utf8mb4_0900_ai_ci')).toEqual([
      { characterSet: 'utf8mb4', names: ['utf8mb4_0900_ai_ci', 'utf8mb4_bin'] },
    ])
    expect(collationChoices(LISTS, true, 'utf8mb4_0900_ai_ci')).toEqual([
      { characterSet: 'utf8mb4', names: ['utf8mb4_0900_ai_ci', 'utf8mb4_bin'] },
      { characterSet: 'ascii', names: ['ascii_bin'] },
      { characterSet: 'latin1', names: ['latin1_bin', 'latin1_swedish_ci'] },
    ])
  })

  it('keep the one chosen in another set, once the others are put away again', () => {
    expect(collationChoices(LISTS, false, 'latin1_bin')).toEqual([
      { characterSet: 'utf8mb4', names: ['utf8mb4_0900_ai_ci', 'utf8mb4_bin'] },
      { characterSet: 'latin1', names: ['latin1_bin', 'latin1_swedish_ci'] },
    ])
  })
})
