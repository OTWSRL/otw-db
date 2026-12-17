# @otwdesign/db-core

## 1.9.0

### Minor Changes

- 3b7ffc1: The app has a second view, Classic view: the same tool a page at a time, a server laid out as a tree
  of its databases and each level's pages, in OTW DB's own look. A tree of the databases and their
  tables on the left, which opens a database from the catalog already read, filters by name, draws
  only the rows in view (a schema of 3,000 tables opens in a few frames) and moves with the arrows,
  Home, End and Enter; a breadcrumb on top, Server » Database » Table, each part a link to its page,
  the server's with its product, version, environment color and read-only lock, and on PostgreSQL the
  database between, which opens the database picker; the page's tabs; and the console docked at the
  bottom, a bar until it's opened. Only the tabs whose feature the connection and its viewer have are
  there.

  The server's page lists its databases, each a link (on PostgreSQL the server's, from the picker's
  list, and the open one's schemas), with SQL, and Import and New on MySQL and MariaDB for a viewer
  who may write. A database's page has Structure (its tables and views with their estimated rows and
  size, Browse, Structure, and Empty and Drop where the sidebar's ⋯ offers them, greyed with the
  server's why on a line under them; 250 at a time), SQL, Import, Back up and restore on PostgreSQL,
  and Operations (New, Drop database…). A table's page has Browse, Structure, SQL (a select of the
  table, its names in full and quoted for the driver, to start with), Export (CSV, JSON or SQL
  INSERTs, with Browse's filters and order) and Operations (Empty table…, Drop table… or Drop view…).
  A database or table the server doesn't list has a page that says so, with a way up and Refresh, and
  asks for no rows. Browse says which rows show and of how many, the page's statement, the pages (25
  to 500 rows, remembered), Count and the filter bar; each row has a tick, which names its row by its
  key, and Edit · Copy · Delete, and With selected: Delete is under the rows. They stage, as every
  edit does: Edit opens the row's first cell that may be edited, Copy stages a new row with the row's
  values but those the database fills (an identity, an auto-increment, a serial, a generated column,
  and a primary key's columns with a default of any kind, such as a uuid's; where the key has none, or
  one every copy takes alike, the page says so at once), Delete stages its deletion, and the bar's
  Commit shows the SQL before one transaction runs it. Every SQL tab says over its editor where its
  statements run (the connection's own database on MySQL and MariaDB, the open database on PostgreSQL,
  the file on SQLite), and on another database's or a schema's page that names go in full, with an
  example; a production run's question says so too. Import SQL, New, Drop and Empty, Back up and
  restore and the picker open as their own dialogs, the focus back where it was after; the tree's New
  under a database (there where the login may make a table) and Operations' New open on its Table
  form, and New's Open in a SQL editor adds its statements after what the page's SQL tab holds.
  Completion offers no name that doesn't show as it is, nor, on another database's page, one without
  its database. A drop moves the page up to what is left (a table's to its database's Structure, a
  database's to the server's page), and closes Tabbed view's tabs of it, the answer that was lost
  included; an import or a New goes to the database as the server lists it. Every name from the
  database shows cleaned, on one line and bounded.

  The address names the page after the connection and the database, which read as before
  (`#shop?schema=shop&table=customers&tab=structure`), so a reload, Back and Forward come back to it;
  where the browser has the Navigation API, Back, Forward and an address typed ask what the links
  ask before losing staged edits or stopping a run, and staying goes back to the step it was at.
  Tabbed view's toolbar has Classic view, and Classic's navigation Tabbed view: the switch keeps the
  connection, the database, the table in front, every staged edit (Tabbed opens a tab for each
  table that has some) and Tabbed's tabs and their SQL, even where the browser keeps nothing; it
  asks first while a statement or a Go runs, and is kept in the browser (`otw-db:view`). In Classic
  view, Connections and another database ask first where staged edits would go, and so does closing
  or reloading the page. ⌘P opens a table's Browse, ⌘E the page's SQL tab; ⌘R, ⌘K and ⌘F are as in
  the tabs. Its script is a file of its own (about 38 KB, 12 KB compressed), fetched when it first
  shows; a visit in Tabbed view fetches the same scripts as before. Its rules are in the one
  stylesheet, each scoped under its frame, its text at 4.5:1 or more in light and dark, and it works
  inside a host's shadow root.

  `createDbAdmin({ view: 'classic' })` makes it the default until each person chooses
  (`UiConfig.view`, written into the page only when set; anything but `tabbed` or `classic` throws),
  and so does `createDbRoute()`, which takes the same options; the `otw-db` command takes
  `--view classic`, and `startServer()` a `view`. Each person's own choice wins. Tabbed view is as it
  was, but for one fix: its filter bar now filters on a column whose name starts with a space or holds
  two in a row. Its workspace's model, its table tab's rows, edits and review, and its dialogs are
  shared with Classic view now, a hook and a component each.

### Patch Changes

- Updated dependencies [3b7ffc1]
  - @otwdesign/db-ui@1.9.0

## 1.8.0

### Minor Changes

- fe19c82: On MySQL and MariaDB a write viewer drops tables, views and databases, and empties tables, from
  the sidebar. Every table and view has a ⋯, shown on hover and on focus, that a right-click, the
  menu key or ⇧F10 opens too: Open, Structure, Empty table… and Drop table…, or Open and Drop
  view…; the database at the top of the sidebar has one with Drop database…. What the login's
  grants don't allow (`DROP` or `DELETE` on everything, on the database, or on that one table) is
  greyed with why, the server's own databases and the one the connection's URL names too.

  The dialog, a file of its own fetched when a menu first asks for it, reads what goes from the
  server: a table's rows (counted up to 100,000 within 5 seconds, else about), its size, the
  triggers that go with it, the views that read it (on MariaDB those whose definition names it),
  the tabs that close; a database's tables, views, routines, events, triggers, rows and size. A
  foreign key of another table that refers to it is a refusal, by name. Empty offers Truncate or
  Delete every row, Truncate where the login may and no key refers to the table (a MariaDB
  system-versioned table refuses it); Delete every row is all or nothing on InnoDB alone, and says
  so on MyISAM, Aria and the like, which keep what a stopped DELETE removed. The Review shows the
  one statement the server wrote, what a DELETE does to the rows that refer to the table, followed
  from table to table across databases with the keys they go by (CASCADE, SET NULL, a refusal where
  a key holds rows back, a key of a table to itself, a cascade past InnoDB's 15 levels), the
  history a system-versioned table keeps, on MySQL a view another login defined that SYSTEM_USER
  may stop, its triggers, and Copy CREATE TABLE and Export of the rows; the name is typed to
  confirm, shown between quotes with its spaces as they are, and on production the button reads
  "Drop on production" and a second question asks, which keeps the focus (Tab stays in it, Escape
  closes it alone). Where what goes changed since the Review, the dialog reads it again and shows
  the Review anew. Done says whether it ran, was refused or is in doubt, and after anything but
  "ran" what the server lists now: MariaDB's DROP DATABASE drops part of a database before it
  refuses. The sidebar is read again, and Done says once it has been; the tabs of what is gone
  close, after an answer that was lost those of what the sidebar no longer lists, and after a
  database the sidebar moves to the connection's own. The focus then goes to the next row of the
  sidebar, a grid's count from Count goes, and the row panel shows no row of a tab that has closed,
  which it did after a tab's ✕ too. On a pinned connection everything in another database is
  greyed with why; Truncate and Delete every row are one group of radios; a menu with no room
  below its ⋯ opens above it; and Escape in the Review's Export menu closes that menu alone.

  The core answers `GET drop-options` (the menus' choices, `{ allowed, why }`; with `facts=1` what
  the dialog shows) and `POST drop` (a dry run's statement and plan, or, with the plan and the name
  typed as `confirm`, its run on an import's connection of its own, with the import's statement
  limit, two runs at once per connection, dry runs aside). It refuses before sending the server's
  own databases, the URL's database (as the server names it too, and on a server that tells
  names apart, a database whose name differs from it in case alone), anything outside a pinned
  connection's own, a name it doesn't list or lists as another kind, what a foreign key refers to
  as far as the login sees, and Truncate of such a table; and it runs nothing if the plan built
  again isn't the one shown, the plan holding what the statement names as the server has it (a
  table swapped under its name, or a database that holds more, is 409). A DELETE turns autocommit
  on in its own session first; a DROP or TRUNCATE waits 10 seconds at most for another session
  that holds what it drops, then is refused, rather than holding every read of it for the
  statement's limit. After an emptying that ran on MySQL 8.0.24 or later, an `ANALYZE
NO_WRITE_TO_BINLOG TABLE` refreshes MySQL's cached count of its rows where the login may, and
  those of up to 20 tables its cascade deleted rows from; before 8.0.24, where it would hold every
  new read of the table, Done says the counts may be old instead. `Capabilities.drop` says a driver
  can, the audit log has the action `drop` (`DropAudit`, logged before the statement is sent and
  after; the ANALYZE with `analyze`), and `DropOptions`,
  `DropFacts`, `DropPlan`, `DropDone` and their parts are exported types. New and Drop share one
  run module, and the grants reader learns a table's own rows (`GRANT DROP ON db.t`, beside
  column privileges).

### Patch Changes

- Updated dependencies [fe19c82]
  - @otwdesign/db-ui@1.8.0

## 1.7.0

### Minor Changes

- 177e46a: The SQL editor has a bar under it: how many statements it holds, **Run statement** (⌘↵), which
  runs the one at the cursor, and **Go** (⇧⌘↵), which runs every statement in order, whatever is
  selected, and stops at the first that fails. While it runs, Go reads "Running 2 of 5…", and
  Cancel stops the statement on the server and runs no more. Each statement has a result tab named
  by its number, first word and outcome ("1 SELECT · 20 rows", "2 UPDATE · 3 affected", "⚠ 3
  failed"); those never run are listed greyed ("4 not run"), and a line says "3 of 5 ran · 120 ms ·
  stopped at 3". The tab shown at the end is the failure, or else the last statement's. The tabs scroll within
  the results, however many there are, and the bar stays in view. A run stopped between two
  statements says why ("Canceled before statement 81."). Started from the keyboard, the focus stays
  on the bar's button while it runs, and a screen reader hears when it starts and how it ended.

  For a `write` viewer on MySQL, MariaDB and PostgreSQL, a Go runs on one session of its own: a
  `USE` or `SET search_path`, a variable, a temporary table, `LOCK TABLES` and a transaction reach
  the statements after them, and the session is closed at the end, so none of it reaches anyone
  else. A transaction left open after the last statement is committed, and the results say so;
  after a failure, a Cancel, the run's time limit or the browser leaving (the editor closed too) it
  is rolled back, and the results say which statements are not kept. A transaction the server
  rolled back itself (a deadlock on MySQL and MariaDB, a `COMMIT` it refused) is said to be the
  server's doing; where what was kept can't be known (the connection went), the results say only
  that. Before, each statement ran on a connection of its own, so a `START TRANSACTION; UPDATE …`
  committed the `UPDATE` at once, and after a failure what ran before it stayed committed. Read
  viewers and SQLite still run a statement at a time, each on a session of its own, and keep a
  Go's rows within the same budget in the browser.

  A Go always ends: a PostgreSQL statement that a cancel request doesn't stop (a proxy that drops
  it, a Go that turned `statement_timeout` off) is canceled from another connection, and then has
  its session ended and its connection closed. Each Go has a connection of its own, never one of
  PostgreSQL's pool of three, and a viewer runs 2 at once on a connection, a connection 6.

  PostgreSQL's `COPY … FROM STDIN` and `COPY … TO STDOUT`, sent from the SQL editor, no longer end
  the host's process (pg-cursor had no way to answer them, so pg threw where it reads its socket):
  the statement fails and says to use psql, or Back up and restore, and the connection goes on.

  On MySQL and MariaDB the editor splits statements as MySQL reads them, with the import's
  splitter: backslash escapes, backticks, `#` and `-- ` comments, `/*! … */` (and `/*M! … */` on
  MariaDB), and `DELIMITER`, so a procedure's or a trigger's body stays whole; History keeps such a
  statement between its `DELIMITER` lines, so it runs whole again. With the cursor on a comment
  line, ⌘↵ runs the statement below it, as on PostgreSQL. It splits under the
  `sql_mode` a session starts with, which `/api/tables` now answers as `sqlMode`
  (`Driver.sqlMode()`). The splitter is fetched with the editor, in a small file of its own the
  Import SQL dialog shares; the first script stays under its limit.

  On a `production` connection a Go asks once, saying how many of its statements look like writes,
  and lists them. MySQL's own writes count now too: `REPLACE`, `RENAME`, `LOAD`, `OPTIMIZE`,
  `REPAIR`, `FLUSH`, `KILL`, `RESET`, `PURGE`, `INSTALL`, `UNINSTALL`, `HANDLER`, `XA`, `SET
GLOBAL` and `PERSIST`, `SET PASSWORD`, `CHANGE`, `START` and `STOP REPLICA`, `EXECUTE`, MariaDB's
  compound statements (`BEGIN NOT ATOMIC`, `IF`, `CASE`, the loops, labelled blocks), `SELECT … INTO
OUTFILE` and `DUMPFILE`, and what a `/*! … */` or a MariaDB `SET STATEMENT … FOR` holds. A
  statement in a `/*! … */` is named by the command inside it on its tab.

  For hosts and drivers:

  - `POST /api/script?connection=…&database=…` takes `{ statements, scriptId }` and answers a line
    of JSON for each statement (`ScriptLine`), a heartbeat every 10 seconds, and a last line with
    how the run ended and what became of a transaction it left open (with `by`, the run or the
    server, and `since`, where it began). Cancel is `/api/cancel` with the run's id. A Go takes
    1,000 statements and 4 MiB at most; more is refused before anything runs. A viewer's third Go
    at once on a connection, and a connection's seventh, are refused (409 `script-limit`) before
    their body is read.
  - `limits.scriptMs` (5 minutes by default, a whole number from 1 to 2,147,483,647) is how long a
    whole Go may run; past it the statement that runs is stopped and none after it starts. A result
    keeps up to `maxRows` rows, and a run ten times that: past it a result keeps its count only.
  - `Driver.script()` gives a `ScriptSession` (the MySQL and PostgreSQL drivers have it, each on a
    connection of its own), and `capabilities.script` says so. A session names its `product`, and
    its `query()` answers whether a transaction is open after the statement (`ScriptAnswer`).
    `Limits` has an optional `scriptMs`, so a host's own `Limits` written before it still
    type-checks; `QueryOptions`, one statement's, takes `maxRows` and `timeoutMs` as before.
  - `/api/query` takes an optional `run`, the Go a statement is one of, and `/api/connections` lists
    each connection's `maxRows`.
  - The audit log's `query` events of a Go carry its id as `run`, a read viewer's and SQLite's too,
    and so does what the Go did at its end: `COMMIT -- left open by the run`, or `ROLLBACK --
stopped at statement 3`, with an error only when that statement failed. What the server did
    itself, with nothing sent for it, is a comment of its own.

### Patch Changes

- Updated dependencies [177e46a]
  - @otwdesign/db-ui@1.7.0

## 1.6.0

### Minor Changes

- 888ff61: On MySQL and MariaDB the sidebar lists every database the login sees, empty ones too, and opens on
  the connection's own even while it has no table, never on a made-up `public`. After an import it
  shows the database the file went into, unless another was chosen since. A connection pinned with
  `databases: 'one'` adds no empty database but its own.

  Drivers may offer `schemas()`, every schema the login sees, empty ones too; the MySQL driver has
  it, and `/api/tables` answers it as `schemas` beside `tables`.

  On MySQL and MariaDB a write viewer whose login may create a database has New in the toolbar. It
  makes an empty database from a name and a collation, after a Review of the exact statement the
  server wrote; on a `production` connection the Review asks "Create on production?". Where the
  grants say the server is likely to refuse, the Review says so and the button reads Create anyway.
  The sidebar then shows the new database. The dialog is a file of its own, fetched when New first
  opens.

  New makes users too, where the login may (`CREATE USER`, or `INSERT` on everything): a name, a
  host (where the tool connects from by default, `localhost`, `%` or one typed), a password of 24
  characters made in the browser or one typed, and none, a new database of the user's name with
  every privilege, or up to 16 databases the server lists with Read, Read and write rows,
  Everything or phpMyAdmin's ticks, what the login can't pass on greyed: the new database too,
  where the login may create none or pass on every privilege in none it makes. A typed password
  the server would refuse (a pasted tab) is said at its field before the Review. The statements run
  `CREATE USER` first, then the database, on MariaDB `NO_AUTO_CREATE_USER`, then the `GRANT`s, each
  database's name escaped as the server reads it (as it is under MySQL's `partial_revokes`, which
  the Review warns of). The password goes with the run alone, never a dry run; what is shown,
  logged and answered has `<password>` in its place, and a refusal of `CREATE USER` is told in the
  tool's words, never the server's. MySQL is sent the text, which it keeps out of its logs; MariaDB
  its `mysql_native_password` hash, unless a password-validation plugin is on, where the text goes
  and the Review says the server's logs keep it. Done shows the password once, with Copy, and nothing
  keeps it; while it shows, and while the statements run, leaving the page asks first and the
  browser's Back is held where the browser lets a page hold it. Where `CREATE USER` ran and a later
  statement didn't, those can open in a SQL editor; on MariaDB, Done says the editor runs them
  without the run's `NO_AUTO_CREATE_USER`. A statement whose connection was lost before it was sent
  is not run, not in doubt.
  After a database is made, the dialog offers a user for it, and a table in it.

  New makes tables too, where the login may `CREATE` in a database: in the sidebar's database where
  it may create there, else one chosen; a name; up to 100 columns, the first `id BIGINT UNSIGNED`,
  the primary key, AUTO_INCREMENT, each with a type of the server's (MariaDB's UUID, INET4 and
  INET6 too), its length or values, unsigned, null, a default (none, NULL, a value, or now), on
  update now, and an index or a unique one; and a primary key of one column or several. The server
  writes `CREATE TABLE`: names in backticks, numbers bare, text quoted as the SQL editor's session
  reads it and sent as the run's own connection does, TEXT's, BLOB's and JSON's defaults as
  `DEFAULT ('…')`, now as `CURRENT_TIMESTAMP(n)` at the column's precision, no display widths and no
  BIT. It refuses before sending what MySQL would refuse or MariaDB change unsaid: a primary key's
  column that takes NULL, AUTO_INCREMENT with a default, twice, first in no key or on a column that
  takes NULL, an index on TEXT, BLOB, JSON or a CHAR or VARCHAR over 768 characters, a VARCHAR
  longer than one column holds in its database's character set (16,383 characters in utf8mb4) or a
  VARBINARY over 65,532 bytes, a default its type can't hold (JSON the server's own refuses: a
  number beyond a double, half a character escaped, nesting past 100 on MySQL or 31 on MariaDB), a
  default or an ENUM or SET value holding half a character, now outside DATETIME and TIMESTAMP, a
  type the server lacks, and on MySQL with `sql_require_primary_key` on, a table without a primary
  key. On MySQL with `sql_generate_invisible_primary_key` on, the Review says a table without a
  primary key gets the server's invisible `my_row_id`, and the tool refuses there what MySQL refuses:
  a column of that name, and AUTO_INCREMENT. On MariaDB under `ORACLE` the Review says a DATE is
  made a DATETIME and a BLOB a LONGBLOB.
  The statement runs with `STRICT_ALL_TABLES` added to its own session, so a server whose own
  `sql_mode` isn't strict refuses what it would otherwise make a TEXT unsaid; where the server
  refuses it, the form comes back as it was, with the refusal at its top. The form greys what a
  column's other choices rule out, with why: Null with auto-increment, the primary key and an index
  where the type or its length takes none, a length past what the type and character set hold. Rows
  move up and down, which orders the primary key. The Review's statement opens in a SQL editor for
  what the form can't write (foreign keys, indexes of several columns, checks, engine, collations,
  comments). After it the sidebar moves to its database and the table opens on its Structure. A
  connection pinned to its own database makes tables there alone. `open-table` in the browser's tabs
  takes a view, which a table's tab keeps.

  A login whose `CREATE` is on one database's name exactly may create that database, if it isn't
  made yet, as the server lets it: New now offers it, and its Database form, and a user's database of
  its own name, say which names it may create.

  The core answers `GET create-options` (what the login may make, from `SHOW GRANTS` and how the
  server reads it; with `lists=1`, the collations, the databases with what the login may pass on in
  each and the most it may in one not made yet, the privileges a user may be granted, `USER()`,
  `skip_name_resolve`, the names alone it may create databases of where its grants allow those
  alone, and the column types; each database with its character set) and `POST create`
  (a dry run's statements and plan, or their run on a connection of their own, two at once per
  connection). `Capabilities.create` says a driver can, the audit log has the action `create`, each
  statement logged as it was sent (a password as `<password>`), and
  `CreateAudit`, `CreateOptions`, `CreatePlan`, `CreateDone`, `CreateUser`, `CreateTable`,
  `CreateColumn`, `CreateColumnType`, `CreateDefault` and their parts are exported types.

  The reading of a login's grants predicts two more cases as the server decides them: a pattern that
  starts with a wildcard (`%\_xy`) ranks above a lone `%`, and on MariaDB a role granted inside the
  active role counts as one grantee with it.

  An `Importer`'s `run()`, `use()` and `state()` that reject without sending anything (the
  connection gone before them, one already running, the import ended) now say `unsent` on their
  error, as an `ImportError` does; one on a connection already gone rejects with an error of its own
  whose `cause` is the one `onLost` listeners were told.

### Patch Changes

- Updated dependencies [888ff61]
  - @otwdesign/db-ui@1.6.0

## 1.5.0

### Minor Changes

- fe5e7d8: Import SQL, from the toolbar, for MySQL and MariaDB connections with `write` access: a `.sql` or
  `.sql.gz` file, such as phpMyAdmin's export or a `mysqldump`, run a statement at a time as the
  `mysql` client runs it.

  The browser reads the file and cuts it into statements. The server holds one connection for the
  whole import, so a file's `SET`s, `LOCK TABLES` and transactions behave as in the client, and
  the tool keeps nothing of the file beyond the batch it's running. Check file runs nothing: it
  shows what the file holds, the tables of the chosen database it makes or drops, what the login's
  grants don't allow, and the statements that act outside that database, which must be ticked. The
  import asks for the database's name, and once more on a `production` connection. A statement
  that fails can be tried again, skipped or stopped at, within 2 minutes. After a deadlock the
  server has rolled the file's transaction back: Try again, when you choose it, runs that
  transaction again from its first statement, and it's offered only where that can be done safely.
  Where the failed statement may itself have committed or rolled back the file's transaction (a
  `CALL`, say), the import ends and says that it isn't known whether what ran in it was kept. So it
  does after a deadlock in a transaction where an earlier statement may have committed and begun
  another (a second `START TRANSACTION`, say): a commit is never called a rollback, nor a rollback
  kept. When a `CREATE`, an `ALTER` or another statement that commits first fails inside the
  file's transaction, what ran before it is called kept only after an error known to come from its
  own work after that commit, such as a table that exists; after any other, its commit may be what
  failed (refused by a cluster, given up after a wait for a backup's lock), and the import ends and
  says it isn't known. MySQL can't undo an import: what ran stays if it stops partway.

  - **What the check showed is what runs:** where the server's session reads the rest of the file
    otherwise than the check took it to (a `SET` or a `USE` the server refused and you skipped,
    say), nothing more is sent. The rest is checked again as the server reads it and shown, with
    why; the import goes on only with Go on with the rest, ticked again where the rest leaves the
    database or runs in another, within the 2 minutes a choice has, and Stop is always there. Dumps
    as phpMyAdmin, `mysqldump` and `mariadb-dump` write them don't pause while their statements
    run.
  - **It needs one server process in this version:** a VPS, a container, `next start`, the CMS on a
    server, the `otw-db` command. On a host with several instances, a request that reaches another
    one is refused as an import nobody knows (404, `unknown-import`).
  - **Limits:** a statement is 4 MB at most and the file is UTF-8; `XA` transactions aren't run; a
    statement may run 30 minutes; a viewer has one import open on a connection, and a connection
    two. A viewer's import open in another window, or left by an earlier visit, can be ended from
    the dialog. Behind a shared sign-in (db-next's password, the `otw-db` command) everyone is one
    viewer, and can see and end it.
  - **A file that sets gbk, big5, sjis or another set of several bytes a character** other than
    UTF-8's has its statements with text beyond ASCII refused unsent (ERROR 1235) while it is set:
    the server would read them otherwise than the check did. Under swe7, or a set the tool doesn't
    know, no statement is sent. The check warns of them before anything runs. Such a refusal, like
    that of a statement longer than the server's `max_allowed_packet` (ERROR 1153), changes
    nothing, a transaction the file has open included, and the statement can be skipped.
  - **On MariaDB** (seen on 11.4), and behind a database proxy that doesn't pass session tracking
    on, the tool asks the session after every statement: one more round trip a statement, and a
    `ROW_COUNT()` or `FOUND_ROWS()` in the file then reads of that question.
  - **Behind a proxy** it works as it is, nginx's 1 MB body limit included: batches refused there
    are halved until they pass. The exception is one statement that is larger than the proxy
    takes: it can't be sent, and the dialog says so. `client_max_body_size 5m` avoids both.
  - **The audit log gets the file's statements,** each whole except an `INSERT` or `REPLACE` of
    nothing but rows of plain values that is longer than 1,024 characters, which is its two ends,
    its length and its SHA-256. So a dump's `CREATE USER` with its password, its `GRANT`s and its
    short `INSERT`s are where your audit goes: the server's own output unless you gave `audit` a
    function, or `false`.
  - **New for hosts:** the option `imports` (`statementTimeoutMs`, `idleMs`, `pauseMs`,
    `perDriver`), the capability `Capabilities.import`, `Driver.importer?()`, the entry
    `@otwdesign/db-core/import`, and the audit action `import`, whose events say which part of an
    import they are in `AuditEvent.import`. A `switch` over every audit action needs the new case.
  - **Sizes:** the app's first script is 323 KB (99 KB compressed), from 320. The dialog's code is a
    file of its own (89 KB, 29 KB compressed), fetched when the dialog first opens.

  What changes for connections you already have:

  - **`?multipleStatements=true` in a MySQL or MariaDB URL no longer has any effect,** in the SQL
    editor too. It used to turn multi-statements on, and a second statement in one query then got
    past the read-access check, which goes by a statement's first word. Every connection the tool
    opens now runs one statement a query, whatever its URL says.
  - **MySQL and MariaDB errors carry the server's error number:** `error.errno` in the API's answer,
    `details.errno` on `QueryError`.
  - A `KILL QUERY` that gets no answer is given up after 10 seconds, where it waited for as long as
    the network let it. A connection whose statement was stopped during one of the tool's own
    catalog reads is closed, not handed back to its pool.
  - A JSON request is measured in bytes as it arrives, whether or not it says how long it is: one
    past 1 MB is refused with "The request is 1 MB at most.", and one that isn't UTF-8 is refused
    (400) where its bytes were read as other characters.

### Patch Changes

- Updated dependencies [fe5e7d8]
  - @otwdesign/db-ui@1.5.0

## 1.4.2

### Patch Changes

- Updated dependencies [1183741]
  - @otwdesign/db-ui@1.4.2

## 1.4.1

### Patch Changes

- 5a696fb: - **A SQLite file opens from a built Next.js app.** The SQLite worker took part of its code from a function with `toString()`, and so got whatever the app's build had made of that function: Next.js left it without its name, and every request to a SQLite connection failed ("The SQLite worker failed: Function statements require a function name"). That code is now the worker's own text, which no build touches.
  - **Nobody can keep you out of db-next's sign-in.** Past eight wrong passwords waiting for their answer, every sign-in was turned away, the right password too: someone sending wrong ones without pause, or forms that never finished arriving, kept the owner out. Nothing is counted any more. A wrong password still waits half a second, each by itself, so a guesser gets as many tries as it opens connections: use a long, random password, and put a rate limit in front of `/db/sign-in` where your host has one.
- @otwdesign/db-ui@1.4.1

## 1.4.0

### Minor Changes

- e2fa796: Fixes from a review of the restore, the SQLite and PGlite drivers, edits and exports.

  **Restore**

  - A restore that failed part-way through a gzipped backup could end the host's process (an
    error nobody caught), and leave the request waiting. It now fails like any other.
  - An upload with a piece missing in the middle is refused before anything runs.
  - A backup that holds `COMMIT`, `BEGIN`, `ROLLBACK`, `SAVEPOINT` or `COPY` is refused: the restore
    stays one transaction. On PostgreSQL each statement also goes through the extended protocol,
    which takes one statement a query.
  - The staging schema (`otw_db_restore`) must belong to the connection's login. One another role
    made, which could read the upload or change its pieces before they run, is refused.
  - The database's name, typed in the dialog, is checked by the server too (`confirm` on
    `/api/restore-run`).
  - A policy is restored for those of its roles the server has. Skipped whole when one was
    missing, a RESTRICTIVE policy left the others unrestricted. A comment on a skipped policy no
    longer fails the restore.
  - Restored tables, sequences, functions and types get the backup's privileges whatever the
    server's default privileges (`ALTER DEFAULT PRIVILEGES`) add.
  - The audit log's line for a restore has how many statements ran and the file's SHA-256.

  **SQLite**

  - Someone's own SQL runs on a handle of its own, closed after it: a `BEGIN` no longer leaves the
    shared connection in a transaction (later writes were reported as saved and never committed,
    and a reader's `BEGIN` held a lock on the host's file), and a TEMP view or a PRAGMA no longer
    reaches the next statement or the grid's edits.
  - `ATTACH`, `DETACH` and `VACUUM INTO` are refused: they opened, or wrote, other files on the
    server, with read access too.

  **PGlite (the CMS's embedded database)**

  - A query's rows are read through a cursor: only those shown are built in the site's memory.
  - After a statement or a restore, the session is put back as the site had it, instead of
    `DISCARD ALL`, which reset the site's own settings, temporary tables and LISTENs. A site's
    queries waiting behind a restore no longer run with the restore's `search_path`.
  - Values go to PGlite as text, so a `bytea` key or filter works.

  **Edits and exports**

  - An edit is saved only if its cell still holds what it did when it was edited
    (`Change.original`); otherwise nothing is saved, and the message says what changed. Without
    `original`, an update goes by its key alone, as before.
  - Rows whose key is bytes can be filtered, edited and deleted on MySQL, MariaDB and SQLite, and
    bytes typed as the grid shows them are stored as bytes.
  - An SQL export puts its rows back: bytes as bytes, generated columns left out, identity columns
    with `OVERRIDING SYSTEM VALUE`. Its strings read the same in a PostgreSQL session with
    `standard_conforming_strings` off, and in a MySQL one in `NO_BACKSLASH_ESCAPES` mode, where a
    value with a backslash and a quote could end its string and run as SQL.

  **Backups beside what they can't hold**

  - A schema with a table that inherits another, a typed table or a foreign table can be backed
    up: the backup failed part-way, or named in its keys, indexes and triggers a table it didn't
    make. A foreign key from a table it holds to one it can't is listed as left out.
  - A restore no longer drops what a backup can't hold. Foreign tables, typed tables, tables that
    inherit another and the sequences their columns own stay where they are; where one of them, an
    aggregate or an operator needs something the restore replaces, or something outside the
    schemas is built on an extension in them (a server on a foreign-data wrapper), the restore
    says what and refuses.
  - Sequences go on from where they were: one restarted with `ALTER SEQUENCE … RESTART`, or set
    back with `setval(…, false)`, used to start over from 1.
  - A restore the database is too busy for (something holds a table it replaces) now says so,
    which it never did for a lock met mid-restore, and keeps its upload: Try again in the dialog
    runs it without a second upload.
  - A browser that goes away mid-restore stops it, changing nothing; the audit log says that, not
    that the backup wasn't valid UTF-8.

  **Exports**

  - PGlite: a table is exported a batch at a time from rows the database keeps aside, instead of
    whole into the site's memory, and the site's queries go on between batches.
  - SQLite: each export reads on a thread of its own, so someone else's statement stopped at its
    time limit no longer ends it.
  - MySQL and MariaDB: an export no longer leaves its time limit on the pooled connection, where
    it cut the next statement short; MariaDB exports have a limit at all. The limit is on the
    server sending nothing, so a big table isn't cut off for taking long.
  - An export nobody reads for 5 minutes is ended on SQLite and PGlite too (`exportIdleMs`).

  **Connections**

  - A database the server doesn't list is answered with a 404, not opened: made-up names could
    push the eight databases kept open out one by one. A PostgreSQL driver that was closed stays
    closed, rather than open a pool nobody closes.

  - PostgreSQL: a request that finds the pool's three connections held for 10 seconds fails and
    says so (`connectTimeoutMs`); an export nobody reads for 5 minutes is ended (`exportIdleMs`);
    a connection the server drops while the tool holds it no longer ends the process.
  - MySQL and MariaDB: a statement past its limit whose `KILL QUERY` can't reach it has its
    connection closed two seconds later, instead of running on.

  **From a second review**

  - A restore can't be made to leave its transaction: a `--` comment ends at a carriage return, as
    the server ends it (`COMMIT` after one ran, and the restore said nothing was restored), and
    `PREPARE TRANSACTION` is found past comments. Behind that, the session is asked after every
    statement whether its transaction is still open (`Session.inTransaction`, optional), and a
    mark only that transaction has is checked before it commits.
  - A restore isn't started on a `pg` older than 8.12, which sends two statements given as one:
    it says to update `pg`. Backups, and everything else, are as before there.
  - A table or schema whose name holds a line end no longer puts a line of SQL into a backup
    through the file's comments.
  - The tables a restore leaves where they are keep their privileges, and a partition of a table
    outside the schemas keeps the sequence it owns.
  - One long statement (a row of megabytes) is read in time that grows with its length, not its
    square.
  - A restore that finished is audited once, as restored, when the browser leaves as it ends.
  - Read access runs, of someone's own SQL, only the statements that read (`SELECT`, `WITH`,
    `VALUES`, `TABLE`, `SHOW`, `EXPLAIN`, and `DESCRIBE` on MySQL), and refuses by name the
    functions known to reach past the database's rows. A read-only transaction doesn't hold a
    privileged login back: with a superuser's, `COPY … TO PROGRAM` ran a command on the database's
    server; with `root`, `INTO OUTFILE` wrote a file and `SET GLOBAL` changed the server. A write
    typed on a read connection is now refused with that message (403, `not-allowed`) before it
    reaches the database, where it was the database's own error (400).
  - SQLite: someone's own SQL runs in a process of its own, killed at its time limit (a thread
    kept running, and kept the file locked), and when the server goes; a write killed part-way is
    undone before the next read. PRAGMAs that set a limit for the whole process
    (`hard_heap_limit`…) are refused. The first statement after a rest takes about 60 ms longer,
    the process starting; each one after, about 0.05 ms.
  - PGlite: the site's session is put back while its queries still wait for the statement, never
    after, when what they had just set was taken for the statement's; and a setting of the site's
    own (`app.tenant`) that a statement set is put back too.
  - An edit to a column named `constructor`, `__proto__` and the like is checked like any other,
    shown as it is in the grid, and kept in a JSON export.

### Patch Changes

- Updated dependencies [e2fa796]
  - @otwdesign/db-ui@1.4.0

## 1.3.2

### Patch Changes

- @otwdesign/db-ui@1.3.2

## 1.3.1

### Patch Changes

- e187960: The backup types `PgTool`, `RestoreResult` and `SchemaChoice` say what they are, as every type the
  package exports does.
- @otwdesign/db-ui@1.3.1

## 1.3.0

### Minor Changes

- f6b729b: Back up and restore, from the toolbar, for PostgreSQL connections and the CMS's embedded database.
  A backup is a `.sql.gz` the tool writes from the catalog in one read-only snapshot (schemas,
  extensions, types, sequences, tables and their rows, keys, indexes, views, functions, triggers,
  policies, comments, owners and privileges), or pg_dump's `.dump` where the server has pg_dump.
  What a SQL backup can't hold is listed before it's downloaded. A restore replaces the backup's
  schemas in one transaction: nothing changes if any part fails, if the file was cut short, or if
  something outside those schemas depends on what it would drop. The browser uploads the file in
  4 MB pieces, which wait in the database itself, so it works on Vercel. Restoring needs a `write`
  connection; `backups.maxRestoreBytes` caps its size (1 GB by default).

### Patch Changes

- Updated dependencies [f6b729b]
  - @otwdesign/db-ui@1.3.0

## 1.2.0

### Minor Changes

- 2bbcc89: A PostgreSQL connection opens any database on its server that its login may connect to. Click the database's name in the toolbar, or press ⌘K, to pick another one. Each database has its own tabs and history, and the address names it (`#main/archive`), so a reload comes back to it.

  - `GET /api/databases?connection=` lists the databases. Every other endpoint takes a `database` (a query parameter for GET, a body field for POST), and the audit log records it.
  - Each database gets its own pool, which opens on first use. The 8 used last stay open, and opening another closes the one used longest ago.
  - `DB_ADMIN_<NAME>_DATABASES=one` (`databases: 'one'` in code) pins a connection to its URL's database.
  - Drivers can offer the feature with `databases()` and `withDatabase(name)`. The PostgreSQL driver has both.

### Patch Changes

- Updated dependencies [2bbcc89]
  - @otwdesign/db-ui@1.2.0

## 1.1.0

### Minor Changes

- ab60209: PostgreSQL connections work in a CMS site installed with pnpm. pnpm keeps the plugin's `pg` and `pg-cursor` beside the plugin, not in the site's root, so db-core couldn't import them from where the site's bundle runs. `postgresDriver(url, { modules })` and `openDriver(connection, { postgres })` now take them from the host, and the plugin hands over its own. A driver that failed to load is tried again on the next request.

### Patch Changes

- @otwdesign/db-ui@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [69e22b8]
  - @otwdesign/db-ui@1.0.2

## 1.0.1

### Patch Changes

- 175e4a1: Every export has a doc comment, shown in editors and in the OTW CMS Code Reference.
- @otwdesign/db-ui@1.0.1

## 1.0.0

### Major Changes

- OTW DB 1.0.0: a database manager for PostgreSQL, MySQL, MariaDB and SQLite, in OTW CMS, Next.js, any
  Node app, or on its own. It works the way TablePlus does: connections in environment colors, a
  sidebar of tables, tabs, a fast grid with a filter bar, the table's structure, edits reviewed as SQL
  and committed in one transaction, exports, and a SQL editor that runs the statement at the cursor.
  Read-only connections, a time limit and a row limit on every statement, sign-in from the host, and
  an audit log of every statement run.

### Patch Changes

- Updated dependencies
  - @otwdesign/db-ui@1.0.0
