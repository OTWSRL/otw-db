import { describe, expect, it } from 'vitest'
import { READ_ALIKE, READ_ALIKE_IN_ASCII } from '@otwdesign/db-core/import'
import {
  checkImport,
  Checker,
  READ_OTHERWISE,
  type CheckOptions,
  type ImportCheck,
} from '../src/import/check.ts'
import { STATEMENT_KINDS, type StatementKind } from '../src/import/head.ts'
import { MySqlSplitter, type SplitMode } from '../src/import/lex.ts'
import { fileText } from '../src/import/source.ts'

const PLAIN: SplitMode = { noBackslashEscapes: false, ansiQuotes: false }
const NO_ESCAPES: SplitMode = { noBackslashEscapes: true, ansiQuotes: false }
const ANSI: SplitMode = { noBackslashEscapes: false, ansiQuotes: true }

/** A check of a file for the database `shop` on MySQL 8.4, or MariaDB 11.4, unless said otherwise. */
function options(given: Partial<CheckOptions> = {}): CheckOptions {
  return {
    mode: PLAIN,
    mariadb: false,
    version: given.mariadb ? '11.4.2-MariaDB-ubu2404' : '8.4.3',
    database: 'shop',
    limits: { statementBytes: 1_048_576 },
    ...given,
  }
}

/** The text in pieces of this many characters, as a file's text comes. */
async function* pieces(text: string, size = 1_000): AsyncGenerator<string, void, void> {
  for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size)
}

const check = (text: string, given?: Partial<CheckOptions>): Promise<ImportCheck> =>
  checkImport(pieces(text), options(given))

/** The kinds a check counted at least one of. */
function counted(result: ImportCheck): Partial<Record<StatementKind, number>> {
  return Object.fromEntries(
    STATEMENT_KINDS.flatMap((kind) => {
      const count = result.kinds[kind]
      return count > 0 ? [[kind, count]] : []
    }),
  )
}

/** A table's counts, with those that are 0 left out. */
function table(
  name: string,
  counts: Partial<Record<'creates' | 'drops' | 'fills' | 'changes', number>>,
) {
  return { database: null, name, creates: 0, drops: 0, fills: 0, changes: 0, ...counts }
}

/** One export of a table from phpMyAdmin, as the owner's file is. */
const PHPMYADMIN = `-- phpMyAdmin SQL Dump
-- version 5.2.1
-- https://www.phpmyadmin.net/
--
-- Host: localhost:3306
-- Generation Time: Dec 01, 2026 at 10:00 AM

SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO";
START TRANSACTION;
SET time_zone = "+00:00";


/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!40101 SET NAMES utf8mb4 */;

--
-- Database: \`bbdev\`
--

-- --------------------------------------------------------

--
-- Table structure for table \`ip_info_ipv4\`
--

CREATE TABLE \`ip_info_ipv4\` (
  \`id\` int(11) NOT NULL,
  \`ip_from\` int(10) UNSIGNED NOT NULL,
  \`org\` varchar(255) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

--
-- Dumping data for table \`ip_info_ipv4\`
--

INSERT INTO \`ip_info_ipv4\` (\`id\`, \`ip_from\`, \`org\`) VALUES
(1, 16777216, 'O\\'Reilly; Media'),
(2, 16777472, 'Fünf -- und /* zehn'),
(3, 16777728, NULL);
INSERT INTO \`ip_info_ipv4\` (\`id\`, \`ip_from\`, \`org\`) VALUES
(4, 16778240, 'It\\'s; "quoted"\\\\'),
(5, 16779264, 'a\\nb');
INSERT INTO \`ip_info_ipv4\` (\`id\`, \`ip_from\`, \`org\`) VALUES
(6, 16781312, 'last\\'');

--
-- Indexes for dumped tables
--

--
-- Indexes for table \`ip_info_ipv4\`
--
ALTER TABLE \`ip_info_ipv4\`
  ADD PRIMARY KEY (\`id\`),
  ADD KEY \`ip_from\` (\`ip_from\`);

--
-- AUTO_INCREMENT for table \`ip_info_ipv4\`
--
ALTER TABLE \`ip_info_ipv4\`
  MODIFY \`id\` int(11) NOT NULL AUTO_INCREMENT, AUTO_INCREMENT=7;
COMMIT;

/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
`

/** What mysqldump writes for one table with a trigger, with none of its options given. */
const MYSQLDUMP = `-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: localhost    Database: shop
-- ------------------------------------------------------
-- Server version\t8.4.3

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;

--
-- Table structure for table \`orders\`
--

DROP TABLE IF EXISTS \`orders\`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE \`orders\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`note\` varchar(255) DEFAULT NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table \`orders\`
--

LOCK TABLES \`orders\` WRITE;
/*!40000 ALTER TABLE \`orders\` DISABLE KEYS */;
INSERT INTO \`orders\` VALUES (1,'a;b'),(2,'it\\'s');
/*!40000 ALTER TABLE \`orders\` ENABLE KEYS */;
UNLOCK TABLES;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_cs_results     = @@character_set_results */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET character_set_results = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_0900_ai_ci */ ;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=\`root\`@\`localhost\`*/ /*!50003 TRIGGER \`orders_bi\` BEFORE INSERT ON \`orders\` FOR EACH ROW BEGIN
  SET NEW.note = TRIM(NEW.note);
  IF NEW.note = '' THEN SET NEW.note = NULL; END IF;
END */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!50003 SET character_set_client  = @saved_cs_client */ ;
/*!50003 SET character_set_results = @saved_cs_results */ ;
/*!50003 SET collation_connection  = @saved_col_connection */ ;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-04 10:00:00
`

/** Everything a check gives for a file with nothing to say about. */
const NOTHING = {
  tablesUnlisted: 0,
  leaves: { total: 0, first: [] },
  refused: { total: 0, first: [] },
  modeUnread: { total: 0, first: [] },
  unsent: { total: 0, first: [] },
  stopped: null,
}

describe('the check of a file', () => {
  it('sums up one shaped like a phpMyAdmin export of a table', async () => {
    const result = await check(PHPMYADMIN)
    expect(result).toMatchObject(NOTHING)
    expect(result.statements).toBe(17)
    expect(result.bytes).toBe(new TextEncoder().encode(PHPMYADMIN).byteLength)
    expect(counted(result)).toEqual({
      set: 9,
      'start-transaction': 1,
      'create-table': 1,
      insert: 3,
      'alter-table': 2,
      commit: 1,
    })
    expect(result.tables).toEqual([table('ip_info_ipv4', { creates: 1, fills: 3, changes: 2 })])
  })

  it('sums up a default mysqldump: locks, DISABLE KEYS, a trigger under DELIMITER', async () => {
    const result = await check(MYSQLDUMP)
    expect(result).toMatchObject(NOTHING)
    expect(result.statements).toBe(41)
    expect(counted(result)).toEqual({
      set: 33,
      'drop-table': 1,
      'create-table': 1,
      'lock-tables': 1,
      'alter-table': 2,
      insert: 1,
      'unlock-tables': 1,
      'create-trigger': 1,
    })
    expect(result.tables).toEqual([table('orders', { drops: 1, creates: 1, fills: 1, changes: 2 })])
  })

  it('gives the same sums however the text is cut into pieces', async () => {
    const whole = await check(MYSQLDUMP)
    for (const size of [1, 7, 64, 100_000]) {
      expect(await checkImport(pieces(MYSQLDUMP, size), options()), `${size}`).toEqual(whole)
    }
  })

  it('counts every statement under its kind, and nothing for a file with none', async () => {
    const empty = await check('-- nothing\n/* at all */\n')
    expect(empty).toMatchObject({ ...NOTHING, statements: 0, tables: [] })
    expect(counted(empty)).toEqual({})
    expect(Object.keys(empty.kinds).sort()).toEqual([...STATEMENT_KINDS].sort())
    const result = await check('SELECT 1; CALL p(); GRANT ALL ON *.* TO u; SET GLOBAL a = 1;')
    expect(counted(result)).toEqual({ other: 2, account: 1, 'set-global': 1 })
  })

  it('reads a file’s own text: gzipped or not, the sums are the same', async () => {
    const { gzipSync } = await import('node:zlib')
    const plain = await checkImport(fileText(new Blob([MYSQLDUMP])), options())
    expect(plain).toEqual(await check(MYSQLDUMP))
    expect(await checkImport(fileText(new Blob([gzipSync(MYSQLDUMP)])), options())).toEqual(plain)
  })
})

describe('a file for MariaDB', () => {
  it('has its /*M! */ comments counted as code, and a file for MySQL has them left out', async () => {
    const sql = '/*M!100100 DROP TABLE a */;\nINSERT /*M! INTO b */ INTO c VALUES (1);'
    const onMariaDb = await check(sql, { mariadb: true })
    expect(counted(onMariaDb)).toEqual({ 'drop-table': 1, insert: 1 })
    expect(onMariaDb.tables).toEqual([table('a', { drops: 1 }), table('b', { fills: 1 })])
    const onMySql = await check(sql)
    expect(counted(onMySql)).toEqual({ insert: 1 })
    expect(onMySql.tables).toEqual([table('c', { fills: 1 })])
  })

  it('has the first line of a mariadb-dump read past: the statement is the one after it', async () => {
    const sql = '/*M!999999\\- enable the sandbox mode */\nUSE other;\nINSERT INTO t VALUES (1);'
    const result = await check(sql, { mariadb: true })
    expect(counted(result)).toEqual({ use: 1, insert: 1 })
    expect(result.leaves.first.map(({ n, kind, database }) => [n, kind, database])).toEqual([
      [1, 'use', 'other'],
    ])
  })
})

describe('a comment that runs by the server’s version', () => {
  const HIDDEN = "/*!99999 x */ DROP DATABASE other; /*!99999 x */ XA START 'a';"

  it('hides nothing after it when the server leaves it out', async () => {
    const result = await check(HIDDEN)
    expect(counted(result)).toEqual({ 'drop-database': 1, xa: 1 })
    expect(result.leaves.first.map(({ n, kind, database }) => [n, kind, database])).toEqual([
      [1, 'drop-database', 'other'],
    ])
    expect(result.refused.first.map((refusal) => refusal.n)).toEqual([2])
  })

  it('is code on the server whose version it names, or a later one', async () => {
    const sql = '/*!80403 DROP TABLE a */; /*!80404 DROP TABLE b */ DROP TABLE c;'
    expect((await check(sql)).tables.map((t) => t.name)).toEqual(['a', 'c'])
    expect((await check(sql, { version: '8.4.4' })).tables.map((t) => t.name)).toEqual(['a', 'b'])
    expect((await check(sql, { version: '8.0.40' })).tables.map((t) => t.name)).toEqual(['c'])
  })

  it('sets no sql_mode when the server leaves it out', async () => {
    const probe = `INSERT INTO a VALUES ('it\\'s; one');`
    const mysql = await check(`/*!99999 SET sql_mode = 'NO_BACKSLASH_ESCAPES' */;\n${probe}`)
    expect(mysql).toMatchObject({ ...NOTHING, statements: 2 })
    // What MySQL 5.7 and later mark as theirs, MariaDB leaves out.
    const mariadb = await check(`/*!50717 SET sql_mode = 'NO_BACKSLASH_ESCAPES' */;\n${probe}`, {
      mariadb: true,
    })
    expect(mariadb).toMatchObject({ ...NOTHING, statements: 2 })
    // MySQL runs it, and the probe is then cut at its first semicolon.
    const set = await check(`/*!50717 SET sql_mode = 'NO_BACKSLASH_ESCAPES' */;\n${probe}`)
    expect(set.stopped).toMatchObject({ n: 3 })
  })

  it('is left out under every mode the file sets, too', async () => {
    const result = await check(`SET sql_mode = 'ANSI_QUOTES';\n${HIDDEN}`)
    expect(counted(result)).toEqual({ set: 1, 'drop-database': 1, xa: 1 })
  })

  it('is read as code when the server’s version can’t be read', async () => {
    const result = await check(HIDDEN, { version: 'unknown' })
    expect(counted(result)).toEqual({ other: 2 })
  })
})

describe('the tables a file names', () => {
  it('are counted by what is done to each: made, dropped, filled, changed', async () => {
    const result = await check(`
      CREATE TABLE a (id int); CREATE VIEW v AS SELECT 1;
      DROP TABLE IF EXISTS b; DROP VIEW v;
      INSERT INTO a VALUES (1); REPLACE INTO a VALUES (1); INSERT INTO b VALUES (1);
      ALTER TABLE a ADD c int; TRUNCATE TABLE a; UPDATE a SET c = 1; DELETE FROM a;
      LOCK TABLES c WRITE; UNLOCK TABLES;
    `)
    expect(result.tables).toEqual([
      table('a', { creates: 1, fills: 2, changes: 4 }),
      table('v', { creates: 1, drops: 1 }),
      table('b', { drops: 1, fills: 1 }),
    ])
  })

  it('count an index made or dropped as a change of the table it is on', async () => {
    const result = await check(`
      CREATE TABLE a (id int); CREATE INDEX i ON a (id); DROP INDEX i ON shop.a;
      CREATE UNIQUE INDEX j ON other.b (c);
    `)
    expect(counted(result)).toEqual({ 'create-table': 1, 'create-index': 2, 'drop-index': 1 })
    expect(result.tables).toEqual([
      table('a', { creates: 1, changes: 2 }),
      { ...table('b', { changes: 1 }), database: 'other' },
    ])
  })

  it('are one table whether or not the statement says the chosen database', async () => {
    const result = await check('INSERT INTO t VALUES (1); INSERT INTO shop.t VALUES (2);')
    expect(result.tables).toEqual([table('t', { fills: 2 })])
    expect(result.leaves.total).toBe(0)
  })

  it('are told apart by the database they are in, and by case', async () => {
    const result = await check(
      'INSERT INTO t VALUES (1); INSERT INTO T VALUES (1); INSERT INTO other.t VALUES (1);',
    )
    expect(result.tables).toEqual([
      table('t', { fills: 1 }),
      table('T', { fills: 1 }),
      { ...table('t', { fills: 1 }), database: 'other' },
    ])
  })

  it('are in the database a USE selected, until another does', async () => {
    const result = await check(`
      INSERT INTO t VALUES (1);
      USE other; INSERT INTO t VALUES (2); INSERT INTO shop.t VALUES (3);
      USE shop; INSERT INTO t VALUES (4);
    `)
    expect(result.tables).toEqual([
      table('t', { fills: 3 }),
      { ...table('t', { fills: 1 }), database: 'other' },
    ])
  })

  it('can have a name that every object has', async () => {
    const names = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']
    const sql = names.map(
      (name) => `CREATE TABLE ${name} (id int); INSERT INTO \`${name}\` VALUES (1);`,
    )
    const result = await check(sql.join('\n'))
    expect(result.tables).toEqual(names.map((name) => table(name, { creates: 1, fills: 1 })))
    const elsewhere = await check(
      names.map((name) => `INSERT INTO ${name}.${name} VALUES (1);`).join(''),
    )
    expect(elsewhere.tables).toEqual(
      names.map((name) => ({ ...table(name, { fills: 1 }), database: name })),
    )
  })

  it('are not mixed up when a name holds what would part a database from its table', async () => {
    const result = await check(
      'INSERT INTO `a`.`b.c` VALUES (1); INSERT INTO `a.b`.`c` VALUES (1); INSERT INTO `a.b.c` VALUES (1);',
    )
    expect(result.tables).toEqual([
      { ...table('b.c', { fills: 1 }), database: 'a' },
      { ...table('c', { fills: 1 }), database: 'a.b' },
      table('a.b.c', { fills: 1 }),
    ])
  })

  it('are listed up to 10,000: past that they are counted, and their statements still are', async () => {
    const sql: string[] = []
    for (let i = 0; i < 10_050; i += 1) sql.push(`CREATE TABLE t${i} (id int);`)
    sql.push(
      'INSERT INTO t0 VALUES (1); INSERT INTO t10049 VALUES (1); INSERT INTO t10049 VALUES (2);',
    )
    const result = await check(sql.join('\n'))
    expect(result.tables).toHaveLength(10_000)
    expect(result.tables[0]).toEqual(table('t0', { creates: 1, fills: 1 }))
    expect(result.tables[9_999]).toEqual(table('t9999', { creates: 1 }))
    // Every time one of them is named, not once a table.
    expect(result.tablesUnlisted).toBe(52)
    expect(counted(result)).toEqual({ 'create-table': 10_050, insert: 3 })
  })
})

describe('text from the file that a check gives back', () => {
  it('has what can’t be seen, or turns the line around, replaced', async () => {
    const result = await check(
      "CREATE TABLE `wp_\u202eposts\u200b` (id int);\nUSE `sh\u0000op\u009b`;\nXA START 'a\u2066b';",
    )
    expect(result.tables).toEqual([table('wp_\ufffdposts\ufffd', { creates: 1 })])
    expect(result.leaves.first).toEqual([
      { n: 2, line: 2, kind: 'use', database: 'sh\ufffdop\ufffd', head: 'USE `sh\ufffdop\ufffd`' },
    ])
    // Nowhere in what it gives back to show, the refusal's own words included. The readings
    // keep the database as the server will name it, to be compared with what it says: they are
    // never shown as they are (see rereadLine).
    const { readings, ...shownParts } = result
    const all = held(shownParts).join(' ')
    for (const hidden of ['\u202e', '\u200b', '\u0000', '\u009b', '\u2066'])
      expect(all).not.toContain(hidden)
    expect(readings.map(({ from, database }) => [from, database])).toEqual([
      [1, 'shop'],
      [3, 'sh\u0000op\u009b'],
    ])
  })

  it('has a table’s database cleaned as its name is', async () => {
    const result = await check('INSERT INTO `o\u202eth`.`t\u200b` VALUES (1);')
    expect(result.tables).toEqual([{ ...table('t\ufffd', { fills: 1 }), database: 'o\ufffdth' }])
    expect(result.leaves.first[0]).toMatchObject({ database: 'o\ufffdth' })
  })

  it('counts two names that show the same as one table', async () => {
    const result = await check(
      'INSERT INTO `a\u200bb` VALUES (1); INSERT INTO `a\u200cb` VALUES (1);',
    )
    expect(result.tables).toEqual([table('a\ufffdb', { fills: 2 })])
  })

  it('is the start of a statement, 80 characters of it, on one line', async () => {
    const result = await check(`USE other;\nDROP DATABASE\n\tother /* ${'x'.repeat(5_000)} */;`)
    expect(result.leaves.first.map((place) => place.head)).toEqual([
      'USE other',
      `DROP DATABASE  other /* ${'x'.repeat(56)}…`,
    ])
  })
})

describe('the statements that leave the chosen database', () => {
  it('are every USE, and every CREATE, DROP and ALTER DATABASE, with number and line', async () => {
    const result = await check(`CREATE DATABASE IF NOT EXISTS \`other\`;
USE \`other\`;
CREATE TABLE t (id int);

DROP SCHEMA old;
ALTER DATABASE \`other\` CHARACTER SET utf8mb4;
USE shop;
`)
    expect(result.leaves).toEqual({
      total: 5,
      first: [
        {
          n: 1,
          line: 1,
          kind: 'create-database',
          database: 'other',
          head: 'CREATE DATABASE IF NOT EXISTS `other`',
        },
        { n: 2, line: 2, kind: 'use', database: 'other', head: 'USE `other`' },
        { n: 4, line: 5, kind: 'drop-database', database: 'old', head: 'DROP SCHEMA old' },
        {
          n: 5,
          line: 6,
          kind: 'alter-database',
          database: 'other',
          head: 'ALTER DATABASE `other` CHARACTER SET utf8mb4',
        },
        // The chosen one too: what it selects is for whoever ticks it to see.
        { n: 6, line: 7, kind: 'use', database: 'shop', head: 'USE shop' },
      ],
    })
  })

  it('are an ALTER DATABASE that names the chosen database, or none', async () => {
    const result = await check(
      'ALTER DATABASE shop CHARACTER SET utf8mb4;\nALTER DATABASE COLLATE x;',
    )
    expect(result.leaves.first).toEqual([
      {
        n: 1,
        line: 1,
        kind: 'alter-database',
        database: 'shop',
        head: 'ALTER DATABASE shop CHARACTER SET utf8mb4',
      },
      { n: 2, line: 2, kind: 'alter-database', head: 'ALTER DATABASE COLLATE x' },
    ])
  })

  it('are those that name a table, or what they make, in another database', async () => {
    const result = await check(`INSERT INTO other.t VALUES (1);
INSERT INTO shop.t VALUES (1);
CREATE TABLE \`other\`.\`t\` (id int);
DROP TABLE Shop.t;
CREATE PROCEDURE other.p() SELECT 1;
CREATE DEFINER=root@localhost TRIGGER other.g BEFORE INSERT ON t FOR EACH ROW SET @a = 1;
LOCK TABLES other.t WRITE;
INSERT INTO t VALUES (1);
`)
    expect(result.leaves.total).toBe(6)
    expect(
      result.leaves.first.map(({ n, line, kind, database }) => [n, line, kind, database]),
    ).toEqual([
      [1, 1, 'insert', 'other'],
      [3, 3, 'create-table', 'other'],
      // Another database on a server that tells names apart by case.
      [4, 4, 'drop-table', 'Shop'],
      [5, 5, 'create-procedure', 'other'],
      [6, 6, 'create-trigger', 'other'],
      [7, 7, 'lock-tables', 'other'],
    ])
  })

  it('are those that name another database further on: in a list, or as where a table goes', async () => {
    const statements = [
      'DROP TABLE IF EXISTS t, other.users',
      'DROP VIEW v, other.v',
      'DROP TRIGGER other.g',
      'DROP PROCEDURE IF EXISTS other.p',
      'DROP FUNCTION other.f',
      'DROP EVENT other.e',
      'DROP INDEX i ON other.t',
      'RENAME TABLE t TO other.t',
      'ALTER TABLE t RENAME TO other.t',
      'ALTER TABLE t EXCHANGE PARTITION p WITH TABLE other.t',
      'ALTER DEFINER=root@localhost VIEW other.v AS SELECT 1',
      'ALTER EVENT e RENAME TO other.e',
      'CREATE INDEX i ON other.t (c)',
      'CALL other.p()',
      'LOCK TABLES t WRITE, other.t READ',
      'UPDATE t JOIN other.t AS o ON t.id = o.id SET o.a = 1',
      'DELETE t, o FROM t JOIN other.t AS o ON t.id = o.id',
      'OPTIMIZE TABLE t, other.t',
      "LOAD DATA INFILE 'f' INTO TABLE other.t",
    ]
    const result = await check(`${statements.join(';\n')};`)
    expect(result.statements).toBe(statements.length)
    expect(result.leaves.total).toBe(statements.length)
    expect(result.leaves.first.map(({ n, line, database }) => [n, line, database])).toEqual(
      statements.map((_, i) => [i + 1, i + 1, 'other']),
    )
    expect(result.leaves.first.map((entry) => entry.head)).toEqual(statements)
  })

  it('are none of those when every database they name is the chosen one', async () => {
    const result = await check(`
      DROP TABLE IF EXISTS t, shop.users; RENAME TABLE shop.t TO shop.u; CALL shop.p();
      ALTER TABLE t RENAME TO shop.t; CREATE INDEX i ON shop.t (c); DROP TRIGGER shop.g;
      LOCK TABLES shop.t WRITE, shop.u READ; UPDATE t JOIN shop.u ON t.id = u.id SET u.a = 1;
    `)
    expect(result.statements).toBe(8)
    expect(result.leaves.total).toBe(0)
  })

  it('say the first database a statement names that isn’t the chosen one', async () => {
    const result = await check(
      'DROP TABLE shop.a, `fa\u202er`.b, other.c;\nRENAME TABLE shop.a TO shop.b, shop.c TO other.c;',
    )
    expect(result.leaves.first.map(({ n, kind, database }) => [n, kind, database])).toEqual([
      [1, 'drop-table', 'fa\ufffdr'],
      [2, 'other', 'other'],
    ])
    // Its first table is still the one that is counted, in the database it names.
    expect(result.tables).toEqual([table('a', { drops: 1 })])
  })

  it('are told by any database a statement names, wherever in its list', async () => {
    const many = Array.from({ length: 20 }, (_, i) => `shop.t${i}`).join(', ')
    expect((await check(`DROP TABLE ${many}, other.t;`)).leaves.total).toBe(1)
    expect((await check(`DROP TABLE ${many};`)).leaves.total).toBe(0)
    // The chosen one named first among the others doesn't stand in the way of the next.
    expect((await check('DROP TABLE t, shop.a, shop.b, other.t;')).leaves.first).toMatchObject([
      { n: 1, database: 'other' },
    ])
  })

  it('are not the statements after a USE: that one is the statement to tick', async () => {
    const result = await check('USE other; INSERT INTO t VALUES (1); CREATE TABLE u (id int);')
    expect(result.leaves.first.map((place) => place.n)).toEqual([1])
  })

  it('are read on MariaDB from the statement after FOR of a SET STATEMENT, which is what runs', async () => {
    const statements = [
      'SET STATEMENT max_statement_time=0 FOR DROP TABLE other.victim',
      'SET STATEMENT max_statement_time=0 FOR DROP DATABASE other',
      'SET STATEMENT a = 1 FOR SET STATEMENT b = 2 FOR CREATE TABLE other.t (n int)',
      'SET STATEMENT max_statement_time=0 FOR USE other',
      'DROP TABLE t',
    ]
    const result = await check(`${statements.join(';\n')};`, { mariadb: true })
    expect(counted(result)).toEqual({
      'drop-table': 2,
      'drop-database': 1,
      'create-table': 1,
      use: 1,
    })
    expect(
      result.leaves.first.map(({ n, kind, database, head }) => [n, kind, database, head]),
    ).toEqual([
      [1, 'drop-table', 'other', statements[0]],
      [2, 'drop-database', 'other', statements[1]],
      [3, 'create-table', 'other', statements[2]],
      [4, 'use', 'other', statements[3]],
    ])
    // The USE after FOR selected the database the last DROP goes to.
    expect(result.tables).toContainEqual({
      ...table('t', { creates: 1, drops: 1 }),
      database: 'other',
    })
    expect(result.readings.map(({ from, database }) => [from, database])).toEqual([
      [1, 'shop'],
      [5, 'other'],
    ])
  })

  it('are none of a SET STATEMENT on MySQL, which refuses it and runs nothing', async () => {
    const result = await check('SET STATEMENT max_statement_time=0 FOR DROP TABLE other.victim;')
    expect(counted(result)).toEqual({ set: 1 })
    expect(result.leaves.total).toBe(0)
  })

  it('are an UPDATE or a DELETE after WITH in another database', async () => {
    const statements = [
      'WITH c AS (SELECT 1 AS id) UPDATE other.t JOIN c ON t.id = c.id SET t.a = 1',
      'WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3), d AS (SELECT 2) DELETE FROM other.t WHERE id IN (SELECT n FROM c)',
      'WITH c AS (SELECT * FROM other.t) SELECT * FROM c',
    ]
    const result = await check(`${statements.join(';\n')};`)
    expect(counted(result)).toEqual({ update: 1, delete: 1, other: 1 })
    expect(result.leaves.first.map(({ n, kind, database }) => [n, kind, database])).toEqual([
      [1, 'update', 'other'],
      [2, 'delete', 'other'],
    ])
  })

  it('are listed up to the first 100, and all counted', async () => {
    const result = await check('USE a;\nINSERT INTO b.t VALUES (1);\n'.repeat(75))
    expect(result.leaves.total).toBe(150)
    expect(result.leaves.first).toHaveLength(100)
    expect(result.leaves.first[99]).toMatchObject({ n: 100, line: 100, kind: 'insert' })
  })

  it('have a name too long to be a database’s left out', async () => {
    const result = await check(`USE \`${'x'.repeat(100_000)}\`; INSERT INTO t VALUES (1);`)
    expect(result.leaves.first).toEqual([
      { n: 1, line: 1, kind: 'use', head: `USE \`${'x'.repeat(75)}…` },
    ])
    // No server selects that: the table after it is where the one before it was.
    expect(result.tables).toEqual([table('t', { fills: 1 })])
  })
})

describe('what a check refuses', () => {
  it('is a statement over the size limit, with its number and line, where the reading stops', async () => {
    const sql = `SELECT 1;\nSELECT 2;\n\nINSERT INTO t VALUES ('${'x'.repeat(200)}');\nSELECT 3;`
    const result = await check(sql, { limits: { statementBytes: 100 } })
    expect(result.stopped).toEqual({
      n: 3,
      line: 4,
      message: 'Statement 3, which starts on line 4, is longer than 100 bytes.',
    })
    expect(result.statements).toBe(2)
    expect(result.refused.total).toBe(0)
  })

  it('is the limit it was given, in bytes of UTF-8', async () => {
    const sql = `INSERT INTO t VALUES ('${'é'.repeat(40)}')`
    expect(new TextEncoder().encode(sql).byteLength).toBe(105)
    expect((await check(sql, { limits: { statementBytes: 105 } })).stopped).toBeNull()
    expect((await check(sql, { limits: { statementBytes: 104 } })).stopped).toMatchObject({ n: 1 })
  })

  it('is every XA statement, with number and line, and the rest is read on', async () => {
    const result = await check(`XA START 'x';
INSERT INTO t VALUES (1);
xa end 'x';
/*!50000 XA PREPARE 'x' */;
XA COMMIT 'x';
SELECT 1;
`)
    expect(result.refused).toEqual({
      total: 4,
      first: [1, 3, 4, 5].map((n) => ({
        n,
        line: n,
        message: `Statement ${n}, which starts on line ${n}, is an XA statement: an import doesn’t run XA transactions.`,
      })),
    })
    expect(result.stopped).toBeNull()
    expect(result.statements).toBe(6)
    expect(counted(result)).toEqual({ xa: 4, insert: 1, other: 1 })
  })

  it('is listed up to the first 100, and all counted', async () => {
    const result = await check("XA START 'x';\n".repeat(150))
    expect(result.refused.total).toBe(150)
    expect(result.refused.first).toHaveLength(100)
    expect(result.refused.first[99]).toMatchObject({ n: 100, line: 100 })
  })

  it('is a string that never ends, with the line that opened it', async () => {
    const result = await check("SELECT 1;\nINSERT INTO t VALUES\n('abc);\nSELECT 2;\n")
    expect(result.stopped).toEqual({
      n: 2,
      line: 3,
      message: 'The file ends inside a string that starts on line 3.',
    })
    expect(result.statements).toBe(1)
  })

  it('is a comment or a quoted name that never ends', async () => {
    expect((await check('SELECT 1;\n/* no end')).stopped).toEqual({
      n: 2,
      line: 2,
      message: 'The file ends inside a comment that starts on line 2.',
    })
    expect((await check('SELECT 1; DROP TABLE `t')).stopped).toMatchObject({
      n: 2,
      message: 'The file ends inside a quoted name that starts on line 1.',
    })
  })

  it('is a DELIMITER line the splitter can’t follow', async () => {
    expect((await check('SELECT 1;\nDELIMITER\nSELECT 2;')).stopped).toEqual({
      n: 2,
      line: 2,
      message: 'Line 2: DELIMITER has nothing after it to end statements with.',
    })
  })

  /** A file of this text, then one byte that is no text, then more text. */
  const broken = (before: string, after = "');\nSELECT 2;") =>
    new Blob([new TextEncoder().encode(before), new Uint8Array([0xff]), after])
  const notUtf8 = (offset: number, line: number, n: number) => ({
    n,
    line,
    offset,
    message: `The file isn’t UTF-8: what is at byte offset ${offset.toLocaleString('en')} can’t be read as text. It is on line ${line}, in or just before statement ${n}.`,
  })

  it('is text that isn’t UTF-8, with the statement it is in, its line and the byte it is at', async () => {
    const before = `SELECT 1;\nINSERT INTO t VALUES ('${'x'.repeat(100_000)}`
    const result = await checkImport(fileText(broken(before)), options())
    expect(result.stopped).toEqual(notUtf8(before.length, 2, 2))
    expect(result.statements).toBe(1)
  })

  it('counts the statements before that byte in the same piece of the file', async () => {
    const before = `${'SELECT 1;\n'.repeat(50)}INSERT INTO t VALUES ('`
    // One chunk, as a file gives it: the byte is in its 51st statement, on its 51st line.
    const file = new Blob([await broken(before).arrayBuffer()])
    const result = await checkImport(fileText(file), options())
    expect(result.stopped).toEqual(notUtf8(523, 51, 51))
    expect(result.statements).toBe(50)
    expect(result.kinds.other).toBe(50)
    // What it read is the text before the byte, all of it.
    expect(result.bytes).toBe(523)
  })

  it('says the line that byte is on, not the one its statement starts on', async () => {
    const before = "SELECT 1;\n\nINSERT INTO t VALUES\n(1, 'a'),\n(2, 'caf"
    const result = await checkImport(fileText(broken(before)), options())
    expect(result.stopped).toEqual(notUtf8(before.length, 5, 2))
    // In a comment between two statements, the statement is the one that would come next.
    const between = 'SELECT 1;\nSELECT 2;\n-- caf'
    const commented = await checkImport(fileText(broken(between, '\nSELECT 3;')), options())
    expect(commented.stopped).toEqual(notUtf8(between.length, 3, 3))
    expect(commented.statements).toBe(2)
  })

  it('counts the statements a long one was waiting in front of, when the file breaks off', async () => {
    // The long statement's end, and ten statements after it, come in a piece that is not read
    // until as much again has come: here it never does.
    const before = `INSERT INTO t VALUES ('${'x'.repeat(100_000)}');\n${'USE other;\n'.repeat(10)}SELECT '`
    const result = await checkImport(fileText(broken(before)), options())
    expect(result.stopped).toEqual(notUtf8(before.length, 12, 12))
    expect(result.statements).toBe(11)
    expect(result.leaves.total).toBe(10)
    expect(result.bytes).toBe(before.length)
  })

  it('says what stops the reading before that byte, when the text before it can’t be read on', async () => {
    const before = `INSERT INTO t VALUES ('${'x'.repeat(100_000)}');\nDELIMITER\nSELECT '`
    const result = await checkImport(fileText(broken(before)), options())
    expect(result.stopped).toEqual({
      n: 2,
      line: 2,
      message: 'Line 2: DELIMITER has nothing after it to end statements with.',
    })
    expect(result.statements).toBe(1)
  })

  it('is a .gz that is damaged, where the reading stops', async () => {
    const { gzipSync } = await import('node:zlib')
    const gz = gzipSync(
      `SELECT 1;\nINSERT INTO t VALUES ('${'x'.repeat(100_000)}');\n${'SELECT 2;\n'.repeat(20_000)}`,
    )
    const result = await checkImport(
      fileText(new Blob([gz.subarray(0, gz.byteLength - 12)])),
      options(),
    )
    expect(result.stopped).toEqual({
      // Every statement of the text that did unpack is counted: the next is where it stops.
      n: result.statements + 1,
      message: 'This .gz can’t be read: it is damaged, cut short, or several gzip files joined.',
    })
    expect(result.statements).toBeGreaterThan(2)
    expect(result.kinds.other).toBe(result.statements - 1)
  })

  it('is not an error of another kind: that one is passed on', async () => {
    const gone = new DOMException('The file could not be read.', 'NotReadableError')
    async function* failing(): AsyncGenerator<string, void, void> {
      yield 'SELECT 1;'
      throw gone
    }
    await expect(checkImport(failing(), options())).rejects.toBe(gone)
  })
})

describe('a file that changes how its strings are read', () => {
  it('is split under NO_BACKSLASH_ESCAPES from the SET that turns it on', async () => {
    const result = await check(`
      INSERT INTO a VALUES ('it\\'s; one');
      SET sql_mode = 'NO_BACKSLASH_ESCAPES';
      INSERT INTO b VALUES ('C:\\'); INSERT INTO c VALUES ('D:\\');
    `)
    expect(result).toMatchObject(NOTHING)
    expect(result.statements).toBe(4)
    expect(result.tables.map((t) => t.name)).toEqual(['a', 'b', 'c'])
  })

  it('is split under ANSI_QUOTES from the SET that turns it on', async () => {
    const result = await check(`
      INSERT INTO a VALUES ("a\\"; b");
      SET SESSION sql_mode = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES';
      INSERT INTO "b\\" VALUES ('C:\\'); INSERT INTO "c;d" VALUES (1);
    `)
    expect(result).toMatchObject(NOTHING)
    expect(result.statements).toBe(4)
    expect(result.tables.map((t) => t.name)).toEqual(['a', 'b\\', 'c;d'])
  })

  it('is split under each mode in turn, and under the first again when the file sets it back', async () => {
    const sql = `
      SET @old = @@sql_mode;
      INSERT INTO a VALUES ('it\\'s; one');
      /*!40101 SET sql_mode = 'NO_BACKSLASH_ESCAPES' */;
      INSERT INTO b VALUES ('C:\\'); INSERT INTO c VALUES ("D:\\");
      SET @@sql_mode := "ANSI_QUOTES";
      INSERT INTO "d;e" VALUES ('it\\'s; two');
      SET sql_mode = @old;
      INSERT INTO f VALUES ("it\\"s; three"), ('it\\'s; four');
    `
    const result = await check(sql)
    expect(result).toMatchObject(NOTHING)
    expect(result.statements).toBe(9)
    expect(result.tables.map((t) => t.name)).toEqual(['a', 'b', 'c', 'd;e', 'f'])
    // The mode is changed between two statements wherever the text was cut.
    for (const size of [1, 3, 50]) {
      expect(await checkImport(pieces(sql, size), options()), `${size}`).toEqual(result)
    }
  })

  it('starts under the mode the session has', async () => {
    const sql = `INSERT INTO a VALUES ('C:\\'); INSERT INTO "b;c" VALUES (1);`
    const under = async (mode: SplitMode) => {
      const result = await check(sql, { mode })
      return [result.statements, result.tables.map((t) => t.name), result.stopped?.n ?? null]
    }
    expect(await under({ noBackslashEscapes: true, ansiQuotes: true })).toEqual([
      2,
      ['a', 'b;c'],
      null,
    ])
    // In double quotes that is a string, and no table's name.
    expect(await under(NO_ESCAPES)).toEqual([2, ['a'], null])
    // The backslash takes the quote with it, and the string never ends.
    expect(await under(ANSI)).toEqual([0, [], 1])
    expect(await under(PLAIN)).toEqual([0, [], 1])
  })

  it.each([
    ["SET sql_mode = ''", PLAIN],
    ["SET sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'", PLAIN],
    ["SET sql_mode = 'no_backslash_escapes'", NO_ESCAPES],
    ["SET sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET sql_mode = 'PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE'", ANSI],
    ["SET sql_mode = 'ANSI'", ANSI],
    ["SET sql_mode = 'TRADITIONAL'", PLAIN],
    ["SET sql_mode = 'TIME_TRUNCATE_FRACTIONAL,ansi'", ANSI],
    ["SET @@session.sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET @@local.sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET LOCAL sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET `SQL_MODE` = 'ANSI_QUOTES'", ANSI],
    ["SET @@`sql_mode` = 'ANSI_QUOTES'", ANSI],
    ["SET@@sql_mode='ANSI_QUOTES'", ANSI],
    ["SET NAMES utf8mb4, sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET @a = CONCAT('x', ',', (SELECT 1)), sql_mode = 'ANSI_QUOTES', @b = 2", ANSI],
    ["SET sql_mode = 'NO_BACKSLASH_ESCAPES', sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET GLOBAL max_connections = 5, SESSION sql_mode = 'ANSI_QUOTES'", ANSI],
    ["SET sql_mode = 'ANSI_QUOTES' /* for what follows */", ANSI],
    ["SET sql_mode /* how strings are read */ = /*!40101 'ANSI_QUOTES' */", ANSI],
    // Not the session's, or not for longer than the statement itself.
    ["SET GLOBAL sql_mode = 'ANSI_QUOTES'", PLAIN],
    ["SET @@global.sql_mode = 'ANSI_QUOTES'", PLAIN],
    ["SET PERSIST sql_mode = 'ANSI_QUOTES'", PLAIN],
    ["SET GLOBAL max_connections = 5, sql_mode = 'ANSI_QUOTES'", PLAIN],
    ["SET STATEMENT sql_mode = 'ANSI_QUOTES' FOR SELECT 1", PLAIN],
    [
      "SET STATEMENT sort_buffer_size = 1, sql_mode = 'ANSI_QUOTES', join_buffer_size = 1 FOR SELECT 1",
      PLAIN,
    ],
    // Not sql_mode at all.
    ["SET @sql_mode = 'ANSI_QUOTES'", PLAIN],
    ["SET @a = 'sql_mode', @b = 'ANSI_QUOTES'", PLAIN],
    ["SET sql_mode2 = 'ANSI_QUOTES'", PLAIN],
    ["SET sqlémode = 'ANSI_QUOTES'", PLAIN],
    ["SET my.sql_mode = 'ANSI_QUOTES'", PLAIN],
    ['SET sql_mode = @@sql_mode', PLAIN],
    // A comparison inside brackets, and no assignment.
    ["SET @a = IF(@b, @@sql_mode = 'ANSI_QUOTES', 0)", PLAIN],
    ['SET sql_mode = @@SESSION.sql_mode', PLAIN],
  ] as const)('reads %s', async (set, expected) => {
    // What follows is cut in other places under each of the three modes.
    const probe = `INSERT INTO plain VALUES ('\\'; x'); INSERT INTO "ansi;" VALUES (1); INSERT INTO escapes VALUES ('\\');`
    const result = await check(`${set};\n${probe}`)
    expect(result.modeUnread.total).toBe(0)
    const under = (mode: SplitMode) => check(`SELECT 1;\n${probe}`, { mode })
    const { statements, tables, stopped } = await under(expected)
    expect([result.statements, result.tables, result.stopped]).toEqual([
      statements,
      tables,
      stopped,
    ])
  })

  it.each([
    'SET sql_mode = 4',
    "SET sql_mode = '4'",
    // MySQL 8 knows these no more: the SET fails there, and the mode stays what it was.
    "SET sql_mode = 'ORACLE'",
    "SET sql_mode = 'MSSQL'",
    "SET sql_mode = 'POSTGRESQL'",
    "SET sql_mode = 'DB2'",
    "SET sql_mode = 'MAXDB'",
    "SET sql_mode = 'NO_AUTO_CREATE_USER'",
    "SET sql_mode = 'ANSI_QUOTES,NO_TABLE_OPTIONS'",
    "SET sql_mode = 'TIME_ROUND_FRACTIONAL'",
    // Nor any server these.
    "SET sql_mode = 'ANSI_QUOTE'",
    "SET sql_mode = 'ANSI_QUOTES,NOT_A_MODE'",
    "SET sql_mode = 'NOT_A_MODE,NO_BACKSLASH_ESCAPES'",
    "SET sql_mode = 'ANſI'",
    "SET sql_mode = 'constructor'",
    "SET sql_mode = '__proto__'",
    // Not SETs, and they may set it: by the text they run, or in their block.
    "EXECUTE IMMEDIATE 'SET sql_mode=''ANSI_QUOTES'''",
    "PREPARE s FROM 'SET sql_mode = ?'",
    "SET STATEMENT max_statement_time = 5 FOR EXECUTE IMMEDIATE 'SET sql_mode=''ANSI_QUOTES'''",
    "SET STATEMENT max_statement_time = 5 FOR SET sql_mode = 'ANSI_QUOTES'",
    'SET sql_mode = DEFAULT',
    'SET sql_mode = @unknown',
    'SET sql_mode = @@global.sql_mode',
    "SET sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')",
    "SET sql_mode = 'ANSI' '_QUOTES'",
    "SET sql_mode = _utf8mb4'ANSI_QUOTES'",
    "SET sql_mode = ('ANSI_QUOTES')",
    "SET sql_mode = 'ANSI\\_QUOTES'",
    "SET sql_mode = 'ANSI''QUOTES'",
    "SET sql_mode = ' ANSI_QUOTES'",
    "SET sql_mode = 'ANSI_QUOTES,'",
    "SET sql_mode = 'ANSI_QUOTES', sql_mode = @x",
    `SET sql_mode = '${'A,'.repeat(1_000)}A'`,
    "SET sql_modé = 'ANSI_QUOTES'",
  ])('says so when it can’t tell what %s sets, and reads on as before', async (set) => {
    const result = await check(`SELECT 1;\n${set};\nINSERT INTO a VALUES ('it\\'s; one');`)
    expect(result.modeUnread).toEqual({
      total: 1,
      first: [{ n: 2, line: 2, head: set.length > 80 ? `${set.slice(0, 80)}…` : set }],
    })
    expect(result.statements).toBe(3)
    expect(result.stopped).toBeNull()
  })

  it.each([
    ["SET sql_mode = 'ORACLE'", ANSI],
    ["SET sql_mode = 'MSSQL'", ANSI],
    ["SET sql_mode = 'POSTGRESQL'", ANSI],
    ["SET sql_mode = 'DB2'", ANSI],
    ["SET sql_mode = 'MAXDB'", ANSI],
    [
      "SET sql_mode = 'oracle,NO_BACKSLASH_ESCAPES'",
      { noBackslashEscapes: true, ansiQuotes: true },
    ],
    ["SET sql_mode = 'MYSQL323'", PLAIN],
    ["SET sql_mode = 'MYSQL40,NO_AUTO_CREATE_USER,NO_FIELD_OPTIONS,NO_KEY_OPTIONS'", PLAIN],
    ["SET sql_mode = 'EMPTY_STRING_IS_NULL,SIMULTANEOUS_ASSIGNMENT,TIME_ROUND_FRACTIONAL'", PLAIN],
    ["SET sql_mode = 'IGNORE_BAD_TABLE_OPTIONS,NO_TABLE_OPTIONS,ANSI'", ANSI],
  ] as const)(
    'reads %s on MariaDB, which knows modes that MySQL doesn’t',
    async (set, expected) => {
      const probe = `INSERT INTO plain VALUES ('\\'; x'); INSERT INTO "ansi;" VALUES (1); INSERT INTO escapes VALUES ('\\');`
      const result = await check(`${set};\n${probe}`, { mariadb: true })
      expect(result.modeUnread.total).toBe(0)
      const { statements, tables, stopped } = await check(`SELECT 1;\n${probe}`, {
        mariadb: true,
        mode: expected,
      })
      expect([result.statements, result.tables, result.stopped]).toEqual([
        statements,
        tables,
        stopped,
      ])
    },
  )

  it('can’t tell on MariaDB for a mode that only MySQL knows', async () => {
    const result = await check("SET sql_mode = 'TIME_TRUNCATE_FRACTIONAL,ANSI_QUOTES';", {
      mariadb: true,
    })
    expect(result.modeUnread.total).toBe(1)
  })

  it('doesn’t take a statement for one that may set sql_mode because its data has the word', async () => {
    const result = await check(`
      INSERT INTO notes VALUES ('about sql_mode');
      CREATE PROCEDURE p() SET sql_mode = 'ANSI_QUOTES';
      UPDATE notes SET body = 'SET sql_mode = 1';
      /*!99999 SET sql_mode = 'ANSI_QUOTES' */;
      SET STATEMENT sql_mode = 'ANSI_QUOTES' FOR SELECT 1;
      SET STATEMENT max_statement_time = 5 FOR INSERT INTO notes VALUES ('sql_mode');
    `)
    expect(result.statements).toBe(6)
    expect(result.modeUnread.total).toBe(0)
  })

  it('can’t tell for a block that names sql_mode', async () => {
    const result = await check(
      "DELIMITER //\nBEGIN NOT ATOMIC SET sql_mode = 'ANSI_QUOTES'; END//\nDELIMITER ;\nSELECT 1;",
      { mariadb: true },
    )
    expect(result.statements).toBe(2)
    expect(result.modeUnread.first.map((place) => place.n)).toEqual([1])
  })

  it('reads on under the old mode after a statement that isn’t a SET and may set it', async () => {
    const result = await check(
      "EXECUTE IMMEDIATE 'SET sql_mode=''ANSI_QUOTES''';\nINSERT INTO \"a;b\" VALUES (1);",
      { mariadb: true },
    )
    expect(result.modeUnread).toEqual({
      total: 1,
      first: [{ n: 1, line: 1, head: "EXECUTE IMMEDIATE 'SET sql_mode=''ANSI_QUOTES'''" }],
    })
    expect(result.tables).toEqual([])
  })

  it('takes text in double quotes for sql_mode’s value as a string, and as a name under ANSI_QUOTES, which sets it the same', async () => {
    const result = await check(
      'SET sql_mode = "ANSI_QUOTES"; SET sql_mode = "NO_BACKSLASH_ESCAPES"; SELECT 1;',
    )
    // The second is a name under the first's mode: both servers set the mode to its text.
    expect(result.modeUnread.total).toBe(0)
    expect(
      result.readings.map(({ from, ...mode }) => [from, mode.ansiQuotes, mode.noBackslashEscapes]),
    ).toEqual([
      [1, false, false],
      [2, true, false],
      [3, false, true],
    ])
  })

  it('knows the mode a variable kept, by its name in any case, until the variable is set anew', async () => {
    const restored = async (between: string) => {
      const result = await check(`
        SET @Saved.Mode = @@SESSION.sql_mode, sql_mode = 'NO_BACKSLASH_ESCAPES';
        ${between}
        SET sql_mode = @saved.mode;
        INSERT INTO a VALUES ('it\\'s; one');
      `)
      return { unread: result.modeUnread.total, stopped: result.stopped }
    }
    expect(await restored('')).toEqual({ unread: 0, stopped: null })
    expect(await restored('SET @other = 1;')).toEqual({ unread: 0, stopped: null })
    expect((await restored("SET @SAVED.MODE = 'ANSI';")).unread).toBe(1)
    expect((await restored('SET @saved.mode = @@global.sql_mode;')).unread).toBe(1)
    // What is kept is the mode before the statement, whatever else that statement sets.
    const kept = await check(`
      SET sql_mode = 'NO_BACKSLASH_ESCAPES', @was = @@sql_mode;
      SET sql_mode = @was;
      INSERT INTO a VALUES ('it\\'s; one');
    `)
    expect(kept).toMatchObject({ ...NOTHING, statements: 3 })
  })

  it('knows a variable in backticks or quotes as the same one', async () => {
    const result = await check(`
      SET @\`old mode\` = @@sql_mode; SET sql_mode = 'NO_BACKSLASH_ESCAPES'; SET sql_mode = @'Old Mode';
      INSERT INTO a VALUES ('it\\'s; one');
    `)
    expect(result).toMatchObject({ ...NOTHING, statements: 4 })
  })

  it('ends a bare variable’s name at a space: what follows makes the value something else', async () => {
    const result = await check(`
      SET @\`a b\` = @@sql_mode; SET sql_mode = 'NO_BACKSLASH_ESCAPES'; SET sql_mode = @a b;
    `)
    expect(result.modeUnread.first.map((place) => place.n)).toEqual([3])
  })

  it('knows a variable by its whole name, dots and what follows them included', async () => {
    const result = await check(`
      SET @old.mode = @@sql_mode; SET sql_mode = 'NO_BACKSLASH_ESCAPES'; SET sql_mode = @old.other;
    `)
    expect(result.modeUnread.first.map((place) => place.n)).toEqual([3])
  })

  it('gives a variable its new mode only after the statement: every value is worked out first', async () => {
    const result = await check(`
      SET @v = @@sql_mode;
      SET sql_mode = 'NO_BACKSLASH_ESCAPES';
      SET @v = @@sql_mode, sql_mode = @v;
      INSERT INTO a VALUES ('it\\'s; one');
      SET sql_mode = @v;
      INSERT INTO b VALUES ('C:\\'); INSERT INTO c VALUES (1);
    `)
    expect(result).toMatchObject({ ...NOTHING, statements: 7 })
    expect(result.tables.map((t) => t.name)).toEqual(['a', 'b', 'c'])
  })

  it('remembers no variable whose name is longer than a name can be', async () => {
    const long = 'v'.repeat(65)
    for (const name of [long, `\`${long}\``, 'v'.repeat(100_000)]) {
      const checker = new Checker(options())
      const result = await checker.read(
        pieces(`SET @${name} = @@sql_mode; SET sql_mode = @${name};`),
      )
      expect(result.modeUnread.total, name.slice(0, 70)).toBe(1)
      expect(retained(checker)).toBeLessThan(1_000)
    }
    const longest = 'v'.repeat(64)
    expect(
      (await check(`SET @${longest} = @@sql_mode; SET sql_mode = @${longest};`)).modeUnread.total,
    ).toBe(0)
  })

  it('keeps the modes of 16 variables, and can’t tell for one past those', async () => {
    const sets: string[] = []
    for (let i = 0; i < 20; i += 1) sets.push(`SET @v${i} = @@sql_mode;`)
    const restore = (i: number) => check(`${sets.join('\n')}\nSET sql_mode = @v${i};`)
    expect((await restore(15)).modeUnread.total).toBe(0)
    expect((await restore(16)).modeUnread.total).toBe(1)
    expect((await restore(19)).modeUnread.total).toBe(1)
  })

  it('lists the first 100 it can’t tell, and counts them all', async () => {
    const result = await check('SET sql_mode = DEFAULT;\n'.repeat(130))
    expect(result.modeUnread.total).toBe(130)
    expect(result.modeUnread.first).toHaveLength(100)
  })
})

describe('the statements an import will refuse unsent, for the character set the file set', () => {
  /** What the check says of them: where each is, and the set and the statement that set it. */
  const unsent = async (sql: string, given?: Partial<CheckOptions>) =>
    (await check(sql, given)).unsent.first.map(({ n, line, set, setBy }) => [n, line, set, setBy])

  it('are those with text beyond ASCII after the file sets gbk, named with where it set that', async () => {
    const result = await check(`INSERT INTO t VALUES ('中');
SET NAMES gbk;
INSERT INTO t VALUES ('plain');
INSERT INTO t VALUES ('中');
INSERT INTO t VALUES ('é');
`)
    expect(result.unsent).toEqual({
      total: 2,
      first: [
        { n: 4, line: 4, head: "INSERT INTO t VALUES ('中')", set: 'gbk', setBy: 2 },
        { n: 5, line: 5, head: "INSERT INTO t VALUES ('é')", set: 'gbk', setBy: 2 },
      ],
    })
    // A help and no guard: the import may start, and the server refuses each of them.
    expect(result.stopped).toBeNull()
    expect(result.refused.total).toBe(0)
  })

  it.each([
    ['SET NAMES big5', 'big5'],
    ["SET NAMES 'cp932' COLLATE cp932_bin", 'cp932'],
    ['SET NAMES `ujis`', 'ujis'],
    ['SET CHARACTER SET sjis', 'sjis'],
    ['SET CHARSET "eucjpms"', 'eucjpms'],
    ['SET character_set_client = gb18030', 'gb18030'],
    ["SET SESSION character_set_client = 'gb2312'", 'gb2312'],
    ['SET LOCAL character_set_client := euckr', 'euckr'],
    ['SET @@character_set_client = GBK', 'gbk'],
    ['SET @@session.Character_Set_Client = gbk', 'gbk'],
    ['SET @@LOCAL.character_set_client = gbk', 'gbk'],
    ['/*!40101 SET NAMES gbk */', 'gbk'],
    ["SET sql_mode = '', NAMES gbk", 'gbk'],
    ['SET time_zone = "+00:00", character_set_client = gbk', 'gbk'],
  ])('follow %s', async (set, name) => {
    expect(await unsent(`${set};\nSELECT 'ü';\n`)).toEqual([[2, 2, name, 1]])
  })

  it('are every one after the file sets swe7, ASCII too: the import sends none, not even a SET back', async () => {
    const result = await check(`SELECT 'ü';
SET NAMES swe7;
SELECT 1;
SET NAMES utf8mb4;
SELECT 'ü';
`)
    expect(result.unsent.total).toBe(3)
    expect(result.unsent.first.map(({ n, set, setBy }) => [n, set, setBy])).toEqual([
      [3, 'swe7', 2],
      [4, 'swe7', 2],
      [5, 'swe7', 2],
    ])
  })

  it('are none once the file sets a set back that reads as UTF-8 does, or the server’s own', async () => {
    for (const back of [
      'SET NAMES utf8mb4',
      'SET NAMES utf8',
      'SET NAMES latin1',
      "SET character_set_client = 'binary'",
      'SET CHARACTER SET cp1251',
      'SET NAMES DEFAULT',
      'SET character_set_client = DEFAULT',
    ]) {
      expect(await unsent(`SET NAMES gbk;\n${back};\nSELECT 'ü';\n`), back).toEqual([])
    }
  })

  it('stays after a SET of the session’s set that the import refuses: it is not sent, so nothing changes', async () => {
    // Under gbk the SET back holds text beyond ASCII itself.
    expect(await unsent(`SET NAMES gbk;\nSET NAMES utf8mb4 /* é */;\nSELECT 'ü';\n`)).toEqual([
      [2, 2, 'gbk', 1],
      [3, 3, 'gbk', 1],
    ])
  })

  it('stays after what the server refuses or changes nothing for the session by: no such set, the server’s own setting, one statement’s', async () => {
    for (const other of [
      'SET NAMES klingon',
      'SET NAMES utf16',
      'SET GLOBAL character_set_client = utf8mb4',
      'SET @@global.character_set_client = utf8mb4',
      'SET PERSIST character_set_client = utf8mb4',
      'SET character_set_results = utf8mb4',
      "SET character_set_client = CONCAT('utf8', 'mb4')",
      'SET character_set_client = @never_set',
      'SET STATEMENT character_set_client = utf8mb4 FOR SELECT 1',
    ]) {
      expect(await unsent(`SET NAMES gbk;\n${other};\nSELECT 'ü';\n`), other).toEqual([
        [3, 3, 'gbk', 1],
      ])
    }
  })

  it('are none after what sets it for another session or for one statement alone', async () => {
    for (const other of [
      'SET GLOBAL character_set_client = gbk',
      'SET @@global.character_set_client = gbk',
      'SET GLOBAL sql_mode = "", character_set_client = gbk',
      'SET STATEMENT character_set_client = gbk FOR SELECT 1',
      '/*!99999 SET NAMES gbk */',
    ]) {
      expect(await unsent(`${other};\nSELECT 'ü';\n`), other).toEqual([])
    }
    // A scope before a name counts for the names after it, until another says otherwise.
    expect(
      await unsent("SET GLOBAL sql_mode = '', SESSION character_set_client = gbk;\nSELECT 'ü';\n"),
    ).toEqual([[2, 2, 'gbk', 1]])
  })

  it('follow a set saved in a variable and set back from it, as mysqldump does around each table', async () => {
    const sql = `SET NAMES gbk;
/*!40101 SET @saved_cs_client = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
INSERT INTO t VALUES ('中');
/*!40101 SET character_set_client = @saved_cs_client */;
INSERT INTO t VALUES ('中');
SET @named = 'sjis', @other = 1;
SET character_set_client = @named;
INSERT INTO t VALUES ('中');
SET character_set_client = @other;
INSERT INTO t VALUES ('中');
`
    expect(await unsent(sql)).toEqual([
      [6, 6, 'gbk', 5],
      [9, 9, 'sjis', 8],
      // A variable given anything else sets nothing the server takes: the set stays.
      [11, 11, 'sjis', 8],
    ])
    // A saved set that read as UTF-8 does sets that back.
    expect(
      await unsent(
        "SET @saved = @@character_set_client;\nSET NAMES gbk;\nSET character_set_client = @saved;\nSELECT 'ü';\n",
      ),
    ).toEqual([])
  })

  it('follow the sets of 16 variables, and not of one past those', async () => {
    const sets: string[] = []
    for (let i = 0; i < 20; i += 1) sets.push(`SET @v${i} = 'gbk';`)
    const restore = (i: number) => unsent(`${sets.join('\n')}\nSET NAMES @v${i};\nSELECT 'ü';`)
    // SET NAMES takes no variable: the server refuses it, and nothing changes.
    expect(await restore(0)).toEqual([])
    const from = (i: number) =>
      unsent(`${sets.join('\n')}\nSET character_set_client = @v${i};\nSELECT 'ü';`)
    expect(await from(15)).toEqual([[22, 22, 'gbk', 21]])
    expect(await from(16)).toEqual([])
  })

  it('are none for the dumps of phpMyAdmin and mysqldump, which set utf8mb4 and set back what was', async () => {
    expect((await check(PHPMYADMIN)).unsent.total).toBe(0)
    expect((await check(MYSQLDUMP)).unsent.total).toBe(0)
  })

  it('lists the first 100 and counts them all', async () => {
    const result = await check(`SET NAMES gbk;\n${"SELECT 'ü';\n".repeat(130)}`)
    expect(result.unsent.total).toBe(130)
    expect(result.unsent.first).toHaveLength(100)
  })

  it('go by the same lists of character sets as the import that refuses them: one module holds them', async () => {
    // The importer takes them from the module the check does, and keeps no list of its own.
    const { readFileSync } = await import('node:fs')
    const importer = readFileSync(
      new URL('../../core/src/drivers/mysql-import.ts', import.meta.url),
      'utf8',
    )
    expect(importer).toContain("from '../import/charsets.ts'")
    expect(importer).not.toMatch(/new Set\(\[\s*\.\.\.\['utf8mb4'/)
    expect(READ_ALIKE.has('utf8mb4')).toBe(true)
    expect(READ_ALIKE_IN_ASCII.has('gbk')).toBe(true)
    // What the servers take that neither list has, which the importer sends nothing under.
    expect([...READ_OTHERWISE]).toEqual(['swe7'])
  })
})

/**
 * All that something holds on to: every string it reaches, the names of fields and the keys of
 * maps too, and an empty one for every other value. An instance of a class with private fields
 * shows nothing of them: the splitter, whose own tests say what it holds.
 */
function held(value: unknown, into: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') into.push(value)
  else if (typeof value !== 'object' || value === null || seen.has(value)) into.push('')
  else {
    seen.add(value)
    const entries = value instanceof Map ? [...value] : Object.entries(value)
    for (const [key, entry] of entries) {
      held(key, into, seen)
      held(entry, into, seen)
    }
  }
  return into
}

/** How much that is: one for each string and each other value, and one for each character. */
const retained = (value: unknown): number =>
  held(value).reduce((sum, text) => sum + 1 + text.length, 0)

describe('the session’s reading a check takes for each statement', () => {
  const OPENED = { ...PLAIN, reads: 'alike', database: 'shop' }

  it('is one for a file that sets nothing, however long', async () => {
    const result = await check("INSERT INTO t VALUES (1, 'ü');\n".repeat(5_000))
    expect(result.readings).toEqual([{ from: 1, ...OPENED }])
  })

  it('is one for the dumps of phpMyAdmin and mysqldump, which set utf8mb4 and set back what was', async () => {
    expect((await check(PHPMYADMIN)).readings).toEqual([{ from: 1, ...OPENED }])
    expect((await check(MYSQLDUMP)).readings).toEqual([{ from: 1, ...OPENED }])
  })

  it('changes where a statement changes how the next are cut, which are sent, or where they go', async () => {
    const result = await check(
      [
        "SET sql_mode = 'ANSI_QUOTES'",
        'SELECT 1',
        'SET NAMES gbk',
        'SELECT 2',
        'SET NAMES latin1',
        'SET NAMES utf8mb3',
        'USE other',
        'SELECT 3',
        'SET NAMES swe7',
        'SELECT 4',
      ].join(';\n'),
    )
    expect(result.readings).toEqual([
      { from: 1, ...OPENED },
      { from: 2, ...OPENED, ansiQuotes: true },
      { from: 4, ...OPENED, ansiQuotes: true, reads: 'ascii' },
      // latin1 and utf8mb3 read the file alike: the one change is the one that counts.
      { from: 6, ...OPENED, ansiQuotes: true },
      { from: 8, ...OPENED, ansiQuotes: true, database: 'other' },
      { from: 10, ...OPENED, ansiQuotes: true, database: 'other', reads: 'otherwise' },
    ])
  })

  it('has no database selected after a DROP DATABASE of the one selected, as the server has it', async () => {
    const result = await check(
      [
        'DROP DATABASE IF EXISTS `shop`',
        'CREATE DATABASE `shop`',
        'USE `shop`',
        'CREATE TABLE t (n int)',
        'DROP DATABASE other',
        'SELECT 1',
      ].join(';\n'),
    )
    expect(result.readings).toEqual([
      { from: 1, ...OPENED },
      { from: 2, ...OPENED, database: null },
      { from: 4, ...OPENED },
    ])
  })

  it('follows on MariaDB what a SET STATEMENT … FOR runs, for good, as the server does', async () => {
    const result = await check(
      [
        "SET STATEMENT max_statement_time=0 FOR SET sql_mode = 'ANSI_QUOTES'",
        'SELECT 1',
        'SET STATEMENT max_statement_time=0 FOR SET NAMES gbk',
        'SELECT 2',
        "SET STATEMENT sql_mode = 'NO_BACKSLASH_ESCAPES' FOR SELECT 3",
        'SELECT 4',
      ].join(';\n'),
      { mariadb: true },
    )
    expect(result.modeUnread.total).toBe(0)
    expect(result.readings).toEqual([
      { from: 1, ...OPENED },
      { from: 2, ...OPENED, ansiQuotes: true },
      { from: 4, ...OPENED, ansiQuotes: true, reads: 'ascii' },
    ])
  })

  it('takes a name in double quotes under ANSI_QUOTES, or in backticks, for the text of sql_mode, as the server does', async () => {
    const result = await check(
      [
        'SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO"',
        'SELECT 1',
        "SET sql_mode = 'ANSI_QUOTES'",
        'SET sql_mode = `ANSI,NO_BACKSLASH_ESCAPES`',
        'SELECT 2',
        'SET sql_mode = ANSI',
        'SELECT 3',
      ].join(';\n'),
      { mode: ANSI },
    )
    expect(result.modeUnread.total).toBe(0)
    expect(result.readings).toEqual([
      { from: 1, ...OPENED, ...ANSI },
      { from: 2, ...OPENED },
      { from: 4, ...OPENED, ...ANSI },
      { from: 5, ...OPENED, ansiQuotes: true, noBackslashEscapes: true },
      { from: 7, ...OPENED, ...ANSI },
    ])
  })

  it('is not changed by a statement the import won’t send, whatever it says', async () => {
    const result = await check("SET NAMES gbk;\nSET sql_mode = 'ANSI_QUOTES' /* é */;\nSELECT 1;\n")
    expect(result.readings).toEqual([
      { from: 1, ...OPENED },
      { from: 2, ...OPENED, reads: 'ascii' },
    ])
  })

  it('stops the check past 100,000 changes: the file can’t be imported, and nothing more is held', async () => {
    const result = await check('SET NAMES gbk;\nSET NAMES latin1;\n'.repeat(50_001), {})
    expect(result.readings).toHaveLength(100_000)
    expect(result.stopped).toMatchObject({ n: 100_001, line: 100_001 })
    expect(result.stopped!.message).toContain('more than 100,000 times')
  })
})

describe('a check of the rest of a file', () => {
  const FILE =
    "SELECT 1;\nSET sql_mode = 'ANSI_QUOTES';\nSELECT \"x\";\nSELECT 'é';\nINSERT INTO t VALUES (1);\n"

  /** Where statement 3 starts, as a runner's splitter says it. */
  function pointOf(text: string, n: number) {
    const splitter = new MySqlSplitter({ mode: PLAIN, maxStatement: 1_048_576, mariadb: false })
    splitter.push(text)
    splitter.end()
    for (let found = splitter.next(); found; found = splitter.next()) {
      if (found.index === n) return splitter.given!
      if (found.index === 2) splitter.setMode(ANSI)
    }
    throw new Error(`No statement ${n}`)
  }

  it('reads from the statement it is given, numbered and lined as in the file, in the session it has there', async () => {
    const from = pointOf(FILE, 3)
    const result = await checkImport(pieces(FILE.slice(from.offset)), {
      ...options({ mode: ANSI }),
      rest: { from, characterSet: 'gbk', database: 'other' },
    })
    expect(result).toMatchObject({ from: 3, statements: 5 })
    expect(result.readings).toEqual([{ from: 3, ...ANSI, reads: 'ascii', database: 'other' }])
    // The set was taken before the rest began: no statement of it set that.
    expect(result.unsent).toEqual({
      total: 1,
      first: [{ n: 4, line: 4, head: "SELECT 'é'", set: 'gbk' }],
    })
    expect(result.tables).toEqual([{ ...table('t', { fills: 1 }), database: 'other' }])
  })
})

describe('what a check holds on to', () => {
  /**
   * Statements of every kind a check keeps something of: a table of its own each, one that
   * leaves the database and will be refused unsent for its text, one that is refused, one whose
   * mode can't be told, a variable's mode and a variable's character set kept.
   */
  async function* generated(statements: number): AsyncGenerator<string, void, void> {
    for (let i = 0; i < statements; i += 5) {
      yield [
        `CREATE TABLE \`table_${i}\` (id int);`,
        `INSERT INTO other_${i}.t VALUES (${i}, 'é${'x'.repeat(199)}');`,
        `XA START 'x${i}';`,
        `SET sql_mode = @unknown_${i}, NAMES gbk;`,
        `SET @saved_${i} = @@sql_mode, @set_${i} = @@character_set_client;\n`,
      ].join('\n')
    }
  }

  it('is no more for 100,000 statements than for 30,000: counted, in the check and its result', async () => {
    const sizes: number[] = []
    for (const statements of [30_000, 100_000]) {
      const checker = new Checker(options())
      const result = await checker.read(generated(statements))
      expect(result.statements).toBe(statements)
      expect(result.stopped).toBeNull()
      expect(result.tables).toHaveLength(10_000)
      expect(result.leaves.total).toBe(statements / 5)
      expect(result.refused.total).toBe(statements / 5)
      expect(result.modeUnread.total).toBe(statements / 5)
      // All but the first INSERT come after the file set gbk.
      expect(result.unsent.total).toBe(statements / 5 - 1)
      // The result is the check's own: nothing else of it is handed out.
      expect(checker.result).toBe(result)
      sizes.push(retained(checker))
    }
    expect(sizes[1]).toBe(sizes[0])
    // Under 100 for a table: its six fields with their names, and its name again as its key.
    expect(sizes[0]).toBeLessThan(10_000 * 100)
  })

  it('is the same while it reads as when it is done', async () => {
    const during = new Set<number>()
    let pieces = 0
    const checker = new Checker({
      ...options(),
      onProgress: () => {
        pieces += 1
        // From the 30,000th statement on, where every list is full: now and then.
        if (pieces >= 6_000 && pieces % 2_000 === 0) during.add(retained(checker))
      },
    })
    await checker.read(generated(100_000))
    expect(pieces).toBe(20_000)
    expect([...during]).toEqual([retained(checker)])
  })

  it('is counted with what the check keeps for itself, beside its result', async () => {
    const checker = new Checker(options())
    await checker.read(generated(100))
    const all = held(checker)
    // A variable whose mode it kept, one whose character set it kept, and the result's own text.
    expect(all).toContain('saved_0')
    expect(all).toContain('set_0')
    expect(all).toContain('table_0')
    expect(held(checker.result)).not.toContain('saved_0')
    expect(held(checker.result)).not.toContain('set_0')
    // One more statement kept anywhere in it would show.
    const before = retained(checker)
    ;(checker as unknown as { more: string[] }).more = ['SELECT 1']
    expect(retained(checker)).toBe(before + 'SELECT 1'.length + 'more'.length + '0'.length + 3)
  })
})

describe('how far a check has read', () => {
  it('is said after every piece, in bytes of the text so far', async () => {
    const text = "SELECT 'é😀';\n".repeat(1_000)
    const seen: number[] = []
    const result = await checkImport(
      pieces(text, 1_400),
      options({ onProgress: (b) => seen.push(b) }),
    )
    expect(seen).toHaveLength(10)
    expect(seen[0]).toBe(new TextEncoder().encode(text.slice(0, 1_400)).byteLength)
    expect(seen.at(-1)).toBe(new TextEncoder().encode(text).byteLength)
    expect(seen.at(-1)).toBe(result.bytes)
    expect([...seen].sort((a, b) => a - b)).toEqual(seen)
  })

  it('is the bytes read when the reading stopped at a refusal', async () => {
    const result = await checkImport(
      pieces(`SELECT 1;\n${'x'.repeat(5_000)}`, 1_000),
      options({ limits: { statementBytes: 100 } }),
    )
    expect(result.stopped).toMatchObject({ n: 2 })
    expect(result.bytes).toBeLessThan(5_010)
    expect(result.bytes).toBeGreaterThan(0)
  })
})

describe('a check that is cancelled', () => {
  /** Pieces that count how many were asked for, and whether the stream was let go of. */
  function counting(piece: string, most: number) {
    const seen = { pulled: 0, returned: false }
    const stream: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (seen.pulled >= most) return { done: true, value: undefined }
          seen.pulled += 1
          return { done: false, value: piece }
        },
        return: async () => {
          seen.returned = true
          return { done: true, value: undefined }
        },
      }),
    }
    return { stream, seen }
  }

  it('stops reading: no piece is asked for after it, and the stream is let go of', async () => {
    const { stream, seen } = counting('SELECT 1;\n', 1_000)
    const cancel = new AbortController()
    const reading = checkImport(
      stream,
      options({
        signal: cancel.signal,
        onProgress: () => {
          if (seen.pulled === 3) cancel.abort()
        },
      }),
    )
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual({ pulled: 3, returned: true })
  })

  it('is refused with the reason it was cancelled for', async () => {
    const { stream } = counting('SELECT 1;\n', 1_000)
    const cancel = new AbortController()
    const why = new Error('The dialog was closed.')
    const reading = checkImport(
      stream,
      options({ signal: cancel.signal, onProgress: () => cancel.abort(why) }),
    )
    await expect(reading).rejects.toBe(why)
  })

  it('reads nothing when it was cancelled before it began', async () => {
    const { stream, seen } = counting('SELECT 1;\n', 1_000)
    const reading = checkImport(stream, options({ signal: AbortSignal.abort() }))
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen.pulled).toBe(0)
  })

  it('gives no result when the cancel came while the last piece was read', async () => {
    const cancel = new AbortController()
    async function* last(): AsyncGenerator<string, void, void> {
      yield 'SELECT 1;'
      cancel.abort()
    }
    await expect(checkImport(last(), options({ signal: cancel.signal }))).rejects.toMatchObject({
      name: 'AbortError',
    })
  })

  it('lets go of a file it was reading', async () => {
    const cancelled = { done: false }
    const whole = new Blob(['SELECT 1;\n'.repeat(50_000)])
    const file = {
      size: whole.size,
      slice: (start?: number, end?: number) => whole.slice(start, end),
      stream: () => {
        const reader = whole.stream().getReader()
        return new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              const { done, value } = await reader.read()
              if (done) controller.close()
              else controller.enqueue(value)
            },
            cancel: () => {
              cancelled.done = true
            },
          },
          { highWaterMark: 0 },
        )
      },
    } as unknown as Blob
    const cancel = new AbortController()
    const reading = checkImport(
      fileText(file),
      options({ signal: cancel.signal, onProgress: () => cancel.abort() }),
    )
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled.done).toBe(true)
  })
})

describe('a splitter whose text broke off', () => {
  const splitter = () => new MySqlSplitter({ mode: PLAIN, maxStatement: 1_048_576, mariadb: false })
  const long = `INSERT INTO t VALUES ('${'x'.repeat(100_000)}`

  it('leaves text unread behind a long statement, until as much again has come', () => {
    const waiting = splitter()
    waiting.push(long)
    expect(waiting.next()).toBeNull()
    waiting.push("');\nSELECT 2;\nSELECT")
    expect(waiting.next()).toBeNull()
  })

  it('reads all that was pushed when told to, and leaves what is unfinished so', () => {
    const broken = splitter()
    broken.push(long)
    expect(broken.next()).toBeNull()
    broken.push("');\nSELECT 2;\nSELECT")
    broken.readPushed()
    expect(broken.next()).toMatchObject({ index: 1, line: 1 })
    expect(broken.next()).toMatchObject({ index: 2, line: 2, text: 'SELECT 2' })
    // The third has no end yet: it is no statement, as it would be after end().
    expect(broken.next()).toBeNull()
    broken.push(' 3;')
    expect(broken.next()).toMatchObject({ index: 3, line: 3, text: 'SELECT 3' })
  })
})
