/*
 * What MySQL's and MariaDB's statements may do to a transaction that is open, read from their
 * first words and from the errors they fail with: what an import and the SQL editor's Go say,
 * when a statement fails, of what ran before it. Loaded with either, never before.
 */

/** A statement's error as these rules read it: the server's number for it, and its SQLSTATE. */
export interface ServerError {
  errno: number
  code: string
}

/**
 * The SQLSTATE class that says a transaction was rolled back. A deadlock is 40001, and so is a
 * commit that a server in a cluster refuses because another server's conflicts with it; MySQL's
 * group replication says 40000 for that.
 */
const ROLLED_BACK_CLASS = '40'
/**
 * The errors a statement that commits first was seen to fail with after that commit held, with
 * what ran before it kept: errors of its own work, such as a table that exists or doesn't, a
 * definition the server refuses, a privilege the login lacks, data an ALTER can't convert. Each
 * was seen so on MySQL 8.4 or on MariaDB 11.4, inside START TRANSACTION and with autocommit off,
 * and means the same on the other. Only after one of these is a transaction that is gone known
 * to be committed.
 *
 * What is known is listed, and not what a failed commit is answered with: that has no end. The
 * engine's 1180, a replication hook's 3100, the waits for a backup's lock (1205, 1317, 1969), a
 * read-only server's 1290, 1105 from MySQL's commit and from MariaDB's Galera (past its
 * write-set limit), Galera's 1235 and 1047, the binary log's 1026 and 1024, a file's own numbers
 * below 100, and whatever a plugin or a cluster adds. Each server rolls the transaction back
 * then. After an error on neither list, whether what ran was kept is not known.
 */
const AFTER_COMMIT: ReadonlySet<number> = new Set([
  ...[1005, 1007, 1008, 1044, 1049, 1050, 1051, 1054, 1060, 1061, 1062, 1067, 1068, 1071],
  ...[1072, 1075, 1090, 1091, 1118, 1138, 1141, 1142, 1146, 1147, 1166, 1170, 1171, 1227],
  ...[1264, 1265, 1286, 1292, 1304, 1305, 1347, 1359, 1360, 1366, 1370, 1396, 1410, 1418],
  ...[1419, 1451, 1452, 1537, 1539, 1701, 1824, 1826],
])
/**
 * The same, of one server alone, by its product: past 1900 the two number their errors apart,
 * and a number of one may be another error on the other, or none.
 */
const AFTER_COMMIT_ON: Readonly<Record<string, ReadonlySet<number>>> = {
  MySQL: new Set([3503, 3730, 3734, 3780, 3819]),
  MariaDB: new Set([4025, 4092]),
}
/**
 * Errors a failed commit is known to be answered with, beside those of class 40, though not all
 * of them (see AFTER_COMMIT). When a statement that commits first fails with one of these and
 * a transaction is open after it, that is not taken for the one that was open before. A failed
 * commit rolls back on both servers (ha_commit_trans), so none is open after one; these are
 * doubted all the same, as class 40 is. Never a reason to call anything kept.
 */
const COMMIT_FAILED: ReadonlySet<number> = new Set([1180, 3100, 1205, 1317, 1969, 1290])
/** White space as the server skips it before and between a statement's words. */
const GAP = '[ \\t\\n\\r\\f\\v]'
/**
 * Statements that can't commit, by their first word: after one of these, a transaction still
 * open is the one that was open before it, and none that is open was begun after a commit.
 * Anything else may have committed on its way and begun anew (a second START TRANSACTION,
 * COMMIT AND CHAIN, a CALL), and nothing in the server's answer tells. The list only ever
 * makes the import more careful: it decides what may be run again, never what may run.
 *
 * SET is not on it, for two reasons. It can commit: with autocommit turned on, as SET PASSWORD,
 * and on MariaDB as SET STATEMENT … FOR, which runs any statement after it. And what it sets
 * (the character set, the time zone, the sql_mode, a variable) stays set when the transaction
 * around it is undone, so the statements from there would be read otherwise a second time.
 */
export const STAYS_WITHIN = new RegExp(
  `^${GAP}*(?:INSERT|REPLACE|UPDATE|DELETE|SELECT|DO|SAVEPOINT|RELEASE|USE)(?![A-Za-z0-9_$])`,
  'i',
)
/** Where a word ends, as the server reads one: letters, digits, _ and $ go on, and all beyond ASCII. */
const WORD_END = '(?![A-Za-z0-9_$\\u0080-\\uffff])'
/** A user's or a host's name, bare or in quotes of any kind. */
const ACCOUNT_PART = '(?:`[^`]*`|\'[^\']*\'|"[^"]*"|[A-Za-z0-9_$.%-]+)'
/** What CREATE and ALTER may say between themselves and what they make or change. */
const MADE_HOW = [
  `OR${GAP}+REPLACE`,
  `ALGORITHM${GAP}*=${GAP}*[A-Za-z]+`,
  `DEFINER${GAP}*=${GAP}*(?:CURRENT_USER${GAP}*\\(${GAP}*\\)|${ACCOUNT_PART}(?:@${ACCOUNT_PART})?)`,
  `SQL${GAP}+SECURITY${GAP}+[A-Za-z]+`,
  'UNIQUE',
  'FULLTEXT',
  'SPATIAL',
].join('|')
/** What CREATE, ALTER and DROP commit for. TEMPORARY is not among them: such a table commits nothing. */
const MADE = 'DATABASE|SCHEMA|TABLE|INDEX|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT|USER'
/**
 * Statements that commit what is open before they do anything of their own, by their first
 * words: when one of these fails and the transaction that was open is gone, it was committed,
 * unless that commit itself is what failed. None of them runs statements of the file's
 * choosing, so nothing else can have rolled it back. Only an error known to come from the
 * statement's own work after that commit (see `cameAfterCommit`) says it held: after any other,
 * whether the transaction was committed is not known.
 *
 * Only what is sure to be one is on it, each kind seen to commit before it fails on MySQL and
 * on MariaDB. Anything else that ended the transaction (a CALL, an EXECUTE, a COMMIT that
 * failed, a statement behind a comment, a CREATE AGGREGATE FUNCTION, which no server was seen
 * to commit for) may have rolled it back, and is not taken at its word.
 */
export const COMMITS_FIRST = new RegExp(
  `^${GAP}*(?:` +
    [
      `(?:CREATE|ALTER)(?:${GAP}+(?:${MADE_HOW})${WORD_END})*${GAP}+(?:${MADE})`,
      `DROP${GAP}+(?:${MADE}|TABLES)`,
      `RENAME${GAP}+(?:TABLES?|USER)`,
      `LOCK${GAP}+TABLES?`,
      'TRUNCATE',
      'GRANT',
      'REVOKE',
    ].join('|') +
    `)${WORD_END}`,
  'i',
)
/**
 * SET with what it sets right behind it: a variable's name or @, a word like GLOBAL or NAMES.
 * It can't roll back, for it runs no statement. It can commit (see STAYS_WITHIN), but then the
 * server ends the transaction with it: after every SET that commits that was tried (autocommit
 * turned on, SET PASSWORD) none was open, on MySQL 8.4 and MariaDB 11.4. So with a transaction
 * open after it, it committed nothing. MariaDB's SET STATEMENT … FOR runs any statement, and is
 * not this; nor is a SET with a comment behind it, which may hide that word.
 */
export const ONLY_SETS = new RegExp(`^${GAP}*SET${GAP}+(?!STATEMENT${WORD_END})[A-Za-z_@\`]`, 'i')
/** What START TRANSACTION may say of the transaction it opens. */
const HOW = `(?:WITH${GAP}+CONSISTENT${GAP}+SNAPSHOT|READ${GAP}+(?:ONLY|WRITE))`
/**
 * Statements that open a transaction and do nothing else, from first character to last: BEGIN,
 * BEGIN WORK, and START TRANSACTION with its own words. Whole, because what follows the word
 * decides: MariaDB's BEGIN NOT ATOMIC starts a block of statements of any kind.
 */
export const OPENS = new RegExp(
  `^${GAP}*(?:BEGIN(?:${GAP}+WORK)?|START${GAP}+TRANSACTION(?:${GAP}+${HOW}(?:${GAP}*,${GAP}*${HOW})*)?)${GAP}*$`,
  'i',
)

/**
 * Whether the error of a statement that commits first is one this server was seen to give only
 * after that commit held: on AFTER_COMMIT, or on its own list. Never with a SQLSTATE that says
 * a transaction was rolled back: no error on the lists has one, so a number that comes with it
 * is some other error. After any other, that commit may be what failed, and then everything
 * before the statement is undone.
 */
export function cameAfterCommit({ errno, code }: ServerError, product: string): boolean {
  if (code.startsWith(ROLLED_BACK_CLASS)) return false
  return AFTER_COMMIT.has(errno) || AFTER_COMMIT_ON[product]?.has(errno) === true
}

/**
 * Whether the error is one a failed commit is known to be answered with: its SQLSTATE says a
 * transaction was rolled back (a server in a cluster refuses a commit that another server's
 * conflicts with), or it is one of COMMIT_FAILED.
 */
export function mayBeTheCommit({ errno, code }: ServerError): boolean {
  return code.startsWith(ROLLED_BACK_CLASS) || COMMIT_FAILED.has(errno)
}
