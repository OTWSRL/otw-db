import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readsSqlMode,
  statementHead,
  STATEMENT_KINDS,
  versionNumber,
  type StatementHead,
} from '../src/import/head.ts'
import { MySqlSplitter, type SplitMode } from '../src/import/lex.ts'

const PLAIN: SplitMode = { noBackslashEscapes: false, ansiQuotes: false }
const NO_ESCAPES: SplitMode = { noBackslashEscapes: true, ansiQuotes: false }
const ANSI: SplitMode = { noBackslashEscapes: false, ansiQuotes: true }

/** What a statement is on MySQL, read as a session with no special sql_mode reads it. */
const head = (text: string, mode = PLAIN): StatementHead =>
  statementHead(text, { mode, mariadb: false })
const onMariaDb = (text: string): StatementHead =>
  statementHead(text, { mode: PLAIN, mariadb: true })
const kind = (text: string) => head(text).kind
/** What a statement is on a server of this version: MySQL 8.4.3, unless said otherwise. */
const onServer = (text: string, version = 80403, mariadb = false): StatementHead =>
  statementHead(text, { mode: PLAIN, mariadb, version })
const MARIADB = 110402

afterEach(() => {
  vi.restoreAllMocks()
})

describe('what a statement is', () => {
  it.each([
    ['CREATE TABLE t (id int)', 'create-table'],
    ['DROP TABLE t', 'drop-table'],
    ['ALTER TABLE t ADD c int', 'alter-table'],
    ['TRUNCATE TABLE t', 'truncate'],
    ['INSERT INTO t VALUES (1)', 'insert'],
    ['REPLACE INTO t VALUES (1)', 'replace'],
    ['UPDATE t SET a = 1', 'update'],
    ['DELETE FROM t', 'delete'],
    ['CREATE VIEW v AS SELECT 1', 'create-view'],
    ['DROP VIEW v', 'drop-view'],
    ['CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1', 'create-trigger'],
    ['CREATE PROCEDURE p() SELECT 1', 'create-procedure'],
    ['CREATE FUNCTION f() RETURNS int RETURN 1', 'create-function'],
    ['CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1', 'create-event'],
    ['LOCK TABLES t WRITE', 'lock-tables'],
    ['UNLOCK TABLES', 'unlock-tables'],
    ['START TRANSACTION', 'start-transaction'],
    ['BEGIN', 'start-transaction'],
    ['COMMIT', 'commit'],
    ['SET NAMES utf8mb4', 'set'],
    ['USE shop', 'use'],
    ['CREATE DATABASE shop', 'create-database'],
    ['DROP DATABASE shop', 'drop-database'],
    ['ALTER DATABASE shop CHARACTER SET utf8mb4', 'alter-database'],
    ['CREATE INDEX i ON t (c)', 'create-index'],
    ['CREATE UNIQUE INDEX i ON t (c) ALGORITHM=COPY', 'create-index'],
    ['DROP INDEX i ON t', 'drop-index'],
    ["XA START 'x'", 'xa'],
    ['GRANT ALL ON shop.* TO u', 'account'],
    ['REVOKE ALL ON shop.* FROM u', 'account'],
    ["CREATE USER IF NOT EXISTS u IDENTIFIED BY 'x'", 'account'],
    ['CREATE OR REPLACE ROLE r', 'account'],
    ['ALTER USER u ACCOUNT LOCK', 'account'],
    ['DROP USER u', 'account'],
    ['DROP ROLE r', 'account'],
    ['RENAME USER u TO v', 'account'],
    ["SET PASSWORD = 'x'", 'account'],
    ["SET PASSWORD FOR u = 'x'", 'account'],
    ['SET DEFAULT ROLE r TO u', 'account'],
    ['SET GLOBAL max_connections = 5', 'set-global'],
    ['SET PERSIST max_connections = 5', 'set-global'],
    ['SET PERSIST_ONLY max_connections = 5', 'set-global'],
    ['SET @@global.max_connections = 5', 'set-global'],
    ['SET @@PERSIST.max_connections = 5', 'set-global'],
    ['SELECT 1', 'other'],
  ] as const)('reads %s as %s', (text, expected) => {
    expect(kind(text)).toBe(expected)
  })

  it('has a name for every kind it gives, each once', () => {
    expect(new Set(STATEMENT_KINDS).size).toBe(STATEMENT_KINDS.length)
    expect(STATEMENT_KINDS).toContain('other')
  })

  it('knows its words in any case, and by nothing but those of ASCII', () => {
    expect(head('insert into T values (1)')).toEqual({ kind: 'insert', table: 'T' })
    expect(kind('Start Transaction')).toBe('start-transaction')
    // A long s is a capital S to JavaScript; to the server the word is a name.
    expect(kind('ſET sql_mode = 1')).toBe('other')
    expect(kind('CREATE TABLE')).toBe('create-table')
    expect(kind('CREATE ſCHEMA x')).toBe('other')
  })

  it('is other for what only starts like one of them', () => {
    expect(kind('SETTINGS')).toBe('other')
    expect(kind('START SLAVE')).toBe('other')
    expect(kind('LOCK INSTANCE FOR BACKUP')).toBe('other')
    expect(kind('UNLOCK INSTANCE')).toBe('other')
    expect(kind('BEGIN NOT ATOMIC SELECT 1; END')).toBe('other')
    expect(kind('BEGIN WORK')).toBe('start-transaction')
    expect(kind('DROP TRIGGER g')).toBe('other')
    expect(kind('ALTER USERS u')).toBe('other')
    expect(kind('CREATE USERS u')).toBe('other')
    expect(kind('RENAME USERS u TO v')).toBe('other')
    // The session's own: its role, a variable, a default that is no role's.
    expect(kind('SET ROLE r')).toBe('set')
    expect(kind('SET max_connections = 5')).toBe('set')
    expect(kind('SET @@session.sql_notes = 0')).toBe('set')
    expect(kind('SET @global.x = 5')).toBe('set')
    expect(kind('SET DEFAULT_STORAGE_ENGINE = InnoDB')).toBe('set')
    expect(kind('SET sql_notes = DEFAULT')).toBe('set')
    expect(kind('SET DEFAULT x = 1')).toBe('set')
    // GLOBAL after @@ is a scope only before a dot.
    expect(kind('SET @@global = 1')).toBe('set')
    // By its first words alone: one that sets the server's further on is a SET like any other.
    expect(kind('SET sql_notes = 0, GLOBAL max_connections = 5')).toBe('set')
    expect(kind("CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (DATABASE 'x')")).toBe('other')
    expect(kind('')).toBe('other')
    expect(kind('(SELECT 1)')).toBe('other')
    expect(kind("'INSERT' INTO t")).toBe('other')
    expect(kind('`INSERT` INTO t')).toBe('other')
  })

  describe('MariaDB’s SET STATEMENT … FOR, which runs the statement after FOR', () => {
    it.each([
      [
        'SET STATEMENT max_statement_time=0 FOR',
        'DROP TABLE other.victim',
        { kind: 'drop-table', database: 'other', table: 'victim' },
      ],
      [
        'SET STATEMENT max_statement_time = 0, sort_buffer_size = 100000 FOR',
        'DROP DATABASE other',
        { kind: 'drop-database', database: 'other' },
      ],
      ['set statement max_statement_time=0 for', 'USE other', { kind: 'use', database: 'other' }],
      ['SET STATEMENT max_statement_time=0 FOR', "SET sql_mode = 'ANSI_QUOTES'", { kind: 'set' }],
      [
        'SET STATEMENT max_statement_time=0 FOR',
        'CALL other.p()',
        { kind: 'other', database: 'other' },
      ],
      // In brackets, a FOR is the value's own.
      [
        'SET STATEMENT max_statement_time = (SELECT 1 FROM t FOR UPDATE) FOR',
        'DELETE FROM other.t',
        { kind: 'delete', database: 'other', table: 't' },
      ],
      // One inside another.
      [
        'SET STATEMENT a = 1 FOR SET /* x */ STATEMENT b = 2 FOR',
        'INSERT INTO other.t VALUES (1)',
        { kind: 'insert', database: 'other', table: 't' },
      ],
    ] as const)('reads %s %s as the statement after FOR', (before, statement, expected) => {
      const text = `${before} ${statement}`
      expect(onMariaDb(text)).toEqual({ ...expected, at: before.length })
    })

    it('says where the statement after FOR starts, after comments too', () => {
      const text = 'SET STATEMENT a = 1 FOR /* why */ DROP TABLE t'
      const { at: from } = onMariaDb(text)
      expect(text.slice(from)).toBe(' /* why */ DROP TABLE t')
    })

    it('takes no FOR of NEXT VALUE FOR, nor one in quotes or a comment, for the one that ends the variables', () => {
      expect(onMariaDb("SET STATEMENT a = 'FOR' FOR DROP TABLE t")).toMatchObject({
        kind: 'drop-table',
        table: 't',
      })
      expect(onMariaDb('SET STATEMENT a = /* FOR */ 1 FOR DROP TABLE t').kind).toBe('drop-table')
      expect(onMariaDb('SET STATEMENT a = NEXT VALUE FOR s FOR DROP TABLE t').kind).toBe(
        'drop-table',
      )
    })

    it('is other with no FOR, which the server refuses', () => {
      expect(onMariaDb('SET STATEMENT max_statement_time=0')).toEqual({ kind: 'other' })
      expect(onMariaDb('SET STATEMENT a = (1 FOR DROP TABLE t')).toEqual({ kind: 'other' })
    })

    it('is a SET on MySQL, which refuses it', () => {
      expect(head('SET STATEMENT max_statement_time=0 FOR DROP TABLE other.victim')).toEqual({
        kind: 'set',
      })
    })

    it('is read in a time that grows with its length', () => {
      const long = 'SET STATEMENT a = 1 FOR '.repeat(100_000)
      const started = performance.now()
      expect(onMariaDb(`${long}DROP TABLE t`).kind).toBe('drop-table')
      expect(onMariaDb(`SET STATEMENT ${'a = 1, '.repeat(300_000)}a = 1`).kind).toBe('other')
      expect(performance.now() - started).toBeLessThan(2_000)
    })
  })

  it.each([
    [
      'WITH c AS (SELECT 1) UPDATE other.t SET a = 1',
      { kind: 'update', database: 'other', table: 't' },
    ],
    [
      "WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < (3)), `d` AS (SELECT ')') DELETE FROM other.t",
      { kind: 'delete', database: 'other', table: 't' },
    ],
    ['WITH c AS (SELECT 1) SELECT * FROM c', { kind: 'other' }],
    // What isn't a WITH as the servers read one, nor a second one, is read no further.
    ['WITH c AS (SELECT 1 UPDATE other.t SET a = 1', { kind: 'other' }],
    ['WITH c (SELECT 1) UPDATE other.t SET a = 1', { kind: 'other' }],
    ['WITH c AS (SELECT 1) WITH d AS (SELECT 2) UPDATE other.t SET a = 1', { kind: 'other' }],
  ] as const)('reads %s as the statement after WITH', (text, expected) => {
    expect(head(text)).toEqual(expected)
  })

  it('takes a word that every object has as a word like any other', () => {
    for (const word of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(head(`${word} x`)).toEqual({ kind: 'other' })
      expect(head(`CREATE ${word} x`)).toEqual({ kind: 'other' })
      expect(head(`DROP ${word} x`)).toEqual({ kind: 'other' })
      expect(head(`INSERT INTO ${word} VALUES (1)`)).toEqual({ kind: 'insert', table: word })
      expect(head(`USE ${word}`)).toEqual({ kind: 'use', database: word })
    }
  })
})

describe('the table a statement names', () => {
  it('is read bare, in backticks, and in double quotes under ANSI_QUOTES', () => {
    expect(head('INSERT INTO orders VALUES (1)')).toEqual({ kind: 'insert', table: 'orders' })
    expect(head('INSERT INTO `my orders`(a) VALUES (1)')).toEqual({
      kind: 'insert',
      table: 'my orders',
    })
    expect(head('INSERT INTO "my orders" VALUES (1)', ANSI)).toEqual({
      kind: 'insert',
      table: 'my orders',
    })
    // Without ANSI_QUOTES that is a string, and the server takes no string for a table.
    expect(head('INSERT INTO "orders" VALUES (1)')).toEqual({ kind: 'insert' })
    expect(head("INSERT INTO 'orders' VALUES (1)")).toEqual({ kind: 'insert' })
  })

  it('is a bare word with digits, _, $ and letters past ASCII in it', () => {
    expect(head('INSERT INTO größe_2$ VALUES (1)').table).toBe('größe_2$')
    expect(head('INSERT INTO 名前(a) VALUES (1)').table).toBe('名前')
    expect(head('INSERT INTO shop.2024_orders VALUES (1)')).toEqual({
      kind: 'insert',
      database: 'shop',
      table: '2024_orders',
    })
    expect(head('INSERT INTO a-b VALUES (1)').table).toBe('a')
  })

  it('has two quotes as one quote inside it, and a backslash as itself', () => {
    expect(head('DROP TABLE `a``b\\`').table).toBe('a`b\\')
    expect(head('DROP TABLE "a""b\\"', ANSI).table).toBe('a"b\\')
    expect(head('DROP TABLE `a;b`').table).toBe('a;b')
    // The backslash doesn't take the closing quote with it: the name ends there.
    expect(head('DROP TABLE `a\\`.`b`')).toEqual({
      kind: 'drop-table',
      database: 'a\\',
      table: 'b',
    })
    expect(head('DROP TABLE "a\\"."b"', ANSI)).toEqual({
      kind: 'drop-table',
      database: 'a\\',
      table: 'b',
    })
  })

  it('comes with its database when the statement says one', () => {
    expect(head('INSERT INTO shop.orders VALUES (1)')).toEqual({
      kind: 'insert',
      database: 'shop',
      table: 'orders',
    })
    expect(head('INSERT INTO `shop`.`orders` VALUES (1)')).toEqual({
      kind: 'insert',
      database: 'shop',
      table: 'orders',
    })
    expect(head('CREATE TABLE "shop" . "orders" (id int)', ANSI)).toEqual({
      kind: 'create-table',
      database: 'shop',
      table: 'orders',
    })
    expect(head('ALTER TABLE shop.`orders` ADD c int')).toEqual({
      kind: 'alter-table',
      database: 'shop',
      table: 'orders',
    })
    // A dot in backticks is part of the name.
    expect(head('DROP TABLE `shop.orders`')).toEqual({ kind: 'drop-table', table: 'shop.orders' })
  })

  it('is found past the words a statement may have before it', () => {
    expect(head('INSERT LOW_PRIORITY IGNORE INTO t VALUES (1)').table).toBe('t')
    expect(head('INSERT HIGH_PRIORITY t VALUES (1)').table).toBe('t')
    expect(head('INSERT DELAYED INTO t VALUES (1)').table).toBe('t')
    expect(head('INSERT t SET a = 1').table).toBe('t')
    expect(head('REPLACE LOW_PRIORITY INTO t VALUES (1)').table).toBe('t')
    expect(head('REPLACE DELAYED t VALUES (1)').table).toBe('t')
    expect(head('UPDATE LOW_PRIORITY IGNORE t SET a = 1').table).toBe('t')
    expect(head('DELETE LOW_PRIORITY QUICK IGNORE FROM t').table).toBe('t')
    expect(head('TRUNCATE t').table).toBe('t')
    expect(head('CREATE TEMPORARY TABLE IF NOT EXISTS t (id int)').table).toBe('t')
    expect(head('CREATE OR REPLACE TABLE t (id int)').table).toBe('t')
    expect(head('DROP TEMPORARY TABLE IF EXISTS t').table).toBe('t')
    expect(head('DROP TABLES IF EXISTS t').table).toBe('t')
    expect(head('ALTER ONLINE IGNORE TABLE IF EXISTS t ADD c int').table).toBe('t')
    expect(head('ALTER OFFLINE TABLE t ADD c int').table).toBe('t')
    expect(head('LOCK TABLE t READ').table).toBe('t')
    expect(head('DROP VIEW IF EXISTS v').table).toBe('v')
    expect(
      head('CREATE OR REPLACE ALGORITHM=MERGE SQL SECURITY INVOKER VIEW v AS SELECT 1'),
    ).toEqual({ kind: 'create-view', table: 'v' })
  })

  it('is a word the statement may have before it, when that word stands where the name does', () => {
    expect(head('DELETE FROM quick').table).toBe('quick')
    expect(head('TRUNCATE TABLE `table`').table).toBe('table')
    expect(head('INSERT INTO `into` VALUES (1)').table).toBe('into')
  })

  it('is the first when the statement names several', () => {
    expect(head('DROP TABLE IF EXISTS a, b, c')).toEqual({ kind: 'drop-table', table: 'a' })
    expect(head('LOCK TABLES a WRITE, b READ')).toEqual({ kind: 'lock-tables', table: 'a' })
    expect(head('UPDATE a, b SET a.x = b.x')).toEqual({ kind: 'update', table: 'a' })
    expect(head('DELETE a, b FROM a JOIN b ON a.x = b.x')).toEqual({ kind: 'delete', table: 'a' })
  })

  it('is the table an index is made on or dropped from, after the index’s own name and ON', () => {
    expect(head('CREATE INDEX i ON t (c)')).toEqual({ kind: 'create-index', table: 't' })
    expect(head('CREATE UNIQUE INDEX IF NOT EXISTS i USING BTREE ON shop.t (c)')).toEqual({
      kind: 'create-index',
      database: 'shop',
      table: 't',
    })
    // A name in backticks is no keyword, though it reads as one.
    expect(head('CREATE INDEX `on` ON `orders` (c)')).toEqual({
      kind: 'create-index',
      table: 'orders',
    })
    expect(head('DROP INDEX IF EXISTS `i` ON t WAIT 5')).toEqual({ kind: 'drop-index', table: 't' })
    expect(head('DROP INDEX `PRIMARY` ON t ALGORITHM=COPY')).toEqual({
      kind: 'drop-index',
      table: 't',
    })
    expect(head('CREATE INDEX i')).toEqual({ kind: 'create-index' })
  })

  it('is the table itself before .* in a DELETE, and no database', () => {
    expect(head('DELETE t.* FROM t WHERE t.a = 1')).toEqual({ kind: 'delete', table: 't' })
    expect(head('DELETE FROM shop.t.* USING shop.t')).toEqual({
      kind: 'delete',
      database: 'shop',
      table: 't',
    })
  })

  it('is none when no name stands there', () => {
    expect(head('INSERT INTO (SELECT 1) VALUES (1)')).toEqual({ kind: 'insert' })
    expect(head('CREATE TABLE')).toEqual({ kind: 'create-table' })
    expect(head('DROP TABLE ``')).toEqual({ kind: 'drop-table' })
  })

  it('is not copied to be measured when it is far too long to be one', () => {
    const text = `USE \`${'x'.repeat(1_000_000)}\``
    const slices = vi.spyOn(String.prototype, 'slice')
    const splits = vi.spyOn(String.prototype, 'split')
    const found = head(text)
    // No part of the statement as long as a name can't be is taken out of it, or taken apart.
    const taken = slices.mock.results.filter((result) => String(result.value).length > 200)
    const parted = splits.mock.contexts.filter((context) => String(context).length > 200)
    vi.restoreAllMocks()
    expect(found).toEqual({ kind: 'use' })
    expect([taken.length, parted.length]).toEqual([0, 0])
    // Doubled quotes make a name of 64 characters twice as long as written, and no longer.
    expect(head(`USE \`${'``'.repeat(64)}\``)).toEqual({ kind: 'use', database: '`'.repeat(64) })
    expect(head(`USE \`${'``'.repeat(64)}x\``)).toEqual({ kind: 'use' })
  })

  it('is none when the name is longer than any the server takes: 64 characters', () => {
    const longest = 'n'.repeat(64)
    expect(head(`DROP TABLE ${longest}`).table).toBe(longest)
    expect(head(`DROP TABLE \`${longest}\``).table).toBe(longest)
    expect(head(`DROP TABLE ${longest}x`)).toEqual({ kind: 'drop-table' })
    expect(head(`DROP TABLE \`${longest}x\``)).toEqual({ kind: 'drop-table' })
    // Doubled quotes are one character each of the name.
    expect(head(`DROP TABLE \`${'``'.repeat(64)}\``).table).toBe('`'.repeat(64))
    expect(head(`DROP TABLE \`${'``'.repeat(65)}\``)).toEqual({ kind: 'drop-table' })
    expect(head(`DROP TABLE \`${'x'.repeat(4_000_000)}\``)).toEqual({ kind: 'drop-table' })
    // The table after a database too long to be one is still read.
    expect(head(`DROP TABLE ${longest}x.t`)).toEqual({ kind: 'drop-table', table: 't' })
    expect(head(`DROP TABLE shop.${longest}x`)).toEqual({ kind: 'drop-table', database: 'shop' })
  })
})

describe('the database a statement names', () => {
  it('is read from USE, and from CREATE, DROP and ALTER DATABASE or SCHEMA', () => {
    expect(head('USE `my shop`')).toEqual({ kind: 'use', database: 'my shop' })
    expect(head('use shop')).toEqual({ kind: 'use', database: 'shop' })
    expect(head('CREATE DATABASE IF NOT EXISTS `shop` DEFAULT CHARACTER SET utf8mb4')).toEqual({
      kind: 'create-database',
      database: 'shop',
    })
    expect(head('CREATE SCHEMA shop')).toEqual({ kind: 'create-database', database: 'shop' })
    expect(head('CREATE OR REPLACE DATABASE shop')).toEqual({
      kind: 'create-database',
      database: 'shop',
    })
    expect(head('DROP DATABASE IF EXISTS shop')).toEqual({
      kind: 'drop-database',
      database: 'shop',
    })
    expect(head('DROP SCHEMA shop')).toEqual({ kind: 'drop-database', database: 'shop' })
    expect(head('ALTER SCHEMA `shop` COLLATE utf8mb4_bin')).toEqual({
      kind: 'alter-database',
      database: 'shop',
    })
    expect(head('USE "shop"', ANSI)).toEqual({ kind: 'use', database: 'shop' })
  })

  it('is none for an ALTER DATABASE that names none: the one in use is meant', () => {
    for (const option of ['CHARACTER SET x', 'CHARSET x', 'COLLATE x', 'DEFAULT COLLATE x']) {
      expect(head(`ALTER DATABASE ${option}`)).toEqual({ kind: 'alter-database' })
    }
    expect(head('ALTER DATABASE ENCRYPTION = "Y"')).toEqual({ kind: 'alter-database' })
    expect(head('ALTER DATABASE READ ONLY = 1')).toEqual({ kind: 'alter-database' })
  })

  it('is read before the name of a trigger, a routine, an event or a view', () => {
    expect(head('CREATE TRIGGER shop.g BEFORE INSERT ON t FOR EACH ROW SET @a = 1')).toEqual({
      kind: 'create-trigger',
      database: 'shop',
    })
    expect(head('CREATE PROCEDURE `shop`.`p`() SELECT 1')).toEqual({
      kind: 'create-procedure',
      database: 'shop',
    })
    expect(head('CREATE AGGREGATE FUNCTION IF NOT EXISTS shop.f() RETURNS int RETURN 1')).toEqual({
      kind: 'create-function',
      database: 'shop',
    })
    expect(head('CREATE EVENT IF NOT EXISTS shop.e ON SCHEDULE EVERY 1 DAY DO SELECT 1')).toEqual({
      kind: 'create-event',
      database: 'shop',
    })
    expect(head('CREATE VIEW shop.v AS SELECT 1')).toEqual({
      kind: 'create-view',
      database: 'shop',
      table: 'v',
    })
    expect(head('CREATE PROCEDURE p() SELECT 1')).toEqual({ kind: 'create-procedure' })
  })
})

describe('the other databases a statement names', () => {
  /** The databases a statement names: its first, then the others. */
  const databases = (text: string, mode = PLAIN): (string | undefined)[] => {
    const found = head(text, mode)
    return [found.database, ...(found.others ?? [])]
  }

  it.each([
    ['DROP TABLE IF EXISTS t, other.users', [undefined, 'other']],
    ['DROP TABLES a.t, `b`.t, c . t RESTRICT', ['a', 'b', 'c']],
    ['DROP TEMPORARY TABLE t /* and */ , /*!50000 other.t */', [undefined, 'other']],
    ['DROP VIEW IF EXISTS v, other.v CASCADE', [undefined, 'other']],
    ['DROP SEQUENCE IF EXISTS s, other.s', [undefined, 'other']],
    ['RENAME TABLE t TO other.t', [undefined, 'other']],
    ['RENAME TABLES other.t TO t', ['other']],
    [
      'RENAME TABLE IF EXISTS a WAIT 10 TO b, c NOWAIT TO other.c, far.d TO d',
      [undefined, 'other', 'far'],
    ],
    ['ALTER TABLE t RENAME TO other.t', [undefined, 'other']],
    ['ALTER TABLE t RENAME AS other.t', [undefined, 'other']],
    ['ALTER TABLE t RENAME = other.t', [undefined, 'other']],
    ['ALTER TABLE t RENAME other.t', [undefined, 'other']],
    [
      'ALTER TABLE t ADD c int DEFAULT (1 + 2), ALGORITHM=COPY, RENAME TO `other`.`t`',
      [undefined, 'other'],
    ],
    [
      'ALTER TABLE t EXCHANGE PARTITION p WITH TABLE other.t WITHOUT VALIDATION',
      [undefined, 'other'],
    ],
    ['ALTER TABLE shop.t RENAME TO other.t, RENAME TO far.t', ['shop', 'other', 'far']],
    ['ALTER EVENT e RENAME TO other.e', [undefined, 'other']],
    [
      'ALTER DEFINER=root@localhost EVENT shop.e ON SCHEDULE EVERY 1 DAY RENAME TO other.e',
      ['shop', 'other'],
    ],
    [
      'LOCK TABLES t WRITE, other.t AS o READ LOCAL, far.t LOW_PRIORITY WRITE',
      [undefined, 'other', 'far'],
    ],
    ['UPDATE t, other.u SET t.a = u.a', [undefined, 'other']],
    ['UPDATE LOW_PRIORITY t JOIN other.u ON t.id = u.id SET u.a = 1', [undefined, 'other']],
    [
      'UPDATE t LEFT JOIN (a STRAIGHT_JOIN other.b) ON t.id = b.id SET t.a = 1',
      [undefined, 'other'],
    ],
    ['DELETE t, u FROM t JOIN other.u AS u ON t.id = u.id', [undefined, 'other']],
    ['DELETE FROM t, other.u.* USING t INNER JOIN other.u', [undefined, 'other']],
    ['DELETE u FROM other.t AS u WHERE u.a = 1', [undefined, 'other']],
    ['DELETE FROM u USING other.t AS u', [undefined, 'other']],
    [
      'DELETE t FROM t JOIN (SELECT id FROM x WHERE y = 1 ORDER BY id) d ON t.id = d.id JOIN other.u',
      [undefined, 'other'],
    ],
    ['OPTIMIZE TABLE t, other.t', [undefined, 'other']],
    ['ANALYZE NO_WRITE_TO_BINLOG TABLE other.t', ['other']],
    ['REPAIR LOCAL TABLES t, other.t QUICK', [undefined, 'other']],
  ] as const)('are read from %s', (text, expected) => {
    expect(databases(text)).toEqual(expected)
  })

  it.each([
    ['DROP TRIGGER other.g', 'other'],
    ['DROP TRIGGER IF EXISTS `other`.`g`', 'other'],
    ['DROP PROCEDURE IF EXISTS other.p', 'other'],
    ['DROP FUNCTION other.f', 'other'],
    ['DROP EVENT IF EXISTS other.e', 'other'],
    ['ALTER DEFINER=root@localhost VIEW other.v AS SELECT 1', 'other'],
    ['ALTER ALGORITHM=MERGE SQL SECURITY INVOKER VIEW other.v AS SELECT 1', 'other'],
    ['ALTER PROCEDURE other.p COMMENT "x"', 'other'],
    ['ALTER FUNCTION other.f SQL SECURITY INVOKER', 'other'],
    ['ALTER EVENT other.e DISABLE', 'other'],
    ['ALTER SEQUENCE IF EXISTS other.s RESTART', 'other'],
    ['CREATE SEQUENCE IF NOT EXISTS other.s', 'other'],
    ['CALL other.p()', 'other'],
    ['CALL `other`.`p`(1, 2)', 'other'],
    ["LOAD DATA LOCAL INFILE 'f.csv' REPLACE INTO TABLE other.t", 'other'],
    ["LOAD XML CONCURRENT INFILE 'f.xml' INTO TABLE other.t", 'other'],
  ] as const)(
    'have the one %s names, though the statement is of no kind it knows',
    (text, database) => {
      expect(head(text)).toEqual({ kind: 'other', database })
    },
  )

  it.each([
    ['DROP INDEX i ON other.t', 'drop-index'],
    ['DROP INDEX IF EXISTS `i` ON other.t WAIT 5', 'drop-index'],
    ['CREATE INDEX i ON other.t (c)', 'create-index'],
    ['CREATE UNIQUE INDEX IF NOT EXISTS i USING BTREE ON other.t (c)', 'create-index'],
    ['CREATE OR REPLACE FULLTEXT INDEX i ON `other`.t (c)', 'create-index'],
    ['CREATE ONLINE SPATIAL INDEX i ON other.t (c)', 'create-index'],
  ] as const)('have the one %s names, with the table the index is on', (text, kind) => {
    expect(head(text)).toEqual({ kind, database: 'other', table: 't' })
  })

  it('are none where the statement names none, or only its own', () => {
    for (const text of [
      'DROP TABLE a, b, c',
      'DROP TRIGGER g',
      'RENAME TABLE a TO b, c TO d',
      'ALTER TABLE t RENAME TO u',
      'CREATE INDEX i ON t (c)',
      'CALL p()',
      'LOCK TABLES a WRITE, b READ',
      'UPDATE a JOIN b ON a.id = b.id SET a.x = b.x',
      'DELETE a FROM a JOIN b ON a.id = b.id WHERE b.x = 1',
      'LOAD INDEX INTO CACHE t',
      'ANALYZE SELECT 1',
    ]) {
      expect(databases(text), text).toEqual([undefined])
    }
    // The one it gives as its database is not among the others.
    expect(head('DROP TABLE shop.a, shop.b, shop.c')).toEqual({
      kind: 'drop-table',
      database: 'shop',
      table: 'a',
    })
  })

  it('are not the tables of what an ALTER TABLE renames in the table: a column, an index', () => {
    for (const part of ['COLUMN', 'INDEX', 'KEY']) {
      expect(databases(`ALTER TABLE t RENAME ${part} a TO b`)).toEqual([undefined])
      expect(databases(`ALTER TABLE t RENAME ${part} a TO b, RENAME other.t`)).toEqual([
        undefined,
        'other',
      ])
    }
    // In backticks the word is a table's name.
    expect(databases('ALTER TABLE t RENAME other.`column`')).toEqual([undefined, 'other'])
  })

  it('are not what an UPDATE or a DELETE names after its tables: a column of a table', () => {
    expect(
      databases('UPDATE t SET t.a = 1, t.b = 2 WHERE t.c IN (1, 2) ORDER BY t.a, t.b'),
    ).toEqual([undefined])
    expect(databases('DELETE FROM t WHERE t.a IN (b.c, d.e) ORDER BY t.a, t.b LIMIT 5')).toEqual([
      undefined,
    ])
    expect(databases('DELETE FROM t ORDER BY x.a, y.b')).toEqual([undefined])
    expect(databases('DELETE FROM t RETURNING t.a, t.b')).toEqual([undefined])
    // Nor what stands in brackets between them: the columns a join is on, a partition's names.
    expect(databases('UPDATE t JOIN u USING (a, b) SET t.x = 1')).toEqual([undefined])
    expect(databases('DELETE FROM t PARTITION (p0, p1) WHERE a = 1')).toEqual([undefined])
    expect(databases('UPDATE a JOIN b ON (a.x, a.y) = (b.x, b.y) SET a.z = 1')).toEqual([undefined])
    expect(databases('DELETE FROM t WHERE t.a IN (SELECT a FROM x JOIN far.y)')).toEqual([
      undefined,
    ])
    // Nor what a statement only reads from, in brackets of its own.
    expect(databases('UPDATE t JOIN (SELECT * FROM far.x) d ON t.id = d.id SET t.a = 1')).toEqual([
      undefined,
    ])
  })

  it('are not what an event does: only what it is renamed to', () => {
    expect(
      databases('ALTER EVENT e ON SCHEDULE EVERY 1 DAY DO ALTER TABLE a RENAME TO other.b'),
    ).toEqual([undefined])
  })

  it('are read as names are: in quotes, past comments, and none when too long to be one', () => {
    expect(databases('DROP TABLE t, "other"."t"', ANSI)).toEqual([undefined, 'other'])
    // Without ANSI_QUOTES that is a string, which names nothing.
    expect(databases('DROP TABLE t, "other".t')).toEqual([undefined])
    expect(databases('RENAME TABLE t /* to */ TO -- far.t\n other.t')).toEqual([undefined, 'other'])
    expect(databases(`DROP TABLE t, ${'x'.repeat(65)}.t, other.t`)).toEqual([undefined, 'other'])
    expect(databases('DROP TABLE t, `other`.t /* , far.t */ -- , far.t\n# , far.t')).toEqual([
      undefined,
      'other',
    ])
  })

  it('are each given once, and eight of them at the most', () => {
    expect(databases('DROP TABLE a.t, b.t, a.u, b.u, A.t')).toEqual(['a', 'b', 'A'])
    const many = Array.from({ length: 50 }, (_, i) => `d${i}.t`).join(', ')
    expect(databases(`DROP TABLE t, ${many}`)).toEqual([
      undefined,
      ...Array.from({ length: 8 }, (_, i) => `d${i}`),
    ])
    expect(databases(`DROP TABLE d0.t, ${many}`)).toHaveLength(9)
  })

  it('are read from a list of any length in the time of its text', () => {
    const start = performance.now()
    const long = `DROP TABLE t${', a.t, b.t, t'.repeat(300_000)}, other.t`
    expect(databases(long)).toEqual([undefined, 'a', 'b', 'other'])
    expect(databases(`LOCK TABLES t WRITE${', a.t READ, t WRITE'.repeat(200_000)}`)).toEqual([
      undefined,
      'a',
    ])
    expect(databases(`UPDATE t${', a.t JOIN t'.repeat(300_000)} SET x = 1`)).toEqual([
      undefined,
      'a',
    ])
    expect(performance.now() - start).toBeLessThan(3_000)
  })
})

describe('who a trigger or routine is made as', () => {
  it('is read past, however the account is written', () => {
    for (const account of [
      '`root`@`localhost`',
      "'root'@'%'",
      'root@localhost',
      'root@127.0.0.1',
      'CURRENT_USER',
      'CURRENT_USER()',
      "'it\\'s'@'%'",
      '`table`@`view`',
    ]) {
      expect(
        head(`CREATE DEFINER=${account} TRIGGER g BEFORE INSERT ON t FOR EACH ROW SET @a = 1`),
      ).toEqual({ kind: 'create-trigger' })
      expect(
        head(`CREATE DEFINER = ${account} SQL SECURITY DEFINER VIEW shop.v AS SELECT 1`),
      ).toEqual({ kind: 'create-view', database: 'shop', table: 'v' })
    }
  })

  it('has its strings read as the session reads them', () => {
    // Under NO_BACKSLASH_ESCAPES the string ends at the quote after the backslash.
    const text = "CREATE DEFINER='a\\' PROCEDURE x() SELECT ' FUNCTION f() RETURNS int RETURN 1"
    expect(head(text, NO_ESCAPES)).toEqual({ kind: 'create-procedure' })
    expect(head(text)).toEqual({ kind: 'create-function' })
  })
})

describe('a comment in a statement’s first words', () => {
  it('is read through: /* */, #, and -- before a space or a control character', () => {
    expect(head('INSERT /* into x */ INTO /**/ t VALUES (1)')).toEqual({
      kind: 'insert',
      table: 't',
    })
    expect(head('INSERT # into x\n INTO t VALUES (1)')).toEqual({ kind: 'insert', table: 't' })
    expect(head('INSERT -- into x\n INTO t VALUES (1)')).toEqual({ kind: 'insert', table: 't' })
    expect(head('INSERT --\tinto x\n INTO t VALUES (1)')).toEqual({ kind: 'insert', table: 't' })
    expect(head('DROP TABLE shop/* x */./* y */orders')).toEqual({
      kind: 'drop-table',
      database: 'shop',
      table: 'orders',
    })
  })

  it('ends at a line feed and not at a carriage return, as the server ends it', () => {
    expect(head('INSERT # x\r INTO a\n INTO b VALUES (1)').table).toBe('b')
    expect(head('INSERT -- x\r INTO a\n INTO b VALUES (1)').table).toBe('b')
  })

  it('is two minus signs, and no comment, before anything but a space', () => {
    expect(head('DROP TABLE --x\n t')).toEqual({ kind: 'drop-table' })
    expect(head('DROP TABLE -- x\n t')).toEqual({ kind: 'drop-table', table: 't' })
    expect(head('DROP TABLE --')).toEqual({ kind: 'drop-table' })
    // At the very end it is a comment: nothing follows BEGIN, which so opens a transaction.
    expect(kind('BEGIN --')).toBe('start-transaction')
    expect(kind('BEGIN -')).toBe('other')
    // DEL is a control character too.
    expect(head('DROP TABLE --\x7fx\n t')).toEqual({ kind: 'drop-table', table: 't' })
  })

  it('doesn’t nest, and needs a * of its own to end', () => {
    expect(head('DROP TABLE /* /* */ a */')).toEqual({ kind: 'drop-table', table: 'a' })
    expect(head('DROP TABLE /*/ a */ b')).toEqual({ kind: 'drop-table', table: 'b' })
  })

  it('is no comment inside a name', () => {
    expect(head('DROP TABLE `a/*b*/c`').table).toBe('a/*b*/c')
    expect(head('DROP TABLE `a#b`').table).toBe('a#b')
    expect(head('DROP TABLE `a -- b`').table).toBe('a -- b')
  })

  it('is read as the splitter reads it: what it calls a statement’s start is the first word', () => {
    const splitter = new MySqlSplitter({ mode: PLAIN, maxStatement: 10_000, mariadb: false })
    splitter.push(
      [
        '/* INSERT INTO a */ DROP TABLE b;',
        '# INSERT INTO a\nDROP TABLE c;',
        '-- INSERT INTO a\nDROP TABLE d;',
        '/*! DROP TABLE e */;',
        '/*M! INSERT INTO a */ DROP TABLE f;',
      ].join('\n'),
    )
    splitter.end()
    const found: StatementHead[] = []
    for (let next = splitter.next(); next; next = splitter.next()) found.push(head(next.text))
    expect(found).toEqual(['b', 'c', 'd', 'e', 'f'].map((table) => ({ kind: 'drop-table', table })))
  })
})

describe('an executable comment in a statement’s first words', () => {
  it('is code, its mark and its version left out', () => {
    expect(head("/*!40101 SET NAMES 'utf8mb4' */")).toEqual({ kind: 'set' })
    expect(head('/*!40000 ALTER TABLE `orders` DISABLE KEYS */')).toEqual({
      kind: 'alter-table',
      table: 'orders',
    })
    expect(head('/*! INSERT INTO t VALUES (1) */')).toEqual({ kind: 'insert', table: 't' })
    expect(head('/*!INSERT INTO t VALUES (1) */')).toEqual({ kind: 'insert', table: 't' })
    expect(
      head('CREATE DATABASE /*!32312 IF NOT EXISTS*/ `shop` /*!40100 DEFAULT CHARSET x */'),
    ).toEqual({ kind: 'create-database', database: 'shop' })
    // Six digits are a version too, as MariaDB's are.
    expect(head('/*!100100 DROP TABLE t */')).toEqual({ kind: 'drop-table', table: 't' })
  })

  it('has a version of five or six digits: fewer are code', () => {
    expect(kind('/*!4010 SET NAMES x */')).toBe('other')
    expect(kind('/*!40101SET NAMES x */')).toBe('set')
    // The seventh digit is the statement's.
    expect(kind('/*!4010112 SET NAMES x */')).toBe('other')
  })

  it('ends at */ as one mark, with the statement going on after it', () => {
    expect(
      head(
        '/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER `orders_bi` BEFORE INSERT ON `orders` FOR EACH ROW BEGIN SET NEW.a = 1; END */',
      ),
    ).toEqual({ kind: 'create-trigger' })
    expect(
      head(
        '/*!50001 CREATE ALGORITHM=UNDEFINED */ /*!50013 DEFINER=`root`@`localhost` SQL SECURITY DEFINER */ /*!50001 VIEW `v` AS select 1 */',
      ),
    ).toEqual({ kind: 'create-view', table: 'v' })
    expect(head('/*!50003 DROP*/TABLE/*!50003 shop*/./*!50003 t*/')).toEqual({
      kind: 'drop-table',
      database: 'shop',
      table: 't',
    })
    // Outside one, a star and a slash are two characters of code.
    expect(head('DROP TABLE */ t')).toEqual({ kind: 'drop-table' })
  })

  it('can hold a plain comment', () => {
    expect(head('/*!40101 INSERT /* INTO a */ INTO b VALUES (1) */').table).toBe('b')
  })

  it('is MariaDB’s /*M! */ on MariaDB only: MySQL reads that one as a comment', () => {
    expect(onMariaDb('/*M!100100 DROP TABLE a */')).toEqual({ kind: 'drop-table', table: 'a' })
    expect(onMariaDb('DROP TABLE /*M! a */ b')).toEqual({ kind: 'drop-table', table: 'a' })
    expect(head('DROP TABLE /*M! a */ b')).toEqual({ kind: 'drop-table', table: 'b' })
    expect(head('/*M!100100 DROP TABLE a */ SELECT 1')).toEqual({ kind: 'other' })
    // Without the ! it is a comment to both, and so it is in small letters.
    expect(onMariaDb('DROP TABLE /*M a */ b')).toEqual({ kind: 'drop-table', table: 'b' })
    expect(onMariaDb('DROP TABLE /*m! a */ b')).toEqual({ kind: 'drop-table', table: 'b' })
    // mariadb-dump's first line, which the server leaves out by its version.
    expect(onMariaDb('/*M!999999\\- enable the sandbox mode */').kind).toBe('other')
  })
})

describe('an executable comment with a version, on a server whose version is known', () => {
  it('is left out when its version is above the server’s, and the statement is what follows', () => {
    expect(onServer('/*!99999 x */ DROP DATABASE other')).toEqual({
      kind: 'drop-database',
      database: 'other',
    })
    expect(onServer("/*!99999 x */ XA START 'a'")).toEqual({ kind: 'xa' })
    expect(onServer('/*!80404 DROP TABLE a */ DROP TABLE b')).toEqual({
      kind: 'drop-table',
      table: 'b',
    })
    expect(onServer('/*!80404 INSERT INTO a */ /*!90000 x */ /*!100100 y */ USE other')).toEqual({
      kind: 'use',
      database: 'other',
    })
    expect(onServer('INSERT /*!99999 INTO a */ INTO b VALUES (1)').table).toBe('b')
    expect(onServer('/*!99999 DROP TABLE a */')).toEqual({ kind: 'other' })
  })

  it('is code when its version is the server’s or below it', () => {
    expect(onServer('/*!80403 DROP TABLE a */ DROP TABLE b').table).toBe('a')
    expect(onServer('/*!40101 DROP TABLE a */').table).toBe('a')
    expect(onServer('/*!080403 DROP TABLE a */').table).toBe('a')
    expect(onServer('/*!080404 DROP TABLE a */ DROP TABLE b').table).toBe('b')
  })

  it('is code whatever the server when it has no version: fewer than five digits', () => {
    expect(onServer('/*! DROP TABLE a */ DROP TABLE b', 1).table).toBe('a')
    expect(onServer('/*!DROP TABLE a */', 1).table).toBe('a')
    expect(onServer('/*!9999 DROP TABLE a */', 1).kind).toBe('other')
  })

  it('is MariaDB’s first line of a dump, read past to the statement after it', () => {
    const sandbox = '/*M!999999\\- enable the sandbox mode */\nUSE other'
    expect(onServer(sandbox, MARIADB, true)).toEqual({ kind: 'use', database: 'other' })
    // To MySQL that is a comment like any other.
    expect(onServer(sandbox)).toEqual({ kind: 'use', database: 'other' })
  })

  it('is left out by MariaDB when MySQL 5.7 or later marked it, whatever MariaDB’s own version', () => {
    const marked = (version: string) =>
      onServer(`/*!${version} DROP TABLE a */ DROP TABLE b`, MARIADB, true).table
    expect(marked('50699')).toBe('a')
    expect(marked('50700')).toBe('b')
    expect(marked('80016')).toBe('b')
    expect(marked('99999')).toBe('b')
    // Six digits are MariaDB's own versions.
    expect(marked('100000')).toBe('a')
    expect(marked('110402')).toBe('a')
    expect(marked('110403')).toBe('b')
    // With its own mark, the version alone decides.
    expect(onServer('/*M!50700 DROP TABLE a */', MARIADB, true).table).toBe('a')
    expect(onServer('/*M!80016 DROP TABLE a */', MARIADB, true).table).toBe('a')
    expect(onServer('/*M!110403 DROP TABLE a */ DROP TABLE b', MARIADB, true).table).toBe('b')
    // MySQL runs its own.
    expect(onServer('/*!50700 DROP TABLE a */').table).toBe('a')
    expect(onServer('/*!80016 DROP TABLE a */').table).toBe('a')
  })

  it('ends, when left out, at its star and slash: past one comment inside it, and through quotes', () => {
    expect(onServer('/*!99999 a /* b */ c */ DROP TABLE t').table).toBe('t')
    expect(onServer('/*!99999 /* b */ */ DROP TABLE t').table).toBe('t')
    // A quote opens nothing in what isn't read.
    expect(onServer("/*!99999 'it */ DROP TABLE t").table).toBe('t')
    expect(onServer('/*!99999 `a */ DROP TABLE t').table).toBe('t')
    // The comment inside has an end of its own, which /*/ is not.
    expect(onServer('/*!99999 /*/ x */ y */ DROP TABLE t').table).toBe('t')
    expect(onServer('/*!99999 a /* b */ c /* d */ e */ DROP TABLE t').table).toBe('t')
    // Only one deep: a second /* inside the inner one opens nothing.
    expect(onServer('/*!99999 /* /* */ */ DROP TABLE t').table).toBe('t')
    expect(onServer('/*!99999 a /* b */ c */ DROP TABLE t */').table).toBe('t')
    // A comment after it is none of its own.
    expect(onServer('/*!99999 a */ DROP TABLE /* b */ t /*!99999 c */').table).toBe('t')
    // One that never ends leaves no statement.
    expect(onServer('/*!99999 DROP TABLE t')).toEqual({ kind: 'other' })
    expect(onServer('/*!99999 a /* DROP TABLE t')).toEqual({ kind: 'other' })
  })

  it('is left out inside one that is code, which then goes on to its own end', () => {
    expect(onServer('/*!40101 DROP /*!99999 VIEW */ TABLE a */').table).toBe('a')
    expect(onServer('/*!40101 DROP TABLE /*!99999 a */ */ b')).toEqual({
      kind: 'drop-table',
      table: 'b',
    })
  })

  it('is read as code on a server whose version isn’t known', () => {
    expect(head('/*!99999 DROP TABLE a */ DROP TABLE b').table).toBe('a')
    expect(onMariaDb('/*!80016 DROP TABLE a */ DROP TABLE b').table).toBe('a')
  })

  it('reads megabytes of them once each', () => {
    const start = performance.now()
    expect(onServer(`${'/*!99999 a /* b */ c */'.repeat(300_000)} DROP TABLE t`).table).toBe('t')
    expect(onServer(`${'/*!99999*/'.repeat(500_000)} DROP TABLE t`).table).toBe('t')
    expect(onServer(`/*!99999 ${'/*'.repeat(1_000_000)} DROP TABLE t`)).toEqual({ kind: 'other' })
    expect(onServer(`/*!99999 ${'/* */'.repeat(500_000)} DROP TABLE t`)).toEqual({ kind: 'other' })
    // What follows one is not looked through for another: only its first words are read.
    const insert = `/*!99999 x */ INSERT INTO t VALUES ('${'x'.repeat(4_000_000)}')`
    for (let i = 0; i < 10_000; i += 1) onServer(insert)
    expect(performance.now() - start).toBeLessThan(3_000)
  })
})

describe('a server’s version, as a number to compare a comment’s with', () => {
  it('is its three numbers, two digits for each of the last two', () => {
    expect(versionNumber('8.4.3')).toBe(80403)
    expect(versionNumber('8.0.40-0ubuntu0.22.04.1')).toBe(80040)
    expect(versionNumber('5.7.44-log')).toBe(50744)
    expect(versionNumber('11.4.2-MariaDB-ubu2404')).toBe(110402)
    expect(versionNumber('10.11.6-MariaDB')).toBe(101106)
    expect(versionNumber('9.1.0')).toBe(90100)
  })

  it('is MariaDB’s own behind the 5.5.5- that its older servers put before it', () => {
    expect(versionNumber('5.5.5-10.6.12-MariaDB')).toBe(100612)
  })

  it('is none for text that doesn’t start with three such numbers', () => {
    for (const text of [
      '',
      '8.4',
      'MySQL 8.4.3',
      '8.4.x',
      '8.100.3',
      '8.4.100',
      '100.4.3',
      '8..3',
      ' 8.4.3',
      '8.4.3'.padStart(100_000, '1'),
    ]) {
      expect(versionNumber(text), text.slice(0, 20)).toBeUndefined()
    }
  })
})

describe('whether a statement may change sql_mode', () => {
  it('is yes when it names sql_mode, however it is written', () => {
    for (const text of [
      "SET sql_mode = ''",
      'SET SQL_MODE="NO_AUTO_VALUE_ON_ZERO"',
      "set Sql_Mode = 'ANSI'",
      "SET @@session.sql_mode = 'ANSI'",
      "SET SESSION `sql_mode` = 'ANSI'",
      "SET@@SQL_MODE='ANSI'",
      "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */",
      '/*!50003 SET sql_mode              = @saved_sql_mode */',
      "/*M!100100 SET sql_mode = 'ORACLE' */",
      "SET @a = 1, sql_mode = 'ANSI'",
      'sql_mode',
    ]) {
      expect(readsSqlMode(text), text).toBe(true)
    }
  })

  it('is yes for a statement that isn’t a SET: one that runs text, or a block, can set it', () => {
    expect(readsSqlMode("EXECUTE IMMEDIATE 'SET sql_mode = ''ANSI'''")).toBe(true)
    expect(readsSqlMode("BEGIN NOT ATOMIC SET sql_mode = 'ANSI'; END")).toBe(true)
    expect(readsSqlMode("PREPARE s FROM 'SET SQL_MODE = ?'")).toBe(true)
    expect(readsSqlMode("INSERT INTO notes VALUES ('about sql_mode')")).toBe(true)
  })

  it('is yes for a letter past ASCII in a letter’s place, which the server may read as it', () => {
    expect(readsSqlMode("SET sql_modé = 'ANSI'")).toBe(true)
    expect(readsSqlMode("SET ŚQL_MÖDE = 'ANSI'")).toBe(true)
    expect(readsSqlMode("SET ſql_mode = 'ANSI'")).toBe(true)
    expect(readsSqlMode("SET sqḷ_mode = 'ANSI'")).toBe(true)
    // Not in the underscore's place, and not a letter of another script.
    expect(readsSqlMode("SET sqlémode = 'ANSI'")).toBe(false)
    expect(readsSqlMode("INSERT INTO t VALUES ('日本語_データベース')")).toBe(false)
    // A Cyrillic letter that looks like an e.
    expect(readsSqlMode("INSERT INTO t VALUES ('sql_mod\u0435')")).toBe(false)
  })

  it('is no for what names something else', () => {
    for (const text of [
      'SET NAMES utf8mb4',
      'SET sqlmode = 1',
      'SET sql_mod = 1',
      'SET ql_mode = 1',
      'SET sql-mode = 1',
      'SET sql _mode = 1',
      'SET sql_node = 1',
      'SET spl_mode = 1',
      'SET s`l_mode = 1',
      "INSERT INTO t VALUES ('a_b', '_', 'sql_', '_mode', 'sq_mode', 'sql_mo')",
      '_',
      '',
    ]) {
      expect(readsSqlMode(text), text).toBe(false)
    }
  })

  it('looks at every underscore, one before the name too', () => {
    expect(readsSqlMode('SET @_sql_mode = 1')).toBe(true)
    expect(readsSqlMode('SET a_b_c = 1, x_sql_mode_y = 2')).toBe(true)
    expect(readsSqlMode(`${'_'.repeat(1_000)}sql_mode`)).toBe(true)
  })

  it('reads megabytes of underscores in no time', () => {
    const text = `INSERT INTO t VALUES ('${'sql_mod_'.repeat(500_000)}')`
    const start = performance.now()
    expect(readsSqlMode(text)).toBe(false)
    expect(performance.now() - start).toBeLessThan(1_000)
  })
})

describe('reading a statement’s first words', () => {
  it('takes the time of those words, not of the statement', () => {
    const insert = `INSERT INTO t VALUES ('${'x'.repeat(4_000_000)}')`
    const start = performance.now()
    for (let i = 0; i < 10_000; i += 1) head(insert)
    expect(performance.now() - start).toBeLessThan(1_000)
  })

  it('reads through megabytes of comments, spaces and marks once each', () => {
    const start = performance.now()
    expect(head(`INSERT ${'/**/'.repeat(1_000_000)} INTO t VALUES (1)`).table).toBe('t')
    expect(head(`INSERT ${'-- \n'.repeat(1_000_000)} INTO t VALUES (1)`).table).toBe('t')
    expect(head(`INSERT ${'/*!*/'.repeat(1_000_000)} INTO t VALUES (1)`).table).toBe('t')
    expect(head(`INSERT ${' '.repeat(4_000_000)} INTO t VALUES (1)`).table).toBe('t')
    expect(kind(`CREATE ${'OR '.repeat(1_000_000)} TABLE t (id int)`)).toBe('create-table')
    expect(kind(`CREATE DEFINER=a@${'b.'.repeat(1_000_000)} TRIGGER g`)).toBe('create-trigger')
    expect(kind('x'.repeat(4_000_000))).toBe('other')
    expect(performance.now() - start).toBeLessThan(3_000)
  })
})
