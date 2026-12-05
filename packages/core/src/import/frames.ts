import { DbAdminError } from '../errors.ts'
import {
  IMPORT_BATCH_BYTES,
  IMPORT_BATCH_STATEMENTS,
  IMPORT_LENGTH_BYTES,
  type ImportBatch,
} from './protocol.ts'

/*
 * A batch of an import's statements as one request body: for each statement its length in bytes,
 * as four bytes with the big end first, then that many bytes of UTF-8. The browser writes it and
 * the server reads it, so the server never looks for where a statement ends. And which
 * statements of the file those are, which both count the same way. Plain functions, nothing
 * from Node.
 */

/** The last statement a batch may start at: every number it reaches is one that can be counted. */
const LAST_START = Number.MAX_SAFE_INTEGER - IMPORT_BATCH_STATEMENTS

/** Half of a surrogate pair on its own: with the `u` flag a whole pair is one character. */
const HALF_PAIR = /[\ud800-\udfff]/u

/**
 * The statements as a batch's body. It refuses what `decodeFrames` would: no statements or more
 * than 1,000, an empty one, more than 4 MiB in all. And a statement with half a surrogate pair,
 * which would be sent as another character than the one written.
 */
export function encodeFrames(statements: readonly string[]): Uint8Array {
  mayHold(statements.length)
  const encoder = new TextEncoder()
  const texts: Uint8Array[] = []
  let size = 0
  statements.forEach((statement, i) => {
    if (!statement) throw empty(i + 1)
    if (HALF_PAIR.test(statement)) {
      throw bad(`${nth(i + 1)} isn't whole Unicode: it has half of a surrogate pair.`)
    }
    const text = encoder.encode(statement)
    size += IMPORT_LENGTH_BYTES + text.byteLength
    if (size > IMPORT_BATCH_BYTES) throw tooLarge()
    texts.push(text)
  })
  const body = new Uint8Array(size)
  const lengths = new DataView(body.buffer)
  let at = 0
  for (const text of texts) {
    lengths.setUint32(at, text.byteLength)
    body.set(text, at + IMPORT_LENGTH_BYTES)
    at += IMPORT_LENGTH_BYTES + text.byteLength
  }
  return body
}

/**
 * The statements of a batch's body, which the request says holds `expected` of them. Everything
 * is checked before anything is answered, so nothing of a wrong batch runs: `expected` is 1 to
 * 1,000, each length fits in what is left, no statement is empty, the body ends with the last of
 * them, and each is UTF-8, read strictly.
 */
export function decodeFrames(body: Uint8Array, expected: number): string[] {
  mayHold(expected)
  if (body.byteLength > IMPORT_BATCH_BYTES) throw tooLarge()
  // A byte order mark is the statement's own text, kept; anything that isn't UTF-8 throws.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  return framesOf(body, expected).map((frame, i) => {
    try {
      return decoder.decode(frame)
    } catch {
      throw bad(`${nth(i + 1)} isn't UTF-8.`)
    }
  })
}

/** Each statement's bytes, once the lengths have been found to add up to the body exactly. */
function framesOf(body: Uint8Array, expected: number): Uint8Array[] {
  const lengths = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const frames: Uint8Array[] = []
  let at = 0
  while (at < body.byteLength) {
    const n = frames.length + 1
    if (n > expected) {
      throw bad(
        `The batch goes on after statement ${number(expected)}, which the request says is its last.`,
      )
    }
    if (body.byteLength - at < IMPORT_LENGTH_BYTES) {
      throw bad(`The batch ends inside the length of statement ${number(n)}.`)
    }
    // Unsigned: a length with its high bit set is 2 GiB or more, never a negative that fits.
    const size = lengths.getUint32(at)
    at += IMPORT_LENGTH_BYTES
    const left = body.byteLength - at
    if (!size) throw empty(n)
    if (size > left) {
      throw bad(
        `${nth(n)} says it is ${counted(size, 'byte')} long, with ${counted(left, 'byte')} left.`,
      )
    }
    frames.push(body.subarray(at, at + size))
    at += size
  }
  if (frames.length !== expected) {
    throw bad(
      `The batch holds ${counted(frames.length, 'statement')}, and the request says ${number(expected)}.`,
    )
  }
  return frames
}

/**
 * The number in the file of each of a batch's frames, in their order: from `start`, stepping
 * over a statement left out. The server numbers its `statement` lines with it and the browser
 * reads them with it. It refuses (400) what no batch is: a `start` that isn't a statement's
 * number, a count past 1,000 or of none with nothing left out, a `skip` the batch doesn't reach.
 */
export function batchNumbers(batch: ImportBatch): number[] {
  const { start, count, skip } = checked(batch)
  return Array.from({ length: count }, (_, i) =>
    skip === undefined || start + i < skip ? start + i : start + i + 1,
  )
}

/**
 * The number of the last statement a batch covers, run or left out: the server's position once
 * all of it is done. A statement left out counts, also when it comes after the last frame.
 */
export function batchLast(batch: ImportBatch): number {
  const { start, count, skip } = checked(batch)
  return skip === undefined ? start + count - 1 : start + count
}

/** The batch, once its numbers are found to be ones a batch has. */
function checked(batch: ImportBatch): ImportBatch {
  const { start, count, skip } = batch
  if (!Number.isInteger(start) || start < 1 || start > LAST_START) {
    throw bad(`A batch starts at a statement's number, 1 or more, not ${number(start)}.`)
  }
  if (skip === undefined) {
    mayHold(count)
    return batch
  }
  if (!Number.isInteger(count) || count < 0 || count > IMPORT_BATCH_STATEMENTS) {
    throw bad(
      `A batch that leaves a statement out holds 0 to ${number(IMPORT_BATCH_STATEMENTS)} statements, not ${number(count)}.`,
    )
  }
  if (!Number.isInteger(skip) || skip < start || skip > start + count) {
    throw bad(
      `A batch of statements ${number(start)} to ${number(start + count)} can't leave out statement ${number(skip)}.`,
    )
  }
  return batch
}

/** Refuses a count of statements no batch has. */
function mayHold(count: number): void {
  if (!Number.isInteger(count) || count < 1 || count > IMPORT_BATCH_STATEMENTS) {
    throw bad(
      `A batch holds 1 to ${number(IMPORT_BATCH_STATEMENTS)} statements, not ${number(count)}.`,
    )
  }
}

function empty(n: number): DbAdminError {
  return bad(`${nth(n)} is empty.`)
}

function tooLarge(): DbAdminError {
  return new DbAdminError(
    `A batch of statements is ${number(IMPORT_BATCH_BYTES / 1_048_576)} MB at most.`,
    413,
    'too-large',
  )
}

function bad(message: string): DbAdminError {
  return new DbAdminError(message, 400, 'bad-request')
}

/** A statement by its place in the batch, from 1: the batch doesn't know its number in the file. */
function nth(n: number): string {
  return `Statement ${number(n)} of the batch`
}

function counted(count: number, noun: string): string {
  return `${number(count)} ${noun}${count === 1 ? '' : 's'}`
}

function number(value: number): string {
  return value.toLocaleString('en')
}
