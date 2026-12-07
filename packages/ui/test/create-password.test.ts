import { describe, expect, it, vi } from 'vitest'
import {
  ALPHABET,
  generatePassword,
  PASSWORD_LENGTH,
  passwordProblem,
} from '../src/create/password.ts'

/*
 * The User form's generated password: 24 characters drawn evenly from letters, digits and
 * `-_.~` with crypto.getRandomValues, one of each kind at least, so that MySQL's validate_password
 * at MEDIUM and MariaDB's simple_password_check take it, and it pastes into a URL or an .env file
 * as it is.
 */

const KINDS = [/[a-z]/, /[A-Z]/, /[0-9]/, /[-_.~]/]

/** A source of random bytes that hands out `bytes` in turn, then zeros. */
function fixed(bytes: number[]) {
  const queue = [...bytes]
  return (length: number) => Uint8Array.from({ length }, () => queue.shift() ?? 0)
}

describe('a generated password', () => {
  it('is 24 characters of letters, digits and -_.~, one of each kind at least', () => {
    expect(ALPHABET).toBe('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~')
    expect(PASSWORD_LENGTH).toBe(24)
    for (let i = 0; i < 2_000; i++) {
      const password = generatePassword()
      expect(password).toMatch(/^[A-Za-z0-9\-_.~]{24}$/)
      for (const kind of KINDS) expect(password).toMatch(kind)
    }
  })

  it('draws from the browser’s crypto.getRandomValues', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues')
    try {
      generatePassword()
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('skips the bytes that would favour the alphabet’s first characters: 198 and above', () => {
    // 66 characters fit 3 times in a byte's 256 values, with 58 left over: those are drawn again.
    const bytes = [255, 198, 0, 66 + 26, 132 + 52, 63, ...Array(20).fill(1)]
    expect(generatePassword(fixed(bytes))).toBe(`aA0_${'b'.repeat(20)}`)
  })

  it('is drawn again whole when a kind is missing, never patched where the kind was due', () => {
    // The first 24 draws hold no digit: thrown away, and the next 24 taken.
    const first = [0, 26, 62, ...Array(21).fill(1)]
    const second = [52, 0, 26, 62, ...Array(20).fill(2)]
    expect(generatePassword(fixed([...first, ...second]))).toBe(`0aA-${'c'.repeat(20)}`)
  })

  it('takes every character of the alphabet about as often', () => {
    const counts = new Map<string, number>()
    const draws = 3_000
    for (let i = 0; i < draws; i++) {
      for (const char of generatePassword()) counts.set(char, (counts.get(char) ?? 0) + 1)
    }
    expect(counts.size).toBe(66)
    // Each letter is 1 in 66 of the draws, the kinds' minimum aside: within a quarter of it.
    const expected = (draws * 24) / 66
    for (const char of 'abcxyzABCXYZ0189') {
      expect(Math.abs(counts.get(char)! - expected) / expected, char).toBeLessThan(0.25)
    }
  })
})

describe('a typed password', () => {
  it('is refused in the form as the server would refuse it: a pasted tab, nothing, too long', () => {
    expect(passwordProblem('abc\tdef-GH1')).toBe('The password can’t hold control characters.')
    expect(passwordProblem('')).toBe('The password can’t be empty.')
    expect(passwordProblem('x'.repeat(129))).toBe('The password is 128 characters at most.')
    expect(passwordProblem('ab\ud800cd')).toBe(
      'The password isn’t text: it holds half a character.',
    )
  })

  it('is taken otherwise, quotes, backslashes and all, as a generated one is', () => {
    expect(passwordProblem(`Typed'pw\\-1 é`)).toBe(null)
    expect(passwordProblem('😀'.repeat(128))).toBe(null)
    expect(passwordProblem(generatePassword())).toBe(null)
  })
})
