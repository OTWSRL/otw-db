import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { MySqlSplitter } from '../src/import/lex.ts'
import { fileText, SourceError } from '../src/import/source.ts'

async function pieces(file: Blob): Promise<string[]> {
  const read: string[] = []
  for await (const piece of fileText(file)) read.push(piece)
  return read
}

/** What reading a file is refused with. */
async function refusal(file: Blob): Promise<SourceError> {
  try {
    await pieces(file)
  } catch (error) {
    if (error instanceof SourceError) return error
    throw error
  }
  throw new Error('The file was read, and should have been refused.')
}

/**
 * A file that hands out these chunks one at a time, only when asked, and counts what it was
 * asked for: what a file on disk does, where a Blob in memory gives all it has at once.
 */
function chunked(chunks: Uint8Array[], failure?: Error, reused = false) {
  const whole = new Blob(chunks as BlobPart[])
  const seen = { pulled: 0, cancelled: false }
  const file = {
    size: whole.size,
    slice: (start?: number, end?: number) => whole.slice(start, end),
    stream: () =>
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[seen.pulled]
            if (chunk) {
              // The chunk before is the reader's no more: nothing of it may still be in use.
              if (reused) chunks[seen.pulled - 1]?.fill(0)
              seen.pulled += 1
              controller.enqueue(chunk)
            } else if (failure) controller.error(failure)
            else controller.close()
          },
          cancel() {
            seen.cancelled = true
          },
        },
        { highWaterMark: 0 },
      ),
  } as unknown as Blob
  return { file, seen }
}

describe('a file’s text', () => {
  // Characters of two, three and four bytes, so pieces end in the middle of some.
  const text = 'é😀€x'.repeat(40_000)

  it('is read a piece at a time, each character whole', async () => {
    const read = await pieces(new Blob([text]))
    expect(read.join('')).toBe(text)
    expect(read.length).toBeGreaterThan(5)
    // 64 KiB of bytes at the most, so never more characters than that.
    expect(Math.max(...read.map((piece) => piece.length))).toBeLessThanOrEqual(65_536)
    expect(read.every((piece) => !/[\ud800-\udbff]$/.test(piece))).toBe(true)
  })

  it('keeps a copy of the bytes a chunk ends a character with, and nothing of the chunk', async () => {
    const chunks = [[0x61, 0xe2], [0x82], [0xac, 0x62, 0xf0, 0x9f, 0x98], [0x80]]
    const { file } = chunked(
      chunks.map((bytes) => new Uint8Array(bytes)),
      undefined,
      true,
    )
    expect((await pieces(file)).join('')).toBe('a€b😀')
  })

  it('is nothing for an empty file', async () => {
    expect(await pieces(new Blob([]))).toEqual([])
  })

  it('loses a byte order mark at its start, and only there', async () => {
    expect((await pieces(new Blob(['\ufeffSELECT 1;\ufeff']))).join('')).toBe('SELECT 1;\ufeff')
    // The mark's three bytes may come apart.
    const { file } = chunked([new Uint8Array([0xef]), new Uint8Array([0xbb, 0xbf, 0x41])])
    expect(await pieces(file)).toEqual(['A'])
    expect(await pieces(new Blob(['\ufeff']))).toEqual([])
    // At the start of a later chunk it is a character of the text.
    const later = chunked([new TextEncoder().encode('A'), new TextEncoder().encode('\ufeffB')])
    expect(await pieces(later.file)).toEqual(['A', '\ufeffB'])
  })

  it('is unpacked when the file is gzipped, by its first bytes and not its name', async () => {
    const file = new File([gzipSync(`\ufeff${text}`)], 'dump.sql')
    const read = await pieces(file)
    expect(read.join('')).toBe(text)
    expect(read.length).toBeGreaterThan(5)
  })

  it('is read as plain text when only the name says .gz, or only its first byte', async () => {
    expect(await pieces(new File(['SELECT 1;'], 'dump.sql.gz'))).toEqual(['SELECT 1;'])
    expect(await pieces(new File(['\x1fSELECT 1;'], 'dump.sql.gz'))).toEqual(['\x1fSELECT 1;'])
  })
})

describe('a file’s statements', () => {
  it('are the same for a plain file and a .gz, a byte order mark and CRLF lines or not', async () => {
    const sql = "\ufeff-- dump\r\nSELECT 'é;';\r\nDELIMITER //\r\nSELECT 2//\r\n"
    for (const file of [new Blob([sql]), new Blob([gzipSync(sql)])]) {
      const splitter = new MySqlSplitter({
        mode: { noBackslashEscapes: false, ansiQuotes: false },
        maxStatement: 1_000,
        mariadb: false,
      })
      const found: string[] = []
      const take = () => {
        for (let next = splitter.next(); next; next = splitter.next()) found.push(next.text)
      }
      for await (const piece of fileText(file)) {
        splitter.push(piece)
        take()
      }
      splitter.end()
      take()
      // With the mark left in, the first statement would start with it, comment and all.
      expect(found).toEqual(["SELECT 'é;'", 'SELECT 2'])
    }
  })
})

describe('reading a file', () => {
  const chunk = () => new Uint8Array(10_000).fill(0x20)

  it('takes one chunk of it at a time, and no more than was asked for', async () => {
    const { file, seen } = chunked([chunk(), chunk(), chunk(), chunk()])
    const reading = fileText(file)
    expect(seen.pulled).toBe(0)
    expect((await reading.next()).value).toHaveLength(10_000)
    expect(seen.pulled).toBe(1)
    expect((await reading.next()).value).toHaveLength(10_000)
    expect(seen.pulled).toBe(2)
    // Whoever stops reading lets go of the file.
    await reading.return()
    expect(seen.cancelled).toBe(true)
    expect(seen.pulled).toBe(2)
  })

  it('hands on a chunk larger than 64 KiB in pieces of that', async () => {
    const { file, seen } = chunked([new Uint8Array(200_000).fill(0x41)])
    const read = await pieces(file)
    expect(read.map((piece) => piece.length)).toEqual([65_536, 65_536, 65_536, 3_392])
    expect(seen.pulled).toBe(1)
  })

  it('lets go of the file when it is refused', async () => {
    const { file, seen } = chunked([chunk(), new Uint8Array([0xff]), chunk()])
    await refusal(file)
    expect(seen.cancelled).toBe(true)
    expect(seen.pulled).toBe(2)
  })

  it('passes on what the browser says when the file can’t be read', async () => {
    const gone = new DOMException('The file could not be read.', 'NotReadableError')
    await expect(pieces(chunked([chunk()], gone).file)).rejects.toBe(gone)
    // Also for a gzipped one: that the disk failed is not that the file is damaged.
    const gz = gzipSync('SELECT 1;'.repeat(20_000))
    await expect(pieces(chunked([gz.subarray(0, 100)], gone).file)).rejects.toBe(gone)
  })
})

/** A random number from 0 up to 1, the same sequence for the same seed (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

describe('a file that isn’t UTF-8', () => {
  /** 100,000 bytes of text, then these. */
  const after = (bad: number[]) => {
    const bytes = new Uint8Array(100_000 + bad.length).fill(0x61)
    bytes.set(bad, 100_000)
    return bytes
  }

  it('is refused with where: the first byte that can’t be read, counted from 0', async () => {
    const error = await refusal(new Blob([after([0xff, 0x61])]))
    expect(error.message).toBe(
      'The file isn’t UTF-8: what is at byte offset 100,000 can’t be read as text.',
    )
    expect(error.offset).toBe(100_000)
  })

  it('gives all the text before those bytes first, what is in their own piece too', async () => {
    const reading = fileText(new Blob([after([0xc3, 0x28])]))
    expect((await reading.next()).value).toBe('a'.repeat(65_536))
    // Whoever reads it then knows which statement and line the bytes are in.
    expect((await reading.next()).value).toBe('a'.repeat(100_000 - 65_536))
    await expect(reading.next()).rejects.toMatchObject({ offset: 100_000 })
  })

  it('gives the text before them when they are in the file’s first piece, a mark at its start left out', async () => {
    const text = "SELECT 1;\nINSERT INTO t VALUES ('caf"
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text), 0xe9, 0x27])
    const reading = fileText(new Blob([bytes]))
    expect((await reading.next()).value).toBe(text)
    await expect(reading.next()).rejects.toMatchObject({ offset: 3 + text.length })
    // Nothing is given for bytes that are the piece's first.
    const first = fileText(new Blob([new Uint8Array([0xff, 0x61])]))
    await expect(first.next()).rejects.toMatchObject({ offset: 0 })
  })

  it.each([
    ['a byte that starts nothing', [0x80], 0],
    ['a character cut short', [0xe2, 0x82, 0x61], 0],
    ['half of a surrogate pair', [0xed, 0xa0, 0x80], 0],
    ['a character written longer than it is', [0xc0, 0xaf], 0],
    ['one of three bytes written longer than it is', [0xe0, 0x9f, 0xbf], 0],
    ['one of four bytes written longer than it is', [0xf0, 0x8f, 0xbf, 0xbf], 0],
    ['a character past the last one there is', [0xf4, 0x90, 0x80, 0x80], 0],
    ['a first byte past the last one there is', [0xf5, 0x80, 0x80, 0x80], 0],
    ['Latin-1', [0x63, 0x61, 0x66, 0xe9, 0x20], 3],
    [
      'text after characters of every length',
      [0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0xff],
      9,
    ],
  ])('is refused for %s, where that starts', async (_, bad, at) => {
    expect((await refusal(new Blob([after(bad)]))).offset).toBe(100_000 + at)
  })

  it('is refused when it ends in the middle of a character, where that character starts', async () => {
    expect((await refusal(new Blob([after([0x61, 0xe2, 0x82])]))).offset).toBe(100_001)
    const { file } = chunked([new Uint8Array([0x61, 0xf0, 0x9f]), new Uint8Array([0x98])])
    expect((await refusal(file)).offset).toBe(1)
  })

  it('says where a character starts that the next chunk, or the next 64 KiB, doesn’t finish', async () => {
    const { file } = chunked([new Uint8Array([0x61, 0x62, 0xe2]), new Uint8Array([0x82, 0x28])])
    expect((await refusal(file)).offset).toBe(2)
    const bytes = new Uint8Array(70_000).fill(0x61)
    bytes.set([0xf0, 0x9f, 0x98, 0x28], 65_534)
    expect((await refusal(new Blob([bytes]))).offset).toBe(65_534)
  })

  it('counts on past a character that two pieces share', async () => {
    const bytes = new Uint8Array(70_000).fill(0x61)
    bytes.set([0xe2, 0x82, 0xac], 65_535)
    bytes[69_000] = 0xff
    const reading = fileText(new Blob([bytes]))
    expect((await reading.next()).value).toBe('a'.repeat(65_535))
    expect((await reading.next()).value).toBe(`€${'a'.repeat(69_000 - 65_538)}`)
    await expect(reading.next()).rejects.toMatchObject({ offset: 69_000 })
  })

  it('is refused the same inside a .gz, counted in the unpacked file', async () => {
    const error = await refusal(new Blob([gzipSync(after([0xff]))]))
    expect(error.offset).toBe(100_000)
    expect(error.message).toBe(
      'The file isn’t UTF-8: what is at byte offset 100,000 of the unpacked file can’t be read as text.',
    )
  })

  it('stops where the browser’s own decoder does, for bytes of every kind, cut anywhere', async () => {
    // Whole characters of each length, the first and last of each range among them, and bytes
    // that start, continue or end nothing. No byte order mark, and no U+FFFD of the file's own.
    const whole = ['a', '\n', 'é', 'ࠀ', '€', '퟿', '', '😀', '\u{10000}', '\u{10ffff}']
    const loose = [
      0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc1, 0xc2, 0xdf, 0xe0, 0xe1, 0xec, 0xed,
      0xee, 0xef, 0xf0, 0xf1, 0xf3, 0xf4, 0xf5, 0xff,
    ]
    // What is one byte away from a character: just outside a range, or a byte short.
    const almost = [
      [0xc1, 0xbf],
      [0xe0, 0x9f, 0xbf],
      [0xed, 0xa0, 0x80],
      [0xf0, 0x8f, 0xbf, 0xbf],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf5, 0x80, 0x80, 0x80],
      [0xe2, 0x82],
      [0xf0, 0x9f, 0x98],
    ]
    const random = seeded(20_261_204)
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
    const encoder = new TextEncoder()
    const lenient = new TextDecoder('utf-8', { ignoreBOM: true })
    let refused = 0
    for (let n = 0; n < 1_500; n += 1) {
      const bytes: number[] = []
      for (let length = 1 + Math.floor(random() * 30); length > 0; length -= 1) {
        const kind = random()
        if (kind < 0.06) bytes.push(pick(loose))
        else if (kind < 0.1) bytes.push(...pick(almost))
        else bytes.push(...encoder.encode(pick(whole)))
      }
      // The decoder that refuses nothing writes U+FFFD where the first bad character starts.
      const text = lenient.decode(new Uint8Array(bytes))
      const bad = text.indexOf('�')
      const expected = bad < 0 ? text : encoder.encode(text.slice(0, bad)).length
      const chunks: Uint8Array[] = []
      for (let at = 0; at < bytes.length;) {
        const size = 1 + Math.floor(random() * 6)
        chunks.push(new Uint8Array(bytes.slice(at, at + size)))
        at += size
      }
      for (const file of [chunked(chunks).file, new Blob([new Uint8Array(bytes)])]) {
        const about = `bytes ${bytes.map((byte) => byte.toString(16)).join(' ')}`
        if (bad < 0) expect((await pieces(file)).join(''), about).toBe(expected)
        else expect((await refusal(file)).offset, about).toBe(expected)
      }
      if (bad >= 0) refused += 1
    }
    // Both kinds came up, many times.
    expect(refused).toBeGreaterThan(300)
    expect(refused).toBeLessThan(1_200)
  })
})

describe('a .gz that isn’t whole', () => {
  const text = 'INSERT INTO t VALUES (1);\n'.repeat(40_000)
  const gz = gzipSync(text)
  const damaged = 'This .gz can’t be read: it is damaged, cut short, or several gzip files joined.'

  it.each([
    ['cut short', gz.subarray(0, gz.length - 20)],
    ['no more than its first bytes', gz.subarray(0, 12)],
    ['followed by other bytes', Buffer.concat([gz, Buffer.from('junk')])],
  ])('is refused when it is %s', async (_, bytes) => {
    const error = await refusal(new Blob([bytes as BlobPart]))
    expect(error.message).toBe(damaged)
    expect(error.offset).toBeUndefined()
  })

  // Browsers and Node from 24 on unpack as the Compression Streams standard says, and refuse what
  // comes after the first gzip file's end. Node 22 unpacks every one, as gunzip does. Either way
  // nothing of such a file is ever read in part.
  const standard = Number(process.versions.node.split('.')[0]) >= 24
  it('is refused when it is two gzip files joined, or read whole where every one is unpacked', async () => {
    const file = new Blob([Buffer.concat([gz, gz]) as BlobPart])
    if (standard) {
      const error = await refusal(file)
      expect(error.message).toBe(damaged)
      expect(error.offset).toBeUndefined()
    } else {
      expect((await pieces(file)).join('')).toBe(text + text)
    }
  })

  it('is refused when a byte inside it is wrong', async () => {
    const bytes = Buffer.from(gz)
    bytes[bytes.length >> 1]! ^= 0xff
    expect((await refusal(new Blob([bytes as BlobPart]))).message).toBe(damaged)
  })
})
