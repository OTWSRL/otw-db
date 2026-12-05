/*
 * How a session's character set reads an import file's text, which the browser cuts and checks
 * as UTF-8. One place for the importer, which refuses statements by it, the server, which ends a
 * batch where it changes, and the browser's check, which warns by it and records it. Nothing
 * here is from Node.
 */

/**
 * The character sets a session reads every text in as the browser does: they read ASCII as
 * ASCII, and take no byte of it into a character of more than one. So the server ends each
 * string, name and comment where the browser did. UTF-8's own sets, and those of one byte a
 * character but swe7, which reads @, [, \, ], ^, `, {, |, } and ~ as letters. Every one was
 * tried on MySQL 8.4 and MariaDB 11.4.
 */
export const READ_ALIKE: ReadonlySet<string> = new Set([
  ...['utf8mb4', 'utf8mb3', 'utf8', 'binary', 'ascii', 'armscii8', 'dec8', 'geostd8', 'greek'],
  ...['hebrew', 'hp8', 'keybcs2', 'koi8r', 'koi8u', 'macce', 'macroman', 'tis620'],
  ...['latin1', 'latin2', 'latin5', 'latin7', 'cp1250', 'cp1251', 'cp1256', 'cp1257'],
  ...['cp850', 'cp852', 'cp866'],
])

/**
 * The sets of several bytes a character that read ASCII as ASCII, and read other text otherwise.
 * Under gbk, big5, sjis, cp932 and gb18030 the bytes of the file's UTF-8 make other characters,
 * and one can end on a backslash or a backtick that follows: a string or a name then ends where
 * the browser did not see it end, and what the browser read as its text is SQL. Under these, a
 * statement goes only while it is ASCII. The rest of the list is not known to do that, and not
 * known to read beyond ASCII as UTF-8 does either: ASCII is what goes under them too. Under any
 * set in neither list, swe7 or one a server adds, nothing does.
 */
export const READ_ALIKE_IN_ASCII: ReadonlySet<string> = new Set([
  ...['big5', 'cp932', 'gb18030', 'gbk', 'sjis'],
  ...['eucjpms', 'euckr', 'gb2312', 'ujis'],
])

/**
 * How a set reads the file's text: `alike`, all of it as it was cut (READ_ALIKE); `ascii`, a
 * statement only while it is ASCII (READ_ALIKE_IN_ASCII); `otherwise`, not even that.
 */
export type CharacterSetReading = 'alike' | 'ascii' | 'otherwise'

/** How the character set of this name, in small letters, reads the file's text. */
export function readsAs(set: string): CharacterSetReading {
  if (READ_ALIKE.has(set)) return 'alike'
  return READ_ALIKE_IN_ASCII.has(set) ? 'ascii' : 'otherwise'
}
