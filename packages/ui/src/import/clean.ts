/*
 * Text taken from an import file, made fit to show: a table's name, the start of a statement,
 * the file's own name. A file is written by someone else, and a name in it can hold characters
 * that hide part of it, turn the line around so it reads as something else, or mean something
 * to whatever shows it. Everything a dialog shows of the file goes through here first.
 */

/** What stands in for a character that isn't shown. */
const REPLACEMENT = '\ufffd'

/**
 * What isn't shown as it is. Unicode's control characters (C0, DEL and C1) and its format
 * characters, which are the marks that turn text around and the ones of no width; the two
 * separators that end a line; half of a surrogate pair; and five letters that show as nothing.
 * One character class: every character is looked at once.
 */
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u034f\u115f\u1160\u3164\uffa0]/gu

/** Those of them that are shown as a space: where a line of the file ends, and a tab. */
const BREAKS = '\t\n\r\u2028\u2029'

/**
 * The text as it may be shown, on one line: its first `most` characters (UTF-16 units, never
 * half a pair) with `…` after them when there were more, and each character that isn't shown
 * replaced by one that is. It is cut first, so a long text costs no more than a short one.
 *
 * Two texts can show the same after this. Compare a name from the server with one from here
 * only once it has been through here too.
 */
export function shown(text: string, most: number): string {
  const cut = text.length > most ? `${text.slice(0, wholeUpTo(text, most))}…` : text
  return cut.replace(UNSHOWN, (character) => (BREAKS.includes(character) ? ' ' : REPLACEMENT))
}

/** Where to cut at `most` characters or just before: not between the halves of a pair. */
function wholeUpTo(text: string, most: number): number {
  const last = text.charCodeAt(most - 1)
  const next = text.charCodeAt(most)
  const between = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  return between ? most - 1 : most
}
