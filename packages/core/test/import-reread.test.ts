import mysql from 'mysql2/promise'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest'
import { createApi } from '../../ui/src/api.ts'
import { checkImport, type ImportCheck } from '../../ui/src/import/check.ts'
import { ImportRunner, type Reread, type RunResult } from '../../ui/src/import/run.ts'
import { textFrom } from '../../ui/src/import/source.ts'
import { createDbAdmin, type DbAdmin, type ImportStarted } from '../src/index.ts'

/*
 * The browser's check and runner against the import API, on the real servers: what the person
 * read before the import is what runs. Where the server's session reads the file otherwise than
 * the check took it to, after a statement that was skipped or after one the check reads
 * otherwise than the server, nothing more runs until the rest of the file has been checked again
 * under the server's reading and gone on with. Files as phpMyAdmin and mysqldump write them
 * never pause.
 */

const DATABASE = 'otw_db_import_reread'
const OTHER = 'otw_db_import_reread_other'
/** Where the process keeps its imports, for every createDbAdmin in it. */
const REGISTRY = Symbol.for('otw-db.imports')
/** A statement that drops a table in another database, behind what a check under ANSI_QUOTES off reads as a string. */
const HIDDEN_DROP = `SELECT 1 AS "a\\"; DROP TABLE ${OTHER}.victim; -- ";\nSELECT 2;\n`

type Key = 'mysqlUrl' | 'mariadbUrl'

async function* one(text: string): AsyncGenerator<string> {
  yield text
}

describe.each([
  ['MySQL', 'mysqlUrl' as Key],
  ['MariaDB', 'mariadbUrl' as Key],
])('the import of a file on %s', (product, key) => {
  const mariadb = product === 'MariaDB'
  let root: mysql.Connection
  let admin: DbAdmin
  let version = ''

  beforeAll(async () => {
    root = await mysql.createConnection(inject(key))
    const [rows] = await root.query('SELECT VERSION() AS v')
    version = String((rows as { v: string }[])[0]!.v)
  })

  afterAll(async () => {
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await root.query(`DROP DATABASE IF EXISTS ${OTHER}`)
    await root.end()
  })

  beforeEach(async () => {
    await root.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await root.query(`DROP DATABASE IF EXISTS ${OTHER}`)
    await root.query(`CREATE DATABASE ${DATABASE} DEFAULT CHARACTER SET utf8mb4`)
    await root.query(`CREATE DATABASE ${OTHER}`)
    await root.query(`CREATE TABLE ${OTHER}.victim (id int)`)
    await root.query(`CREATE TABLE ${DATABASE}.victim (id int)`)
    const url = new URL(inject(key))
    url.pathname = `/${DATABASE}`
    admin = createDbAdmin({
      basePath: '/db',
      connections: [{ name: 'main', url: url.href, access: 'write' }],
      authorize: () => ({ id: 'ana' }),
      audit: async () => {},
      ui: false,
    })
    vi.stubGlobal('fetch', (input: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers)
      headers.set('host', 'example.com')
      headers.set('authorization', 'Bearer ana')
      return admin.fetch(new Request(new URL(input, 'http://example.com'), { ...init, headers }))
    })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await admin.close()
    delete (globalThis as { [REGISTRY]?: unknown })[REGISTRY]
  })

  const api = () => createApi({ api: '/db/api' }, () => {})

  /** The file's check, as the dialog runs it before the import. */
  const check = (sql: string) =>
    checkImport(one(sql), {
      mode: { noBackslashEscapes: false, ansiQuotes: false },
      mariadb,
      version,
      database: DATABASE,
      limits: { statementBytes: 4_194_300 },
    })

  /** The check of the rest of the file from where the run paused, as the dialog runs it then. */
  const checkRest = (sql: string, { point, session }: Reread) =>
    checkImport(textFrom(one(sql), point.offset), {
      mode: session,
      mariadb,
      version,
      database: DATABASE,
      limits: { statementBytes: 4_194_300 },
      rest: { from: point, characterSet: session.characterSet, database: session.database },
    })

  /**
   * Imports the file as a person who skips every statement the server refuses, until it is over
   * or pauses for the rest to be read again. What each step came to is kept.
   */
  async function importSkipping(sql: string, checked: ImportCheck) {
    const client = api()
    const started: ImportStarted = await client.importStart({
      connection: 'main',
      database: DATABASE,
      confirm: DATABASE,
      file: { name: 'file.sql', size: sql.length, statements: checked.statements },
    })
    const runner = new ImportRunner({
      api: client,
      connection: 'main',
      started,
      mariadb,
      text: one(sql),
      readings: checked.readings,
      timing: { pollMs: 20, drainMs: 50 },
    })
    const skipped: number[] = []
    const skipping = async (result: RunResult): Promise<RunResult> => {
      while (result.type === 'failed' && result.failure.canGoOn) {
        skipped.push(result.failure.n)
        result = await runner.skip()
      }
      return result
    }
    const result = await skipping(await runner.start())
    const status = () => client.importStatus('main', started.import)
    return { runner, result, skipped, skipping, status }
  }

  const tableThere = async (database: string, table: string) => {
    const [rows] = await root.query(
      'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [database, table],
    )
    return Number((rows as { c: number }[])[0]!.c) === 1
  }

  describe('pauses before the rest runs otherwise than it was checked, and shows it checked again', () => {
    it.each([
      [
        'a SET of sql_mode refused for its time zone, then skipped',
        `SET sql_mode = 'ANSI_QUOTES';\nSET sql_mode = '', time_zone = 'no/such_zone';\n${HIDDEN_DROP}`,
        { from: 3, skipped: 2, ansiQuotes: true },
      ],
      [
        'a SET NAMES swe7 the server refuses for its collation, then skipped: the check took the rest for unsent',
        `SET NAMES swe7 COLLATE utf8mb4_bin;\nSET sql_mode = 'ANSI_QUOTES';\n${HIDDEN_DROP}`,
        { from: 2, skipped: 1, ansiQuotes: false },
      ],
      [
        'a SET NAMES gbk the server refuses for its collation, then skipped: the check took a SET beyond ASCII for unsent',
        `SET NAMES gbk COLLATE utf8mb4_bin;\nSET sql_mode = 'ANSI_QUOTES' /* é */;\n${HIDDEN_DROP}`,
        { from: 2, skipped: 1, ansiQuotes: false },
      ],
      [
        'a USE of a database there is none of, then skipped: the rest goes into the chosen one',
        `USE otw_db_import_reread_nowhere;\nDROP TABLE victim;\n`,
        { from: 2, skipped: 1, ansiQuotes: false },
      ],
    ])('%s', async (_what, sql, expected) => {
      const { runner, result, skipped, skipping, status } = await importSkipping(
        sql,
        await check(sql),
      )
      expect(skipped).toEqual([expected.skipped])
      expect(result).toMatchObject({
        type: 'reread',
        reread: { from: expected.from, skipped: expected.skipped },
      })
      const { reread } = result as RunResult & { type: 'reread' }
      expect(reread.session).toMatchObject({ ansiQuotes: expected.ansiQuotes, database: DATABASE })
      // Nothing after the statement left out ran: the tables are there, the server is where it was.
      expect(await tableThere(OTHER, 'victim')).toBe(true)
      expect(await tableThere(DATABASE, 'victim')).toBe(true)
      expect(await status()).toMatchObject({ done: expected.from - 1, inTransaction: false })
      // The rest, checked again as the server reads it, names the DROP the first check didn't.
      const rest = await checkRest(sql, reread)
      expect(rest.from).toBe(expected.from)
      expect(rest.kinds['drop-table']).toBe(1)
      expect(rest.readings[0]).toMatchObject({
        from: expected.from,
        ansiQuotes: expected.ansiQuotes,
      })
      // Gone on with, it runs what the rest showed.
      const ended = await skipping(await runner.goOn(rest.readings))
      expect(ended).toMatchObject({ type: 'finished' })
      const dropped = sql.startsWith('USE') ? [DATABASE, 'victim'] : [OTHER, 'victim']
      expect(await tableThere(dropped[0]!, dropped[1]!)).toBe(false)
    })

    it('a character set the server takes by its number, which the check reads as no set: paused before anything after it', async () => {
      const sql = `SET character_set_client = 28;\nSET sql_mode = 'ANSI_QUOTES' /* é */;\n${HIDDEN_DROP}`
      const checked = await check(sql)
      // The check took the SET of sql_mode for sent, and listed the DROP after it.
      expect(checked.kinds['drop-table']).toBe(1)
      const { result, status } = await importSkipping(sql, checked)
      // Number 28 is gbk: the server's session reads the rest otherwise from statement 2 on.
      expect(result).toMatchObject({
        type: 'reread',
        reread: { from: 2, session: { characterSet: 'gbk' }, assumed: { reads: 'alike' } },
      })
      expect((result as { reread: Reread }).reread).not.toHaveProperty('skipped')
      expect(await status()).toMatchObject({ done: 1 })
      // Checked again under gbk, the SET beyond ASCII isn't sent, and the DROP is no statement.
      const rest = await checkRest(sql, (result as { reread: Reread }).reread)
      expect(rest.unsent.first.map(({ n }) => n)).toEqual([2])
      expect(rest.kinds['drop-table']).toBe(0)
      expect(await tableThere(OTHER, 'victim')).toBe(true)
    })

    it('SET NAMES gb18030: paused only on MariaDB, which has no such set and refuses it', async () => {
      const sql = `SET NAMES gb18030;\nSELECT 'é';\nSET NAMES utf8mb4;\nSELECT 'é';\n`
      const checked = await check(sql)
      const { result, skipped } = await importSkipping(sql, checked)
      if (mariadb) {
        expect(skipped).toEqual([1])
        expect(result).toMatchObject({ type: 'reread', reread: { from: 2, skipped: 1 } })
      } else {
        // MySQL takes it: statement 2 is refused unsent, as the check said, and skipped.
        expect(skipped).toEqual([2])
        expect(result).toMatchObject({ type: 'finished' })
      }
    })

    it.each([
      [
        'a prepared SET of sql_mode run with EXECUTE',
        `SET @s = 'SET sql_mode = ''ANSI_QUOTES''';\nPREPARE p FROM @s;\nEXECUTE p;\n${HIDDEN_DROP}`,
        4,
      ],
      [
        'a SET of sql_mode to what the check can’t read',
        `SET sql_mode = CONCAT('ANSI', '_QUOTES');\n${HIDDEN_DROP}`,
        2,
      ],
    ])('%s: paused right after it, with nothing skipped', async (_what, sql, from) => {
      const checked = await check(sql)
      expect(checked.kinds['drop-table']).toBe(0)
      const { result, skipped } = await importSkipping(sql, checked)
      expect(skipped).toEqual([])
      expect(result).toMatchObject({
        type: 'reread',
        reread: { from, session: { ansiQuotes: true }, assumed: { ansiQuotes: false } },
      })
      expect(await tableThere(OTHER, 'victim')).toBe(true)
      const rest = await checkRest(sql, (result as { reread: Reread }).reread)
      expect(rest.leaves.first.map(({ database }) => database)).toEqual([OTHER])
    })

    it('ends when nobody goes on within the pause, as other waits do', async () => {
      const sql = `SET sql_mode = 'ANSI_QUOTES';\nSET sql_mode = '', time_zone = 'no/such_zone';\n${HIDDEN_DROP}`
      const { runner, result } = await importSkipping(sql, await check(sql))
      expect(result).toMatchObject({ type: 'reread' })
      // The dialog stops it when its countdown is over; until then the import is kept open.
      expect(await runner.touch()).toBeNull()
      expect(await runner.stop()).toMatchObject({ type: 'stopped', ended: { done: 2 } })
      expect(await tableThere(OTHER, 'victim')).toBe(true)
    })
  })

  describe('shows what runs as the server runs it', () => {
    it.each([
      [`SET STATEMENT max_statement_time=0 FOR DROP TABLE ${OTHER}.victim`, 'drop-table'],
      [`SET STATEMENT max_statement_time=0 FOR DROP DATABASE ${OTHER}`, 'drop-database'],
    ] as const)(
      '%s: on MariaDB the statement after FOR, which it runs',
      async (statement, kind) => {
        const sql = `${statement};\nSELECT 1;\n`
        const checked = await check(sql)
        const { result, skipped } = await importSkipping(sql, checked)
        expect(result).toMatchObject({ type: 'finished' })
        if (mariadb) {
          // Listed as what it is, to be ticked as leaving the database: it ran.
          expect(checked.kinds[kind]).toBe(1)
          expect(checked.leaves.first.map(({ n, database }) => [n, database])).toEqual([[1, OTHER]])
          expect(skipped).toEqual([])
          expect(await tableThere(OTHER, 'victim')).toBe(false)
        } else {
          // MySQL has no SET STATEMENT, and refuses it: nothing is listed, nothing ran.
          expect(checked.kinds[kind]).toBe(0)
          expect(checked.leaves.total).toBe(0)
          expect(skipped).toEqual([1])
          expect(await tableThere(OTHER, 'victim')).toBe(true)
        }
      },
    )
  })

  describe('never pauses a dump as phpMyAdmin or mysqldump writes it', () => {
    it('mysqldump --databases --add-drop-database, into the database of the same name', async () => {
      const sql = MYSQLDUMP_DATABASES
      const checked = await check(sql)
      const { result, skipped } = await importSkipping(sql, checked)
      expect(skipped).toEqual([])
      expect(result).toMatchObject({ type: 'finished', ended: { rolledBack: false } })
      const [rows] = await root.query(`SELECT id, name FROM ${DATABASE}.again ORDER BY id`)
      expect(rows).toEqual([{ id: 1, name: 'ä' }])
      // The database was dropped and made again: the table that was in it is gone.
      expect(await tableThere(DATABASE, 'victim')).toBe(false)
    })

    it('phpMyAdmin, where the session’s sql_mode has ANSI_QUOTES: its SET of sql_mode is a name in double quotes', async () => {
      const sql = `SET sql_mode = 'ANSI_QUOTES';\n${PHPMYADMIN}`
      const checked = await check(sql)
      expect(checked.modeUnread.total).toBe(0)
      const { result, skipped } = await importSkipping(sql, checked)
      expect(skipped).toEqual([])
      expect(result).toMatchObject({ type: 'finished', ended: { rolledBack: false } })
      const [rows] = await root.query(`SELECT id, name FROM ${DATABASE}.pma ORDER BY id`)
      expect(rows).toEqual([
        { id: 1, name: 'ä' },
        { id: 2, name: '中' },
      ])
    })

    it('phpMyAdmin', async () => {
      const sql = PHPMYADMIN
      const checked = await check(sql)
      expect(checked.readings).toHaveLength(1)
      const { result, skipped } = await importSkipping(sql, checked)
      expect(skipped).toEqual([])
      expect(result).toMatchObject({ type: 'finished', ended: { rolledBack: false } })
      const [rows] = await root.query(`SELECT id, name FROM ${DATABASE}.pma ORDER BY id`)
      expect(rows).toEqual([
        { id: 1, name: 'ä' },
        { id: 2, name: '中' },
      ])
    })

    it('mysqldump', async () => {
      const sql = MYSQLDUMP
      const checked = await check(sql)
      expect(checked.readings).toHaveLength(1)
      const { result, skipped } = await importSkipping(sql, checked)
      expect(skipped).toEqual([])
      expect(result).toMatchObject({ type: 'finished', ended: { rolledBack: false } })
      const [rows] = await root.query(`SELECT id, name, n FROM ${DATABASE}.dumped ORDER BY id`)
      expect(rows).toEqual([
        { id: 1, name: 'ä', n: 5 },
        { id: 2, name: '中', n: 7 },
      ])
      // The trigger came with it, and the session's settings were put back.
      await root.query(`INSERT INTO ${DATABASE}.dumped VALUES (3, 'c', 1)`)
      const [[three]] = (await root.query(`SELECT n FROM ${DATABASE}.dumped WHERE id = 3`)) as [
        { n: number }[],
        unknown,
      ]
      expect(three!.n).toBe(2)
    })
  })
})

/** A file as phpMyAdmin exports a database: a transaction from the top, its SETs put back at the end. */
const PHPMYADMIN = `-- phpMyAdmin SQL Dump
-- version 5.2.1

SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO";
START TRANSACTION;
SET time_zone = "+00:00";


/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!40101 SET NAMES utf8mb4 */;

--
-- Table structure for table \`pma\`
--

CREATE TABLE \`pma\` (
  \`id\` int(11) NOT NULL,
  \`name\` varchar(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

INSERT INTO \`pma\` (\`id\`, \`name\`) VALUES
(1, 'ä'),
(2, '中');

ALTER TABLE \`pma\`
  ADD PRIMARY KEY (\`id\`);

ALTER TABLE \`pma\`
  MODIFY \`id\` int(11) NOT NULL AUTO_INCREMENT, AUTO_INCREMENT=3;
COMMIT;

/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
`

/** A file as mysqldump writes a database by default: settings saved and put back, a table, its trigger. */
const MYSQLDUMP = `-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)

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
-- Table structure for table \`dumped\`
--

DROP TABLE IF EXISTS \`dumped\`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE \`dumped\` (
  \`id\` int NOT NULL,
  \`name\` varchar(40) NOT NULL,
  \`n\` int NOT NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES \`dumped\` WRITE;
/*!40000 ALTER TABLE \`dumped\` DISABLE KEYS */;
INSERT INTO \`dumped\` VALUES (1,'ä',5),(2,'中',7);
/*!40000 ALTER TABLE \`dumped\` ENABLE KEYS */;
UNLOCK TABLES;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_cs_results     = @@character_set_results */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET character_set_results = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_general_ci */ ;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=\`root\`@\`%\`*/ /*!50003 TRIGGER \`dumped_bi\` BEFORE INSERT ON \`dumped\` FOR EACH ROW BEGIN
  SET NEW.n = NEW.n + 1;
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

/**
 * A file as mysqldump --databases --add-drop-database writes a database: it drops the database
 * the import is in, which leaves the session with none selected, makes it again and selects it.
 */
const MYSQLDUMP_DATABASES = `-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)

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
-- Current Database: \`otw_db_import_reread\`
--

/*!40000 DROP DATABASE IF EXISTS \`otw_db_import_reread\`*/;

CREATE DATABASE /*!32312 IF NOT EXISTS*/ \`otw_db_import_reread\` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci */;

USE \`otw_db_import_reread\`;

--
-- Table structure for table \`again\`
--

DROP TABLE IF EXISTS \`again\`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE \`again\` (
  \`id\` int NOT NULL,
  \`name\` varchar(40) NOT NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES \`again\` WRITE;
/*!40000 ALTER TABLE \`again\` DISABLE KEYS */;
INSERT INTO \`again\` VALUES (1,'ä');
/*!40000 ALTER TABLE \`again\` ENABLE KEYS */;
UNLOCK TABLES;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-05 10:00:00
`
