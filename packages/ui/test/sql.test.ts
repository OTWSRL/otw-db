import { describe, expect, it } from 'vitest'
import { looksLikeWrite, splitStatements, statementAt } from '../src/sql.ts'

const texts = (sql: string) => splitStatements(sql).map((s) => s.text)

describe('splitStatements', () => {
  it('splits at semicolons and trims, leaving out empty statements', () => {
    expect(texts('SELECT 1;  SELECT 2 ;;\n\nSELECT 3')).toEqual([
      'SELECT 1',
      'SELECT 2',
      'SELECT 3',
    ])
  })

  it('knows where each statement is in the text', () => {
    const sql = 'SELECT 1;\n  SELECT 2;'
    for (const s of splitStatements(sql)) expect(sql.slice(s.from, s.to)).toBe(s.text)
  })

  it.each([
    ['a string', "SELECT 'a;b'; SELECT 2", ["SELECT 'a;b'", 'SELECT 2']],
    ['a doubled quote', "SELECT 'it''s; fine'; SELECT 2", ["SELECT 'it''s; fine'", 'SELECT 2']],
    ['an E-string escape', "SELECT E'a\\';b'; SELECT 2", ["SELECT E'a\\';b'", 'SELECT 2']],
    ['a quoted name', 'SELECT "a;b" FROM t; SELECT 2', ['SELECT "a;b" FROM t', 'SELECT 2']],
    [
      'a dollar-quoted body',
      'CREATE FUNCTION f() RETURNS int AS $$ BEGIN; RETURN 1; END $$ LANGUAGE plpgsql; SELECT 2',
      [
        'CREATE FUNCTION f() RETURNS int AS $$ BEGIN; RETURN 1; END $$ LANGUAGE plpgsql',
        'SELECT 2',
      ],
    ],
    [
      'a tagged dollar quote holding $$',
      'DO $fn$ SELECT $$;$$; $fn$; SELECT 2',
      ['DO $fn$ SELECT $$;$$; $fn$', 'SELECT 2'],
    ],
    ['a line comment', 'SELECT 1 -- not here; \n; SELECT 2', ['SELECT 1 -- not here;', 'SELECT 2']],
    [
      'a nested block comment',
      'SELECT /* a /* b; */ c; */ 1; SELECT 2',
      ['SELECT /* a /* b; */ c; */ 1', 'SELECT 2'],
    ],
  ])('ignores a semicolon in %s', (_, sql, expected) => {
    expect(texts(sql)).toEqual(expected)
  })

  it('takes $1 as a parameter, not a quote', () => {
    expect(texts('SELECT $1; SELECT $2')).toEqual(['SELECT $1', 'SELECT $2'])
  })

  it('leaves out a statement of comments only', () => {
    expect(texts('SELECT 1; -- the end\n/* really */')).toEqual(['SELECT 1'])
  })

  it('keeps an unterminated string to the end, for the database to refuse', () => {
    expect(texts("SELECT 'oops; SELECT 2")).toEqual(["SELECT 'oops; SELECT 2"])
  })
})

describe('statementAt', () => {
  const sql = 'SELECT 1;\nSELECT 2;\n\nSELECT 3'
  const statements = splitStatements(sql)

  it('picks the statement the cursor is in', () => {
    expect(statementAt(statements, sql.indexOf('2'))?.text).toBe('SELECT 2')
  })

  it('picks the one before when the cursor is after its semicolon', () => {
    expect(statementAt(statements, sql.indexOf('2;') + 2)?.text).toBe('SELECT 2')
  })

  it('picks the first when the cursor is before everything, and null for nothing', () => {
    expect(statementAt(splitStatements('\n\nSELECT 1'), 0)?.text).toBe('SELECT 1')
    expect(statementAt([], 0)).toBeNull()
  })
})

describe('looksLikeWrite', () => {
  it.each([
    'UPDATE t SET a = 1',
    '  delete from t',
    'DROP TABLE t',
    '-- why\nTRUNCATE t',
    'WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone',
    'ALTER TABLE t ADD c int',
  ])('takes %j for a write', (sql) => {
    expect(looksLikeWrite(sql)).toBe(true)
  })

  it.each(['SELECT * FROM t', 'EXPLAIN SELECT 1', 'SHOW search_path', 'SELECT updated_at FROM t'])(
    'takes %j for a read',
    (sql) => {
      expect(looksLikeWrite(sql)).toBe(false)
    },
  )

  // What MySQL and MariaDB change with other words: rows, tables, the server and its replication.
  it.each([
    "REPLACE INTO t VALUES (1, 'a')",
    'RENAME TABLE a TO b',
    "LOAD DATA INFILE '/tmp/t.csv' INTO TABLE t",
    'OPTIMIZE TABLE t',
    'REPAIR TABLE t',
    'FLUSH PRIVILEGES',
    'KILL 42',
    'RESET MASTER',
    "PURGE BINARY LOGS TO 'mysql-bin.000010'",
    "INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so'",
    'UNINSTALL PLUGIN rpl_semi_sync_source',
    'HANDLER t OPEN',
    "XA START 'x'",
    'SET GLOBAL max_connections = 10',
    'set persist max_connections = 10',
    'SET PERSIST_ONLY max_connections = 10',
    'SET @@GLOBAL.max_connections = 10',
    'SET @@persist.max_connections = 10',
    "CHANGE REPLICATION SOURCE TO SOURCE_HOST = 'h'",
    "CHANGE MASTER TO MASTER_HOST = 'h'",
    'START REPLICA',
    'STOP SLAVE',
    'start group_replication',
    "SET PASSWORD = 'x'",
    "SET PASSWORD FOR 'u'@'%' = 'x'",
    'SET DEFAULT ROLE ALL TO u',
    'SHUTDOWN',
    'RESTART',
    "CLONE INSTANCE FROM 'u'@'h':3306 IDENTIFIED BY 'x'",
    "BINLOG 'AAAA'",
    'EXECUTE stmt',
    "EXECUTE IMMEDIATE 'DROP TABLE t'",
    'SET STATEMENT max_statement_time = 1 FOR DELETE FROM t',
    '/*!40000 ALTER TABLE t DISABLE KEYS */',
    '/*M!100100 DROP TABLE t */',
    '# why\nDROP TABLE t',
  ])('takes MySQL’s %j for a write', (sql) => {
    expect(looksLikeWrite(sql)).toBe(true)
  })

  it.each([
    'SET @x = 1',
    'SET NAMES utf8mb4',
    "SET SESSION sql_mode = ''",
    'SET @@SESSION.sql_mode = DEFAULT',
    'START TRANSACTION',
    'SET STATEMENT max_statement_time = 1 FOR SELECT * FROM t',
    '/*!40101 SET NAMES utf8mb4 */',
    'SHOW GLOBAL STATUS',
    'USE shop',
  ])('takes MySQL’s %j for a read', (sql) => {
    expect(looksLikeWrite(sql)).toBe(false)
  })
})

describe('looksLikeWrite, of MariaDB’s compound statements and a file the server writes', () => {
  // What runs inside a block isn't read: any of it may write.
  it.each([
    'BEGIN NOT ATOMIC DELETE FROM customers WHERE id = 3; END',
    "IF 1 THEN INSERT INTO customers VALUES (9, 'via if'); END IF",
    'lbl: BEGIN NOT ATOMIC DELETE FROM t; END lbl',
    'WHILE 0 DO DELETE FROM t; END WHILE',
    "SELECT * FROM t INTO OUTFILE '/tmp/t.csv'",
    "SELECT a FROM t LIMIT 1 INTO DUMPFILE '/tmp/a'",
    'CASE @x WHEN 1 THEN DELETE FROM t; END CASE',
    'LOOP DELETE FROM t; LEAVE; END LOOP',
    'REPEAT DELETE FROM t; UNTIL 1 END REPEAT',
    'FOR i IN 1..3 DO INSERT INTO t VALUES (i); END FOR',
    'outer_loop: LOOP DELETE FROM t; END LOOP',
    '`my block`: BEGIN NOT ATOMIC SELECT 1; END',
    '/* why */ begin not atomic delete from t; end',
  ])('takes %j for a write', (sql) => {
    expect(looksLikeWrite(sql)).toBe(true)
  })

  it.each([
    'BEGIN',
    'BEGIN WORK',
    'SELECT CASE WHEN a THEN 1 END FROM t',
    'SELECT IF(a, 1, 2) FROM t',
    'SELECT a INTO @a FROM t',
    'SELECT * FROM forms',
  ])('takes %j for a read', (sql) => {
    expect(looksLikeWrite(sql)).toBe(false)
  })
})

describe('looksLikeWrite, past the first assignment of a SET', () => {
  it('finds the server’s settings in a later assignment, and nothing in a SELECT', () => {
    expect(looksLikeWrite('SET @x = 1, GLOBAL max_connections = 10')).toBe(true)
    expect(looksLikeWrite('SET @x = 1, @@global.max_connections = 10')).toBe(true)
    expect(looksLikeWrite('SELECT a, global FROM t')).toBe(false)
  })
})
