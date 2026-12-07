/*
 * What the New dialog and the create endpoints say to each other. Types only: the browser takes
 * them as types from `@otwdesign/db-core`, and nothing of this runs there.
 *
 *   GET  create-options?connection=[&lists=1]   CreateOptions
 *   POST create         CreateRequest, as JSON   CreatePlan for a dry run, CreateDone for a run
 *
 * The browser sends fields; the server writes every statement. A dry run answers with the
 * statements and their plan, the SHA-256 of them; a run sends that plan back, and the server
 * builds the statements again and runs nothing unless they are the same (409 `plan-changed`).
 *
 * A refusal is the API's usual `{ error: { code, message } }`, and comes only before anything was
 * sent to the database: an error status means nothing ran. Once a statement has been sent, a run
 * answers 200 with what became of each, whatever fails after.
 *
 *   403  `read-only`     the viewer may not write to the connection
 *   400  `one-database`  the connection is pinned to its own database, and this would leave it:
 *                        a database, a user, or a table in another
 *   400  `bad-request`   a field the tool won't send: a system database, a name that isn't one,
 *                        a password with a dry run, or none with a user's run
 *   409  `create-limit`  two creates already run on the connection
 *   409  `plan-changed`  the statements built now are not the ones shown
 *   502  `connection-failed`  no connection could be had to send them on
 */

/** What the login may make, as its grants read: a help, not a guard. The server decides. */
export interface CreateMay {
  /**
   * `CREATE` on everything, on a pattern of databases' names, or on a name no database has yet.
   */
  database: boolean
  /** `CREATE USER`, or `INSERT` on everything. */
  user: boolean
  /**
   * `CREATE` in a database: anywhere, or on a connection pinned to its own database, there.
   */
  table: boolean
}

/** What the New dialog may offer. */
export interface CreateOptions {
  may: CreateMay
  /**
   * Why nothing is offered, when the login's grants couldn't be read: the server's own words for
   * what SHOW GRANTS was refused with.
   */
  unreadable?: string
  /** With `lists=1`, when the dialog opens: what its forms offer. */
  lists?: CreateLists
}

/** What the forms offer to choose from, from the server's own rows. */
export interface CreateLists {
  /** `MySQL` or `MariaDB`. */
  product: string
  /** Such as `8.4.3`. */
  version: string
  /** The server's own character set, `character_set_server`. */
  characterSet: string
  /** Every collation the server has: its own first, then the rest of its character set's, then the others. */
  collations: CreateCollation[]
  /**
   * The databases the login sees, the server's own left out, in order: each with what the login
   * may do there and pass on, of `privileges`, by its grants.
   */
  databases: CreateListedDatabase[]
  /**
   * The most the login may do and pass on, of `privileges`, in a database the server doesn't
   * list yet, whatever its name: by its grants on everything, on patterns of names, and on names
   * no database has yet, all together. A new database of a given name gets no more, and may get
   * less, which the Review then says: a new user's database of its own name, granted every
   * privilege, is offered only where this has them all.
   */
  unlisted: Pick<CreateListedDatabase, 'privileges' | 'grantable'>
  /** What a user may be granted on a database on this server, in phpMyAdmin's groups. */
  privileges: CreatePrivilege[]
  /**
   * The tool's login as the server knows it, USER(): the name it signed in with, and the host
   * the server sees it come from, which a new user's host is by default.
   */
  login: { user: string; host: string }
  /**
   * The server skips resolving names (skip_name_resolve): a login at `localhost` then signs in
   * over its socket alone.
   */
  skipNameResolve: boolean
  /** The longest user's name and host the server takes, in characters. */
  most: { user: number; host: number }
  /**
   * Where the login may create databases of some names alone, its `CREATE` being on those names
   * exactly and on no pattern or everything: those of them the server doesn't list yet, as the
   * grants name them. Absent where its grants let it create others, or none.
   */
  creatable?: string[]
  /** The types a table's column may have on this server, in the order the Table form offers them. */
  types: CreateColumnType[]
}

/**
 * A type a column may have, and what the Table form asks of it. The server writes it by its
 * name, from the tool's own table for the server's product and version.
 */
export interface CreateColumnType {
  /** In capitals, as the statement writes it: `INT`, `VARCHAR`. */
  name: string
  group: 'number' | 'time' | 'text' | 'binary' | 'other'
  /**
   * What it is sized by: `length`, a length it must have, up to `most`; `precision`, DECIMAL's
   * digits and those after the point, both optional; `fraction`, a second's digits, 0 to 6,
   * optional; `values`, ENUM's or SET's; `none`.
   */
  size: 'none' | 'length' | 'precision' | 'fraction' | 'values'
  /**
   * With `length`: the longest it takes, in characters, or bytes for BINARY and VARBINARY. A
   * VARCHAR's is in a character set of one byte a character: in its database's, a column holds
   * this many bytes, and so fewer characters (`CreateListedDatabase.characterSet`).
   */
  most?: number
  /**
   * What a value as its default is: `whole`, a whole number in the type's range, which alone may
   * be UNSIGNED and AUTO_INCREMENT; `decimal`, a number with no more digits than the type has;
   * `number`, any number; `string`, text, quoted; `expression`, text, written as an expression,
   * `DEFAULT ('…')` (TEXT and BLOB); `json`, a JSON text so written; `member`, one of ENUM's
   * values; `members`, SET's, separated by commas; `none`, no value, where the server takes
   * none (TEXT, BLOB and JSON before MySQL 8.0.13).
   */
  value:
    | 'whole'
    | 'decimal'
    | 'number'
    | 'string'
    | 'expression'
    | 'json'
    | 'member'
    | 'members'
    | 'none'
  /** Now may be its default, and what it is set to on update: DATETIME and TIMESTAMP. */
  now?: true
  /** It takes no index (TEXT, BLOB, JSON): nor does a CHAR or VARCHAR over 768 characters. */
  unindexed?: true
}

/** A database the login sees, and what its grants let it do and pass on there. */
export interface CreateListedDatabase {
  name: string
  /** Of the server's `privileges`, those the login holds there. */
  privileges: string[]
  /** Of those, the ones it may pass on: it holds them with the grant option. */
  grantable: string[]
  /**
   * Its own character set, which a new table's text takes, and the most bytes one of its
   * characters takes (utf8mb4's 4): a VARCHAR there holds `most` bytes. Absent where the server
   * didn't say.
   */
  characterSet?: { name: string; bytes: number }
}

/** A privilege a user may be granted on a database, and its group in phpMyAdmin's form. */
export interface CreatePrivilege {
  /** In the server's words, such as `SELECT` or `CREATE TEMPORARY TABLES`. */
  name: string
  group: 'data' | 'structure' | 'administration'
}

export interface CreateCollation {
  name: string
  characterSet: string
}

/** What to make. */
export type CreateMake = CreateDatabase | CreateUser | CreateTable

/** A database, empty, with its collation: one of the server's, by name. */
export interface CreateDatabase {
  kind: 'database'
  name: string
  collation: string
}

/**
 * A login: `name` at `host`, with a password, and what it may do in databases. Its statements
 * run in this order: CREATE USER, so that its usual refusals leave nothing made; the database of
 * its name; on MariaDB, NO_AUTO_CREATE_USER added to the session; then the GRANTs.
 */
export interface CreateUser {
  kind: 'user'
  name: string
  /** Where it signs in from: a host's name, an address, `localhost`, or a pattern such as `%`. */
  host: string
  /** A database of its name made after it, empty, with all privileges on it. */
  database: boolean
  /** Privileges on databases the server lists, a row each: 16 at most. */
  grants: CreateGrant[]
}

/** What a user is granted on one database, by the names `CreateLists.privileges` has. */
export interface CreateGrant {
  database: string
  privileges: string[]
}

/**
 * A table: its database, one the server lists; its name; its columns, in order; and its primary
 * key. One statement, `CREATE TABLE`, which makes all of it or nothing. No foreign keys, indexes
 * of several columns, generated columns, checks, partitions, engine, collations or comments: for
 * those, the Review's statement opens in a SQL editor.
 */
export interface CreateTable {
  kind: 'table'
  database: string
  name: string
  /** One at least, 100 at most, their names different ignoring case. */
  columns: CreateColumn[]
  /** The primary key's columns by name, in its order: none, or one or more. */
  primaryKey: string[]
}

/** A column of a new table. */
export interface CreateColumn {
  name: string
  /** One of `CreateLists.types`, by its name. */
  type: string
  /**
   * The length of a CHAR, VARCHAR, BINARY or VARBINARY; DECIMAL's precision; the digits of a
   * second of a TIME, DATETIME or TIMESTAMP. A whole number.
   */
  length?: number
  /** DECIMAL's digits after the point, with its precision. */
  scale?: number
  /** ENUM's or SET's values, in order. */
  values?: string[]
  /** A whole number's: no sign. */
  unsigned?: boolean
  /** It takes NULL. A primary key's column never does. */
  nullable: boolean
  default: CreateDefault
  /** A whole number's: the next one, of a row given none. First in the primary key, or indexed. */
  autoIncrement?: boolean
  /** DATETIME's and TIMESTAMP's: set to now when its row changes. */
  onUpdateNow?: boolean
  /** An index of its own on it, or a unique one. */
  index?: 'index' | 'unique'
}

/** A column's default: none, NULL, a value as `CreateColumnType.value` says, or now. */
export type CreateDefault =
  { kind: 'none' } | { kind: 'null' } | { kind: 'value'; value: string } | { kind: 'now' }

/** What POST create takes. */
export interface CreateRequest {
  connection: string
  make: CreateMake
  /** Only build and answer the statements: nothing is sent to the server. */
  dryRun?: boolean
  /** With a run: the dry run's `plan`, which the statements built now must have. */
  plan?: string
  /**
   * A user's password, sent with its run and never with a dry run: no statement shown, and no
   * line logged, holds it. They have `<password>` in its place.
   */
  password?: string
}

/** A dry run's answer: the statements a run would send, in order, as they are shown. */
export interface CreatePlan {
  statements: string[]
  /** The SHA-256 of the statements, in hex: what the run sends back. */
  plan: string
  notes: CreateNote[]
}

/** Something the Review says beside the statements. */
export interface CreateNote {
  message: string
  /** By what the server says of itself, it is likely to refuse a statement: Create anyway. */
  refusal?: true
}

/**
 * What became of a statement: `ran`; `refused`, with the server's error; `not-run`, after one
 * that was refused or in doubt, or never sent, its connection lost before it; `in-doubt`, sent
 * and stopped at the time limit or under a lost connection, so whether it ran is not known.
 */
export type CreateState = 'ran' | 'refused' | 'not-run' | 'in-doubt'

export interface CreateOutcome {
  statement: string
  state: CreateState
  /**
   * With `refused`: the server's error, as the `mysql` client prints it. For the statement that
   * holds the password, the message is the tool's own for that error number, never the
   * server's: a server's message quotes the statement.
   */
  error?: { errno: number; code: string; message: string }
}

/** A run's answer: each statement's outcome, in order, and what was made as the server lists it. */
export interface CreateDone {
  outcomes: CreateOutcome[]
  /**
   * The database made, or the one a table was made in, as the server lists it (its case may be
   * its own); absent when it isn't, or when it couldn't be read back, which a note then says.
   */
  database?: string
  /** The table made, as the server lists it in `database`; absent as `database` may be. */
  table?: string
  /** What the Done says beside the outcomes: that the name couldn't be read back, and why. */
  notes?: CreateNote[]
}
