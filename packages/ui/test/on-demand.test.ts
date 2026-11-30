import { describe, expect, it } from 'vitest'
import { onDemand } from '../src/on-demand.ts'

describe('something fetched on demand', () => {
  it('isn’t fetched until asked for, and then once', async () => {
    let fetches = 0
    const part = onDemand(async () => `part ${++fetches}`)
    expect(fetches).toBe(0)
    expect(part.loaded).toBeUndefined()
    const [first, second] = await Promise.all([part.load(), part.load()])
    expect([first, second]).toEqual(['part 1', 'part 1'])
    expect(await part.load()).toBe('part 1')
    expect(part.loaded).toBe('part 1')
    expect(fetches).toBe(1)
  })

  it('forgets a fetch that failed, so the next one tries again', async () => {
    let fetches = 0
    const part = onDemand(async () => {
      if (++fetches === 1) throw new Error('offline')
      return 'part'
    })
    await expect(part.load()).rejects.toThrow('offline')
    expect(part.loaded).toBeUndefined()
    expect(await part.load()).toBe('part')
    expect(fetches).toBe(2)
  })
})
