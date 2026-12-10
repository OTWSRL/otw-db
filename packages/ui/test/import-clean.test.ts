import { describe, expect, it } from 'vitest'
import { oneLine, shown } from '../src/clean.ts'

/** The character that stands in for one that isn't shown. */
const R = '\ufffd'

describe('text from a file, as it is shown', () => {
  it('is itself when it holds nothing but what can be seen', () => {
    for (const text of [
      'wp_posts',
      'Größe – 名前 😀',
      'a b',
      'it\'s `quoted` "twice" \\ <b>&amp;',
      '',
    ]) {
      expect(shown(text, 100)).toBe(text)
    }
  })

  it('has every C0 control character replaced, and DEL', () => {
    for (let code = 0; code < 0x20; code += 1) {
      if (code === 9 || code === 10 || code === 13) continue
      expect(shown(`a${String.fromCharCode(code)}b`, 100), `U+${code.toString(16)}`).toBe(`a${R}b`)
    }
    expect(shown('a\x7fb', 100)).toBe(`a${R}b`)
    // An escape sequence, as a terminal would take it.
    expect(shown('\x1b[2J\x1b]52;c;x\x07', 100)).toBe(`${R}[2J${R}]52;c;x${R}`)
  })

  it('has every C1 control character replaced', () => {
    for (let code = 0x80; code < 0xa0; code += 1) {
      expect(shown(`a${String.fromCharCode(code)}b`, 100), `U+${code.toString(16)}`).toBe(`a${R}b`)
    }
    // The first character after them is a space that doesn't break, and stays.
    expect(shown('a\u00a0b', 100)).toBe('a\u00a0b')
  })

  it('has a tab and a line’s end shown as a space: it is one line', () => {
    expect(shown('CREATE TABLE t (\r\n\tid int\n)', 100)).toBe('CREATE TABLE t (   id int )')
    expect(shown('a\u2028b\u2029c', 100)).toBe('a b c')
  })

  it('has the characters that turn text around replaced', () => {
    const marks = [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e]
    for (const code of [...marks, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(shown(`a${String.fromCodePoint(code)}b`, 100), `U+${code.toString(16)}`).toBe(`a${R}b`)
    }
    // A file's name that reads as another kind of file.
    expect(shown('dump\u202egpj.sql', 100)).toBe(`dump${R}gpj.sql`)
  })

  it('has the characters of no width replaced, and those that show as nothing', () => {
    const none = [0x00ad, 0x034f, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2064, 0xfeff]
    for (const code of [...none, 0x115f, 0x1160, 0x3164, 0xffa0, 0xfff9, 0xe0001, 0xe0041]) {
      expect(shown(`a${String.fromCodePoint(code)}b`, 100), `U+${code.toString(16)}`).toBe(`a${R}b`)
    }
  })

  it('has half of a pair replaced, and a whole pair kept', () => {
    expect(shown('a\ud83db', 100)).toBe(`a${R}b`)
    expect(shown('a\ude00b', 100)).toBe(`a${R}b`)
    expect(shown('a😀b', 100)).toBe('a😀b')
  })

  it('replaces each one, and so is as long as before', () => {
    expect(shown('\u202e\u200b\u0000', 100)).toBe(R + R + R)
  })

  it('is cut at the most characters it may have, with a mark that it was', () => {
    expect(shown('abcdef', 6)).toBe('abcdef')
    expect(shown('abcdef', 5)).toBe('abcde…')
    expect(shown('abcdef', 0)).toBe('…')
    // Never in the middle of a pair.
    expect(shown('abc😀def', 4)).toBe('abc…')
    expect(shown('abc😀def', 5)).toBe('abc😀…')
    // What is replaced counts as the one character it becomes.
    expect(shown('\u202e\u202e\u202ex', 3)).toBe(`${R}${R}${R}…`)
  })

  it('is cut before it is read: megabytes take no longer than a line', () => {
    const text = '\u202e'.repeat(4_000_000)
    const start = performance.now()
    for (let i = 0; i < 1_000; i += 1) shown(text, 80)
    expect(performance.now() - start).toBeLessThan(1_000)
    expect(shown(text, 80)).toBe(`${R.repeat(80)}…`)
  })
})

describe('a name on one line, as the sidebar’s rows and the tabs show it', () => {
  it('has each line’s end shown as a space, a CR LF as one', () => {
    expect(oneLine('nl\nname')).toBe('nl name')
    expect(oneLine('a\r\nb\rc\vd\fe\u0085f\u2028g\u2029h')).toBe('a b c d e f g h')
  })

  it('keeps everything else as it is: spaces, a tab, what isn’t shown elsewhere', () => {
    for (const text of [' lead', 'two  spaces', 'a\tb', 'zero\u200bwidth', 'plain']) {
      expect(oneLine(text)).toBe(text)
    }
  })
})
