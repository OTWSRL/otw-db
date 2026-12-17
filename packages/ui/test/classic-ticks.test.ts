import { describe, expect, it } from 'vitest'
import { rowKeys, tickedRows } from '../src/classic/ticks.ts'

/*
 * Browse's ticks name rows by who they are, not where they stand: a stored row by its primary
 * key, a staged new row by the id it was staged with. A new row removed before a ticked one
 * leaves the tick on its row; "With selected" acts on the rows ticked, wherever they now are.
 */

const stored = (...keys: string[]) => keys.map((id) => ({ id }))

describe('the rows ticked', () => {
  it('are found again by who they are after a new row before them goes', () => {
    const before = rowKeys(stored('1', '2'), [{ id: 0 }, { id: 1 }, { id: 2 }])
    const ticked = new Set([before[3]!])
    // New row 1 (id 0) removed: new row 2 (id 1) is now the first new row, at index 2.
    const after = rowKeys(stored('1', '2'), [{ id: 1 }, { id: 2 }])
    expect(tickedRows(after, ticked)).toEqual([2])
  })

  it('never confuse a stored row with a new one, nor rows of another page', () => {
    const keys = rowKeys(stored('0', '1'), [{ id: 0 }, { id: 1 }])
    expect(new Set(keys).size).toBe(4)
    expect(
      tickedRows(rowKeys(stored('7', '8'), []), new Set(keys.filter(Boolean) as string[])),
    ).toEqual([])
  })

  it('leave out a row with no key to name it by', () => {
    const keys = rowKeys([{ id: '1' }, null], [])
    expect(keys[1]).toBeNull()
    expect(tickedRows(keys, new Set(['nothing']))).toEqual([])
  })

  it('follow the order of the rows shown, whatever order they were ticked in', () => {
    const keys = rowKeys(stored('a', 'b', 'c'), [])
    expect(tickedRows(keys, new Set([keys[2]!, keys[0]!]))).toEqual([0, 2])
  })
})
