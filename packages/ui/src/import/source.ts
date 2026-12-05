/*
 * A chosen file as text, for an import to split: unpacked when it is gzipped, read strictly as
 * UTF-8, a piece at a time. The file is never held whole: one chunk of it, as the browser hands
 * them out, and the piece of text being given on. Text that isn't UTF-8 is refused with where
 * its first such byte is.
 */

/** Why a chosen file can't be read as SQL text, to say to the person who chose it. */
export class SourceError extends Error {
  constructor(
    message: string,
    /**
     * For text that isn't UTF-8: where the first character that can't be read starts, in bytes
     * from 0 of the file, or of what a .gz unpacks to.
     */
    readonly offset?: number,
  ) {
    super(message)
    this.name = 'SourceError'
  }
}

/** The most bytes of a chunk read as text at once: what a piece of text is made from. */
const PIECE = 65_536

/**
 * The file's text, in pieces of about 64 KiB at the most (the bytes of a character that the
 * piece before stopped inside come on top), cut anywhere but never inside a character.
 * A .gz is known by its first bytes, whatever its name, and a byte order mark at the start is
 * left out. Stopping early lets go of the file.
 *
 * It throws a SourceError for bytes that aren't UTF-8 and for a .gz that isn't whole, which is
 * known only at its end: the text before it has been given out by then. So has all the text
 * before bytes that aren't UTF-8, up to the byte itself: whoever reads it knows from that which
 * statement and which line the byte is in.
 */
export async function* fileText(file: Blob): AsyncGenerator<string, void, void> {
  const gzipped = await isGzip(file)
  const reader = (
    gzipped ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream()
  ).getReader()
  // The mark is cut off here, where it is known to be the file's first character.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  /** The bytes of a character the last piece ended inside, and where in the file they start. */
  let held = NO_BYTES
  let offset = 0
  let started = false
  /**
   * The text of what was held and these bytes, up to the last character that is whole: every
   * piece is read by itself, so that bytes it can't be read at are found in it alone. Of a piece
   * with such bytes, the text before the first of them, and why the reading ends there.
   */
  const decoded = (piece: Uint8Array): { text: string; refused?: SourceError } => {
    const bytes = joined(held, piece)
    let whole = bytes.subarray(0, bytes.byteLength - cutShort(bytes))
    let refused: SourceError | undefined
    let text: string
    try {
      text = decoder.decode(whole)
    } catch {
      const unreadable = firstUnreadable(whole)
      refused = notUtf8(offset + unreadable, gzipped)
      whole = whole.subarray(0, unreadable)
      text = decoder.decode(whole)
    }
    // Copied: once the next chunk is asked for, nothing of this one is kept or looked at.
    held = bytes.slice(whole.byteLength)
    offset += whole.byteLength
    if (text && !started) {
      started = true
      if (text.charCodeAt(0) === BYTE_ORDER_MARK) text = text.slice(1)
    }
    return { text, refused }
  }
  try {
    for (;;) {
      const { done, value } = await chunk(reader, gzipped)
      if (done) break
      for (let at = 0; at < value.byteLength; at += PIECE) {
        const { text, refused } = decoded(value.subarray(at, at + PIECE))
        if (text) yield text
        // After the text before them, so that whoever reads it has read up to those bytes.
        if (refused) throw refused
      }
    }
    // A file that ends inside a character: that character is what can't be read.
    if (held.byteLength > 0) throw notUtf8(offset, gzipped)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/**
 * The text from `offset` on, counted in UTF-16 units as a splitter counts it: what comes before
 * is read and let go of, for a check of the rest of a file.
 */
export async function* textFrom(
  text: AsyncIterable<string>,
  offset: number,
): AsyncGenerator<string, void, void> {
  let before = offset
  for await (const piece of text) {
    if (before >= piece.length) {
      before -= piece.length
      continue
    }
    yield before > 0 ? piece.slice(before) : piece
    before = 0
  }
}

const NO_BYTES = new Uint8Array(0)
const BYTE_ORDER_MARK = 0xfeff

/** gzip's two first bytes, as `readBackupFile` knows a gzipped backup. */
async function isGzip(file: Blob): Promise<boolean> {
  const start = new Uint8Array(await file.slice(0, 2).arrayBuffer())
  return start[0] === 0x1f && start[1] === 0x8b
}

/**
 * The file's next chunk. Unpacking fails with a TypeError, by the Compression Streams standard:
 * for data that is damaged, that stops early, and for anything after the first gzip file's end.
 * Any other error is the browser's own, such as a file that was moved, and is passed on.
 */
async function chunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  gzipped: boolean,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await reader.read()
  } catch (error) {
    if (!gzipped || !(error instanceof TypeError)) throw error
    throw new SourceError(
      'This .gz can’t be read: it is damaged, cut short, or several gzip files joined.',
    )
  }
}

function notUtf8(offset: number, gzipped: boolean): SourceError {
  const where = `${offset.toLocaleString('en')}${gzipped ? ' of the unpacked file' : ''}`
  return new SourceError(
    `The file isn’t UTF-8: what is at byte offset ${where} can’t be read as text.`,
    offset,
  )
}

/** The two as one run of bytes: the piece itself when nothing was held. */
function joined(held: Uint8Array, piece: Uint8Array): Uint8Array {
  if (held.byteLength === 0) return piece
  const bytes = new Uint8Array(held.byteLength + piece.byteLength)
  bytes.set(held)
  bytes.set(piece, held.byteLength)
  return bytes
}

/**
 * How many bytes at the end start a character and stop before its last byte: three at the
 * most. They are read with the bytes that come next.
 */
function cutShort(bytes: Uint8Array): number {
  for (let back = 1; back <= 3 && back <= bytes.byteLength; back += 1) {
    const byte = bytes[bytes.byteLength - back]!
    // A byte that continues a character says nothing: the one that starts it does.
    if ((byte & 0xc0) !== 0x80) return announced(byte) > back ? back : 0
  }
  return 0
}

/** How many bytes long the character is that this byte starts; 0 when it starts none. */
function announced(first: number): number {
  if (first < 0x80) return 1
  // C0 and C1 would start a character written longer than it is; past F4 there are none.
  if (first < 0xc2 || first > 0xf4) return 0
  if (first < 0xe0) return 2
  return first < 0xf0 ? 3 : 4
}

/**
 * Where the first character that isn't UTF-8 starts in bytes the decoder refused. Its rules are
 * the decoder's own, the Encoding standard's: after some first bytes the second one has a
 * narrower range, which keeps out longer spellings, surrogates and what is past U+10FFFF.
 */
function firstUnreadable(bytes: Uint8Array): number {
  let at = 0
  while (at < bytes.byteLength) {
    const length = characterAt(bytes, at)
    if (length === 0) break
    at += length
  }
  return at
}

/** How long the character that starts at `at` is, in bytes; 0 when none is whole and valid there. */
function characterAt(bytes: Uint8Array, at: number): number {
  const first = bytes[at]!
  const length = announced(first)
  if (length < 2) return length
  // Past the end there is no byte: read as 0, which continues nothing.
  const second = bytes[at + 1] ?? 0
  const from = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80
  const to = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf
  if (second < from || second > to) return 0
  for (let i = 2; i < length; i += 1) {
    if (((bytes[at + i] ?? 0) & 0xc0) !== 0x80) return 0
  }
  return length
}
