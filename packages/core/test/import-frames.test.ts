import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as browser from '../src/browser.ts'
import { DbAdminError } from '../src/errors.ts'
import * as charsets from '../src/import/charsets.ts'
import * as frames from '../src/import/frames.ts'
import { decodeFrames, encodeFrames } from '../src/import/frames.ts'
import * as protocol from '../src/import/protocol.ts'
import {
  IMPORT_BATCH_BYTES,
  IMPORT_BATCH_STATEMENTS,
  IMPORT_HEARTBEAT_MS,
  IMPORT_STATEMENT_BYTES,
} from '../src/import/protocol.ts'
import * as shared from '../src/import/shared.ts'
import * as server from '../src/index.ts'

const utf8 = new TextEncoder()

/** A batch written by hand, so a frame can say any length, whatever it holds. */
function batch(...frames: [says: number, holds: string | number[]][]): Uint8Array {
  const parts = frames.flatMap(([says, holds]) => [
    [says >>> 24, (says >>> 16) & 255, (says >>> 8) & 255, says & 255],
    typeof holds === 'string' ? [...utf8.encode(holds)] : holds,
  ])
  return Uint8Array.from(parts.flat())
}

/** What `run` was refused with: the API's own error, never a TypeError or a RangeError. */
function refusal(run: () => unknown): DbAdminError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(DbAdminError)
    return error as DbAdminError
  }
  throw new Error('It was taken.')
}

function refused(run: () => unknown, message: string): void {
  const error = refusal(run)
  expect(error.message).toBe(message)
  expect(error.status).toBe(400)
  expect(error.code).toBe('bad-request')
}

describe('the protocol’s limits', () => {
  it('are 4 MiB and 1,000 statements a batch, and a line every 10 seconds', () => {
    expect(IMPORT_BATCH_BYTES).toBe(4_194_304)
    expect(IMPORT_BATCH_STATEMENTS).toBe(1_000)
    expect(IMPORT_HEARTBEAT_MS).toBe(10_000)
  })

  it('leave one statement the batch less its length', () => {
    expect(IMPORT_STATEMENT_BYTES).toBe(4_194_300)
  })
})

describe('encodeFrames', () => {
  it('writes each statement as its length in four bytes, big end first, then its UTF-8', () => {
    expect([...encodeFrames(['a', 'é!'])]).toEqual([0, 0, 0, 1, 0x61, 0, 0, 0, 3, 0xc3, 0xa9, 0x21])
    const long = encodeFrames(['x'.repeat(0x01_02_03)])
    expect([...long.subarray(0, 4)]).toEqual([0, 1, 2, 3])
    expect(long.byteLength).toBe(4 + 0x01_02_03)
  })

  it('refuses a batch of none, and one of more than 1,000', () => {
    refused(() => encodeFrames([]), 'A batch holds 1 to 1,000 statements, not 0.')
    refused(
      () => encodeFrames(Array<string>(1_001).fill('DO 0')),
      'A batch holds 1 to 1,000 statements, not 1,001.',
    )
  })

  it('refuses an empty statement, saying which', () => {
    refused(() => encodeFrames(['DO 0', '', 'DO 0']), 'Statement 2 of the batch is empty.')
  })

  it('refuses half a surrogate pair, which UTF-8 can’t carry', () => {
    refused(
      () => encodeFrames(['DO 0', "SELECT '\ud83c'"]),
      "Statement 2 of the batch isn't whole Unicode: it has half of a surrogate pair.",
    )
    refused(
      () => encodeFrames(["SELECT '\udf0d\ud83c'"]),
      "Statement 1 of the batch isn't whole Unicode: it has half of a surrogate pair.",
    )
    expect(() => encodeFrames(["SELECT '🌍'"])).not.toThrow()
  })

  it('refuses a batch past 4 MiB, lengths counted', () => {
    const half = 'x'.repeat(IMPORT_BATCH_BYTES / 2 - 4)
    expect(encodeFrames([half, half]).byteLength).toBe(IMPORT_BATCH_BYTES)
    const error = refusal(() => encodeFrames([half, `${half}x`]))
    expect(error.message).toBe('A batch of statements is 4 MB at most.')
    expect(error.status).toBe(413)
    expect(error.code).toBe('too-large')
    // Two bytes a letter: the limit is on what is sent, not on how many characters it is.
    expect(refusal(() => encodeFrames(['é'.repeat(IMPORT_BATCH_BYTES / 2)])).status).toBe(413)
  })
})

describe('decodeFrames', () => {
  it('reads back what was written, multi-byte characters and all', () => {
    const statements = [
      "INSERT INTO `città` VALUES ('Ħéļĺø', '日本語', '🌍👩‍👩‍👧', 'é')",
      // A byte order mark is the statement's own: a decoder that drops it changes the text.
      "﻿SELECT '﻿'",
      "SELECT 'a\0b', 'line\r\nline', '\\'', ' ', '�', '￿', '\u{10ffff}'",
      ' ',
      '\0',
    ]
    expect(decodeFrames(encodeFrames(statements), statements.length)).toEqual(statements)
  })

  it('reads a batch of 1,000 statements, and one statement as long as a batch may be', () => {
    const many = Array.from({ length: IMPORT_BATCH_STATEMENTS }, (_, i) => `DO ${i}`)
    expect(decodeFrames(encodeFrames(many), many.length)).toEqual(many)
    const long = ['x'.repeat(IMPORT_STATEMENT_BYTES)]
    const body = encodeFrames(long)
    expect(body.byteLength).toBe(IMPORT_BATCH_BYTES)
    expect(decodeFrames(body, 1)).toEqual(long)
  })

  it('reads a body that is a view into a bigger buffer', () => {
    const body = encodeFrames(['SELECT 1', 'SELECT 2'])
    const buffer = new Uint8Array(body.byteLength + 9).fill(0xff)
    buffer.set(body, 5)
    expect(decodeFrames(buffer.subarray(5, 5 + body.byteLength), 2)).toEqual([
      'SELECT 1',
      'SELECT 2',
    ])
  })

  it('refuses a frame that says it is longer than what is left', () => {
    refused(
      () => decodeFrames(batch([4, 'DO 0'], [9, 'DO 1']), 2),
      'Statement 2 of the batch says it is 9 bytes long, with 4 bytes left.',
    )
    // One byte more than there is.
    refused(
      () => decodeFrames(batch([2, 'D']), 1),
      'Statement 1 of the batch says it is 2 bytes long, with 1 byte left.',
    )
    refused(
      () => decodeFrames(batch([1, '']), 1),
      'Statement 1 of the batch says it is 1 byte long, with 0 bytes left.',
    )
  })

  it('refuses a frame that says it is shorter than it is: the rest isn’t a frame', () => {
    refused(
      () => decodeFrames(batch([2, 'DO 0']), 1),
      'The batch goes on after statement 1, which the request says is its last.',
    )
    // The rest, read as a length, lies in its turn: " 0; " is 540,031,776.
    refused(
      () => decodeFrames(batch([2, 'DO 0; DROP TABLE t']), 2),
      'Statement 2 of the batch says it is 540,031,776 bytes long, with 12 bytes left.',
    )
  })

  it('refuses a length of 4 GiB, read as the number it is', () => {
    refused(
      () => decodeFrames(batch([0xffff_ffff, 'DO 0']), 1),
      'Statement 1 of the batch says it is 4,294,967,295 bytes long, with 4 bytes left.',
    )
    // The high bit set: 2 GiB, not a negative number that fits anywhere.
    refused(
      () => decodeFrames(batch([4, 'DO 0'], [0x8000_0000, 'DO 1']), 2),
      'Statement 2 of the batch says it is 2,147,483,648 bytes long, with 4 bytes left.',
    )
  })

  it('refuses an empty frame', () => {
    refused(
      () => decodeFrames(batch([4, 'DO 0'], [0, ''], [4, 'DO 1']), 3),
      'Statement 2 of the batch is empty.',
    )
    refused(() => decodeFrames(batch([0, '']), 1), 'Statement 1 of the batch is empty.')
  })

  it('refuses a batch with fewer statements than the request says', () => {
    refused(
      () => decodeFrames(batch([4, 'DO 0'], [4, 'DO 1']), 3),
      'The batch holds 2 statements, and the request says 3.',
    )
    refused(
      () => decodeFrames(batch([4, 'DO 0']), 1_000),
      'The batch holds 1 statement, and the request says 1,000.',
    )
    refused(
      () => decodeFrames(new Uint8Array(), 1),
      'The batch holds 0 statements, and the request says 1.',
    )
  })

  it('refuses a batch with more statements than the request says', () => {
    refused(
      () => decodeFrames(batch([4, 'DO 0'], [4, 'DO 1'], [4, 'DO 2']), 2),
      'The batch goes on after statement 2, which the request says is its last.',
    )
  })

  it('refuses a count that isn’t a whole number from 1 to 1,000', () => {
    const body = batch([4, 'DO 0'])
    for (const count of [0, -1, 1.5, 1_001, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32 + 1]) {
      const error = refusal(() => decodeFrames(body, count))
      expect(error.message).toMatch(/^A batch holds 1 to 1,000 statements, not /)
      expect(error.status).toBe(400)
    }
    // 1,001 frames that are each fine are still one too many.
    const many = Array.from({ length: 1_001 }, (): [number, string] => [4, 'DO 0'])
    refused(
      () => decodeFrames(batch(...many), 1_001),
      'A batch holds 1 to 1,000 statements, not 1,001.',
    )
    refused(
      () => decodeFrames(batch(...many), 1_000),
      'The batch goes on after statement 1,000, which the request says is its last.',
    )
  })

  it('refuses bytes after the last frame, too few for a length or not', () => {
    const one = [...batch([4, 'DO 0'])]
    for (const extra of [1, 2, 3, 4, 5]) {
      refused(
        () => decodeFrames(Uint8Array.from([...one, ...Array<number>(extra).fill(0)]), 1),
        'The batch goes on after statement 1, which the request says is its last.',
      )
    }
    for (const extra of [1, 2, 3]) {
      refused(
        () => decodeFrames(Uint8Array.from([...one, ...Array<number>(extra).fill(0)]), 2),
        'The batch ends inside the length of statement 2.',
      )
    }
    refused(
      () => decodeFrames(Uint8Array.from([0, 0, 4]), 1),
      'The batch ends inside the length of statement 1.',
    )
  })

  it('refuses text that isn’t UTF-8, saying which statement', () => {
    const invalid: [what: string, bytes: number[]][] = [
      ['a continuation byte alone', [0x80]],
      ['a character cut short', [0xe2, 0x82]],
      ['a NUL written long', [0xc0, 0x80]],
      ['half a surrogate pair', [0xed, 0xa0, 0x80]],
      ['past the last code point', [0xf4, 0x90, 0x80, 0x80]],
      ['Latin-1', [0x63, 0x61, 0x66, 0xe9]],
    ]
    for (const [what, bytes] of invalid) {
      const error = refusal(() => decodeFrames(batch([4, 'DO 0'], [bytes.length, bytes]), 2))
      expect(error.message, what).toBe("Statement 2 of the batch isn't UTF-8.")
      expect(error.status, what).toBe(400)
    }
  })

  it('gives nothing of a batch whose last statement is wrong', () => {
    const good = Array.from({ length: 999 }, (): [number, string] => [4, 'DO 0'])
    expect(() => decodeFrames(batch(...good, [1, [0xff]]), 1_000)).toThrow(
      "Statement 1,000 of the batch isn't UTF-8.",
    )
    expect(() => decodeFrames(batch(...good, [9, 'DO 0']), 1_000)).toThrow(
      'Statement 1,000 of the batch says it is 9 bytes long, with 4 bytes left.',
    )
  })

  it('refuses a body past 4 MiB, whatever it holds', () => {
    const body = new Uint8Array(IMPORT_BATCH_BYTES + 1)
    new DataView(body.buffer).setUint32(0, IMPORT_BATCH_BYTES - 3)
    body.fill(0x20, 4)
    const error = refusal(() => decodeFrames(body, 1))
    expect(error.message).toBe('A batch of statements is 4 MB at most.')
    expect(error.status).toBe(413)
    expect(error.code).toBe('too-large')
  })
})

/** The source with its comments taken out, so a word in one isn't read as code. */
function code(file: string): string {
  return readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')
}

/**
 * What a module brings in when it runs: `from` imports and re-exports that aren't types only,
 * imports for their effect alone, and imports made while running. One of those that doesn't
 * name its module in plain text is answered as `import(…)`.
 */
function runtimeImports(source: string): string[] {
  const named = [
    /^(?:import|export)\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm,
    /^import\s+['"]([^'"]+)['"]/gm,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ].flatMap((pattern) => [...source.matchAll(pattern)].map(([, specifier]) => specifier!))
  const unnamed = [...source.matchAll(/\bimport\((?!\s*['"][^'"]+['"]\s*\))/g)]
  return [...named, ...unnamed.map(() => 'import(…)')]
}

describe('what the browser and the server share', () => {
  it('is one entry of its own: all the code and numbers of the batch’s format, and how character sets read a file', () => {
    expect(Object.keys(shared).sort()).toEqual(
      [...Object.keys(charsets), ...Object.keys(frames), ...Object.keys(protocol)].sort(),
    )
    for (const name of Object.keys(charsets) as (keyof typeof charsets)[]) {
      expect(shared[name], name).toBe(charsets[name])
    }
    for (const name of Object.keys(frames) as (keyof typeof frames)[]) {
      expect(shared[name], name).toBe(frames[name])
    }
    for (const name of Object.keys(protocol) as (keyof typeof protocol)[]) {
      expect(shared[name], name).toBe(protocol[name])
    }
    expect(Object.keys(shared)).toContain('IMPORT_LENGTH_BYTES')
    expect(Object.keys(shared)).toContain('encodeFrames')
  })

  it('is in neither main entry: the browser’s is types alone, the server’s loads it with an import', () => {
    // Code in the browser's entry would be taken from the server's by the app's build, which
    // reads that name from the package and not from the type checker's paths.
    expect(Object.keys(browser)).toEqual([])
    expect(Object.keys(server).filter((name) => name in shared)).toEqual([])
  })

  it('finds every way a module brings another in', () => {
    expect(
      runtimeImports(
        [
          "import { a } from './a.ts'",
          "import type { B } from './b.ts'",
          "export * from './c.ts'",
          "export type * from './d.ts'",
          "import './e.ts'",
          'import "./f.ts"',
          "const g = await import('./g.ts')",
          'const h = await import(name)',
          "const i = await import(`./${'i'}.ts`)",
        ].join('\n'),
      ),
    ).toEqual(['./a.ts', './c.ts', './e.ts', './f.ts', './g.ts', 'import(…)', 'import(…)'])
  })

  it('brings nothing from Node into the browser', () => {
    const seen = new Set<string>()
    const outside: string[] = []
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const source = code(file)
      if (/\b(?:Buffer|process|require)\b/.test(source)) outside.push(`${file}: a Node global`)
      for (const specifier of runtimeImports(source)) {
        if (specifier.startsWith('.')) visit(resolve(dirname(file), specifier))
        else outside.push(`${file}: ${specifier}`)
      }
    }
    visit(fileURLToPath(new URL('../src/browser.ts', import.meta.url)))
    visit(fileURLToPath(new URL('../src/import/shared.ts', import.meta.url)))
    expect(outside).toEqual([])
    expect([...seen].map((file) => file.split('/src/')[1]).sort()).toEqual([
      'browser.ts',
      'errors.ts',
      'import/charsets.ts',
      'import/frames.ts',
      'import/protocol.ts',
      'import/shared.ts',
    ])
  })
})
