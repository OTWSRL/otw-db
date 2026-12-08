import { MySqlSplitter, SplitError } from './import/lex.ts'
import { splitStatements, type Statement } from './sql.ts'

/*
 * The editor's text cut into statements by the rules of the server they run on. MySQL and MariaDB
 * read strings, names and comments otherwise than PostgreSQL: a backslash escapes, backticks
 * quote, # starts a comment, -- only before a space, /*! … *\/ is code, and the mysql client's
 * DELIMITER keeps a procedure's body whole. So their text is cut as an import cuts a file, under
 * the sql_mode a session starts with. A Go that changes ANSI_QUOTES or NO_BACKSLASH_ESCAPES on
 * its way is still cut as it began.
 *
 * This file and the import's splitter are fetched with the editor, never with the first script.
 */

/** How an editor's text is cut into statements: by the rules of the server it runs on. */
export interface SplitDialect {
  /** The connection's kind: `mysql` for MySQL and MariaDB. */
  kind: string
  /** The server is MariaDB, where /*M! … *\/ is code too. */
  mariadb?: boolean
  /** The sql_mode a session starts with, as the server lists it; none known, MySQL's defaults. */
  sqlMode?: string | null
}

/** The statements of an editor's text, each with where it is in the text. */
export function splitScript(text: string, dialect: SplitDialect): Statement[] {
  return dialect.kind === 'mysql' ? splitMySql(text, dialect) : splitStatements(text)
}

/**
 * MySQL's and MariaDB's statements. What the splitter can't follow (a string or a comment that
 * never closes, a DELIMITER line the client would refuse) is kept from there to the end as one
 * last statement: the server refuses it with its own error, as it would from any client.
 */
function splitMySql(text: string, { mariadb = false, sqlMode }: SplitDialect): Statement[] {
  const modes = new Set((sqlMode ?? '').split(','))
  const splitter = new MySqlSplitter({
    mode: {
      noBackslashEscapes: modes.has('NO_BACKSLASH_ESCAPES'),
      ansiQuotes: modes.has('ANSI_QUOTES'),
    },
    maxStatement: Number.MAX_SAFE_INTEGER,
    mariadb,
  })
  const statements: Statement[] = []
  /** Where the text after the last statement and its delimiter starts. */
  let rest = 0
  try {
    splitter.push(text)
    splitter.end()
    for (let next = splitter.next(); next; next = splitter.next()) {
      const { offset: from, delimiter } = splitter.given!
      const to = from + next.text.length
      // Its place for the cursor begins where the space after the last one ends: a comment line
      // between two belongs to the one below it, and a blank line to the one above.
      const gap = text.slice(rest, from)
      const start = rest + gap.length - gap.trimStart().length
      statements.push({
        text: next.text,
        from,
        to,
        ...(start < from ? { start } : {}),
        ...(delimiter === ';' ? {} : { delimiter }),
      })
      // Only spaces come between a statement and its delimiter, which the last may not have.
      const ends = text.indexOf(delimiter, to)
      rest = ends === -1 ? text.length : ends + delimiter.length
    }
  } catch (error) {
    if (!(error instanceof SplitError)) throw error
    const raw = text.slice(rest)
    const lead = raw.length - raw.trimStart().length
    const left = raw.trim()
    if (left) statements.push({ text: left, from: rest + lead, to: rest + lead + left.length })
  }
  return statements
}
