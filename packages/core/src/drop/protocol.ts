/*
 * What the Drop dialog, the sidebar's menus and the drop endpoints say to each other. Types only:
 * the browser takes them as types from `@otwdesign/db-core`, and nothing of this runs there.
 *
 *   GET  drop-options?connection=&database=                DropOptions: the sidebar's menus
 *   GET  drop-options?connection=&database=[&name=]&facts=1  DropFacts: what the dialog shows
 *   POST drop         DropRequest, as JSON                  DropPlan for a dry run, DropDone for a run
 *
 * The browser names what goes; the server writes the one statement, from the names as it lists
 * them. A dry run answers with the statement and its plan, a SHA-256 of it and of what it names as
 * the server has it (a table's CREATE_TIME and columns, a view's definition, what a database
 * holds); a run sends that plan back, with the name typed to confirm, and the server builds the
 * plan again from what it lists then and runs nothing unless it is the same (409 `plan-changed`).
 *
 * A refusal is the API's usual `{ error: { code, message } }`, and comes only before anything was
 * sent to the database: an error status means nothing ran. Once the statement has been sent, a
 * run answers 200 with what became of it, whatever fails after.
 *
 *   403  `read-only`     the viewer may not write to the connection
 *   400  `no-drop`       the connection's driver drops nothing here: MySQL and MariaDB only
 *   400  `one-database`  the connection is pinned to its own database: no database goes, and no
 *                        table outside it
 *   400  `bad-request`   a field the tool won't send: the shape, a name typed to confirm that
 *                        isn't the name
 *   400  `refused`       what the tool never sends: the server's own databases, the database
 *                        the connection's URL names (as the server names it too, and on a
 *                        server that tells names apart one whose name differs from it in case
 *                        alone), a name the server doesn't list, one another table's foreign
 *                        key refers to as far as the login sees, and TRUNCATE of such a table
 *                        or of a MariaDB system-versioned one
 *   409  `drop-limit`    two runs already go on the connection (a dry run takes no place)
 *   409  `plan-changed`  the plan built now is not the one shown: the statement, or what it
 *                        names, changed since
 *   502  `connection-failed`  no connection could be had to send it on
 */

/** What goes: a table, a view, a database, or a table's rows. */
export type DropKind = 'table' | 'view' | 'database' | 'empty'

/** What a drop names, as the server lists it. */
export interface DropWhat {
  kind: DropKind
  /** The database: the one that goes, or the one the table or view is in. */
  database: string
  /** The table or view; absent for a database. */
  name?: string
  /** How a table is emptied: `truncate` (TRUNCATE TABLE) or `delete` (DELETE FROM). */
  how?: 'truncate' | 'delete'
}

/** What POST drop takes. */
export interface DropRequest {
  connection: string
  drop: DropWhat
  /** Only build and answer the statement: nothing is sent to the server. */
  dryRun?: boolean
  /** With a run: the dry run's `plan`, which the statement built now must have. */
  plan?: string
  /** With a run: the name typed to confirm, the table's or the database's, exactly. */
  confirm?: string
}

/**
 * Whether one choice is offered, and why not where it isn't: the login's grants (a help: the
 * server decides), or what the tool never sends (a foreign key that refers to it, the
 * connection's own database).
 */
export interface DropChoice {
  allowed: boolean
  why?: string
}

/** What the sidebar's menus offer in one database. */
export interface DropOptions {
  /** The database, as the server lists it. */
  database: string
  /** Drop database… */
  drop: DropChoice
  /** Its tables and views, as the server lists them, each with what may be done to it. */
  items: DropItem[]
}

/** A table or view of the database, and what may be done to it. */
export interface DropItem {
  name: string
  kind: 'table' | 'view'
  /** Drop table… or Drop view… */
  drop: DropChoice
  /** Empty table…: by Truncate or by Delete, whichever the login may. Tables alone. */
  empty?: DropChoice
}

/** A table's rows: exact, counted up to 100,000 within 5 seconds; else about, the server's guess. */
export interface DropRows {
  count: number
  exact: boolean
}

/** A table or view, by its database and name. */
export interface DropName {
  database: string
  name: string
}

/** What the dialog shows of what goes, read from the server when it opens. */
export interface DropFacts {
  kind: 'table' | 'view' | 'database'
  /** `MySQL` or `MariaDB`. */
  product: string
  database: string
  /** The table or view, as the server lists it. */
  name?: string
  /** Dropping it. */
  drop: DropChoice
  /** A table's: emptying it by TRUNCATE, which needs DROP and no foreign key that refers to it. */
  truncate?: DropChoice
  /** A table's: emptying it by DELETE, which needs DELETE. */
  delete?: DropChoice
  /** A table's rows; for a database, all its tables' together, about. Null where not known. */
  rows?: DropRows | null
  /** Its size on disk, data and indexes, in bytes; a database's all together. Null where not known. */
  bytes?: number | null
  /** A table's triggers, which go with it, and on which event each fires. */
  triggers?: { name: string; event: string }[]
  /**
   * The views that read a table or view. On MariaDB, which lists no such thing, those whose
   * definition names it (`viewsByName`): they may read it.
   */
  views?: DropName[]
  viewsByName?: boolean
  /** A table's or view's CREATE statement, as the server writes it; null where it wouldn't. */
  create?: string | null
  /** A table's storage engine, as the server names it (`InnoDB`, `MyISAM`); null where it names none. */
  engine?: string | null
  /**
   * A table's engine undoes a statement stopped partway: InnoDB, and nothing the tool can't be
   * sure of. Where it is false, a DELETE stopped at its time limit or by an error keeps what it
   * deleted before then: Delete every row is not all or nothing.
   */
  transactional?: boolean
  /** What a database holds, as far as the login sees. */
  counts?: { tables: number; views: number; routines: number; events: number; triggers: number }
}

/** Something the Review says beside the statement. */
export interface DropNote {
  message: string
  /** By what the server says of itself, it is likely to refuse the statement. */
  refusal?: true
}

/** A dry run's answer: the statement a run would send. */
export interface DropPlan {
  statement: string
  /**
   * A SHA-256, in hex, of the statement and of what it names as the server has it: what the run
   * sends back.
   */
  plan: string
  notes: DropNote[]
}

/**
 * What became of the statement: `ran`; `refused`, with the server's error; `not-run`, its
 * connection lost before it was sent; `in-doubt`, sent and stopped at the time limit or under a
 * lost connection, so whether it ran is not known.
 */
export type DropState = 'ran' | 'refused' | 'not-run' | 'in-doubt'

export interface DropOutcome {
  statement: string
  state: DropState
  /** The server's error, as the `mysql` client prints it. */
  error?: { errno: number; code: string; message: string }
}

/** What the server lists after a statement that didn't run, or may not have. */
export interface DropLeft {
  /** It is still there; null where it couldn't be read, which a note then says. */
  there: boolean | null
  /** A database still there: its tables and views now, the first 50 by name. */
  items?: { name: string; kind: 'table' | 'view' }[]
  /** How many tables and views it holds now, all of them. */
  total?: number
  /** An emptied table still there: its rows now. */
  rows?: DropRows | null
}

/** A run's answer. */
export interface DropDone {
  outcome: DropOutcome
  /** After anything but `ran`: what the server lists now. */
  left?: DropLeft
  /** What Done says beside it. */
  notes?: DropNote[]
}
