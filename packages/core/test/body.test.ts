import { afterEach, describe, expect, it, vi } from 'vitest'
import { megabytes, readBytes, readText } from '../src/body.ts'
import { DbAdminError } from '../src/errors.ts'
import { createDbAdmin } from '../src/handler.ts'
import type { Driver } from '../src/types.ts'

const MAX = 4_194_304
const PIECE = 65_536

/** A body that arrives a piece at a time, counting what was asked of it. */
function arriving(pieces: number, size = PIECE) {
  const pulled = { bytes: 0, canceled: false }
  let left = pieces
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (left-- <= 0) return controller.close()
        pulled.bytes += size
        controller.enqueue(new Uint8Array(size).fill(left & 255))
      },
      cancel() {
        pulled.canceled = true
      },
    },
    // Nothing read ahead: what is pulled is what the reader asked for.
    { highWaterMark: 0 },
  )
  return { body, pulled }
}

/**
 * A body that sends `pieces` of one byte, each `everyMs` after it was asked for, and then
 * nothing: it never ends. With `pieces` endless, a body that never stops arriving either.
 */
function trickling(pieces: number, everyMs = 0) {
  const pulled = { bytes: 0, canceled: false }
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (pulled.bytes >= pieces) return new Promise<void>(() => {})
        if (everyMs) await new Promise((resolve) => setTimeout(resolve, everyMs))
        if (pulled.canceled) return
        pulled.bytes += 1
        controller.enqueue(Uint8Array.of(0x20))
      },
      cancel() {
        pulled.canceled = true
      },
    },
    { highWaterMark: 0 },
  )
  return { body, pulled }
}

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request('http://example.com/db/api/import-run', {
    method: 'POST',
    body,
    headers,
    // Node asks for it with a body that is a stream.
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit)
}

async function refusal(reading: Promise<unknown>): Promise<DbAdminError> {
  const error = await reading.then(
    () => new Error('It was read.'),
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(DbAdminError)
  return error as DbAdminError
}

describe('readBytes', () => {
  it('reads a body that arrives in pieces, whole and in order', async () => {
    const { body } = arriving(3, 5)
    const bytes = await readBytes(post(body), MAX, 'A batch of statements')
    expect([...bytes]).toEqual([2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0])
  })

  it('answers no bytes for a request with no body', async () => {
    expect(await readBytes(post(null), MAX, 'A batch of statements')).toEqual(new Uint8Array())
  })

  it('takes a body of exactly the limit, and refuses one byte more', async () => {
    expect((await readBytes(post(new Uint8Array(MAX)), MAX, 'A piece')).byteLength).toBe(MAX)
    const error = await refusal(readBytes(post(new Uint8Array(MAX + 1)), MAX, 'A piece'))
    expect(error.status).toBe(413)
    expect(error.code).toBe('too-large')
  })

  it('names what was too big, and how big it may be', async () => {
    const error = await refusal(
      readBytes(post(new Uint8Array(1_572_865)), 1_572_864, 'A batch of statements'),
    )
    expect(error.message).toBe('A batch of statements is 1.5 MB at most.')
    const piece = await refusal(
      readBytes(post(new Uint8Array(MAX + 1)), MAX, 'A piece of an upload'),
    )
    expect(piece.message).toBe('A piece of an upload is 4 MB at most.')
  })

  it('refuses a body that says it is too long without reading any of it', async () => {
    const { body, pulled } = arriving(1_000)
    const error = await refusal(
      readBytes(post(body, { 'content-length': String(MAX + 1) }), MAX, 'A batch of statements'),
    )
    expect(error.status).toBe(413)
    expect(pulled.bytes).toBe(0)
  })

  it('stops reading a body that never says how long it is, at the limit', async () => {
    // Three times the limit, if it were read to its end.
    const { body, pulled } = arriving((3 * MAX) / PIECE)
    const request = post(body)
    expect(request.headers.get('content-length')).toBeNull()
    const error = await refusal(readBytes(request, MAX, 'A batch of statements'))
    expect(error.status).toBe(413)
    expect(error.message).toBe('A batch of statements is 4 MB at most.')
    // The piece that crossed the limit was the last one asked for.
    expect(pulled.bytes).toBe(MAX + PIECE)
    expect(pulled.canceled).toBe(true)
  })

  it('doesn’t take a short declared length for the body’s size', async () => {
    const { body, pulled } = arriving((3 * MAX) / PIECE)
    const error = await refusal(
      readBytes(post(body, { 'content-length': '5' }), MAX, 'A batch of statements'),
    )
    expect(error.status).toBe(413)
    expect(pulled.bytes).toBe(MAX + PIECE)
  })
})

describe('readBytes, given how long the body may take', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Whether `reading` has ended, either way, by now. */
  async function settled(reading: Promise<unknown>): Promise<boolean> {
    const state = { ended: false }
    reading.then(
      () => (state.ended = true),
      () => (state.ended = true),
    )
    await vi.advanceTimersByTimeAsync(0)
    return state.ended
  }

  it('gives up on a body that stops arriving, and lets go of it', async () => {
    vi.useFakeTimers()
    const { body, pulled } = trickling(3)
    const reading = refusal(readBytes(post(body), MAX, 'A batch of statements', 120_000))
    await vi.advanceTimersByTimeAsync(119_999)
    expect(await settled(reading)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const error = await reading
    expect(error.message).toBe("A batch of statements didn't arrive within 120 s.")
    expect(error.status).toBe(408)
    expect(error.code).toBe('too-slow')
    expect(pulled).toEqual({ bytes: 3, canceled: true })
  })

  it('counts the time from the start, so a body sent a byte at a time gets no longer', async () => {
    vi.useFakeTimers()
    // No wait between two bytes is ever long: only the whole is.
    const { body, pulled } = trickling(Number.POSITIVE_INFINITY, 1_000)
    const reading = refusal(readBytes(post(body), MAX, 'A batch of statements', 10_000))
    await vi.advanceTimersByTimeAsync(10_000)
    const error = await reading
    expect(error.status).toBe(408)
    expect(pulled.canceled).toBe(true)
    expect(pulled.bytes).toBeLessThanOrEqual(10)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pulled.bytes).toBeLessThanOrEqual(10)
  })

  it('leaves no timer behind a body that arrived in time, or one refused for its size', async () => {
    vi.useFakeTimers()
    expect((await readBytes(post(arriving(3, 5).body), MAX, 'A piece', 120_000)).byteLength).toBe(
      15,
    )
    expect(vi.getTimerCount()).toBe(0)
    const big = await refusal(readBytes(post(arriving(3).body), PIECE, 'A piece', 120_000))
    expect(big.status).toBe(413)
    expect(vi.getTimerCount()).toBe(0)
    const declared = await refusal(
      readBytes(post(new Uint8Array(9), { 'content-length': '9' }), 8, 'A piece', 120_000),
    )
    expect(declared.status).toBe(413)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits as long as the body takes when given no time, as a restore’s upload does', async () => {
    vi.useFakeTimers()
    const { body, pulled } = trickling(3)
    const reading = readBytes(post(body), MAX, 'A piece of an upload')
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(await settled(reading)).toBe(false)
    expect(pulled).toEqual({ bytes: 3, canceled: false })
  })

  it('refuses a time that isn’t one, before it reads', async () => {
    for (const within of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
      const { body, pulled } = arriving(1)
      await expect(readBytes(post(body), MAX, 'A piece', within)).rejects.toThrow(RangeError)
      expect(pulled.bytes).toBe(0)
    }
  })
})

describe('readText', () => {
  const utf8 = new TextEncoder()

  it('reads a body as the text it is, multi-byte characters and all', async () => {
    const text = '{"sql":"SELECT \'Ħéļĺø 日本語 🌍\'"}'
    expect(await readText(post(utf8.encode(text)), MAX, 'The request')).toBe(text)
    expect(await readText(post(null), MAX, 'The request')).toBe('')
  })

  it('refuses text that isn’t UTF-8, instead of reading other characters into it', async () => {
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9])
    const error = await refusal(readText(post(latin1), MAX, 'The request'))
    expect(error.message).toBe("The request isn't UTF-8.")
    expect(error.status).toBe(400)
    expect(error.code).toBe('bad-request')
  })

  it('counts bytes, not characters, and stops at the limit as readBytes does', async () => {
    // 600 characters of two bytes each.
    const error = await refusal(readText(post(utf8.encode('é'.repeat(600))), 1_024, 'The request'))
    expect(error.status).toBe(413)
    const { body, pulled } = arriving((3 * MAX) / PIECE)
    expect((await refusal(readText(post(body), MAX, 'The request'))).status).toBe(413)
    expect(pulled.bytes).toBe(MAX + PIECE)
  })
})

describe('the API’s JSON bodies', () => {
  const MAX_JSON = 1_048_576

  function admin() {
    return createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: 'postgres://main', access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      driver: () => ({ close: async () => {} }) as unknown as Driver,
      audit: false,
      ui: false,
    })
  }

  function query(body: BodyInit): Request {
    return new Request('http://example.com/db/api/query', {
      method: 'POST',
      body,
      headers: { 'x-db-admin': '1', host: 'example.com', 'content-type': 'application/json' },
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    } as RequestInit)
  }

  it('are read through it: one that never says how long it is, is left at 1 MB', async () => {
    const db = admin()
    // Three megabytes, if it were read to its end.
    const { body, pulled } = arriving((3 * MAX_JSON) / PIECE)
    const response = await db.fetch(query(body))
    expect(response.status).toBe(413)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('too-large')
    expect(pulled.bytes).toBe(MAX_JSON + PIECE)
    expect(pulled.canceled).toBe(true)
    await db.close()
  })

  it('are refused when they aren’t UTF-8', async () => {
    const db = admin()
    const bytes = Uint8Array.from([...new TextEncoder().encode('{"sql":"'), 0xe9, 0x22, 0x7d])
    const response = await db.fetch(query(bytes))
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
      "The request isn't UTF-8.",
    )
    await db.close()
  })
})

describe('megabytes', () => {
  it('writes bytes as megabytes, to one decimal', () => {
    expect(megabytes(4_194_304)).toBe('4 MB')
    expect(megabytes(1_572_864)).toBe('1.5 MB')
    expect(megabytes(1_073_741_824)).toBe('1,024 MB')
  })
})
