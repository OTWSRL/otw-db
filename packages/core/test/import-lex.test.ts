import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import {
  MySqlSplitter,
  SplitError,
  type SplitMode,
  type SplitPoint,
  type SplitStatement,
} from '../../ui/src/import/lex.ts'

/*
 * The browser's splitter, tested here and not beside it: these tests ask the real servers
 * whether what it cuts is what they read, and the databases are this package's.
 */

const PLAIN: SplitMode = { noBackslashEscapes: false, ansiQuotes: false }
const NO_ESCAPES: SplitMode = { noBackslashEscapes: true, ansiQuotes: false }
const ANSI: SplitMode = { noBackslashEscapes: false, ansiQuotes: true }
const BOTH: SplitMode = { noBackslashEscapes: true, ansiQuotes: true }
const MAX = 1_048_576

type Product = 'MySQL' | 'MariaDB'
const PRODUCTS: Product[] = ['MySQL', 'MariaDB']

/** A splitter for a server of this product: MariaDB has an executable comment of its own. */
function newSplitter(mode = PLAIN, maxStatement = MAX, product: Product = 'MySQL'): MySqlSplitter {
  return new MySqlSplitter({ mode, maxStatement, mariadb: product === 'MariaDB' })
}

/** What the texts written at random start from: fixed, so every run reads the same ones. */
const SEED = 20_261_204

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

function drain(splitter: MySqlSplitter, into: SplitStatement[]): void {
  for (let found = splitter.next(); found; found = splitter.next()) into.push(found)
}

/** The statements of a text given in these pieces, read as an import reads a file. */
function statements(
  pieces: string | string[],
  mode: SplitMode = PLAIN,
  maxStatement = MAX,
  product: Product = 'MySQL',
): SplitStatement[] {
  const splitter = newSplitter(mode, maxStatement, product)
  const found: SplitStatement[] = []
  for (const piece of [pieces].flat()) {
    splitter.push(piece)
    drain(splitter, found)
  }
  splitter.end()
  drain(splitter, found)
  return found
}

const split = (
  pieces: string | string[],
  mode?: SplitMode,
  maxStatement?: number,
  product?: Product,
): string[] => statements(pieces, mode, maxStatement, product).map((statement) => statement.text)

/** The same for each product, where MariaDB's own executable comment makes the difference. */
const onMySql = (pieces: string | string[]): string[] => split(pieces, PLAIN, MAX, 'MySQL')
const onMariaDb = (pieces: string | string[]): string[] => split(pieces, PLAIN, MAX, 'MariaDB')

/** What the splitter refuses a text with. */
function refusal(
  pieces: string | string[],
  mode?: SplitMode,
  maxStatement?: number,
  product?: Product,
): SplitError {
  try {
    statements(pieces, mode, maxStatement, product)
  } catch (error) {
    if (error instanceof SplitError) return error
    throw error
  }
  throw new Error('The text was split, and should have been refused.')
}

describe('a string in single quotes', () => {
  it('ends at the next quote, and keeps what looks like SQL inside', () => {
    expect(split("SELECT 'a;b -- c # d /* e'; SELECT 2")).toEqual([
      "SELECT 'a;b -- c # d /* e'",
      'SELECT 2',
    ])
  })

  it('takes two quotes as one quote inside it', () => {
    expect(split("SELECT 'a''; SELECT 2; -- ';\nSELECT 3;")).toEqual([
      "SELECT 'a''; SELECT 2; -- '",
      'SELECT 3',
    ])
    expect(split("SELECT ''; SELECT ''''; SELECT 3")).toEqual([
      "SELECT ''",
      "SELECT ''''",
      'SELECT 3',
    ])
  })

  it('takes the character after a backslash as part of it, a quote or a backslash too', () => {
    expect(split("SELECT 'a\\'; SELECT 2; -- ';\nSELECT 3;")).toEqual([
      "SELECT 'a\\'; SELECT 2; -- '",
      'SELECT 3',
    ])
    expect(split("SELECT 'a\\\\'; SELECT 2")).toEqual(["SELECT 'a\\\\'", 'SELECT 2'])
  })

  it('takes a backslash as a plain character under NO_BACKSLASH_ESCAPES', () => {
    expect(split("SELECT 'a\\'; SELECT 2; -- ';\nSELECT 3;", NO_ESCAPES)).toEqual([
      "SELECT 'a\\'",
      'SELECT 2',
      'SELECT 3',
    ])
    // Two quotes are still one inside.
    expect(split("SELECT 'a\\''; b'; SELECT 2", NO_ESCAPES)).toEqual([
      "SELECT 'a\\''; b'",
      'SELECT 2',
    ])
  })

  it('is read the same under ANSI_QUOTES', () => {
    expect(split("SELECT 'a\\'; \"b'; SELECT 2", ANSI)).toEqual(["SELECT 'a\\'; \"b'", 'SELECT 2'])
  })
})

describe('text in double quotes', () => {
  it('is a string as single quotes make one: doubled quotes, and backslashes', () => {
    expect(split('SELECT "a;b\'c"; SELECT 2')).toEqual(['SELECT "a;b\'c"', 'SELECT 2'])
    expect(split('SELECT "a""; SELECT 2; -- ";\nSELECT 3;')).toEqual([
      'SELECT "a""; SELECT 2; -- "',
      'SELECT 3',
    ])
    expect(split('SELECT "a\\"; SELECT 2; -- ";\nSELECT 3;')).toEqual([
      'SELECT "a\\"; SELECT 2; -- "',
      'SELECT 3',
    ])
    expect(split('SELECT "a\\"; SELECT 2', NO_ESCAPES)).toEqual(['SELECT "a\\"', 'SELECT 2'])
  })

  it('is a name under ANSI_QUOTES: two quotes are one, and a backslash is itself', () => {
    expect(split('SELECT 1 AS "a\\"; SELECT 2 AS "b""; c"; SELECT 3', ANSI)).toEqual([
      'SELECT 1 AS "a\\"',
      'SELECT 2 AS "b""; c"',
      'SELECT 3',
    ])
    // The other half of sql_mode changes nothing about a name.
    expect(split('SELECT 1 AS "a\\"; SELECT 2', BOTH)).toEqual(['SELECT 1 AS "a\\"', 'SELECT 2'])
  })
})

describe('a name in backticks', () => {
  it('ends at the next backtick: two are one inside, and a backslash is itself', () => {
    expect(split('SELECT 1 AS `a;``b\\`; SELECT 2 AS `it\'s "c"`; SELECT 3')).toEqual([
      'SELECT 1 AS `a;``b\\`',
      'SELECT 2 AS `it\'s "c"`',
      'SELECT 3',
    ])
  })
})

describe('a # comment', () => {
  it('runs to the end of its line', () => {
    expect(split('SELECT 1 # a; b\' " ` /*\n + 1; SELECT 2')).toEqual([
      'SELECT 1 # a; b\' " ` /*\n + 1',
      'SELECT 2',
    ])
  })

  it('ends at a line feed and not at a carriage return, as the server ends it', () => {
    expect(split('SELECT 1 # c\r; SELECT 2\n; SELECT 3;\n')).toEqual([
      'SELECT 1 # c\r; SELECT 2',
      'SELECT 3',
    ])
  })
})

describe('a -- comment', () => {
  it('runs to the end of its line when a space follows the dashes', () => {
    expect(split("SELECT 1 -- a; b'\n + 1; SELECT 2 --\tc;\n; SELECT 3")).toEqual([
      "SELECT 1 -- a; b'\n + 1",
      'SELECT 2 --\tc;',
      'SELECT 3',
    ])
    expect(split('SELECT 1 --\n; SELECT 2 --\r\n; SELECT 3')).toEqual([
      'SELECT 1 --',
      'SELECT 2 --',
      'SELECT 3',
    ])
  })

  it('is one before a control character too, as the server reads it', () => {
    expect(split("SELECT 1 --\x01 a; b'\n; SELECT 2 --\x7f;\n; SELECT 3")).toEqual([
      "SELECT 1 --\x01 a; b'",
      'SELECT 2 --\x7f;',
      'SELECT 3',
    ])
  })

  it('is one at the very end of the text', () => {
    // As code, the dashes would be a statement of their own.
    expect(split('SELECT 1; --')).toEqual(['SELECT 1'])
    expect(split(['SELECT 1; -', '-'])).toEqual(['SELECT 1'])
  })

  it('is two minus signs before anything else', () => {
    expect(split('SELECT 5 --1; SELECT 2')).toEqual(['SELECT 5 --1', 'SELECT 2'])
    // Also when the text is cut after the dashes: what follows them is still to come.
    expect(split(['SELECT 5 --', '1; SELECT 2'])).toEqual(['SELECT 5 --1', 'SELECT 2'])
    expect(split("SELECT 1 --a'; SELECT 2; --'; SELECT 3")).toEqual([
      "SELECT 1 --a'; SELECT 2; --'",
      'SELECT 3',
    ])
    // A no-break space is no space to the server.
    expect(split('SELECT 1 --\u00a0; SELECT 2')).toEqual(['SELECT 1 --\u00a0', 'SELECT 2'])
    // Of three dashes, the last two are the comment.
    expect(split('SELECT 1 --- a; b\n; SELECT 2')).toEqual(['SELECT 1 --- a; b', 'SELECT 2'])
  })
})

describe('a /* */ comment', () => {
  it('runs to the first */, whatever is inside', () => {
    expect(split('SELECT /* a; \' " ` -- # \n */ 1; SELECT 2')).toEqual([
      'SELECT /* a; \' " ` -- # \n */ 1',
      'SELECT 2',
    ])
  })

  it('doesn’t nest', () => {
    expect(split('SELECT /* a /* b */ 1; SELECT 2 /* */;\n')).toEqual([
      'SELECT /* a /* b */ 1',
      'SELECT 2 /* */',
    ])
  })

  it('needs a * of its own to end: /*/ only opens it', () => {
    expect(split('SELECT /*/ 1; */ 2; SELECT 3;\n')).toEqual(['SELECT /*/ 1; */ 2', 'SELECT 3'])
  })

  it('is a comment too when it is a hint, or MariaDB’s mark in small letters', () => {
    expect(split("SELECT /*+ it's; */ 1; SELECT 2 /*m! ; ' */; SELECT 3")).toEqual([
      "SELECT /*+ it's; */ 1",
      "SELECT 2 /*m! ; ' */",
      'SELECT 3',
    ])
  })

  it('opens after a * that multiplies', () => {
    expect(split('SELECT 2*/* c; */3; SELECT 4')).toEqual(['SELECT 2*/* c; */3', 'SELECT 4'])
  })
})

describe('an executable comment, /*! */ and on MariaDB /*M! */', () => {
  it('is code: a statement can be nothing else', () => {
    expect(onMariaDb('/*!40101 SET @a = 1 */; /*M!100616 SET @b = 2 */;\n-- end\n')).toEqual([
      '/*!40101 SET @a = 1 */',
      '/*M!100616 SET @b = 2 */',
    ])
  })

  it('is a comment on MySQL when it is MariaDB’s /*M! */: MySQL and its client read it so', () => {
    // Nothing but a comment is no statement.
    expect(onMySql('/*!40101 SET @a = 1 */; /*M!100616 SET @b = 2 */;\n-- end\n')).toEqual([
      '/*!40101 SET @a = 1 */',
    ])
    expect(onMySql('/*M! SELECT 5; */ SELECT 6;')).toEqual(['SELECT 6'])
    expect(refusal('SELECT 1 /*M! + 1', PLAIN, MAX, 'MySQL').message).toBe(
      'The file ends inside a comment that starts on line 1.',
    )
  })

  it.each([
    [
      '#',
      "SELECT 1 /*M! ' */ # ' ; DROP TABLE t;\nSELECT 3;\n",
      ["SELECT 1 /*M! ' */ # ' ; DROP TABLE t;\nSELECT 3"],
      ["SELECT 1 /*M! ' */ # '", 'DROP TABLE t', 'SELECT 3'],
    ],
    [
      '--',
      "SELECT 1 /*M! ' */ -- ' ; DROP TABLE t;\nSELECT 3;\n",
      ["SELECT 1 /*M! ' */ -- ' ; DROP TABLE t;\nSELECT 3"],
      ["SELECT 1 /*M! ' */ -- '", 'DROP TABLE t', 'SELECT 3'],
    ],
  ])(
    'has a quote in /*M! */ open a string on MariaDB only: after it, a %s comment hides code from MySQL',
    (_, text, mysql, mariadb) => {
      // Read as code for MySQL, the quote would close inside the comment after it, and what
      // that comment hides from MySQL would be cut off and run as a statement of its own.
      expect(onMySql(text)).toEqual(mysql)
      expect(onMariaDb(text)).toEqual(mariadb)
      // Wherever the text is cut, between the M and its ! too.
      for (let cut = 0; cut <= text.length; cut += 1) {
        const pieces = [text.slice(0, cut), text.slice(cut)]
        expect(onMySql(pieces), `cut at ${cut}`).toEqual(mysql)
        expect(onMariaDb(pieces), `cut at ${cut}`).toEqual(mariadb)
      }
    },
  )

  it('has its strings read as strings', () => {
    expect(onMariaDb("SELECT 1 /*!50000 + ';' */; SELECT 2 /*M! , 'a;' */; SELECT 3")).toEqual([
      "SELECT 1 /*!50000 + ';' */",
      "SELECT 2 /*M! , 'a;' */",
      'SELECT 3',
    ])
    // So a quote left open inside one keeps the rest of the file, as in the mysql client.
    expect(refusal("SELECT 1 /*!99999 it's ; */ + 1; SELECT 2;\n").message).toBe(
      'The file ends inside a string that starts on line 1.',
    )
    const open = "SELECT 1 /*M! it's ; */ + 1; SELECT 2;\n"
    expect(refusal(open, PLAIN, MAX, 'MariaDB').message).toBe(
      'The file ends inside a string that starts on line 1.',
    )
    // To MySQL that one is a comment, and a quote inside it opens nothing.
    expect(onMySql(open)).toEqual(["SELECT 1 /*M! it's ; */ + 1", 'SELECT 2'])
  })

  it('has the delimiter end a statement inside it, as in the mysql client', () => {
    expect(onMariaDb('/*!50003 SELECT 3; SELECT 4 */;\n/*M! SELECT 5; */')).toEqual([
      '/*!50003 SELECT 3',
      'SELECT 4 */',
      '/*M! SELECT 5',
      '*/',
    ])
    expect(onMySql('/*!50003 SELECT 3; SELECT 4 */;\n/*M! SELECT 5; */')).toEqual([
      '/*!50003 SELECT 3',
      'SELECT 4 */',
    ])
  })

  it('can hold a plain comment, which ends at its own */', () => {
    expect(split('SELECT /*!50000 2 /* b; */ + 1 */ + 3; SELECT 4')).toEqual([
      'SELECT /*!50000 2 /* b; */ + 1 */ + 3',
      'SELECT 4',
    ])
  })

  it('ends at */ as one mark, so a * after it multiplies', () => {
    // Read a character at a time, the / and the next * would open a comment that never ends.
    expect(split('SELECT /*!50000 2 */* 3; SELECT 4')).toEqual([
      'SELECT /*!50000 2 */* 3',
      'SELECT 4',
    ])
    expect(split(['SELECT /*!50000 2 *', '/* 3; SELECT 4'])).toEqual([
      'SELECT /*!50000 2 */* 3',
      'SELECT 4',
    ])
  })

  it('is over at the delimiter that ends its statement: the next one is read from new', () => {
    // The server reads each statement by itself, and in the second no comment is open.
    expect(split('/*!50000 SELECT 1; SELECT 2*/* c; */3; SELECT 4')).toEqual([
      '/*!50000 SELECT 1',
      'SELECT 2*/* c; */3',
      'SELECT 4',
    ])
  })

  it('may be left open at the end of the text: the server says what it makes of it', () => {
    expect(split('SELECT 1 /*!50000 + 1')).toEqual(['SELECT 1 /*!50000 + 1'])
  })

  it('opens mariadb-dump’s first line, which is read with the statement after it', () => {
    const header =
      '/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n\n/*!40101 SET @x = 1 */'
    expect(statements(`${header};\nSELECT 2;\n`, PLAIN, MAX, 'MariaDB')).toEqual([
      { index: 1, text: header, line: 1, bytes: header.length },
      { index: 2, text: 'SELECT 2', line: 5, bytes: 8 },
    ])
    // To MySQL that line is a comment before the first statement, as the two after it are.
    expect(statements(`${header};\nSELECT 2;\n`, PLAIN, MAX, 'MySQL')).toEqual([
      { index: 1, text: '/*!40101 SET @x = 1 */', line: 4, bytes: 22 },
      { index: 2, text: 'SELECT 2', line: 5, bytes: 8 },
    ])
  })
})

describe('the DELIMITER command', () => {
  it('changes what ends a statement, and is never a statement itself', () => {
    const body = 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END'
    expect(split(`DELIMITER //\n${body}//\nDELIMITER ;\nSELECT 3;\n`)).toEqual([body, 'SELECT 3'])
  })

  it('is known in any case, after spaces, and drops the rest of its line', () => {
    expect(split('  \tdelimiter $$ -- x; y\nSELECT 1$$\nDelimiter | SELECT 9\nSELECT 2|')).toEqual([
      'SELECT 1',
      'SELECT 2',
    ])
  })

  it('is read on lines that end with a carriage return and a line feed', () => {
    expect(split('DELIMITER ;;\r\nSELECT 1;;\r\nDELIMITER ;\r\nSELECT 2;\r\n')).toEqual([
      'SELECT 1',
      'SELECT 2',
    ])
  })

  it('is read on the last line, with no line end after it', () => {
    expect(split('SELECT 1;\nDELIMITER //')).toEqual(['SELECT 1'])
    expect(split(['SELECT 1;\nDELIMITER /', '/'])).toEqual(['SELECT 1'])
  })

  it('is the command after a comment’s own line, as the first word of the next', () => {
    expect(split('-- c\n# d\n/* e */\nDELIMITER //\nSELECT 1//')).toEqual(['SELECT 1'])
    // The comment may follow a statement, or another comment, on the line before.
    expect(split('SELECT 1; -- c\nDELIMITER //\nSELECT 2//')).toEqual(['SELECT 1', 'SELECT 2'])
    expect(split('/* c */ # d\ndelimiter //\nSELECT 1//')).toEqual(['SELECT 1'])
  })

  it.each([
    ['after a statement on its line', 'SELECT 1;\n\nSELECT 2; DELIMITER //\nSELECT 3//', 3],
    ['after a comment on its line', 'SELECT 1;\n/* c */ DELIMITER //\nSELECT 2//', 2],
    ['after a comment that ends on its line', 'SELECT 1;\n/* c\n*/ delimiter //\nSELECT 2//', 3],
    ['with nothing named, after a statement', 'SELECT 1;\nSELECT 2; DELIMITER', 2],
  ])(
    'is refused where a statement would start with it, %s: the clients don’t agree what it is',
    (_, text, line) => {
      // Sent as SQL the server would refuse it, and every statement after it would be cut at
      // the old delimiter: a routine's body would run a statement at a time.
      const found: SplitStatement[] = []
      const splitter = newSplitter()
      splitter.push(text)
      let refused: unknown
      try {
        drain(splitter, found)
        splitter.end()
      } catch (error) {
        refused = error
      }
      expect(refused).toBeInstanceOf(SplitError)
      expect(refused).toMatchObject({
        message: `Line ${line}: DELIMITER is the mysql client’s command only as the first word of its line.`,
        statement: found.length + 1,
        line,
      })
    },
  )

  it('is text of the statement when one is being read, as in both clients', () => {
    expect(split('SELECT 1\nDELIMITER //\n;\nSELECT 2;\n')).toEqual([
      'SELECT 1\nDELIMITER //',
      'SELECT 2',
    ])
    // A column may have that name, first on its line: refused, a file both clients load
    // would not be.
    const table = 'CREATE TABLE formats (\n  id INT,\n  delimiter VARCHAR(5),\nDELIMITER_2 INT\n)'
    expect(split(`${table};\nSELECT 2;\n`)).toEqual([table, 'SELECT 2'])
  })

  it('is the whole word: a longer one, or one with no space after it, is SQL', () => {
    expect(split('DELIMITERS ;;\nSELECT 1;\n')).toEqual(['DELIMITERS', 'SELECT 1'])
    expect(split('DELIMITER;;\nSELECT 1;\n')).toEqual(['DELIMITER', 'SELECT 1'])
    expect(split('delimite')).toEqual(['delimite'])
  })

  it('takes up to 15 characters', () => {
    const longest = '123456789012345'
    expect(split(`DELIMITER ${longest}\nSELECT 1 ${longest}\nSELECT 2 ${longest}`)).toEqual([
      'SELECT 1',
      'SELECT 2',
    ])
    // The mysql client would cut a longer one short, and end statements somewhere else.
    expect(refusal(`SELECT 1;\n\nDELIMITER ${longest}6\nSELECT 2;`)).toMatchObject({
      message:
        'Line 3: a DELIMITER is 1 to 15 plain characters, with no backslash and no quote first.',
      statement: 2,
      line: 3,
    })
  })

  it.each([
    ['a backslash', 'DELIMITER \\\\\n'],
    ['a quote first', "DELIMITER '//'\n"],
    ['a double quote first', 'DELIMITER "//"\n'],
    ['a backtick first', 'DELIMITER `//`\n'],
    ['a tab after it', 'DELIMITER //\t-- x\n'],
    ['a carriage return that ends no line', 'DELIMITER //\rSELECT 1\n'],
    ['a carriage return at the very end', 'DELIMITER //\r'],
    ['a letter that isn’t ASCII', 'DELIMITER é\n'],
  ])('refuses one with %s, which the mysql client reads another way', (_, line) => {
    expect(refusal(`${line}SELECT 1;`).message).toBe(
      'Line 1: a DELIMITER is 1 to 15 plain characters, with no backslash and no quote first.',
    )
  })

  it.each([
    ['nothing', 'DELIMITER\nSELECT 1;'],
    ['spaces', 'DELIMITER   \t \nSELECT 1;'],
    ['a line end', 'DELIMITER \r\nSELECT 1;'],
    ['a line end that comes in two pieces', ['DELIMITER\r', '\nSELECT 1;']],
    ['the end of the text', 'DELIMITER'],
    ['spaces and the end of the text', 'DELIMITER  '],
  ])('refuses one followed by %s', (_, text) => {
    expect(refusal(['SELECT 0;\n', ...[text].flat()])).toMatchObject({
      message: 'Line 2: DELIMITER has nothing after it to end statements with.',
      statement: 2,
      line: 2,
    })
  })

  it('makes a delimiter that ends a statement wherever it stands in code, in a word too', () => {
    expect(split('DELIMITER go\nSELECT 1 AS gopher go\nSELECT 2 go\n')).toEqual([
      'SELECT 1 AS',
      'pher',
      'SELECT 2',
    ])
  })

  it('makes a delimiter that ends nothing inside a string, a name or a comment', () => {
    expect(
      split('DELIMITER //\nSELECT \'a//b\', `c//d` /* // */ -- //\n # //\n// SELECT "e//" //'),
    ).toEqual(["SELECT 'a//b', `c//d` /* // */ -- //\n # //", 'SELECT "e//"'])
  })

  it('makes a delimiter that is looked for before a comment’s mark', () => {
    expect(split('DELIMITER #\nSELECT 1 # SELECT 2 #\n')).toEqual(['SELECT 1', 'SELECT 2'])
    expect(split('DELIMITER --\nSELECT 1 -- SELECT 2 --\n')).toEqual(['SELECT 1', 'SELECT 2'])
  })

  it('leaves the semicolons of a trigger in it, inside mysqldump’s executable comments', () => {
    const trigger =
      '/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER t BEFORE INSERT ON a\n' +
      "FOR EACH ROW BEGIN\n  SET NEW.b = 1;\n  SET NEW.c = ';;';\nEND */"
    expect(split(`DELIMITER ;;\n${trigger};;\nDELIMITER ;\nSELECT 1;\n`)).toEqual([
      trigger,
      'SELECT 1',
    ])
  })

  it('takes a delimiter that began in one piece of the text and ends in the next', () => {
    expect(split(['DELIMITER ;;\nSELECT 1;', '; SELECT 2;', ';'])).toEqual(['SELECT 1', 'SELECT 2'])
    // A lone semicolon is then text of the statement.
    expect(split('DELIMITER ;;\nSELECT 1; SELECT 2;')).toEqual(['SELECT 1; SELECT 2;'])
  })
})

describe('a statement', () => {
  it('runs from its first character of code to before its delimiter', () => {
    expect(split('\n  -- lead\n/* c */ # d\n SELECT /* in */ 1 -- tail\n \t\r\n;')).toEqual([
      'SELECT /* in */ 1 -- tail',
    ])
  })

  it('is the last one too when nothing ends it', () => {
    expect(split('SELECT 1; SELECT 2')).toEqual(['SELECT 1', 'SELECT 2'])
    expect(split('SELECT 1; SELECT 2 \n-- end')).toEqual(['SELECT 1', 'SELECT 2 \n-- end'])
  })

  it('is nothing when the text has no code: spaces, comments, delimiters', () => {
    expect(split(';;\n/* a */;\n-- b\n;\n# c\n;\n\t \r\n')).toEqual([])
    expect(split('')).toEqual([])
    expect(split(';;\n/* a */;\n-- b\n;\n# c\n;SELECT 1;\n')).toEqual(['SELECT 1'])
  })

  it('keeps only the server’s spaces off its end: a no-break space is part of a name', () => {
    expect(split('SELECT 1 AS a\u00a0 ;')).toEqual(['SELECT 1 AS a\u00a0'])
    expect(split('SELECT 1\x0b\x0c\r\n\t ;')).toEqual(['SELECT 1'])
  })

  it('keeps a carriage return as the file has it, in a string too', () => {
    // What mysql --binary-mode sends. Without that option the clients send a line feed alone.
    expect(statements("SELECT 'a\r\nb',\r\n 'c\rd';\r\nSELECT 2;\r\n")).toEqual([
      { index: 1, text: "SELECT 'a\r\nb',\r\n 'c\rd'", line: 1, bytes: 22 },
      { index: 2, text: 'SELECT 2', line: 4, bytes: 8 },
    ])
  })

  it('has its number, the line it starts on and its length in bytes', () => {
    const text =
      "-- a\n\nSELECT 1;\nSELECT 'é\n', '😀\\\n' /* \n */ # \n -- \n , `\n`;\r\n\r\n  SELECT 3"
    const second = "SELECT 'é\n', '😀\\\n' /* \n */ # \n -- \n , `\n`"
    expect(statements(text)).toEqual([
      { index: 1, text: 'SELECT 1', line: 3, bytes: 8 },
      { index: 2, text: second, line: 4, bytes: new TextEncoder().encode(second).length },
      { index: 3, text: 'SELECT 3', line: 12, bytes: 8 },
    ])
  })

  it('counts lines through DELIMITER lines and the comments between statements', () => {
    expect(
      statements('/* a\nb */\nDELIMITER //\n# c\nSELECT 1//\n\nSELECT 2').map(
        (found) => found.line,
      ),
    ).toEqual([5, 7])
  })

  it('counts a lone surrogate as the three bytes it is sent as', () => {
    expect(statements("SELECT '\ud83d'")[0]!.bytes).toBe(
      new TextEncoder().encode("SELECT '\ud83d'").length,
    )
    // Also as a statement's last character, before its delimiter or the end of the text:
    // no other half is coming.
    for (const text of ['SELECT 1 AS \ud83d;SELECT 2', 'SELECT 1 AS \ud83d']) {
      expect(statements(text)[0]).toMatchObject({ text: 'SELECT 1 AS \ud83d', bytes: 15 })
      expect(statements(text.split(''))[0]).toMatchObject({ bytes: 15 })
    }
  })
})

describe('a statement past the limit', () => {
  it('is refused with its number and line, the limit being bytes of UTF-8', () => {
    const fits = `SELECT '${'x'.repeat(91)}'`
    expect(split(`SELECT 1;\n${fits};`, PLAIN, 100)).toEqual(['SELECT 1', fits])
    expect(refusal(`SELECT 1;\n\n${fits}x;`, PLAIN, 100)).toMatchObject({
      message: 'Statement 2, which starts on line 3, is longer than 100 bytes.',
      statement: 2,
      line: 3,
    })
    // 39 characters, 99 bytes.
    const wide = `SELECT '${'€'.repeat(30)}'`
    expect(split(`${wide}x;`, PLAIN, 100)).toEqual([`${wide}x`])
    expect(refusal(`${wide}xx;`, PLAIN, 100).message).toBe(
      'Statement 1, which starts on line 1, is longer than 100 bytes.',
    )
  })

  it('is refused as soon as it is that long, not when the file ends', () => {
    const splitter = newSplitter(PLAIN, 1_000)
    splitter.push("SELECT 1;\nSELECT '")
    expect(splitter.next()).toMatchObject({ text: 'SELECT 1' })
    expect(splitter.next()).toBeNull()
    let pushed = 0
    const fill = () => {
      while (pushed < 5_000) {
        splitter.push('x'.repeat(100))
        pushed += 100
        splitter.next()
      }
    }
    expect(fill).toThrow('Statement 2, which starts on line 2, is longer than 1,000 bytes.')
    expect(pushed).toBe(1_000)
  })

  it('is refused as soon as it is that long in bytes, not in characters', () => {
    const splitter = newSplitter(PLAIN, 1_000)
    splitter.push("SELECT '")
    let pushed = 0
    const fill = () => {
      while (pushed < 5_000) {
        splitter.push('€'.repeat(100))
        pushed += 100
        splitter.next()
      }
    }
    expect(fill).toThrow('Statement 1, which starts on line 1, is longer than 1,000 bytes.')
    // 8 bytes, and 300 with each hundred: the fourth hundred takes it past 1,000.
    expect(pushed).toBe(400)
  })

  it.each([
    ['three bytes', '€', 3],
    ['four bytes', '😀', 4],
  ])(
    'is refused before it has doubled when it is long, and of characters of %s',
    (_, character, size) => {
      const splitter = newSplitter(PLAIN, 600_000)
      let bytes = 0
      const fill = () => {
        while (bytes < 3_000_000) {
          splitter.push(character.repeat(1_000))
          bytes += 1_000 * size
          splitter.next()
        }
      }
      expect(fill).toThrow('Statement 1, which starts on line 1, is longer than 600,000 bytes.')
      // By the first piece that takes it past the limit, held back as it was before that.
      expect(bytes).toBe(600_000 + 1_000 * size)
    },
  )

  it('is measured the same wherever the text is cut, at the limit to the byte', () => {
    // 100 bytes each. What a piece ends with may be no part of the statement (the first
    // character of its delimiter), or half of a character that is counted whole.
    const plain = `SELECT '${'x'.repeat(91)}'`
    const wide = `SELECT '${'x'.repeat(85)}😀é'`
    for (const fits of [plain, wide]) {
      for (const text of [`${fits};`, `DELIMITER //\n${fits}//\nSELECT 2//`, fits]) {
        for (let cut = 0; cut <= text.length; cut += 1) {
          const found = statements([text.slice(0, cut), text.slice(cut)], PLAIN, 100)
          expect(found[0], `cut at ${cut} of ${text}`).toMatchObject({ text: fits, bytes: 100 })
        }
      }
    }
  })

  it('is measured to its delimiter, the spaces before that included, wherever it is cut', () => {
    // The spaces are held with the statement until its delimiter comes, and would be held
    // without end if they didn't count. They aren't sent: `bytes` is without them.
    const fits = `SELECT '${'x'.repeat(89)}'`
    expect(statements(`${fits}  ;`, PLAIN, 100)).toEqual([
      { index: 1, text: fits, line: 1, bytes: 98 },
    ])
    const over = `${fits}  \n;SELECT 2;`
    const refused = 'Statement 1, which starts on line 1, is longer than 100 bytes.'
    for (let cut = 0; cut <= over.length; cut += 1) {
      expect(refusal([over.slice(0, cut), over.slice(cut)], PLAIN, 100).message).toBe(refused)
    }
  })

  it('is refused for the spaces after it alone, as many as come', () => {
    const splitter = newSplitter(PLAIN, 100_000)
    splitter.push('SELECT 1')
    let pushed = 0
    const fill = () => {
      while (pushed < 10_000_000) {
        splitter.push(' '.repeat(10_000))
        pushed += 10_000
        splitter.next()
      }
    }
    expect(fill).toThrow('Statement 1, which starts on line 1, is longer than 100,000 bytes.')
    expect(pushed).toBe(100_000)
  })

  it('is refused before it has doubled, however it is held back', () => {
    // A long statement is read again only when as much again has come: never past the limit.
    const splitter = newSplitter(PLAIN, 200_000)
    let pushed = 0
    const fill = () => {
      while (pushed < 1_000_000) {
        splitter.push('y'.repeat(1_000))
        pushed += 1_000
        splitter.next()
      }
    }
    expect(fill).toThrow('Statement 1, which starts on line 1, is longer than 200,000 bytes.')
    expect(pushed).toBe(201_000)
  })

  it('is refused at the piece that takes it past the limit, with a character still unread', () => {
    const splitter = newSplitter(PLAIN, 100_000)
    // The quote at the end may be the first of two: it is there, and not yet read.
    splitter.push(`SELECT '${'x'.repeat(89_990)}'`)
    expect(splitter.next()).toBeNull()
    // It is: 100,001 bytes of one string now.
    splitter.push(`'${'x'.repeat(10_001)}`)
    expect(() => splitter.next()).toThrow(
      'Statement 1, which starts on line 1, is longer than 100,000 bytes.',
    )
  })

  it('is refused for its length before it is for how it ends, read before the end or not', () => {
    const text = `SELECT 1;\nSELECT '${'x'.repeat(50)}`
    const refused = 'Statement 2, which starts on line 2, is longer than 40 bytes.'
    expect(refusal(text, PLAIN, 40).message).toBe(refused)
    // Nothing has read the second statement when the text ends: end() is the first to.
    const unread = newSplitter(PLAIN, 40)
    unread.push(text)
    expect(unread.next()).toMatchObject({ index: 1 })
    expect(() => unread.end()).toThrow(refused)
    // Or the next() after it, when end() saw a whole statement first.
    const waiting = newSplitter(PLAIN, 40)
    waiting.push(text)
    waiting.end()
    expect(waiting.next()).toMatchObject({ index: 1 })
    expect(() => waiting.next()).toThrow(refused)
  })

  it('doesn’t count the comments and spaces before a statement', () => {
    expect(split(`${'-- c\n'.repeat(100)}${' '.repeat(500)}SELECT 1;`, PLAIN, 10)).toEqual([
      'SELECT 1',
    ])
  })
})

describe('a text that ends too soon', () => {
  it.each([
    ['a string', "SELECT 1;\nSELECT\n'open; SELECT 2", PLAIN, 3],
    ['a string', 'SELECT "open', PLAIN, 1],
    ['a string', "SELECT 'a\\", PLAIN, 1],
    ['a string', "SELECT 'a\\'", PLAIN, 1],
    // Two quotes inside it are part of it: it still started where it did.
    ['a string', "SELECT 'a\n''\nb", PLAIN, 1],
    ['a quoted name', 'SELECT `open', PLAIN, 1],
    ['a quoted name', 'SELECT 1 AS\n\n"open\\', ANSI, 3],
    ['a comment', 'SELECT 1 /* open', PLAIN, 1],
    ['a comment', '\n\n/* open *', PLAIN, 3],
    ['a comment', '/*', PLAIN, 1],
  ])('is refused inside %s, with the line that opened it', (what, text, mode, line) => {
    const splitter = newSplitter(mode)
    splitter.push(text)
    const found: SplitStatement[] = []
    drain(splitter, found)
    let refused: unknown
    try {
      splitter.end()
    } catch (error) {
      refused = error
    }
    expect(refused).toBeInstanceOf(SplitError)
    expect(refused).toMatchObject({
      message: `The file ends inside ${what} that starts on line ${line}.`,
      statement: found.length + 1,
      line,
    })
  })

  it('is whole when it ends in a line comment, or at the quote that closes a string', () => {
    expect(split('SELECT 1 -- open')).toEqual(['SELECT 1 -- open'])
    expect(split('SELECT 1 # open')).toEqual(['SELECT 1 # open'])
    // More text could have made the quote the first of two.
    expect(split("SELECT 'a'")).toEqual(["SELECT 'a'"])
  })

  it('is refused by the read that reaches the end, when statements were still waiting', () => {
    const splitter = newSplitter()
    splitter.push("SELECT 1; SELECT 2; SELECT 'open")
    // end() looks no further than one statement: the mode may change before the next.
    splitter.end()
    expect(splitter.next()).toMatchObject({ index: 1, text: 'SELECT 1' })
    expect(splitter.next()).toMatchObject({ index: 2, text: 'SELECT 2' })
    expect(() => splitter.next()).toThrow('The file ends inside a string that starts on line 1.')
  })

  it('is not refused by end() for what a mode still to come makes whole', () => {
    // Why end() looks no further than the next statement: read to the end under the mode it
    // has, this text would end inside a string, and it doesn't.
    const splitter = newSplitter()
    splitter.push("SET sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 'a\\';")
    splitter.end()
    expect(splitter.next()).toMatchObject({ index: 1 })
    splitter.setMode(NO_ESCAPES)
    expect(splitter.next()).toMatchObject({ index: 2, text: "SELECT 'a\\'" })
    expect(splitter.next()).toBeNull()
  })

  it('is refused by next() after end() with the same error end() gives', () => {
    const early = newSplitter()
    early.push("SELECT 'open")
    const late = newSplitter()
    late.push("SELECT 1; SELECT 'open")
    late.end()
    late.next()
    const errors = [() => early.end(), () => late.next()].map((read) => {
      try {
        read()
      } catch (error) {
        return error
      }
    })
    expect(errors[0]).toBeInstanceOf(SplitError)
    expect(errors[1]).toBeInstanceOf(SplitError)
    expect(errors.map((error) => (error as SplitError).message)).toEqual([
      'The file ends inside a string that starts on line 1.',
      'The file ends inside a string that starts on line 1.',
    ])
    expect(errors.map((error) => (error as SplitError).statement)).toEqual([1, 2])
  })

  it('takes no more text after its end', () => {
    const splitter = newSplitter()
    splitter.push('SELECT 1')
    splitter.end()
    expect(() => splitter.push('; SELECT 2')).toThrow('after end()')
    expect(splitter.next()).toMatchObject({ text: 'SELECT 1' })
    expect(splitter.next()).toBeNull()
  })
})

/** Every kind of thing that can hide a delimiter, and the DELIMITER command. */
const TRICKY = [
  '-- a comment; with a semicolon\r\n',
  'CREATE TABLE `we;ird ``name``\\` (a text DEFAULT \'it\'\'s; \\\'fine\\\\\', b text COMMENT "q\\"; ""r");\r\n',
  "/* block; /* not nested; */ INSERT INTO t VALUES ('x') # tail; '\n;\n",
  "/*!40101 SET @a = 'a;b' */; /*M!100100 SET @b = 1 */ ;\n",
  'SELECT 5 --1, 2 --\tc;\n , 3 --\x01;\n , /*!50000 4 */* 2, 6*/* ; */7 --\n;\n',
  '  delimiter //\r\n',
  "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 'a//b'; END //\n",
  'DELIMITER ;; rest\r\n',
  '/*!50003 CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END */;;\n',
  'DELIMITER ;\n',
  "SELECT 1 /* é😀 */, `😀`, 'q\\\n'; SELECT 2 -- end",
].join('')

/** With the line each starts on. On MySQL the fourth is a comment, and so no statement. */
const TRICKY_STATEMENTS = [
  'CREATE TABLE `we;ird ``name``\\` (a text DEFAULT \'it\'\'s; \\\'fine\\\\\', b text COMMENT "q\\"; ""r")',
  "INSERT INTO t VALUES ('x') # tail; '",
  "/*!40101 SET @a = 'a;b' */",
  '/*M!100100 SET @b = 1 */',
  'SELECT 5 --1, 2 --\tc;\n , 3 --\x01;\n , /*!50000 4 */* 2, 6*/* ; */7 --',
  "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 'a//b'; END",
  '/*!50003 CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END */',
  "SELECT 1 /* é😀 */, `😀`, 'q\\\n'",
  'SELECT 2 -- end',
]

const TRICKY_LINES = [2, 3, 5, 5, 6, 11, 13, 15, 16]

/** What random texts are made of: code, each thing that hides a delimiter, and wide characters. */
const SCRAPS = [
  'SELECT 1',
  'xxxxxxxxxxxx',
  ';',
  ';',
  ' ',
  '      ',
  '\n',
  '\r\n',
  "'a;b'",
  "'it''s'",
  "'x\\'y'",
  '"q;"',
  '`n;`',
  "'",
  '\\',
  '-- c;\n',
  '--',
  '# c\n',
  '/* c; */',
  '/*! 1 */',
  "/*M! ' */",
  '/*M',
  '*/',
  '/',
  '*',
  '\nDELIMITER //\n',
  '\nDELIMITER ;\n',
  '//',
  'é',
  '€€',
  '😀',
]

describe.each(PRODUCTS)('a text for %s that comes in pieces', (product) => {
  const read = (pieces: string | string[]) => statements(pieces, PLAIN, MAX, product)
  const kept = (_: unknown, at: number) => product === 'MariaDB' || at !== 3

  it('is cut into the statements it holds', () => {
    const whole = read(TRICKY)
    expect(whole.map((found) => found.text)).toEqual(TRICKY_STATEMENTS.filter(kept))
    expect(whole.map((found) => found.line)).toEqual(TRICKY_LINES.filter(kept))
  })

  it('gives the same statements, numbers and lines wherever it is cut', () => {
    const whole = read(TRICKY)
    for (let cut = 0; cut <= TRICKY.length; cut += 1) {
      expect(read([TRICKY.slice(0, cut), TRICKY.slice(cut)]), `cut at ${cut}`).toEqual(whole)
    }
  })

  it('gives the same a character at a time', () => {
    expect(read([...TRICKY])).toEqual(read(TRICKY))
  })

  it('gives the same statements, or the same refusal, for any text and limit however it is cut', () => {
    // Small limits, so that many statements end within a byte or two of theirs.
    const random = seeded(SEED)
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
    const outcome = (pieces: string[], maxStatement: number): unknown => {
      try {
        return statements(pieces, PLAIN, maxStatement, product)
      } catch (error) {
        if (!(error instanceof SplitError)) throw error
        return { refused: error.message, statement: error.statement, line: error.line }
      }
    }
    let refused = 0
    for (let n = 0; n < 2_000; n += 1) {
      let text = ''
      for (let count = 1 + Math.floor(random() * 12); count > 0; count -= 1) text += pick(SCRAPS)
      const maxStatement = 8 + Math.floor(random() * 40)
      const whole = outcome([text], maxStatement)
      const about = `${JSON.stringify(text)} with a limit of ${maxStatement}`
      const cut = Math.floor(random() * text.length)
      expect(outcome([text.slice(0, cut), text.slice(cut)], maxStatement), about).toEqual(whole)
      // By UTF-16 unit: between the halves of a pair too.
      expect(outcome(text.split(''), maxStatement), about).toEqual(whole)
      if (!Array.isArray(whole)) refused += 1
    }
    // Both came up, many times.
    expect(refused).toBeGreaterThan(400)
    expect(refused).toBeLessThan(1_600)
  })

  it('gives the same for a long statement that ends near its limit, held back as it is', () => {
    // From 64 KiB on a statement waits for text to come before it is read on: what comes may
    // take it past the limit, to the byte, by a character that is two units or half a delimiter.
    const random = seeded(SEED + 1)
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
    const outcome = (pieces: string[], maxStatement: number): unknown => {
      try {
        return statements(pieces, PLAIN, maxStatement, product).map((found) => ({
          ...found,
          text: found.text.length,
        }))
      } catch (error) {
        if (!(error instanceof SplitError)) throw error
        return { refused: error.message, statement: error.statement, line: error.line }
      }
    }
    let refused = 0
    for (let n = 0; n < 150; n += 1) {
      const maxStatement = 70_000 + Math.floor(random() * 20_000)
      const wide = pick(['x', 'é', '€', '😀'])
      const size = new TextEncoder().encode(wide).length
      // A string that ends within 40 bytes of the limit, on either side of it.
      const filler = wide.repeat(Math.floor((maxStatement - 50 + random() * 80) / size))
      let text = `${pick(['', 'DELIMITER //\n', 'SELECT 1;\n'])}SELECT '${filler}`
      // Most of the strings end, and some of the texts end inside theirs.
      if (random() < 0.8) text += "'"
      for (let count = Math.floor(random() * 6); count > 0; count -= 1) text += pick(SCRAPS)
      const pieces: string[] = []
      for (let at = 0; at < text.length;) {
        const length = 1 + Math.floor(random() * pick([3, 300, 30_000]))
        pieces.push(text.slice(at, at + length))
        at += length
      }
      const whole = outcome([text], maxStatement)
      const about = `text ${n}: ${wide} to ${maxStatement}, then ${JSON.stringify(text.slice(-60))}`
      expect(outcome(pieces, maxStatement), about).toEqual(whole)
      if (!Array.isArray(whole)) refused += 1
    }
    expect(refused).toBeGreaterThan(30)
    expect(refused).toBeLessThan(120)
  })

  it('gives a statement out as soon as it has ended', () => {
    const splitter = newSplitter()
    splitter.push('SELECT 1; SEL')
    expect(splitter.next()).toMatchObject({ index: 1, text: 'SELECT 1' })
    expect(splitter.next()).toBeNull()
    splitter.push('ECT 2;')
    expect(splitter.next()).toMatchObject({ index: 2, text: 'SELECT 2' })
    expect(splitter.next()).toBeNull()
  })

  it('gives a statement out as soon as it has ended, after a long one that was held back too', () => {
    const splitter = newSplitter()
    const long = `SELECT '${'x'.repeat(200_000)}'`
    for (let at = 0; at < long.length; at += 10_000) {
      splitter.push(long.slice(at, at + 10_000))
      expect(splitter.next()).toBeNull()
    }
    // As much again as it was waiting for, its delimiter first.
    splitter.push(`;${' '.repeat(200_000)}`)
    expect(splitter.next()).toMatchObject({ index: 1, text: long })
    // The waiting is over with the statement it was for.
    splitter.push('SELECT 2;')
    expect(splitter.next()).toMatchObject({ index: 2, text: 'SELECT 2' })
  })
})

describe('the mode a text is read under', () => {
  const text = "SET sql_mode = 'NO_BACKSLASH_ESCAPES';\nSELECT 'a\\'; SELECT 2; -- ';\nSELECT 3;"

  it('can change after any statement, before a character of the next is read', () => {
    const splitter = newSplitter()
    splitter.push(text)
    expect(splitter.next()).toMatchObject({ text: "SET sql_mode = 'NO_BACKSLASH_ESCAPES'" })
    splitter.setMode(NO_ESCAPES)
    const rest: SplitStatement[] = []
    splitter.end()
    drain(splitter, rest)
    expect(rest).toEqual([
      { index: 2, text: "SELECT 'a\\'", line: 2, bytes: 11 },
      { index: 3, text: 'SELECT 2', line: 2, bytes: 8 },
      { index: 4, text: 'SELECT 3', line: 3, bytes: 8 },
    ])
  })

  it('is the one it was given until it is changed', () => {
    expect(split(text)).toEqual([
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES'",
      "SELECT 'a\\'; SELECT 2; -- '",
      'SELECT 3',
    ])
  })

  it('is the new one for all of the next statement, also the part already read', () => {
    const splitter = newSplitter()
    splitter.push("SELECT 0;\n\n SELECT 'a\\'; SELECT 2; -- x\nSEL")
    expect(splitter.next()).toMatchObject({ text: 'SELECT 0' })
    // The text ran out inside what was a string: under the new mode it ended long before.
    expect(splitter.next()).toBeNull()
    splitter.setMode(NO_ESCAPES)
    expect(splitter.next()).toEqual({ index: 2, text: "SELECT 'a\\'", line: 3, bytes: 11 })
    expect(splitter.next()).toEqual({ index: 3, text: 'SELECT 2', line: 3, bytes: 8 })
    expect(splitter.next()).toBeNull()
    splitter.push('ECT 3')
    splitter.end()
    expect(splitter.next()).toEqual({ index: 4, text: 'SELECT 3', line: 4, bytes: 8 })
  })

  it('can change after end() as well, since end() reads nothing for good', () => {
    const splitter = newSplitter()
    // Whole under either mode: two statements as it stands, three once a backslash is itself.
    splitter.push("SELECT 'a\\'; SELECT 2 -- '\n; SELECT 3")
    splitter.end()
    splitter.setMode(NO_ESCAPES)
    expect(splitter.next()).toMatchObject({ index: 1, text: "SELECT 'a\\'" })
    expect(splitter.next()).toMatchObject({ index: 2, text: "SELECT 2 -- '" })
    expect(splitter.next()).toMatchObject({ index: 3, text: 'SELECT 3' })
    expect(splitter.next()).toBeNull()
  })

  it('is a copy: changing the object that was given changes nothing', () => {
    const mode = { ...PLAIN }
    const splitter = newSplitter(mode)
    mode.noBackslashEscapes = true
    splitter.push("SELECT 'a\\'; SELECT 2; -- '")
    splitter.end()
    expect(splitter.next()).toMatchObject({ text: "SELECT 'a\\'; SELECT 2; -- '" })
  })
})

describe('a splitter that reads a file again from one of its statements', () => {
  const TEXT = [
    '-- a dump',
    'SELECT 1; SELECT 2;',
    'DELIMITER //',
    'CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW',
    'BEGIN',
    '  SET NEW.a = 1;',
    'END//',
    '/* between */ SELECT 4//',
    'DELIMITER ;',
    "INSERT INTO t VALUES ('é𝄞');",
    'SELECT 6',
  ].join('\n')

  function read(splitter: MySqlSplitter, text: string, size: number) {
    const statements: SplitStatement[] = []
    const points: SplitPoint[] = []
    const take = () => {
      for (let found = splitter.next(); found; found = splitter.next()) {
        statements.push(found)
        points.push(splitter.given!)
      }
    }
    for (let at = 0; at < text.length; at += size) {
      splitter.push(text.slice(at, at + size))
      take()
    }
    splitter.end()
    take()
    return { statements, points }
  }

  const splitter = (from?: MySqlSplitter['given']) =>
    new MySqlSplitter({
      mode: PLAIN,
      maxStatement: 1_000,
      mariadb: false,
      ...(from ? { from } : {}),
    })

  it.each([1, 7, 1_000])(
    'says where each statement starts, the text coming %i characters at a time',
    (size) => {
      const { statements, points } = read(splitter(), TEXT, size)
      expect(statements).toHaveLength(6)
      expect(points).toEqual([
        { statements: 0, offset: TEXT.indexOf('SELECT 1'), line: 2, delimiter: ';' },
        { statements: 1, offset: TEXT.indexOf('SELECT 2'), line: 2, delimiter: ';' },
        { statements: 2, offset: TEXT.indexOf('CREATE'), line: 4, delimiter: '//' },
        { statements: 3, offset: TEXT.indexOf('SELECT 4'), line: 8, delimiter: '//' },
        { statements: 4, offset: TEXT.indexOf('INSERT INTO'), line: 10, delimiter: ';' },
        { statements: 5, offset: TEXT.indexOf('SELECT 6'), line: 11, delimiter: ';' },
      ])
    },
  )

  it('has said of no statement where it starts before the first', () => {
    const fresh = splitter()
    expect(fresh.given).toBeNull()
    fresh.push('-- nothing yet\n')
    expect(fresh.next()).toBeNull()
    expect(fresh.given).toBeNull()
  })

  it.each([1, 7, 1_000])(
    'gives the same statements from any of them on: number, line, delimiter and all (%i at a time)',
    (size) => {
      const whole = read(splitter(), TEXT, size)
      for (const [i, point] of whole.points.entries()) {
        const again = read(splitter(point), TEXT.slice(point.offset), size)
        expect(again.statements).toEqual(whole.statements.slice(i))
        expect(again.points).toEqual(whole.points.slice(i))
      }
    },
  )

  it('doesn’t count a look ahead at the file’s end as a statement given', () => {
    const one = splitter()
    one.push('SELECT 1; SELECT 2')
    expect(one.next()!.index).toBe(1)
    const given = one.given
    one.end()
    expect(one.given).toEqual(given)
  })

  it('says how much of the text is behind it for good: never past where a statement to come starts', () => {
    const text = `SELECT 1;\n/* ${'-'.repeat(500)} */\n  SELECT 'two';\n-- end\n`
    const one = splitter()
    const second = text.indexOf("SELECT 'two'")
    expect(one.behind).toBe(0)
    let given = 0
    for (let at = 0; at < text.length; at += 7) {
      one.push(text.slice(at, at + 7))
      const found = one.next()
      given = found?.index ?? given
      // Before the second statement is given, nothing of it is behind.
      if (given < 2) expect(one.behind).toBeLessThanOrEqual(second)
      if (found?.index === 1) expect(one.behind).toBe(text.indexOf(';') + 1)
      if (found?.index === 2) expect(one.behind).toBe(text.indexOf("';") + 2)
      // The comment is behind it as it is read, not kept for the statement after.
      if (at > 300 && at < 500) expect(one.behind).toBeGreaterThan(at - 14)
    }
    one.end()
    expect(one.next()).toBeNull()
    expect(given).toBe(2)
    expect(one.behind).toBe(text.length)
  })
})

/** How long reading `text` takes in pieces of `size`, in milliseconds, and how many statements. */
function timed(text: string, size: number, maxStatement: number): { ms: number; count: number } {
  const started = performance.now()
  const splitter = newSplitter(PLAIN, maxStatement)
  let count = 0
  const read = () => {
    while (splitter.next()) count += 1
  }
  for (let at = 0; at < text.length; at += size) {
    splitter.push(text.slice(at, at + size))
    read()
  }
  splitter.end()
  read()
  return { ms: performance.now() - started, count }
}

/**
 * How long this machine takes to read plain INSERTs as long as `length`, at its fastest of three:
 * the times below are counted in it, so that a busy machine (a CI runner, six to thirteen times
 * slower than a laptop) has the same room as a fast one.
 */
function plainTime(length: number): number {
  const insert = `INSERT INTO t VALUES ${Array<string>(400).fill("(1,'abc',NULL,3.14)").join(',')};\n`
  const text = insert.repeat(Math.max(1, Math.round(length / insert.length)))
  return Math.min(...[1, 2, 3].map(() => timed(text, 65_536, MAX).ms))
}

describe('the time reading takes', () => {
  it('grows with one long statement’s length, not its square', () => {
    // A row of megabytes comes in pieces of a few kilobytes: joined to the text again at each
    // piece, 16 MB is copied a thousand times over. Measured: that takes 6.4 times as long as
    // plain INSERTs of its length, and reading it as it should takes as long as they do.
    const statement = `INSERT INTO t VALUES ('${'x'.repeat(16_000_000)}')`
    const text = `${statement};\nSELECT 1;`
    const runs = [1, 2].map(() => timed(text, 16_384, 32_000_000))
    expect(runs[0]!.count).toBe(2)
    expect(Math.min(...runs.map((run) => run.ms))).toBeLessThan(3 * plainTime(text.length))
  })

  it('joins a long statement to its text when it has doubled, not at every piece: counted', () => {
    // Each joining copies the statement so far, and is the one thing here that slices a string.
    // Counted by hand: a spy would keep every string that was sliced.
    const slice = String.prototype.slice
    let joined = 0
    String.prototype.slice = function (this: string, ...range: [number?, number?]) {
      joined += 1
      return slice.apply(this, range)
    }
    try {
      const splitter = newSplitter(PLAIN, 64_000_000)
      splitter.push("SELECT '")
      // 16 MB in 2,000 pieces.
      for (let n = 0; n < 2_000; n += 1) {
        splitter.push('x'.repeat(8_192))
        splitter.next()
      }
    } finally {
      String.prototype.slice = slice
    }
    // At each of the first 8 pieces, which make 64 KiB, then each time as much again has
    // come: 7 times to the 9 MB that the last 7 MB are still waiting to double.
    expect(joined).toBe(15)
  })

  it('is short for megabytes of INSERTs, in pieces of any size', () => {
    const row = "(1,'it''s \\'quoted\\'; -- no comment','/* nor this */',NULL,3.14)"
    const insert = `INSERT INTO \`t\` VALUES ${Array<string>(400).fill(row).join(',')};\n`
    const text = insert.repeat(400)
    const plain = plainTime(text.length)
    for (const size of [1_000, 65_536, text.length]) {
      const { ms, count } = timed(text, size, MAX)
      expect(count, `pieces of ${size}`).toBe(400)
      // Measured: less than plain INSERTs of its length take.
      expect(ms, `pieces of ${size}`).toBeLessThan(8 * plain)
    }
  })

  it.each([
    ['dashes', '-'.repeat(2_000_000)],
    ['slashes and stars', '/*!'.repeat(700_000)],
    ['stars and slashes', '*/'.repeat(1_000_000)],
    ['backslashes in a string', `'${'\\\\'.repeat(1_000_000)}'`],
    ['quotes', "''".repeat(1_000_000)],
    ['lines that almost say DELIMITER', 'delimite;\n'.repeat(200_000)],
    ['DELIMITER lines', 'DELIMITER ;;\nDELIMITER ;\n'.repeat(80_000)],
    ['a delimiter’s first character', `DELIMITER aaaaaaaaaaaaaab\n${'a'.repeat(2_000_000)}`],
    ['spaces', ' '.repeat(2_000_000)],
    ['line comments', '-- x\n'.repeat(400_000)],
    ['block comments', '/**/'.repeat(500_000)],
  ])('is short for megabytes of %s', (_, text) => {
    // Measured: at most 9.4 times as long as plain INSERTs of its length (a delimiter's first
    // character, in pieces of 4 KiB); reading that grows with the square takes thousands of times.
    const plain = plainTime(text.length)
    for (const size of [4_096, text.length]) {
      expect(timed(text, size, 8_000_000).ms, `pieces of ${size}`).toBeLessThan(40 * plain)
    }
  })
})

/** A statement the generator wrote, and how many columns the server answers it with. */
interface Written {
  text: string
  /** Null when it selects nothing. */
  columns: number | null
}

/** Code an executable comment adds to a SELECT's list, and the columns it adds on a server. */
interface Extra {
  sql: string
  columns: (product: Product) => number
  /** Written only for this product: the other one reads past its end. */
  only?: Product
}

const COMMENTS = [
  '/* c; \' " ` */',
  '/*/ ; */',
  "/* -- ;\n # ; ' */",
  "/*+ it's; */",
  '# c; \' "\n',
  '-- c; \' " `\n',
  '--\tc;\n',
  '--\n',
  "--\x01c; '\n",
  '-- */ ; //\r\n',
  '/* // $$ | ;; */',
]

/** To MySQL, MariaDB's executable comment is one more comment: a quote in it opens nothing. */
const MYSQL_COMMENTS = [...COMMENTS, "/*M! it's; */", "/*M!100100 , 'x; */"]

const EXTRAS: Extra[] = [
  { sql: "/*!50000 , 'x;y' */", columns: () => 1 },
  { sql: "/*! , ';' */", columns: () => 1 },
  { sql: "/*!99999 , 'never; run' */", columns: () => 0 },
  { sql: "/*M! , 'm;' */", columns: (product) => (product === 'MariaDB' ? 1 : 0) },
  { sql: "/*!50700 , 'v;' */", columns: (product) => (product === 'MySQL' ? 1 : 0) },
  { sql: "/*!50000 , 2 /* in; ' */ */", columns: () => 1 },
  { sql: '/*!50000 , 2 */* 3', columns: () => 1 },
  // To MariaDB a string with a comment's end and a comment's start inside it.
  { sql: "/*M! , 'it''s; */ # ' */", columns: () => 1, only: 'MariaDB' },
  { sql: "/*M!100100 , '; */ -- ' */", columns: () => 1, only: 'MariaDB' },
]

/** Things a SELECT can list under `mode`, each one column, each with a delimiter to trip on. */
function items(mode: SplitMode): string[] {
  const escaped = mode.noBackslashEscapes
    ? ["'ends\\'", "'a\\''; b'", "'two\\\\'''"]
    : ["'back\\'; slash'", "'two\\\\'", "'q\\\"; x'", "'nl\\\n;'", "'\\\\\\'; \\\\'"]
  const double = mode.ansiQuotes
    ? ['1 AS "na;me"', '2 AS "a"";b"', '3 AS "it\'s;"', '4 AS "back\\"', '5 AS "// $$ |"']
    : ['"a;b"', '"say ""hi""; x"', '"it\'s; x"', mode.noBackslashEscapes ? '"ends\\"' : '"q\\"; r"']
  return [
    "'a;b'",
    "'it''s; fine'",
    '\'"; SELECT 2; "\'',
    "'`; x `'",
    "'/* ; */ -- ; # ;'",
    "'line\nbreak;'",
    "'// $$ | ;;'",
    "''",
    "''''",
    '6 AS `a;b`',
    '7 AS `tick``;`',
    '8 AS `back\\`',
    '9 AS `it\'s "q"; x`',
    '7 --1',
    '2*/* c; */3',
    '10',
    ...escaped,
    ...double,
  ]
}

const DELIMITERS = [';', '//', '$$', ';;', '|']

/**
 * A text of several statements, written from pieces that each hide a delimiter, with what the
 * mysql client would send for it: every statement from its first code to before its delimiter.
 */
function written(
  random: () => number,
  mode: SplitMode,
  product: Product,
): { text: string; expected: Written[] } {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
  const maybe = (chance: number) => random() < chance
  const comments = product === 'MySQL' ? MYSQL_COMMENTS : COMMENTS
  const extras = EXTRAS.filter((extra) => !extra.only || extra.only === product)
  const comment = () => (maybe(0.35) ? ` ${pick(comments)} ` : ' ')
  const listed = items(mode)
  let delimiter = ';'
  let text = ''
  const expected: Written[] = []

  const select = (): Written => {
    let sql = `SELECT${comment()}`
    let columns = 0
    const count = 1 + Math.floor(random() * 4)
    for (let i = 0; i < count; i += 1) {
      sql += `${i > 0 ? ',' : ''}${comment()}${pick(listed)}`
      columns += 1
      if (maybe(0.3)) {
        const extra = pick(extras)
        sql += ` ${extra.sql}`
        columns += extra.columns(product)
      }
    }
    return { text: sql + (maybe(0.3) ? comment() : ''), columns }
  }
  const setting = (): Written => ({
    text: `/*!40101 SET @a = ${pick(listed.slice(0, 9))} */`,
    columns: null,
  })
  const between = () => {
    let junk = pick([' ', '\n', '\r\n', '\n\n  '])
    if (maybe(0.3)) junk += `${pick(comments)}\n`
    if (maybe(0.15)) junk += `${delimiter}\n`
    if (maybe(0.2)) {
      delimiter = pick(DELIMITERS)
      const word = pick(['DELIMITER', 'delimiter', 'Delimiter'])
      junk += `\n${pick(['', '  ', '\t'])}${word} ${delimiter}${pick(['', ' -- ; rest', ' x'])}${pick(['\n', '\r\n'])}`
    }
    return junk
  }

  text += between()
  const count = 1 + Math.floor(random() * 5)
  for (let i = 0; i < count; i += 1) {
    const statement = maybe(0.15) ? setting() : select()
    expected.push({ ...statement, text: withoutSpacesAtEnd(statement.text) })
    text += `${statement.text}${pick(['', ' ', '\n'])}${delimiter}${between()}`
  }
  return { text, expected }
}

/** A statement less the server's spaces at its end, as the splitter gives it. */
function withoutSpacesAtEnd(text: string): string {
  let end = text.length
  while (end > 0 && ' \t\n\v\f\r'.includes(text[end - 1]!)) end -= 1
  return text.slice(0, end)
}

const MODES: [string, SplitMode][] = [
  ['', PLAIN],
  ['NO_BACKSLASH_ESCAPES', NO_ESCAPES],
  ['ANSI_QUOTES', ANSI],
  ['ANSI_QUOTES,NO_BACKSLASH_ESCAPES', BOTH],
]
/** How many texts are written for each mode: fixed, as the seed is. */
const TEXTS_A_MODE = 60

/**
 * Fixed texts, with how many statements the mysql and mariadb clients send for each; where the
 * two products read a text differently, how many each one's client sends.
 */
const COUNTED: [string, string, number | Record<Product, number>][] = [
  ['two statements', 'SELECT 1;\nSELECT 2;\n', 2],
  ['dashes that are minus signs', 'SELECT 5 --1;\nSELECT 2;\n', 2],
  ['a backslash that ends a backtick name', 'SELECT 1 AS `a\\`; SELECT 2 AS `b`;\n', 2],
  ['a doubled quote', "SELECT 'a''; SELECT 2; -- ';\nSELECT 3;\n", 2],
  ['a quote after a backslash', "SELECT 'a\\'; SELECT 2; -- ';\nSELECT 3;\n", 2],
  ['the same in double quotes', 'SELECT "a\\"; SELECT 2; -- ";\nSELECT 3;\n', 2],
  ['comments of each kind', 'SELECT /* a; */ 1 -- b;\n + 1 # c;\n + 1;\nSELECT 2;\n', 2],
  ['a comment that doesn’t nest', 'SELECT /* a /* b */ 1; SELECT 2 /* */;\n', 2],
  ['a comment opened by /*/', 'SELECT /*/ 1; */ 2; SELECT 3;\n', 2],
  ['executable comments', '/*!40101 SET @a = 1 */; /*!40101 SET @b = 2 */;\n', 2],
  ['a # comment with a carriage return', 'SELECT 1 # c\r; SELECT 2\n; SELECT 3;\n', 2],
  ['a hint', "SELECT /*+ it's; */ 1; SELECT 2;\n", 2],
  ['no delimiter at the end', 'SELECT 1; SELECT 2', 2],
  ['a delimiter in small letters', '  \tdelimiter $$\nSELECT 1$$\nSELECT 2$$\n', 2],
  ['a delimiter with more on its line', 'DELIMITER // -- x\nSELECT 1//\nSELECT 2//\n', 2],
  ['delimiters on CRLF lines', 'DELIMITER ;;\r\nSELECT 1;;\r\nDELIMITER ;\r\nSELECT 2;\r\n', 2],
  ['a delimiter inside a string', "DELIMITER //\nSELECT 'a//b' // SELECT 2 /* // */ //\n", 2],
  ['a string over two CRLF lines', "SELECT 'a\r\nb';\r\nSELECT 2;\r\n", 2],
  // The mariadb client sends one; mysql 8.4's also sends the three comments, which run nothing.
  ['statements of comments alone', ';;\n/* a */;\n-- b\n;\n# c\n;SELECT 1;\n', 1],
  [
    'a string over two CRLF lines, read as the clients do with --binary-mode',
    "SELECT 'a\r\nb';\r\nSELECT 2;\r\n",
    2,
  ],
  [
    'a column named delimiter, first on its line',
    'SELECT 1 AS\n  delimiter , 2 AS\nDELIMITER_2;\nSELECT 2;\n',
    2,
  ],
  // The sandbox mark has no delimiter of its own. To MySQL it and the two lines that are
  // MariaDB's alone are comments: its client sends those two, and they run nothing.
  [
    'mariadb-dump’s first lines',
    '/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19-11.4.2-MariaDB, for Linux\n--\n' +
      '-- Host: localhost    Database: shop\n-- ----------------------\n\n' +
      '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n' +
      '/*!40101 SET NAMES utf8mb4 */;\n/*M!100616 SET @OLD_NOTE_VERBOSITY=@@NOTE_VERBOSITY, NOTE_VERBOSITY=0 */;\n' +
      'SELECT 1;\n/*M!100616 SET NOTE_VERBOSITY=@OLD_NOTE_VERBOSITY */;\n',
    { MySQL: 3, MariaDB: 5 },
  ],
]

/**
 * Texts the two products read differently, with the columns each of their statements answers
 * with on its server: MariaDB's executable comment, a quote in it, and a comment after that
 * which hides the rest of the line from MySQL. What each one's client sends, seen in its log.
 */
const BY_PRODUCT: [string, string, Record<Product, number[]>][] = [
  ['a # comment', "SELECT 1 /*M! , ' */ # ' */ ; SELECT 2;\n", { MySQL: [1], MariaDB: [2, 1] }],
  ['a -- comment', "SELECT 1 /*M! , ' */ -- ' */ ; SELECT 2;\n", { MySQL: [1], MariaDB: [2, 1] }],
  // MariaDB doesn't run this one, and its client still reads the quote in it.
  [
    'a # comment, for a version to come',
    "SELECT 1 /*M!999999 , ' */ # ' */ ; SELECT 2;\n",
    { MySQL: [1], MariaDB: [1, 1] },
  ],
]

/** A file as mysqldump writes one: 21 statements, counted by hand. */
const DUMP = `-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: localhost    Database: shop
-- ------------------------------------------------------
-- Server version	8.4.3

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!50503 SET NAMES utf8mb4 */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;

--
-- Table structure for table \`notes\`
--

DROP TABLE IF EXISTS \`notes\`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE \`notes\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`body\` text,
  \`seen\` int DEFAULT '0' COMMENT 'a; comment''s text',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table \`notes\`
--

LOCK TABLES \`notes\` WRITE;
/*!40000 ALTER TABLE \`notes\` DISABLE KEYS */;
INSERT INTO \`notes\` VALUES (1,'it\\'s; here',0),(2,'a\\\\',0),(3,'line\\nbreak -- not a comment',0),(4,'/* ; */ # ;',0);
/*!40000 ALTER TABLE \`notes\` ENABLE KEYS */;
UNLOCK TABLES;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=CURRENT_USER*/ /*!50003 TRIGGER \`notes_seen\` BEFORE INSERT ON \`notes\` FOR EACH ROW BEGIN
  SET NEW.seen = 1;
  SET NEW.body = CONCAT(NEW.body, ';;');
END */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;

-- Dump completed on 2026-12-04 12:00:00
`

/** A routine as one is written by hand: 3 statements. */
const ROUTINE = `DELIMITER //
CREATE PROCEDURE lex_count(OUT n INT)
BEGIN
  -- a comment; with a semicolon
  SELECT COUNT(*) INTO n FROM information_schema.schemata WHERE schema_name = DATABASE();  # another;
  SET @said = 'done // not yet';
END//
delimiter ;
CALL lex_count(@n);
SELECT @n, @said;
`

describe.each([
  ['MySQL', 'mysqlUrl'],
  ['MariaDB', 'mariadbUrl'],
] as const)('what the splitter cuts, run on %s', (product, key) => {
  const database = `import_lex_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  let connection: mysql.Connection

  beforeAll(async () => {
    // One statement a query: text that holds two is refused, which is what these tests ask.
    connection = await mysql.createConnection({
      uri: inject(key).replace(/^mariadb:/i, 'mysql:'),
      multipleStatements: false,
    })
    await connection.query(`CREATE DATABASE ${database}`)
    await connection.query(`USE ${database}`)
  })

  afterAll(async () => {
    await connection.query(`DROP DATABASE IF EXISTS ${database}`)
    await connection.end()
  })

  /** Runs each statement as one query, and gives how many columns each answered with. */
  async function run(found: SplitStatement[], about: string): Promise<(number | null)[]> {
    const columns: (number | null)[] = []
    for (const statement of found) {
      try {
        const [, fields] = await connection.query({ sql: statement.text, rowsAsArray: true })
        columns.push(Array.isArray(fields) ? fields.length : null)
      } catch (error) {
        throw new Error(
          `${about}: statement ${statement.index} was refused (${(error as Error).message}):\n${statement.text}`,
          { cause: error },
        )
      }
    }
    return columns
  }

  it('refuses two statements sent as one, so a wrong cut can’t pass unseen', async () => {
    await expect(connection.query('SELECT 1; SELECT 2')).rejects.toMatchObject({ errno: 1064 })
  })

  it.each(MODES)(
    'is what the generator wrote, and each statement is one to the server, under sql_mode "%s"',
    async (sqlMode, mode) => {
      await connection.query('SET SESSION sql_mode = ?', [sqlMode])
      const random = seeded(SEED)
      let total = 0
      for (let n = 1; n <= TEXTS_A_MODE; n += 1) {
        const { text, expected } = written(random, mode, product)
        const found = statements(text, mode, MAX, product)
        const about = `text ${n} under "${sqlMode}" (${JSON.stringify(text)})`
        expect(
          found.map((statement) => statement.text),
          about,
        ).toEqual(expected.map((statement) => statement.text))
        // Cut anywhere, the text is the same statements.
        const cut = Math.floor(random() * text.length)
        expect(
          statements([text.slice(0, cut), text.slice(cut)], mode, MAX, product),
          about,
        ).toEqual(found)
        // The server reads each as one statement, and finds the columns the generator listed:
        // a string it ended somewhere else would hide one, or add one.
        expect(await run(found, about), about).toEqual(
          expected.map((statement) => statement.columns),
        )
        total += found.length
      }
      // The texts are the same on every run: so is how many statements they hold.
      expect(total).toBeGreaterThan(TEXTS_A_MODE * 2)
      await connection.query("SET SESSION sql_mode = ''")
    },
  )

  it.each(COUNTED)(
    'cuts %s as the mysql client does, and each statement is one to the server',
    async (_, text, count) => {
      await connection.query("SET SESSION sql_mode = ''")
      const found = statements(text, PLAIN, MAX, product)
      expect(found).toHaveLength(typeof count === 'number' ? count : count[product])
      await run(found, 'the text')
    },
  )

  it.each(BY_PRODUCT)(
    'cuts a quote in /*M! */ and then %s as this server and its client read them',
    async (_, text, columns) => {
      await connection.query("SET SESSION sql_mode = ''")
      const found = statements(text, PLAIN, MAX, product)
      // A cut too many would still run here: the comment hides what was cut off.
      expect(await run(found, 'the text')).toEqual(columns[product])
    },
  )

  it('sends the carriage returns of a string as the file has them', async () => {
    await connection.query("SET SESSION sql_mode = ''")
    const found = statements("SELECT HEX('a\r\nb\rc');\r\n", PLAIN, MAX, product)
    const [rows] = await connection.query({ sql: found[0]!.text, rowsAsArray: true })
    expect(rows).toEqual([['610D0A620D63']])
  })

  it('imports a file as mysqldump writes one: its 21 statements, a trigger among them', async () => {
    await connection.query("SET SESSION sql_mode = ''")
    const found = statements(DUMP, PLAIN, MAX, product)
    expect(found).toHaveLength(21)
    await run(found, 'the dump')
    const [rows] = await connection.query({
      sql: 'SELECT id, body, seen FROM notes ORDER BY id',
      rowsAsArray: true,
    })
    expect(rows).toEqual([
      [1, "it's; here", 0],
      [2, 'a\\', 0],
      [3, 'line\nbreak -- not a comment', 0],
      [4, '/* ; */ # ;', 0],
    ])
    // The trigger arrived whole: both of its statements run.
    await connection.query("INSERT INTO notes (body) VALUES ('new')")
    const [after] = await connection.query({
      sql: 'SELECT body, seen FROM notes WHERE id = 5',
      rowsAsArray: true,
    })
    expect(after).toEqual([['new;;', 1]])
  })

  it('imports a routine written under DELIMITER //: 3 statements', async () => {
    const found = statements(ROUTINE, PLAIN, MAX, product)
    expect(found.map((statement) => statement.line)).toEqual([2, 9, 10])
    await run(found, 'the routine')
    const [rows] = await connection.query({ sql: 'SELECT @n, @said', rowsAsArray: true })
    expect(rows).toEqual([[1, 'done // not yet']])
  })
})
