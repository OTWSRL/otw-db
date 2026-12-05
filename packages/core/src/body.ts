import { DbAdminError } from './errors.ts'

/*
 * A request's body, for every endpoint that takes one: a piece of a restore's upload, a batch of
 * an import's statements, the JSON of the others. Counted as it arrives, so a body is never held
 * past its limit, whatever length it says it has or doesn't say.
 */

/** The longest a timer waits: past it Node fires at once. */
const LONGEST_MS = 2_147_483_647

/**
 * The request's body, refused past `max` bytes. `what` names it in the refusal, such as
 * "A piece of an upload". A length the request declares is believed only when it is already too
 * long: the bytes are counted as they arrive, and the rest is left unread.
 *
 * With `withinMs`, the whole body has that long to arrive, from now: a body that stops, or comes
 * a byte at a time, is let go and refused (408) instead of holding what its request holds. An
 * import's batch has it, since its import is marked busy while the batch is read.
 */
export async function readBytes(
  request: Request,
  max: number,
  what: string,
  withinMs?: number,
): Promise<Uint8Array> {
  if (withinMs !== undefined && !(withinMs > 0 && withinMs <= LONGEST_MS)) {
    throw new RangeError(`A body's time to arrive is 1 to ${LONGEST_MS} ms, not ${withinMs}.`)
  }
  const tooBig = () => new DbAdminError(`${what} is ${megabytes(max)} at most.`, 413, 'too-large')
  if (Number(request.headers.get('content-length') ?? 0) > max) throw tooBig()
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  let late = false
  // Letting go of the body ends the read that waits on it, which then finds it was late.
  const timer =
    withinMs === undefined
      ? undefined
      : setTimeout(() => {
          late = true
          reader.cancel().catch(() => {})
        }, withinMs)
  try {
    const parts: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (late) throw tooSlow(what, withinMs!)
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        throw tooBig()
      }
      parts.push(value)
    }
    return joined(parts, size)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The request's body as text, read as `readBytes` reads it and refused (400) unless it is UTF-8:
 * a byte that isn't would otherwise become another character in what is then run or stored.
 */
export async function readText(request: Request, max: number, what: string): Promise<string> {
  const bytes = await readBytes(request, max, what)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new DbAdminError(`${what} isn't UTF-8.`, 400, 'bad-request')
  }
}

function joined(parts: readonly Uint8Array[], size: number): Uint8Array {
  const all = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.byteLength
  }
  return all
}

function tooSlow(what: string, withinMs: number): DbAdminError {
  const seconds = (withinMs / 1_000).toLocaleString('en', { maximumFractionDigits: 1 })
  return new DbAdminError(`${what} didn't arrive within ${seconds} s.`, 408, 'too-slow')
}

/** Bytes as megabytes to show, to one decimal: `4 MB`, `1.5 MB`. */
export function megabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toLocaleString('en', { maximumFractionDigits: 1 })} MB`
}
