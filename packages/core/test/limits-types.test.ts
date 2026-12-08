import { describe, expect, expectTypeOf, it } from 'vitest'
import { DEFAULT_LIMITS, type DbAdminOptions, type Limits } from '../src/index.ts'

/*
 * `Limits` as hosts already write it. A host that built a whole `Limits` of its own before a Go
 * had a time limit must still compile: the type checker runs this file (`pnpm typecheck`).
 */

describe('Limits', () => {
  it('takes a host’s own whole Limits written before scriptMs, as the type of its own', () => {
    const before: Limits = { maxRows: 500, timeoutMs: 10_000 }
    const options: Pick<DbAdminOptions, 'limits'> = { limits: before }
    expectTypeOf(before).toExtend<Limits>()
    expectTypeOf<Limits['scriptMs']>().toEqualTypeOf<number | undefined>()
    expect(options.limits).toEqual({ maxRows: 500, timeoutMs: 10_000 })
  })

  it('fills every limit in its defaults, a Go’s 5 minutes too', () => {
    expectTypeOf(DEFAULT_LIMITS).toEqualTypeOf<Required<Limits>>()
    expect(DEFAULT_LIMITS.scriptMs).toBe(300_000)
  })
})
