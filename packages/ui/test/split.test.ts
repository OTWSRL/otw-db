import { describe, expect, it } from 'vitest'
import { splitStatements, statementAt } from '../src/sql.ts'
import { splitScript, type SplitDialect } from '../src/split.ts'

const MYSQL: SplitDialect = { kind: 'mysql', mariadb: false, sqlMode: 'STRICT_TRANS_TABLES' }
const MARIADB: SplitDialect = { kind: 'mysql', mariadb: true, sqlMode: 'STRICT_TRANS_TABLES' }
const POSTGRES: SplitDialect = { kind: 'postgres' }

const texts = (sql: string, dialect = MYSQL) => splitScript(sql, dialect).map((s) => s.text)

describe('the editor’s statements on MySQL and MariaDB', () => {
  it('takes a backslash in a string as an escape, so a quote after it ends nothing', () => {
    expect(texts("SELECT 'it\\'s; fine'; SELECT 2")).toEqual(["SELECT 'it\\'s; fine'", 'SELECT 2'])
  })

  it('ends nothing at a semicolon in backticks', () => {
    expect(texts('SELECT `a;b` FROM t; SELECT 2')).toEqual(['SELECT `a;b` FROM t', 'SELECT 2'])
  })

  it('takes # to the line’s end as a comment', () => {
    expect(texts('SELECT 1 # not; here\n; SELECT 2')).toEqual(['SELECT 1 # not; here', 'SELECT 2'])
  })

  it('takes -- as a comment only before a space, as the server does', () => {
    expect(texts('SELECT 1 -- not; here\n; SELECT 2')).toEqual([
      'SELECT 1 -- not; here',
      'SELECT 2',
    ])
    expect(texts('SELECT 5 --1;\nSELECT 2')).toEqual(['SELECT 5 --1', 'SELECT 2'])
  })

  it('reads a comment for versions as code, and MariaDB’s only on MariaDB', () => {
    expect(texts('/*!40101 SET NAMES utf8mb4 */;\nSELECT 2')).toEqual([
      '/*!40101 SET NAMES utf8mb4 */',
      'SELECT 2',
    ])
    // On MySQL /*M! … */ is a comment, so a statement of nothing else is none.
    expect(texts('/*M!100100 SET @x = 1 */;\nSELECT 2', MYSQL)).toEqual(['SELECT 2'])
    expect(texts('/*M!100100 SET @x = 1 */;\nSELECT 2', MARIADB)).toEqual([
      '/*M!100100 SET @x = 1 */',
      'SELECT 2',
    ])
  })

  it('keeps a procedure whole under DELIMITER, and gives no statement for DELIMITER itself', () => {
    const sql = [
      'DELIMITER $$',
      'CREATE PROCEDURE shop.p()',
      'BEGIN',
      '  SELECT 1;',
      '  SELECT 2;',
      'END$$',
      'DELIMITER ;',
      'CALL shop.p();',
    ].join('\n')
    expect(texts(sql, MARIADB)).toEqual([
      'CREATE PROCEDURE shop.p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND',
      'CALL shop.p()',
    ])
  })

  it('reads double quotes as a name under ANSI_QUOTES, where a backslash is itself', () => {
    const sql = 'SELECT "a\\"; SELECT 2'
    expect(texts(sql, { ...MYSQL, sqlMode: 'ANSI_QUOTES,STRICT_TRANS_TABLES' })).toEqual([
      'SELECT "a\\"',
      'SELECT 2',
    ])
    // The server spells ANSI out as what it is made of: ANSI_QUOTES among them.
    expect(
      texts(sql, {
        ...MYSQL,
        sqlMode: 'REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ONLY_FULL_GROUP_BY,ANSI',
      }),
    ).toEqual(['SELECT "a\\"', 'SELECT 2'])
    // Without it, a string: the backslash escapes the quote, and the string never closes.
    expect(texts(sql)).toEqual(['SELECT "a\\"; SELECT 2'])
  })

  it('takes a backslash as itself under NO_BACKSLASH_ESCAPES', () => {
    const sql = "SELECT 'a\\'; SELECT 2"
    expect(texts(sql, { ...MYSQL, sqlMode: 'NO_BACKSLASH_ESCAPES' })).toEqual([
      "SELECT 'a\\'",
      'SELECT 2',
    ])
    expect(texts(sql)).toEqual(["SELECT 'a\\'; SELECT 2"])
  })

  it('knows where each statement is, for the cursor’s statement and an error’s place', () => {
    const sql = "-- first\nSELECT 'a;b';\n\n  # note\n  SELECT `c;d`  ;\nSELECT 3"
    const statements = splitScript(sql, MYSQL)
    expect(statements.map((s) => s.text)).toEqual(["SELECT 'a;b'", 'SELECT `c;d`', 'SELECT 3'])
    for (const s of statements) expect(sql.slice(s.from, s.to)).toBe(s.text)
    expect(statementAt(statements, sql.indexOf('c;d'))?.text).toBe('SELECT `c;d`')
    expect(statementAt(statements, sql.indexOf('SELECT 3') + 3)?.text).toBe('SELECT 3')
  })

  it('runs the statement under a comment line at the cursor, as on PostgreSQL, sending the same text', () => {
    const sql = 'UPDATE t SET a = 1;\n# now look at it\nSELECT a FROM t'
    const statements = splitScript(sql, MYSQL)
    expect(statements.map((s) => s.text)).toEqual(['UPDATE t SET a = 1', 'SELECT a FROM t'])
    const onComment = sql.indexOf('now look')
    expect(statementAt(statements, onComment)?.text).toBe('SELECT a FROM t')
    expect(statementAt(statements, sql.indexOf('\n#'))?.text).toBe('UPDATE t SET a = 1')
  })

  it('finds the statement at every place in the text as PostgreSQL’s splitter does: blank lines, comments, a comment after the last', () => {
    const sql = [
      '-- first',
      'UPDATE t SET a = 1;',
      '',
      '-- now look at it',
      '/* and this */ SELECT a FROM t;',
      '   ',
      '',
      'SELECT 2;  -- after it',
      '-- the end',
      '',
    ].join('\n')
    const mysql = splitScript(sql, MYSQL)
    const postgres = splitScript(sql, POSTGRES)
    expect(mysql).toHaveLength(postgres.length)
    for (let offset = 0; offset <= sql.length; offset += 1) {
      const at = (statements: typeof mysql) => {
        const found = statementAt(statements, offset)
        return found ? statements.indexOf(found) : -1
      }
      expect([offset, at(mysql)]).toEqual([offset, at(postgres)])
    }
  })

  it('knows where statements are after characters of two UTF-16 units', () => {
    const sql = "SELECT '😀;'; SELECT 2"
    const statements = splitScript(sql, MYSQL)
    expect(statements.map((s) => sql.slice(s.from, s.to))).toEqual(["SELECT '😀;'", 'SELECT 2'])
  })

  it('keeps what can’t be split to the end, from where the last statement ended, for the server to refuse', () => {
    const sql = "SELECT 1;\nSELECT 'oops; SELECT 3"
    const statements = splitScript(sql, MYSQL)
    expect(statements.map((s) => s.text)).toEqual(['SELECT 1', "SELECT 'oops; SELECT 3"])
    for (const s of statements) expect(sql.slice(s.from, s.to)).toBe(s.text)
    expect(texts('SELECT 1;\nDELIMITER\nSELECT 2')).toEqual(['SELECT 1', 'DELIMITER\nSELECT 2'])
  })

  it('gives no statement for spaces and comments alone', () => {
    expect(texts('  -- nothing\n# here\n/* at all */ ;')).toEqual([])
  })
})

describe('the editor’s statements on PostgreSQL and SQLite', () => {
  it('are split as they always were', () => {
    const sql = "SELECT 'it''s; x'; SELECT $$a;b$$; SELECT E'\\';'; -- c\nSELECT 4"
    expect(splitScript(sql, POSTGRES)).toEqual(splitStatements(sql))
    expect(splitScript(sql, { kind: 'sqlite' })).toEqual(splitStatements(sql))
  })
})
