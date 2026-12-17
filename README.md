# OTW DB

A database manager in your app: browse, query and edit PostgreSQL, MySQL, MariaDB and SQLite from an OTW CMS site, any Next.js app, any Node server, or on its own. Apache-2.0.

> Work in progress: the engine, its API and the browser app, with editing and export, for
> PostgreSQL, MySQL, MariaDB and SQLite. The hosts (Next.js examples, the CMS plugin) are next. See
> [docs/plan.md](docs/plan.md).

| Package              | For                                                          |
| -------------------- | ------------------------------------------------------------ |
| `@otwdesign/db-core` | The engine and its API, as one standard Fetch handler        |
| `@otwdesign/db-next` | Next.js: `npx @otwdesign/db-next init`, with its own sign-in |
| `@otwdesign/db-node` | node:http, Express and Connect                               |
| `@otwdesign/db`      | The `otw-db` command, with every driver: `npx @otwdesign/db` |

## The app

It works the way TablePlus does, with its own look: a connection list in environment colors, then
a window with the schema's tables in a sidebar, tabs for tables and SQL editors, and a console.
Or, in [Classic view](#classic-view), a page at a time, with a tree of the server's databases, a
breadcrumb and each level's tabs: the toolbar's Classic view switches, and the browser remembers
the choice.

- **Tables:** pages of rows in a fast grid (sort by a header, resize, arrow keys, ⌘C), a filter bar
  with TablePlus's operators, exact counts on demand, the Structure view, and the selected row whole
  in the right-hand panel.
- **Editing**, on a write connection, in tables with a primary key: double-click, Enter or type to
  edit a cell (⌘⌫ sets NULL), "+ Row" to add, Delete to remove. Edits are staged in color until ⌘S
  shows their SQL and commits them in one transaction: all or nothing, and nothing when a cell you
  edited was changed by someone else meanwhile, or its row is gone. ⌘Z steps back; Discard drops
  them.
- **Export:** a table (with its filters and order) as CSV, JSON or SQL INSERTs, streamed from the
  server; a query's result as CSV or JSON. The INSERTs put the rows back as they were: bytes as
  bytes, the keys the rows had, the columns the database computes left to it, in strings that read
  the same whatever the session they're run in is set to.
- **SQL editor:** completion of tables, and a bar under the editor that says how many statements it
  holds. **Run statement** (⌘↵) runs the one at the cursor; **Go** (⇧⌘↵) runs every statement in
  order, whatever is selected, and stops at the first that fails. Each has a result tab named by
  its number, first word and outcome ("2 UPDATE · 3 affected", "⚠ 3 failed"), those never run are
  listed greyed, and a line says how many ran. Errors point at their line and column; Cancel stops
  the statement on the server and runs no more. On a `production` connection a Go asks once, saying
  how many of its statements look like writes. See [The SQL editor's Go](#the-sql-editors-go).
- **Databases:** a PostgreSQL connection opens any of its server's databases its login may connect
  to. Click the database's name in the toolbar, or ⌘K, and type a few letters of another. On MySQL
  and MariaDB the server's databases are the sidebar's schemas: every one the login sees, empty ones
  too, the connection's own first. A connection pinned with `databases: 'one'` adds no empty one but
  its own; the tables of the others its login reads still show, as the SQL editor reads them.
- **Backups:** the toolbar's Back up and restore downloads a PostgreSQL database's schemas as a
  `.sql.gz`, and restores one, on any host, Vercel included. Where the server has `pg_dump`, it can
  make pg_dump's `.dump` too. See [Backups](#backups).
- **Import SQL:** the toolbar's Import SQL runs a `.sql` or `.sql.gz` file, such as phpMyAdmin's
  export or a `mysqldump`, on a MySQL or MariaDB connection: a statement at a time, as the `mysql`
  client does, after a check that runs nothing. See [Importing SQL](#importing-sql).
- **New:** the toolbar's New makes an empty database on a MySQL or MariaDB connection, from a name
  and a collation; a login with a password and what it may do in databases; or a table, from its
  columns and keys; each after a Review of the exact statements. See
  [Making databases, users and tables](#making-databases-users-and-tables).
- **Drop and Empty:** on a MySQL or MariaDB connection, the ⋯ of a table, a view or the database
  in the sidebar drops it, or empties a table, after a Review of the exact statement and the name
  typed. See [Dropping and emptying](#dropping-and-emptying).
- **Shortcuts:** ⌘P open a table, ⌘K open another database, ⌘E new SQL editor, ⌘R refresh, ⌘F
  filter, ⌥W close the tab (a browser keeps ⌘W), ⌘[ and ⌘] switch tabs. Ctrl instead of ⌘ off a
  Mac.
- Light and dark, following the system. Tabs and history are kept per connection and database in
  the browser, and the address names both, so a reload comes back to them.

## Classic view

The same tool a page at a time, in its own look: a tree of the databases and their tables on the
left, a breadcrumb on top (Server » Database » Table, each part a link to its page; on PostgreSQL
Server » the database, which opens the database picker » Schema » Table), the page's tabs under
it, and the console docked at the bottom, a bar until it's opened. Nothing in it is a feature of
its own: the same engine, API, grid, editor and dialogs, laid out another way. A tab is there only
where its feature is, for that connection and that viewer: none stands greyed.

- **The server's page:** Databases, each a link to its own (on PostgreSQL the server's databases,
  which open as the picker opens them, and the open one's schemas), SQL, and on MySQL and MariaDB
  Import and New, for a viewer who may write.
- **A database's page:** Structure (its tables and views: rows as the server estimates them,
  size, Browse, Structure, and Empty and Drop where the sidebar's ⋯ would offer them, greyed with
  the server's why on a line under them), SQL, Import (MySQL and MariaDB, a viewer who may
  write), Back up and restore (PostgreSQL) and Operations (New, Drop database…). A database of
  thousands of tables lists 250 at a time. A database, schema or table the server doesn't list (a
  table dropped, an address typed) has a page that says so, with a way up and Refresh, and nothing
  else: no tab, no rows asked for.
- **A table's page:** Browse, Structure, SQL (a select of the table to start with, its names in
  full), Export (CSV, JSON or SQL INSERTs, with Browse's filters and order) and Operations (Empty
  table…, Drop table… or Drop view…). Browse says which rows show and of how many, the page's
  statement as the console words it, the pages (25, 50, 100, 250 or 500 rows; the browser
  remembers which), Count and the filter bar. Each row has a tick and Edit · Copy · Delete, and
  under the rows With selected: Delete. All of them only stage, as every edit does here: Edit
  opens the row's first cell that may be edited, Copy stages a new row with the row's values but
  those the database fills (an identity, an auto-increment, a serial, a generated column, and
  each column of the primary key that has a default of any kind, such as a uuid's), Delete stages
  its deletion. A key with no default is copied as it is, and the page says at once to change it
  before Commit; so it says of a key's column left to a default every copy takes alike (a
  constant). A tick names its row by who it is (its key, or a new row's own), so it stays on
  that row as new rows come and go; ticking the head ticks every row on the page, and other rows
  read (another page, order or filter) clear them. The bar's Commit shows their SQL first, and
  commits them in one transaction. A table without a primary key, or a read-only connection,
  offers none of them.
- **The SQL tab**, at every level, says over its editor, before anything is typed, where its
  statements run: in the connection's session, never in the database or schema the page is for.
  On MySQL and MariaDB that is the connection's own database (what `SELECT DATABASE()` answers,
  or none), on PostgreSQL the open database, whose `search_path` it doesn't read, and on SQLite its
  file. On another database's page, or a PostgreSQL schema's, it says to write names in full,
  with an example from the page (`` `depot`.`stock` ``, `"shop"."products"`); completion offers
  there no name without its database, and nowhere one that doesn't show as it is. A run on a
  production connection asks with the same words.
  No select is written for a table whose name holds characters that don't show as they are.
- **The dialogs:** Import SQL, New, Drop and Empty, Back up and restore and the database picker open
  from the tabs and links as they open from the toolbar and the sidebar, and close where they were
  opened. The tree has a New under a database where the login may make a table there, which opens on
  its Table form, in that database, as Operations' New does. New's Open in a SQL editor adds its
  statements to the page's SQL tab, after what was written there: nothing is lost, and no run stops.
  After a drop the page moves up to what is left: from a table to its database's Structure, from a
  database to the server's page, and Tabbed view's tabs of it close too. After an import or a New,
  the tree shows the database where it went, and the page goes there, asking first where that would
  stop a run.
- **The tree** opens a database or schema from the catalog already read, filters by name, and
  draws only the rows in view, so thousands of tables in one database cost what's on screen. The
  arrows move through it (Right opens, Left closes or goes up), Home and End go to its ends, and
  Enter opens the row's page.
- **The address** names the page: `#shop?schema=shop&table=customers&tab=structure`, after the
  connection and database as before (`#main`, `#main/archive`), so a reload, Back and Forward come
  back to it. A page moved to by a drop takes the dropped page's place in the history. Back,
  Forward and an address typed ask what the links ask where the step would lose staged edits or
  stop a run, and staying goes back to the step the browser was at, the history as it was; a
  step taken while they ask is asked about anew. That needs the browser's Navigation API, without
  which the step goes unasked.
- **Switching** keeps the connection, the database, the table in front, and the edits staged in
  either view: Tabbed opens a tab for each table that has some. Tabbed view's tabs and their SQL,
  and Classic's SQL tabs, are kept with the workspace while it is open, and saved in the browser
  where it can keep them, so a browser that keeps nothing loses none of them to a switch. It asks
  first while a statement or a Go runs, which stops with its editor. In Classic view, Connections
  and another database ask first where staged edits would go, and so does closing or reloading
  the page.
- **Names** from the database show cleaned everywhere in Classic view, in the parts it shares
  with Tabbed view too: on one line, with nothing that hides part of them or turns the line
  around, long ones cut short with the whole in their title and on focus.
- **Shortcuts:** ⌘P open a table's Browse, ⌘K open another database, ⌘E the page's SQL tab, ⌘R
  refresh, ⌘F the table's filter bar, or the tree's filter elsewhere. ⌘S reviews a table's staged
  edits, ⌘Z steps back.

Tabbed view is the default, and is as it was, but for one fix: its filter bar now filters on a
column whose name starts with a space or holds two in a row. A host makes Classic its default with
`view: 'classic'` in `createDbAdmin()` (and in `createDbRoute()`, which takes the same options), or
`otw-db --view classic`; each person's own choice, which their browser keeps, wins over it. A host
that embeds the app with `<otw-db-app>` can put `"view": "classic"` in its `config`. The CMS plugin
opens in Tabbed view, and its toolbar switches as everywhere.

## Connections

From the environment, or a list in code. URLs stay on the server; the browser names connections only.

```dotenv
DB_ADMIN_MAIN_URL=postgres://reader:secret@db.example.com:5432/shop
DB_ADMIN_MAIN_ACCESS=read        # or write
DB_ADMIN_MAIN_LABEL=Shop
DB_ADMIN_MAIN_TAG=production     # local, development, testing, staging, production
DB_ADMIN_MAIN_DATABASES=one      # or all, the default
```

`read` runs every query in a read-only transaction. The database role is still the real boundary:
give read connections a role that may only `SELECT`.

A read-only transaction stops changes to rows, and nothing else: a login that may write the
server's files, run programs on it or change its settings (a PostgreSQL superuser, MySQL's
`root`) still could through a connection marked `read`. So of someone's own SQL, read access
runs only the statements that read, by their first word: `SELECT`, `WITH`, `VALUES`, `TABLE`,
`SHOW` and `EXPLAIN` (and `DESCRIBE` on MySQL). Anything else is refused before it reaches the
database, `COPY`, `DO`, `SET`, `CALL` and `KILL` among it. Within those, the functions known to
reach past the database's rows are refused by name (`pg_read_file`, `lo_export`,
`pg_terminate_backend`, `set_config`, `dblink`, `query_to_xml` and the like; `LOAD_FILE` and
`INTO OUTFILE` on MySQL), and so is a statement that only mentions one. It's a guard, not a
wall: no list has every function, and one the database's owner wrote can do what its owner
may. A read connection is safe with a login that may only read.

SQLite has no roles: there the file is the boundary, and the tool keeps to it. Each statement runs
on a handle of its own, closed after it, so nothing it sets up (a transaction left open, a TEMP
view named as a table is, a PRAGMA) reaches the next person's statement, the grid's edits or the
app the file belongs to. `ATTACH` and `VACUUM INTO`, which reach other files on the server, are
refused, and so is a `BEGIN` that nothing would ever commit. So are the PRAGMAs that set a limit
for every SQLite file the server has open (`hard_heap_limit`, `soft_heap_limit`,
`temp_store_directory`, `data_store_directory`); reading them, and every other PRAGMA, is as it
was. Someone's own SQL runs in a process of its own (about 40 MB), started with the first
statement and let go of after a minute's rest: a statement past its time limit is killed with
it, where a thread could only be asked to stop, and so is one still running when the server
itself goes. A write killed that way is undone before the grid's next read. Where the server
can't start a process, it runs on a thread, as before.

A PostgreSQL connection opens one database at a time, the URL's first. Its login may connect to
others on the same server, as a superuser can to all, and the tool lists those: every database
but the templates and those the login has no `CONNECT` on. Each opens with the same login, access
and tag, on a pool of its own that opens on first use; the eight used last stay open.
`DATABASES=one` pins a connection to the URL's database, for a login with more privileges than the
tool should show. MySQL needs none of this: its databases are the schemas of one connection.

## The SQL editor's Go

**Go** runs every statement in the editor, in order, and stops at the first that fails. For a
`write` viewer on MySQL, MariaDB and PostgreSQL the server runs them all on one session of their
own, as a `mysql` or `psql` client would: a `USE` or `SET search_path`, a `SET @x`, a temporary
table, `LOCK TABLES` and a transaction reach the statements after them.

- **At the end** the session is closed, so nothing of it reaches the next Go or anyone else's
  request. A transaction still open after the last statement is committed, and the results say so
  ("The statements left a transaction open: committed."), also one that `SET autocommit = 0`
  opened. After a failure, a Cancel, the run's time limit or the browser leaving (the tab closed,
  the editor closed, the network gone) it is rolled back instead, since the statements didn't all
  run, and the results say which statements that is.
- **What the server did itself** is said as such. A deadlock on MySQL and MariaDB rolls the
  transaction back as its statement fails: "The server rolled back the transaction when statement
  4 failed: statements 1 to 3 are not kept." A `COMMIT` the server refuses at the end (a
  PostgreSQL constraint checked at commit, a cluster's conflict) rolls it back too, and the
  results say why. Where nobody can know (the connection went with a transaction open, or a
  `CALL` failed and the transaction was gone after it) they say only that it is not known.
- **Cancel** stops the statement that runs on the server (MySQL's `KILL QUERY`, PostgreSQL's
  cancel request) and runs none after it. So does the browser leaving. A statement that doesn't
  stop is stopped all the same: past a grace, MySQL's connection is closed under it; PostgreSQL's
  statement is canceled from another connection (`pg_cancel_backend`, for a proxy that drops
  cancel requests, as Neon's does), and if it still runs, its session is ended
  (`pg_terminate_backend`) and its connection closed. A Go ends then whatever its statements set
  (a pg_dump file starts with `SET statement_timeout = 0`), and says what it kept is not known.
- **Connections:** each Go has a connection of its own, never one of PostgreSQL's pool of three,
  which the grid and the sidebar keep. A viewer runs 2 Go runs at once on a connection, and a
  connection 6, of all its viewers; more are refused, before their statements are read.
- **Limits:** 1,000 statements and 4 MiB a Go (Import SQL is for more); each statement its 30
  seconds (`limits.timeoutMs`); the whole run 5 minutes (`limits.scriptMs`), after which the
  statement that runs is stopped and none after it starts. A result keeps up to 1,000 rows
  (`limits.maxRows`), and a run ten times that: past it a result keeps its count, not its rows.
  A run a statement at a time (below) keeps the same in the browser.
- **`COPY … FROM STDIN` and `COPY … TO STDOUT`** (a pasted pg_dump file's data) fail, and say
  to use psql, or Back up and restore: the editor has no rows to send and reads none.
- **Read viewers** run a Go a statement at a time, each on a session of its own, as before: read
  access checks each statement's text, and a session shared with the one before it could read
  them otherwise (`SET NAMES gbk`, a `USE`). **SQLite** runs a Go a statement at a time too.
- **MySQL and MariaDB** text is split as MySQL reads it: a backslash escapes in strings, backticks
  quote names, `#` and `-- ` start comments, `/*! … */` is code (`/*M! … */` on MariaDB), and
  `DELIMITER` keeps a procedure's or a trigger's `BEGIN … END` whole, as in the `mysql` client.
  It is split under the `sql_mode` a session starts with (`ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES`):
  a Go that changes either partway is still split as it began.
- **Production:** one question for the whole Go, which lists the statements that look like
  writes, MySQL's own among them (`REPLACE`, `RENAME`, `LOAD DATA`, `OPTIMIZE`, `FLUSH`, `KILL`,
  `SET GLOBAL`, `XA`, replication). It's a help to confirm, never a guard.
- **Audit:** each statement is an event of `action: 'query'` with the Go's id as `run`, a read
  viewer's and SQLite's too (`/api/query` takes it as `run`), and so is what the Go did at its
  end: `COMMIT -- left open by the run`, or a `ROLLBACK` that says where and why it stopped
  (`-- stopped at statement 3`, canceled, the browser left, the time limit), each with its error
  only when it failed. What the server did with no statement sent for it is a comment of its
  own: `-- the server rolled back the transaction begun at statement 1, at statement 4`, or that
  the connection went and what was kept is not known.

A Go is not a console: its session ends with it, so a `USE`, a variable or a transaction doesn't
reach the next Go.

## Backups

The toolbar's **Back up and restore** (PostgreSQL connections, the CMS's embedded database
included) does both from the browser.

**Back up** saves the schemas you tick, those the login owns at first:

- **SQL backup** (`.sql.gz`), always. The tool writes it from the catalog in one read-only
  snapshot: schemas, extensions, types and domains, sequences and where they had got to,
  tables with their rows, keys, indexes, foreign keys, views and materialized views, functions
  and procedures, triggers and rules, row-level security and policies, statistics, comments,
  owners and privileges. What it can't hold (aggregates, operators, C functions, foreign tables,
  typed tables, tables that inherit another, event triggers…) is listed before you download and
  in the file, never left out unsaid; so is a foreign key from a table it holds to one it can't,
  and a sequence the login may not read. Nothing of a table it can't hold is in the file: not its
  keys, indexes, triggers or the sequences its columns own. psql restores it too:
  `gunzip -c backup.sql.gz | psql --single-transaction -v ON_ERROR_STOP=1 -d <url>`.
- **pg_dump** (`.dump`), where the server running the tool has `pg_dump`, as new as the
  database: a VPS, or a container with the PostgreSQL client. Not on Vercel, or for the embedded
  database.

**Restore** needs a `write` connection. It shows what the file holds and what it replaces, and
asks you to type the database's name, which the server checks too. Then:

- It replaces the schemas the backup holds: what they hold is dropped and made again from the
  file. The schema itself, its owner and its privileges stay. Other schemas aren't touched, and
  if anything in them depends on what's replaced (a view on one of its tables, say), the restore
  says what and refuses.
- What a backup can't hold stays where it is: a foreign table, an aggregate, an operator. Where
  one of those needs something the restore replaces (a table that inherits a replaced one, an
  aggregate on a replaced function, a server on an extension of the schema), dropping that would
  take it too, and no backup would bring it back: the restore says what, and refuses, until you
  remove it yourself.
- When something is using a table the restore replaces, it waits 10 seconds, then says the
  database is busy. The upload stays (a day at most): Try again runs it without sending the file
  a second time.
- It runs in one transaction: if anything fails, or the file was cut short (every backup ends
  with a line saying it's whole), nothing changes. A file that holds what would end that
  transaction (`COMMIT`, `BEGIN`, `ROLLBACK`…) or a `COPY` was changed after it was made, and is
  refused. Beyond that, a restore runs the SQL its file holds, as the connection's login: restore
  the backups you made, or trust. The audit log has the file's SHA-256 and how many statements ran.
- Owners and grants that name a role this server lacks are skipped, and listed first. A policy
  is made for those of its roles the server has, so what it allowed them, or kept from them, still
  holds; with none of them here, it's skipped. Roles aren't in a backup.
- What's restored has the privileges the backup holds, whatever this server's default privileges
  (`ALTER DEFAULT PRIVILEGES`, as hosted servers set for their API roles) would add to it: a
  function the backup had revoked from everyone doesn't come back callable.
- Generated columns are computed again by the restoring server, as with pg_dump: one that calls
  `lower()` on non-English letters, say, follows that server's locale.
- Extensions the schemas use are made where they were. The database's other extensions are made
  too where this server has them, and skipped where it hasn't: a function's body may call one,
  and PostgreSQL keeps no record of what a body calls.
- The browser sends the file in 4 MB pieces, which wait in the database itself (a schema named
  `otw_db_restore`, gone afterwards): Vercel takes 4.5 MB a request, and serverless instances
  share nothing else. A restore is 1 GB at most by default (`backups.maxRestoreBytes`). That
  schema must be the connection's login's own: one another role made, which could read the pieces
  or change them, is refused, and the restore says to drop it.
- A `.dump` is restored with `pg_restore --clean --if-exists --single-transaction --no-owner`,
  where the server has it.

Both run in a request, so a host's time limit is theirs: Vercel stops a function after 300 seconds
by default, 800 on Pro. For a database of gigabytes, use pg_dump on a machine of your own, or your
host's backups. On the CMS's embedded database, the site waits while either runs; restart a site
after restoring its database, so it reads it again.

## Importing SQL

The toolbar's **Import SQL** (MySQL and MariaDB connections) runs an SQL file, such as
phpMyAdmin's export or a `mysqldump`, a statement at a time, as `mysql < file` does. It needs a
`write` connection; on a read-only one the dialog only says so.

The browser reads the file and cuts it into statements. The server opens one connection for the
import and runs them on it in the file's order, so what the file sets, locks and leaves
uncommitted (`SET`, user variables, `LOCK TABLES`, a transaction) holds from one statement to the
next. The tool keeps nothing of the file beyond the batch it's running, on the server or in the
database; the audit log does get its statements, as **The audit log** below says. The server
splits no text itself: each statement is one query, on a connection that can't run two in one
whatever its URL says.

**Check file** reads the file once, in the browser, and runs nothing. It shows:

- how many statements the file holds, of which kinds, and the tables it makes, drops, fills and
  changes;
- the tables the chosen database already has that the file makes or drops;
- what the connection's login may not run there, by its grants (`CREATE`, `ALTER`, `INDEX`,
  `DROP`, `LOCK TABLES`, `TRIGGER`…);
- the statements that act on the whole server: users and grants, `SET GLOBAL`;
- the statements that leave the chosen database (`USE`, `CREATE DATABASE`, `DROP DATABASE`, a
  table named with another database's name), which must be ticked before the import may start;
- what an import refuses, with the statement's number and its line: see the limits below;
- the statements the import won't send, because the file set a character set before them in
  which the server would read them otherwise (gbk and the like, see the limits below): the first
  by its number and line, and how many there are.

The check reads each statement's first words, not all of it. Of MariaDB's `SET STATEMENT … FOR`
it reads the statement after `FOR`, which is what runs; of a statement that starts with `WITH`,
the statement after its common table expressions. What the body of a trigger or a routine does
(and so what a `CALL` runs), what a block of statements does (MariaDB's `BEGIN NOT ATOMIC`), a
table a statement only reads, and text that `PREPARE` or `EXECUTE IMMEDIATE` runs aren't looked
at: a `DROP` in another database run that way isn't listed, and asks for no tick. It's a help,
not a guard: a file runs as the connection's login, so import the files you made, or trust.

**Import** asks you to type the database's name, which the server compares with the database it
selected, and asks once more on a connection tagged `production`. Then:

- While the import opens, Cancel is there. The dialog is back at once, and an import the server
  opens all the same is ended as soon as its answer arrives; Import, pressed again meanwhile,
  waits for that, as "Opening the import…" with Cancel there. The server has 60 seconds to
  answer. After that the dialog stops waiting and says an import may be open: the server closes
  one that nothing has asked about for 5 minutes. The server itself ends an import at once when
  the request that opened it has gone by then, where the host tells it so.
- The session the server opens may read strings another way than the check took it to (its
  `sql_mode` has `NO_BACKSLASH_ESCAPES` or `ANSI_QUOTES` where the server's own has not, or the
  other way round). Nothing is sent then: that import is ended, the file is checked again as the
  session reads it, and you tick and type the database's name again for what that check shows.
- It shows the statement it's at and of how many, the megabytes sent, the rows changed and the
  time, and says so when one statement has run for more than 10 seconds. The rows are those the
  statements that change rows report: `INSERT`, `REPLACE`, `UPDATE`, `DELETE`,
  `CREATE TABLE … SELECT`, and others such as `CALL` and `LOAD DATA`. Not counted: what the
  server reports for an `ALTER TABLE`, a `CREATE INDEX` or a `DROP INDEX`, which is the rows of
  the table it copied. Stop is always there: the running statement is stopped with
  `KILL QUERY`, a transaction the file has open is rolled back, and the connection is closed.
- Escape and a click outside do nothing while it runs, and closing the tab asks first. Tab stays
  inside the dialog for as long as it's open, and the workspace behind it takes no focus, so the
  keyboard can't leave a running import for what is behind it. The browser's Back is held where
  the browser has the Navigation API, and the dialog says so. An import whose dialog has gone is
  ended as Stop ends it: by the page itself when a Back that wasn't held takes the workspace away;
  from another window, or on a later visit, where the dialog offers End that import (see the
  limits below); or by the server once nothing has asked about the import for 5 minutes.
- When the dialog can't tell whether the import is still open (the server stopped answering,
  say), it says so. Ask again asks the server where the import is. Stop asks it to end the import
  and shows how it ended. Stop and close asks the same and closes the dialog without waiting for
  the answer. Once the import was asked to end, nothing more of the file is sent: when that end
  isn't heard of, Stop and Stop and close are all that's left.
- When a statement fails, the import waits on its connection. The dialog shows the statement's
  number and line, the server's error number and message, and its first characters, and says what
  became of the statements before it: kept, run and not yet committed, rolled back with the
  file's transaction, or not known (below). Then, unless the import ended there, you choose: try
  it again, skip it and go on (as `mysql --force` would), or stop. The choice has 2 minutes,
  counted down, because the connection may hold locks on a live database; after that the import
  is closed. Once the import is being ended (by another window, say), a choice is refused, and
  the dialog then says how the import ended. Left waiting at the choice, it shows that once the
  import has ended, the next time it asks the server about it: it does every 45 seconds.
- A statement the tool refuses without sending it changes nothing on the server: one longer than
  the server takes, or one the server would read otherwise in the character set the file set
  (both in the limits below). What ran before it is as it was, a transaction the file has open
  stays open and uncommitted, and the choice is offered whatever kind of statement it is. The
  dialog says the statement wasn't sent, why, and what to change. Trying it again is refused the
  same way: skip it, or stop and change the file.
- All that ran before is called kept only when no transaction was open, or when the failed
  statement is of a kind that commits what is open before it does anything of its own, no
  transaction is open after it, and its error is one known to come from its own work after that
  commit: a table that exists or doesn't, a definition the server refuses, a privilege the login
  lacks, data an `ALTER` can't convert, and the like, each seen so on MySQL 8.4 or MariaDB 11.4.
  The kinds that commit first are `CREATE`, `ALTER` and `DROP` of a database, table, index,
  view, trigger, routine, event or user (with `DEFINER=` and the like after the first word too,
  but not behind a comment, and not of a temporary table), `RENAME TABLE`, `RENAME USER`,
  `TRUNCATE`, `GRANT`, `REVOKE` and `LOCK TABLES`. After any other error the commit itself may be
  what failed, and then all before the statement is undone: a cluster refuses one with a
  deadlock's 40001, MySQL's commit can fail with 1180 or a replication hook's 3100, a wait for a
  backup's lock with 1205, MariaDB's Galera with 1105 past its write-set limit, the binary log
  with 1026, and the server doesn't say which it was. So it isn't known, as below, and the import
  ends there. That's so for an `ALTER` that waited longer than `lock_wait_timeout` for its table
  too, though its commit held: a commit that waited for a backup's `FLUSH TABLES WITH READ LOCK`
  gives up with the same 1205, and is undone. A `CREATE TABLE` of a table that exists (1050), as
  a dump imported twice has, is kept, and the choice is offered. When one of these fails and a
  transaction is still open after it, the dialog says that what ran in that transaction isn't
  committed yet, unless the failed statement committed it; but not after an error a failed
  commit is known to give (40001 and its class, 1180, 3100, 1205, 1317, 1969, 1290): then that
  isn't known either. MySQL and MariaDB were only seen to leave one open when they refused the
  statement before its commit (a syntax error, a collation they don't know), which commits
  nothing, but the server doesn't say which it was: so nothing in that transaction is called
  undone after it (below).
- Some statements can end the file's transaction either way when they fail: a `CALL`, an
  `EXECUTE`, MariaDB's `SET STATEMENT … FOR`, a compound statement, a `COMMIT` or a `ROLLBACK`
  that failed, a statement behind a comment, and any other that isn't a plain statement (the list
  below), a `SET` or one of the kinds that commit first. A procedure can commit inside, or roll
  back in a handler and pass its error on, and the server only says that a transaction is open,
  not which one. When such a statement fails inside a transaction the file opened, the import
  ends there, and what is still open is rolled back. Whatever the error's number (a procedure can
  commit and then fail as a deadlock does), the dialog says that whether the statements from that
  transaction's first to the one before the failed one were kept is not known: look at the tables
  before importing again. Nothing is offered to run again or to skip, and those statements
  aren't counted as done.
- A skipped statement is left out once. When the server later rolls back the transaction it was
  in, the server no longer takes it as one to skip: going on sends it again with the rest of that
  transaction, and you are asked again if it fails again. The dialog names such statements before
  you choose, and again once they have run.
- After a deadlock the server has rolled the file's transaction back. After a lock wait that ran
  out it has done so only where it's set to (`innodb_rollback_on_timeout`, off by default);
  elsewhere it undid that statement alone, and the ones before it are kept: run, and not yet
  committed. A transaction is called rolled back only when no statement in it can have committed
  on its way and begun another. Plain statements (the list below) and `SET`s can't; nor can
  `BEGIN`, `START TRANSACTION` or one of the kinds that commit first as its first statement,
  which commits only what came before it. Any other may, such as a second `START TRANSACTION`,
  `COMMIT AND CHAIN`, a `CALL`, an `EXECUTE`, or one of the kinds that commit first that failed
  inside it (above). The server then undid only the transaction open last, what ran before that
  commit is kept, and the server doesn't say where it was. So the import ends there, and, as
  after a failed `CALL`, the dialog says that whether the statements from the transaction's
  first were kept isn't known: look at the tables before importing again. After a rollback the
  import goes back to that transaction's first statement, and Try again runs it from there.
  That's offered only when the transaction can be run again as it first ran: `BEGIN`,
  `START TRANSACTION` or a plain statement opened it, it held plain statements alone (`INSERT`,
  `REPLACE`, `UPDATE`, `DELETE`, `SELECT`, `DO`, `USE`, `SAVEPOINT`, `RELEASE`), and the
  database selected, the `sql_mode` bits that decide how strings are read
  (`NO_BACKSLASH_ESCAPES`, `ANSI_QUOTES`) and how the character set takes the file's text are
  still what they were when it opened: a rollback takes back none of them. Where that isn't so
  (a `USE` of another database, a `SET`), the import ends there, and the dialog says from which
  statement the transaction was undone. When the transaction is longer than the 33 million
  characters the browser keeps of the file, it can't be sent again either: the dialog says so
  and offers Stop alone, with the time the server still waits before it closes the import.
  Either way the statements, megabytes and rows of a transaction the server rolled back, or of
  one that isn't known to be kept, come off the count shown. A rerun can't take back two things:
  the rows the undone statements put into tables without transactions (MyISAM, Aria), which the
  server kept, and a user variable that a statement other than `SET` assigned (`@n := @n + 1`,
  `SELECT … INTO @n`), which holds what the first run left in it.
- The check notes how it took the session to read each statement, as the file's `SET`s, `USE`s
  and `DROP DATABASE`s say: the `sql_mode` bits that decide where a statement ends, how the
  character set statements are read in takes the file's text (see the limits), and the database
  selected. The server ends a batch after each statement that changes any of these, and says
  what they are now; after a statement it refused, the browser asks it before it sends more. A
  statement is sent only while the server's session reads it as the check took it to.
- Where it doesn't, nothing more is sent, and the import pauses. That's so after a `SET` or a
  `USE` the server refused and you skipped (a `mariadb-dump --databases` imported into MySQL,
  whose `CREATE DATABASE` names a collation MySQL doesn't have, so that its `USE` fails too),
  after a `SET` the server read otherwise than the check did, and after a statement the check
  doesn't look into (a procedure, a prepared statement) that changed the session. The rest of
  the file is checked again as the server's session reads it, and the dialog says why (the
  statement that was skipped, or from which statement the session reads otherwise, and how)
  and shows that check: what the rest makes, drops and fills, what leaves the database, the
  statements the import won't send, what it refuses, and what the login may not run. When the
  session has another database selected than the one chosen, or none, it says so. Go on with
  the rest needs the tick again where the rest leaves the database or the session is in another
  one, but not the database's name; it can't be chosen when the rest holds a statement the
  import refuses. Stop is always there. The pause has as long as a choice after a failure
  (`imports.pauseMs`, 2 minutes; after Try again, what is left of that choice's time), counted
  down, and the dialog keeps the import open meanwhile; then it stops the import, as Stop does.
- Dumps as phpMyAdmin, `mysqldump` and `mariadb-dump` write them were seen not to pause on
  MySQL 8.4 and MariaDB 11.4 (and on a MariaDB whose `sql_mode` has `ANSI_QUOTES`), a
  `--databases --add-drop-database` dump into the database of the same name included, while
  their statements run. Names are compared as written: where the server doesn't tell names
  apart by case (`lower_case_table_names`), a `USE` or a `DROP DATABASE` that writes the
  database's name in other letters than the server does can make it pause.
- At the end it shows the statements run and those skipped, the rows changed, the warnings and
  the time, and the table list is read again. Skipped are the statements the server left out,
  not the times Skip was pressed. A transaction the file left open is rolled back, as the
  `mysql` client does at the end of a file, and the dialog says which statements that undid.
  Where a statement in that transaction may have committed on its way and begun another (as
  above), it isn't known where the one rolled back began: the dialog then says only that it was
  rolled back, at the end as after Stop.

**What an import can't undo.** It isn't all or nothing: MySQL commits at every `CREATE`, `ALTER`
and `DROP`, so what ran stays when an import stops partway. Take a backup first. A stopped import
can't be continued from where it got to: the dialog says exactly how far that was, and the file
is imported again (a dump that drops its tables before it makes them runs twice as well as
once). When the server restarts, or the connection goes, in the middle of one, what the file had
uncommitted is undone by the database, and at most the statement running then is in doubt: an
`INSERT` into a table with no unique key, run again, has its rows twice.

**How fast.** A 319 MB phpMyAdmin dump (6,606 statements, 2,457,878 rows) was imported through
the dialog in 54 seconds, behind nginx with its buffering on, into MariaDB 11.8. The `mariadb`
command-line client took 36 seconds on the same machine just before, and `CHECKSUM TABLE` gave the
same for both.

**Limits:**

- A statement is 4 MB at most (4,194,300 bytes of UTF-8), from its first character to its
  delimiter. A `mysqldump`'s `INSERT`s are about 1 MB each unless it was told otherwise; a single
  row larger than the limit can't be imported. Where a server's `max_allowed_packet` is smaller,
  a statement longer than it takes isn't sent: the import stops at it with ERROR 1153, as above.
- The file is UTF-8, as phpMyAdmin and `mysqldump` write it. One that isn't (a dump of binary
  columns made without `--hex-blob`, say) is refused, with the byte where it stops being text.
  The import's session starts as `utf8mb4` with the server's own collation for it
  (`SET NAMES utf8mb4`), as the `mysql` client's does.
- A file may set another character set for its statements (`SET NAMES gbk`,
  `SET CHARACTER SET`, `SET character_set_client`), and the server then reads them in that set.
  Read in gbk, big5, sjis, cp932 or gb18030, UTF-8 text can end a string or a name where the
  browser saw none end, and the server would run something other than what the check showed. So
  while the session reads statements in a set of several bytes a character other than UTF-8's
  (those five, eucjpms, euckr, gb2312 and ujis), a statement with text beyond ASCII isn't sent:
  the import stops at it as at a failed statement, with ERROR 1235 and a message that says to set
  `utf8mb4` first. Nothing was sent, so a transaction the file has open stays as it was, and
  skipping the statement is offered whatever kind it is (above). ASCII statements go as before.
  Under swe7, which reads some of ASCII's signs as letters, and under a set the tool doesn't
  know, no statement is sent. The sets of one byte a character (`latin1` and the like) go as
  before, and the server stores the file's bytes as the `mysql` client does. The check names the
  first statement that will be refused this way, and how many there are, before anything runs,
  as far as the file's `SET NAMES`, `SET CHARACTER SET` and `SET character_set_client` say it
  (and the user variables a dump keeps the set in). That is a help, as the rest of the check is:
  the import itself decides, statement by statement, and pauses where the session's set takes
  the file's text otherwise than the check took it to (above).
- `.sql`, or `.sql.gz`, told by its first bytes. A `.zip` isn't taken: unpack it.
- No `XA` transactions: one that is prepared outlives its connection, locks and all.
- A file that changes how its statements are read (the `sql_mode` bits, how the character set
  takes its text, the database selected) 100,000 times or more can't be imported: the check
  stops at that statement, and says so. A dump changes it a few times, and once a database.
- One statement may run for 30 minutes (`imports.statementTimeoutMs`). Then it's stopped, and
  counts as failed.
- Each viewer has one import open on a connection, and a connection two, all viewers together
  (`imports.perDriver`). A second one is refused (409, `import-open`), and the refusal says in
  about how many minutes the open one closes by itself if nothing asks after it, and to end that
  one first to start another now. The dialog says so when a viewer's import is open from another
  window or an earlier visit, and offers End that import. It asks first, then ends it as Stop
  does: the statement it runs is stopped, a transaction it has open is rolled back, and what it
  committed stays. When the server is ending that import already, the dialog says so instead.
- It reads a file as the `mysql` client does, with these differences. Of the client's own
  commands it knows `DELIMITER` only: `source`, `\.` and the like reach the server as SQL, which
  refuses them. A carriage return inside a string is kept, as with `mysql --binary-mode`.
  MariaDB's `/*M! … */` is code on MariaDB and a comment on MySQL, as each one's own client reads
  it.
- The tool follows the import's session (the database selected, `sql_mode`, the character set
  statements are read in, an open transaction) from what the server reports with each answer. It
  asks the session itself after a statement that changed it or returned rows, and after one the
  server refused. Where those reports don't all arrive, it asks after every statement: one more
  round trip a statement. That is so on MariaDB (seen on 11.4), which doesn't report a
  `SET @@sql_mode = …` and the like; behind a database proxy that doesn't pass session tracking
  on; and after a file turns tracking off. The question runs in the file's session, so the
  file's next statement reads of it, not of the file's own last one: `ROW_COUNT()` is -1,
  `FOUND_ROWS()` is 1, and on MySQL `SHOW WARNINGS` shows nothing (MariaDB keeps the warnings).
  So `SELECT FOUND_ROWS()` after a `SELECT SQL_CALC_FOUND_ROWS …` gives 1 everywhere, and
  `SELECT ROW_COUNT()` after an `UPDATE` gives the `mysql` client's answer only where the
  reports arrive.

**It needs one server process, in this version.** The import's connection and its position are
in the memory of the process that opened it: a VPS, a container, `next start`, the CMS on a
server, the `otw-db` command. On a host with several instances (Vercel, Lambda, Cloud Run,
Node's cluster or PM2 with more than one worker) a request reaches whichever instance is free,
and one that doesn't hold the import answers that there's no such import (404,
`unknown-import`): the dialog stops there and shows it. The instance that does hold it closes it
once no request about it has reached it for 5 minutes, rolled back like any other. After a
restart of the tool the same answer comes, and the statement that ran then may still be running
on the database server: a new import waits until it has ended, and says so.

**What it gives a `write` viewer** that the SQL editor doesn't:

- statements of up to 30 minutes, where the editor's have 30 seconds (`limits.timeoutMs`);
- files of any length, where a Go runs 1,000 statements and 4 MiB at most;
- a session that lasts: a Go's session ends with the Go, and an import's connection keeps what a
  file sets, the locks it takes (`LOCK TABLES`, `GET_LOCK`) and a transaction it leaves open for
  as long as the import is open. That's 5 minutes after the last request for it at most, and 2
  minutes after a statement fails.

Whoever may write to a connection may import into it. The login's grants are still the real
boundary: a file can do what the login may, in every database it may.

**A shared sign-in is one viewer.** An import belongs to who started it, as `authorize()` names
them. Behind db-next's password, or the `otw-db` command's link, everyone signed in is the same
viewer: they share the one import a viewer has on a connection, the dialog tells each of them
when one is open, and any of them can end it. Only the window that started an import can go on
with it. The app's own users (`DB_ADMIN_USERS`, the CMS's administrators) are each their own,
and each can end their own import from any window of theirs.

**Options**, each a whole number from 1 to 2,147,483,647; these are the defaults:

```ts
createDbAdmin({
  ...options,
  imports: {
    statementTimeoutMs: 30 * 60_000, // how long one statement of a file may run
    idleMs: 5 * 60_000, // open with no request for it, then stopped, rolled back and closed
    pauseMs: 2 * 60_000, // the choice after a statement fails, or a pause, before the import closes
    perDriver: 2, // imports open at once on one connection, all viewers together
  },
})
```

**The audit log** has an action of its own, `import`, and each event says which part of an import
it is in `event.import`: its start, with the file's name, size and statements as the browser
said them; each batch of statements twice, before its first statement is sent and when it ends
(done, failed, lost or stopped, and how far it got); and its end, with why (asked, from the
dialog that has it or from another window; a failure; nobody chose in time; idle, no request
came for it in time; unheard, the request that opened it had gone by the time it was open; the
tool closed; the connection lost) and whether a transaction was rolled back. Before a batch
runs, its statements are logged, each whole, in events of about 32 KB that say which statements
they hold. One kind is shortened, to keep a dump's rows out of the log: an `INSERT` or `REPLACE`
longer than 1,024 characters that is nothing but the table's name, the columns' names, `VALUES`
and rows of plain values (numbers, strings in single quotes, `NULL`, `TRUE`, `FALSE`, `DEFAULT`,
hex and bit values). It is logged as its start, its length in bytes, its SHA-256 and its end,
which is enough to find it in the file. The start is 256 characters from the statement's first
word, with the words up to the table's name one space apart; the end is the last 256 characters
before any white space the statement ends on.

Everything else is in the log as the file has it: a `CREATE USER` with its password, the
`GRANT`s, the short `INSERT`s with their rows. So is a long `INSERT` or `REPLACE` that holds
anything but plain rows, because what the log leaves out must never be something a statement
reads or does:

- a `SELECT`, a function (`NOW()`, `UNHEX(…)`), a variable, `INSERT … SET` or
  `ON DUPLICATE KEY UPDATE`;
- a comment anywhere in it;
- a table's name that can't be read, or doesn't end within the logged start;
- a name in backticks with a backtick right after a character beyond ASCII (a table named
  `` `用户` ``), or a string where backslashes before a quote come right after such a character
  (`é\'`). Under some character sets a file can set (gbk, big5, sjis) the server would read those
  bytes another way than the tool does. The import doesn't send such a statement while one of
  them is set (see the limits), and the log doesn't count on that.

Unless the host says otherwise that log is the server's own output, a JSON line an event, so it's
wherever the server's logs are kept. `audit: false` turns it off, and a function given as `audit`
takes the events instead and decides where they go.

**Behind a proxy.** A batch's answer is a line per statement as it runs, and a line every 10
seconds while one runs long. It's sent with `X-Accel-Buffering: no`, so nginx hands the lines on
as they come, and `Cache-Control: no-store, no-transform`, so nothing compresses them and no
cache keeps them, the browser's own included: their errors can quote the file. A proxy that
buffers all the same doesn't break an import, it slows it: the browser takes 30 seconds without
a line (2 and a half minutes before a batch's first) for a lost answer, asks the server where
the import is, and goes on from there. It never sends a batch a second time on its own.

- A batch is 4 MB at most, and nginx takes 1 MB unless told otherwise. Refused there (413), the
  browser halves its batches until they pass, so an import works; a single statement larger than
  the proxy takes can't be sent, and the dialog says so. `client_max_body_size 5m` on the tool's
  path avoids both.
- A read timeout of a minute is enough while statements run. Stopping can take longer, up to
  4 and a half minutes, while a statement that won't stop is waited for: an answer the proxy cuts
  then is asked about the same way.

## Making databases, users and tables

The toolbar's **New** (MySQL and MariaDB connections) makes an empty database from a name and a
collation. The server's own collation is chosen; the others of its character set are in the list,
and those of every other set behind a tick. **Review** shows the statement the server wrote from
those fields, `CREATE DATABASE` with the name in backticks; **Create** runs it, and Done shows
what the server answered. The sidebar then shows the database, empty. On a `production`
connection the Review asks "Create on production?" first.

New is there for a write viewer whose login may create a database, a user or a table by its
grants. A database takes `CREATE` on everything, on a pattern of names (`user\_%`, as cPanel
grants it), or on a name no database has yet, which the login may create by that name alone: the
form then says which names. That reading is a help, not a guard. Where it says the server is
likely to refuse (the name is taken, or the grants don't cover it), the Review says so, the
button reads Create anyway, and the server decides. Where the grants can't be read, New says why
and offers nothing. A connection pinned with `databases: 'one'` makes no other database and no
user, and makes tables in its own database alone. Before anything is sent the tool refuses a name
that is one of the server's own (`mysql`, `sys`, `information_schema`, `performance_schema`, in
any case), or that is empty, longer than 64 characters, starts or ends with a space of any kind,
or holds control, formatting, invisible (a soft hyphen, a variation selector) or emoji
characters. It never writes `IF NOT EXISTS`: a name that is taken is the server's to refuse.

The browser sends fields, never SQL. The run builds the statement again and runs nothing if it
isn't the one shown (409, `plan-changed`); the Review then shows it anew. It runs on a connection
of its own, as an import's statements do, and stops at the first the server refuses. Two creates
run at once on a connection, all viewers together; another is refused (409, `create-limit`). The
audit log has an action of its own, `create`: every statement before the first is sent, as it is
sent (its strings quoted as the run's own session reads them, a password as `<password>`), then
each one's outcome. That is ran, refused, not run, or in doubt: stopped at the time limit, or under a
lost connection, so whether it ran isn't known. One the connection was lost before is not run:
it was never sent. Like an import, it isn't all or nothing: MySQL
keeps each statement that ran.

### Users

New's **User** form makes a login, where the login's grants allow it (`CREATE USER`, or `INSERT`
on everything):

- **Name**, as the server keeps it: 32 characters at most on MySQL 8.4, 128 on MariaDB 11.4. A
  name another app signs in with, made here at a narrower host, takes that app's connections from
  there. The tool refuses the name its own login has, which would lock it out the same way.
- **Host**: where the tool connects from, as the server sees it (`USER()`), is chosen; or
  `localhost` (over the socket alone where the server skips name resolution), any host (`%`), or
  one typed: a name, an address, a netmask or a pattern, 255 characters at most.
- **Password**: 24 characters made in the browser (`crypto.getRandomValues`, letters, digits and
  `-_.~`, one of each kind, which MySQL's `validate_password` at MEDIUM takes and a URL or `.env`
  file takes as it is), or one typed, 128 characters at most and no control characters, which
  the form says at the field before the Review and the server checks again. It is in no storage
  and no log; Done shows it once, with Copy.
- **Databases**: none; a new database of the user's name, with every privilege; or databases the
  server lists, up to 16, each with Read, Read and write rows, Everything, or ticks in
  phpMyAdmin's groups (Data, Structure, Administration). What the tool's login can't pass on
  there (it lacks the privilege, or `GRANT OPTION`) is greyed, and so is the new database where
  the login may create none, or pass on every privilege in none it makes, with why. A row with
  nothing ticked says so beside it, and one moved to another database starts again from Read
  where nothing it had is left.

The statements run in this order: `CREATE USER` first, so that its usual refusals (the login is
there, the password policy) leave nothing made; the database of its name; on MariaDB, a `SET
SESSION sql_mode` that adds `NO_AUTO_CREATE_USER`, so that a `GRANT` the tool runs never makes
a login with no password; then the `GRANT`s. Never `IF NOT EXISTS` or `OR REPLACE`: a login that is there is
left as it was. Each database's name in a `GRANT` is escaped (`shop\_eu`), as both servers read
it as a pattern and `shop_eu` would grant `shopXeu` too; on MySQL with `partial_revokes` on, it
goes as it is, which the server reads as a name, and the Review says it becomes a pattern if
`partial_revokes` is turned off.

What it sends of the password:

- The browser sends it with the run alone; a dry run that carries one is refused (400). The
  statements shown, logged and answered have `<password>` in its place, which both servers refuse
  (1064) if a statement is pasted as it is.
- **MySQL** is sent `IDENTIFIED BY '…'`, quoted as the run's own connection reads strings
  (`NO_BACKSLASH_ESCAPES` or not), and keeps it out of its logs.
- **MariaDB** is sent its `mysql_native_password` hash (`IDENTIFIED BY PASSWORD '*…'`), so its
  binary log, general log and replicas get the hash alone. Where a password-validation plugin is
  on (`simple_password_check`, `cracklib_password_check`), which refuses a hash, the text goes,
  and the Review says the server's logs keep it.
- A refusal of `CREATE USER` is told in the tool's own words for its error number (1396, the
  login is there; 1819, the password policy; 1044, 1045, 1227, 1290, 1470, 1524), never the
  server's message, which quotes the statement near the error.

Done lists each statement as ran, refused, not run or in doubt. Where `CREATE USER` was refused,
nothing was made and the form comes back. Where it ran and a later statement didn't, those that
didn't run can open in a SQL editor, never `CREATE USER` itself. The editor runs them on a
session of its own, without the run's `NO_AUTO_CREATE_USER`: on MariaDB, Done says that
where the server's `sql_mode` lacks it, a `GRANT` to a login that is gone by then makes it again
with no password. While the statements run and while Done shows the password, leaving the page
asks first, and the browser's Back is held where the browser lets a page hold it (the
Navigation API). Where the page has no clipboard (http at a LAN address), Copy says to select
it and copy it by hand. After a database's Done, **New user for it** opens the User form for it.

**What it can't do.** It only creates: no change to a login or a table that is there, no
dropping, no listing of logins. No global privileges, `GRANT OPTION`, roles, authentication
plugins, TLS requirements, limits or wildcard grants. It isn't all or nothing, and it isn't a guard: the SQL
editor runs the same statements, and the reading of the grants can be wrong either way. The
password reaches the database server (on MariaDB as a weak SHA1 hash), and a login made here works
outside the tool and its audit log.

So a connection whose login has `CREATE USER` (or `INSERT` on everything) and `GRANT OPTION` lets
any of its write viewers make logins with passwords they know, which outlive their access to the
tool. Give read connections a login that may only `SELECT`. A connection pinned with
`databases: 'one'` makes no users in New, but the pin is no boundary in the SQL editor.

### Tables

New's **Table** form makes a table, where the login may `CREATE` in a database:

- **Database**: the sidebar's, where the login may create there, else none chosen; those it may
  not create in are greyed. On a pinned connection, its own alone.
- **Name**, and **columns**, 100 at most, the first `id BIGINT UNSIGNED`, the primary key,
  AUTO_INCREMENT. Each has a name, a type, its length or values, and what its type takes:
  unsigned and auto-increment for whole numbers, null, a default (none, NULL, a value, or now for
  DATETIME and TIMESTAMP), on update now, and an index or a unique index of its own. The primary
  key is one column or several, in the columns' order, which each row's Move up and Move down
  change. What a column's other choices rule out is greyed, with why beside it: Null with
  auto-increment; the primary key and an index on TEXT, BLOB, JSON, or a VARCHAR or VARBINARY too
  long for an index. A length is held to what the type takes, a VARCHAR's to what the database's
  character set holds in a column (16,383 characters in utf8mb4), and said at the column.
- **Types**, by the server's product and version: TINYINT to BIGINT, DECIMAL, FLOAT, DOUBLE, DATE,
  TIME, DATETIME, TIMESTAMP, YEAR, CHAR, VARCHAR, the TEXTs, ENUM, SET, BINARY, VARBINARY, the
  BLOBs and JSON; on MariaDB, UUID (10.7), INET4 (10.10) and INET6 (10.5) too. No BIT, and no
  display widths.

It writes `CREATE TABLE` with every name in backticks and every column `NULL` or `NOT NULL`: a
number's default as it is, text quoted, TEXT's, BLOB's and JSON's as an expression (`DEFAULT
('…')`), now as `CURRENT_TIMESTAMP(n)` at the column's precision; the primary key and each index
after the columns. A string is quoted as the SQL editor's session reads strings, and sent as the
run's own connection reads them (`NO_BACKSLASH_ESCAPES` or not), and logged as sent. No engine,
character set or collation: the database's. Never `IF NOT EXISTS`: a table that is there is the
server's to refuse, which the Review says first. After it, the sidebar shows its database and the
table opens on its Structure, by its name as the server lists it.

The statement runs with `STRICT_ALL_TABLES` added to its own session's `sql_mode`, the rest kept,
for that run alone: a server whose own mode isn't strict, as is common on hosting, would make what
the tool didn't foresee otherwise, unsaid (a VARCHAR too long, a TEXT), and refuses it instead. The
statement shown and logged is the same. Where the server refuses it (a date it doesn't take as a
default, a row over 65,535 bytes in all, a name taken), nothing was made: the form comes back as it
was, the server's error at its top.

Before anything is sent the tool refuses (400): no columns, or over 100; two columns of one name,
in any case; a primary key's column that takes NULL (MariaDB would take it away unsaid);
AUTO_INCREMENT on a type not of whole numbers, with a default, twice, first in no key, or on a
column that takes NULL (both servers make it NOT NULL unsaid); an index on TEXT, BLOB or JSON, a
CHAR or VARCHAR over 768 characters, or a VARBINARY over 3,072 bytes (MySQL refuses those, and
MariaDB indexes a part or a hash unsaid); a VARCHAR longer than one column holds in its database's
character set, 65,532 bytes (16,383 characters in utf8mb4, 21,844 in utf8mb3, 65,532 in latin1),
or a VARBINARY over 65,532 bytes; a default its type can't hold: a number that isn't one or doesn't
fit, an ENUM or SET value it hasn't, now outside DATETIME and TIMESTAMP, NULL where NULL isn't
taken, JSON that isn't JSON or that the server's JSON refuses (a number beyond a double's range,
half a character escaped, nesting deeper than 100 on MySQL or 31 on MariaDB); a default, or an
ENUM or SET value, that holds half a character; an ENUM or SET value ending in a space, which the
server drops, or two the same ignoring case; a type the server lacks; on MySQL with
`sql_require_primary_key` on, a table without a primary key, unless
`sql_generate_invisible_primary_key` is on too; with that one on, in a table without a primary key,
a column named `my_row_id` or one with AUTO_INCREMENT, as MySQL refuses them there; and a database the server doesn't
list, or one of its own. On MariaDB whose `sql_mode` has `ORACLE`, the Review says it makes a DATE
a DATETIME, and a BLOB a LONGBLOB. On MySQL with `sql_generate_invisible_primary_key` on, it says
the server gives a table without a primary key an invisible one of its own, `my_row_id`.

What it can't write (foreign keys, indexes of several columns, full-text indexes, generated
columns, checks, partitions, an engine, collations, comments), the Review's **Open in a SQL
editor** opens its statement in a SQL editor, to add there. After a database's Done, **New table**
opens the Table form in it.

Its endpoints, for a viewer with write access:

- `GET create-options?connection=` answers what the login may make,
  `{ may: { database, user, table } }`, from `SHOW GRANTS` and the settings that say how the
  server reads it (`partial_revokes`, `lower_case_table_names`, an active role on MySQL). With
  `&lists=1` it adds what the forms offer: the server's collations, its own first; its databases,
  each with the privileges the login holds and may pass on there, and the most it may in one not
  made yet (`unlisted`); the privileges a user may be granted; `USER()`; `skip_name_resolve`;
  the longest name and host the server takes; the names alone the login may create databases of,
  where its grants allow those alone (`creatable`); and the column types (`types`).
- `POST create` with `{ connection, make: { kind: 'database', name, collation }, dryRun: true }`,
  or `make: { kind: 'user', name, host, database, grants: [{ database, privileges }] }`, or
  `make: { kind: 'table', database, name, columns, primaryKey }`, each column with `name`,
  `type`, `length`, `scale`, `values`, `unsigned`, `nullable`, `default` (`{ kind, value }`),
  `autoIncrement`, `onUpdateNow` and `index`, answers `{ statements, plan, notes }` and changes
  nothing. Sent with that `plan` instead of `dryRun` (and a user's `password`), it runs them, and
  answers each statement's outcome and the database (and the table) as the server lists it. An
  error status means nothing was sent; once a statement has been, the answer is 200 with each
  one's outcome, and a note where the name couldn't be read back.

## Dropping and emptying

On a MySQL or MariaDB connection a write viewer has a **⋯** on every table and view in the
sidebar, shown on hover and on focus; a right-click, the menu key or ⇧F10 opens the same menu, and
the arrow keys move through it. A table's has Open, Structure, **Empty table…** and **Drop
table…**; a view's Open and **Drop view…**; the database's name at the top of the sidebar has a
⋯ with **Drop database…**. What the login's grants don't allow is greyed, with why ("This login
has no DROP on \`shop\`."): `DROP` or `DELETE` on everything, on the database, or on that table
alone, read from `SHOW GRANTS` as New reads it. That reading is a help, not a guard: the server
decides. On a connection pinned with `databases: 'one'`, everything in another database is
greyed, with the server's why.

The dialog reads what goes from the server when it opens: a table's rows (counted up to 100,000
within 5 seconds, else the server's guess), its size, its triggers, which go with it, the views
that read it (on MariaDB, which lists no such thing, those whose definition names it), and the
tabs that will close; a database's tables, views, routines, events, triggers, rows and size.
**Empty table** offers **Truncate** (fast; AUTO_INCREMENT starts again at 1; DELETE triggers don't
fire; it needs `DROP`; a MariaDB system-versioned table refuses it) or **Delete every row** (a
`DELETE`: slower on big tables; all or nothing on InnoDB, while on MyISAM, Aria and any engine the
tool can't be sure undoes part of a statement, the rows deleted before a stop or an error stay
deleted; AUTO_INCREMENT goes on counting; DELETE triggers fire for each row), Truncate where the
login may and no foreign key refers to the table. The Review shows the exact statement
(``DROP TABLE `db`.`t` ``, `DROP VIEW`, `DROP DATABASE`, `TRUNCATE TABLE` or `DELETE FROM`, never
`IF EXISTS`), says what a DELETE does to the rows of tables that refer to it, followed from table to
table and database to database by each key's ON DELETE rule and named with the keys they go by
(`CASCADE`, `SET NULL`, or a refusal where a key holds rows back; a key of a table to itself,
which InnoDB checks row by row; a cascade 15 keys deep or round a circle, past what InnoDB
follows), what a system-versioned table keeps in its history, and on MySQL 8.0.16 and later that a
view another login defined may be refused for want of `SYSTEM_USER`; and it offers **Copy CREATE
TABLE** and **Export** of the rows first: MySQL can't undo a drop, and the tool keeps no backup of
a database. The name to type is shown between quotes with its spaces as they are. The button runs
once it is typed; on a `production` connection it reads "Drop on production" and a second
question asks again, which keeps the focus until it is answered or Escape closes it alone. Where
what goes changed since the Review (`plan-changed`, below), the dialog reads it again and shows
the Review anew, its name to be typed again. Done says whether the statement ran, was refused
(with the server's error) or is in doubt; after anything but "ran" the tool reads the server
again and says whether it is still there and, for a database, what is left in it: MariaDB's
`DROP DATABASE` drops some of what it holds before it refuses. The sidebar is read again, and Done
says once it has been; the tabs of what is gone close, and after a database the sidebar moves to
the connection's own. Where the answer was lost, or what is left couldn't be read back, what the
sidebar lists then decides: the tabs of what it no longer lists close, and Done says so. A grid's
count from Count goes once its tab is read again, after an emptying too.

Before anything is sent the tool refuses (400): the server's own databases, whatever goes in
them; the database the connection's URL names, in any case and as the server itself names it
(`DATABASE()`, folded as the server folds names), without which no connection of it opens (on a
server that tells names apart by case, another database whose name differs from it in case alone
is refused too, and says so, so that it can't be taken for it); on a connection pinned with
`databases: 'one'`, any database and anything outside its own; a name the server doesn't list, or
lists as another kind; a table or database another table's foreign key
refers to, as far as the login sees the keys; and Truncate of such a table, or of a
system-versioned one. Names are the server's own, in backticks, checked again against what it
lists, exactly, or ignoring case where `lower_case_table_names` says so. The statement runs on a
connection of its own with an import's statement limit (`imports.statementTimeoutMs`), not the
editor's: a `DELETE` stopped there is undone by InnoDB, which takes time too, and Done says so;
on another engine Done says the rows it deleted stay deleted, with the rows read back. A `DELETE`
turns autocommit on in its own session first, so that it is kept on a server whose sessions start
with it off. A `DROP` or `TRUNCATE` waits 10 seconds at most (`lock_wait_timeout`) for another
session that holds what it drops, such as a long transaction or a backup, as every read of it
queues behind it meanwhile: past that the server refuses (1205), nothing is dropped, and Done
says to try again later. After an emptying that ran on MySQL 8.0.24 or later, whose count of a
table's rows is kept for a day by default (`information_schema_stats_expiry`), the tool sends
`ANALYZE NO_WRITE_TO_BINLOG TABLE` where the login has `SELECT` and `INSERT` on it, for the
table and for each table its `DELETE`'s `ON DELETE CASCADE` deleted rows from (20 of them at
most), so the sidebar shows the new counts. Before 8.0.24 it sends none, as there `ANALYZE TABLE`
makes every new read of the table wait for the reads already running. Where it sends none, or
one fails, Done names the counts that may stay old for a while. One table at a time; nothing for
PostgreSQL or SQLite.

Its endpoints, for a viewer with write access:

- `GET drop-options?connection=&database=` answers what the menus offer there:
  `{ database, drop, items: [{ name, kind, drop, empty? }] }`, each choice `{ allowed, why? }`.
  With `&facts=1`, and `&name=` for a table or view, it answers what the dialog shows.
- `POST drop` with `{ connection, drop: { kind: 'table' | 'view' | 'database' | 'empty',
database, name?, how?: 'truncate' | 'delete' }, dryRun: true }` answers
  `{ statement, plan, notes }` and changes nothing. The plan holds the statement and what it
  names as the server has it: a table's `CREATE_TIME` and columns, a view's definition, what a
  database holds. Sent with that `plan` and `confirm`, the name typed, it builds the plan again
  from what the server lists, runs nothing if it isn't the one shown (409, `plan-changed`: a
  table renamed away and another renamed to its name, or a table made in the database since), and
  answers `{ outcome, left?, notes? }`. Two drops run at once on a connection (409,
  `drop-limit`); a dry run takes no place among them. The audit log has an action of its own,
  `drop`, for emptying too: the statement before it is sent, then its outcome; the `ANALYZE` after
  an emptying on MySQL is logged the same way, with `analyze: true`.

## Mounting it

`authorize(request)` is required: return who is asking, or `null`. Use your app's own sign-in.

```ts
import { connectionsFromEnv, createDbAdmin } from '@otwdesign/db-core'

export const dbAdmin = createDbAdmin({
  basePath: '/db',
  connections: connectionsFromEnv(),
  authorize: async (request) => {
    const user = await currentUser(request) // your app's session
    return user?.isAdmin ? { id: user.email } : null
  },
})
```

**Next.js**, on Vercel or anywhere: in the app's directory,

```sh
npx @otwdesign/db-next init
```

It writes one route file and installs `@otwdesign/db-next`. The password is yours to choose: set
`DB_ADMIN_PASSWORD` (16 characters or more) in `.env.local` and in your host's settings.
[examples/next](examples/next) is the app it leaves, with its tests.

```ts
// app/db/[[...path]]/route.ts
import { createDbRoute } from '@otwdesign/db-next'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const { GET, POST } = createDbRoute()
```

```dotenv
DB_ADMIN_PASSWORD=…                              # whoever has it gets in; 16 characters at least
DB_ADMIN_USERS=you@example.com,ana@example.com   # the app's signed-in users who need no password
DB_ADMIN_MAIN_URL=postgres://…                   # or the app's own DATABASE_URL, read-only
```

- **Who gets in.** `/db` has a sign-in page of its own, for the password. The app's own users
  listed in `DB_ADMIN_USERS` get in without it once they're signed in to the app, and the audit
  log has their email. With the list set and no password, only they get in. An app on Supabase
  Auth has its session read, with no code; any other sign-in says who is signed in:
  `createDbRoute({ user: async () => (await auth())?.user?.email })`. Or decide it all yourself
  with `createDbRoute({ authorize })`.
- **Which databases.** `DB_ADMIN_<NAME>_URL`, as everywhere. With none, the app's own, read-only
  (`DB_ADMIN_APP_ACCESS=write` to edit): `DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`,
  `DATABASE_URL` or `POSTGRES_URL`, in that order, since the tool keeps a session and a
  transaction pooler doesn't.
- **Supabase.** Linked through Vercel's integration, the database's address is in the env
  already. An app that only uses Supabase's API has none: copy the Session pooler connection
  string from Supabase's Connect dialog into `DB_ADMIN_MAIN_URL`. List in `DB_ADMIN_USERS` only
  people who have an account, and keep Confirm email on: an address nobody has registered could
  otherwise be signed up by anyone.
- **Middleware** that signs people in on every route must leave `/db` out of its matcher: the
  tool's API can't be answered with a login page.
- **On Vercel** the package brings `pg` and `pg-cursor` itself, where Next's file tracing finds
  them. Mounting `createDbAdmin` by hand, hand them over the same way (see [Drivers](#drivers)),
  or the deployed function has no driver. MySQL and MariaDB work where the whole of
  `node_modules` is deployed (`next start` on a server), not yet in a Vercel function.
  [Importing SQL](#importing-sql) needs that one server too.

**Hono, Bun, Deno:** `app.all('/db/*', (c) => dbAdmin.fetch(c.req.raw))`, or
`Bun.serve({ fetch: dbAdmin.fetch })`.

**node:http, Express, Connect, Fastify, Koa** (`@otwdesign/db-node`):

```ts
import { fastifyPlugin, koaMiddleware, toNodeHandler } from '@otwdesign/db-node'

app.use('/db', toNodeHandler(dbAdmin)) // Express or Connect, after express.json() too
http.createServer(toNodeHandler(dbAdmin)) // node:http
await fastify.register(fastifyPlugin(dbAdmin)) // Fastify; its other routes keep their parsers
koa.use(koaMiddleware(dbAdmin)) // Koa, after koa-bodyparser too
```

Each is tested with a real server. CommonJS apps `require()` it too (Node 22.12+). Bundlers leave
the drivers to the host: a Next.js site builds without the ones it doesn't install.

**OTW CMS:** install `@otwdesign/plugin-db` like any plugin. Database appears in the admin for
administrators (the `db.manage` capability), on the site's own database (read-only unless
`DB_ADMIN_SITE_ACCESS=write`) and any `DB_ADMIN_<NAME>_URL` connections. On a site's embedded
database (PGlite), a heavy statement holds the whole site until it finishes, and the tool says
so; a query's rows are read through a cursor, so only those shown are built in the site's memory.
The connection is the site's own: after a statement or a restore, what it set on the session
(`SET`, a role, temporary tables, locks) is undone, and what the site set is left as it was. The
plugin registers four routes at boot (about 0.2 ms) and loads the tool on the first request to
it. It brings `pg` and `pg-cursor` itself, with npm or pnpm; MySQL and MariaDB connections need
`mysql2` installed in the site.

**Routers that register paths one by one:** `dbAdmin.routes`, or `ROUTES` from
`@otwdesign/db-core/routes` to register at boot without loading the tool: four patterns.

## On its own

```sh
DB_ADMIN_MAIN_URL=postgres://… npx @otwdesign/db
```

It listens on 127.0.0.1:4010 and prints a link with a one-time token, which signs your browser in.
`--view classic` opens it in [Classic view](#classic-view).

## Drivers

Install the ones you use; nothing else is loaded.

| Database                         | Install                                                   |
| -------------------------------- | --------------------------------------------------------- |
| PostgreSQL (and compatible ones) | `pg` and `pg-cursor`                                      |
| MySQL and MariaDB                | `mysql2`                                                  |
| SQLite                           | nothing: Node's own `node:sqlite`, on a thread of its own |

Addresses: `postgres://…`, `mysql://…` or `mariadb://…`, and `sqlite:/path/to/file.db` (or
`sqlite:./relative.db`; the file must exist).

A PostgreSQL connection has a pool of three. A request that finds them all held for 10 seconds
fails and says so, rather than wait (`connectTimeoutMs`, an option of `postgresDriver`). A MySQL
statement past its time limit is stopped with `KILL QUERY`; where that can't reach it (a proxy,
a server at its connection limit), its connection is closed two seconds later instead.

An export nobody reads for 5 minutes is ended (`exportIdleMs`, an option of `postgresDriver`,
`sqliteDriver` and `pgliteDriver`), so it doesn't hold a connection, a lock or a file for as long
as a browser stays away. Each driver exports a table a batch at a time, whatever its size: SQLite
on a thread of the export's own, PGlite from rows the database keeps aside, so the site's own
queries go on between batches. On MySQL and MariaDB an export's time limit is on the server
sending nothing: a table that keeps coming may take as long as it takes.

A driver that opens one database at a time offers the server's others with `databases()`, which
lists them, and `withDatabase(name)`, which returns a driver for one; the PostgreSQL driver has
both. Backups need `session(mode)`, one transaction on a connection of its own, which the
PostgreSQL and PGlite drivers have; `pgUrl` is where pg_dump connects, a server's only. Imports
need `importer()`, a connection of its own for one file, which the MySQL driver has; New runs its
statements on one too. Where a
server's databases are the connection's schemas, `schemas()` lists them all, empty ones too, which
the tables alone can't; the MySQL driver has it, and `/api/tables` answers it as `schemas`.

A driver is imported where the app runs, so from the app's own dependencies. A package that
brings `pg` and `pg-cursor` as its own dependencies and is bundled into an app, as the CMS plugin
is, hands its imports over instead. Under pnpm they sit beside that package, not in the app's
root, and only the app's bundler finds them there:

```ts
import { openDriver, type PostgresOptions } from '@otwdesign/db-core'

const postgres: PostgresOptions = {
  modules: () => Promise.all([import('pg'), import('pg-cursor')]),
}
createDbAdmin({ ...options, driver: (connection) => openDriver(connection, { postgres }) })
```

## Development

```sh
pnpm install
pnpm check      # lint, format, types, tests; the tests start PostgreSQL, MySQL and MariaDB
                # in Docker
pnpm build
pnpm test:e2e   # the app in Chromium against PostgreSQL and MariaDB in Docker
                # (E2E_POSTGRES_URL and E2E_MARIADB_URL for your own)
pnpm packed     # the packages packed as npm would publish them, installed into fresh apps and run
pnpm test:all   # everything CI runs: check, e2e, packed
```

Set `TEST_POSTGRES_URL`, `TEST_MYSQL_URL` and `TEST_MARIADB_URL` to test against servers of your own
instead of Docker. Every driver passes the same conformance suite (`packages/core/test/conformance.ts`).
