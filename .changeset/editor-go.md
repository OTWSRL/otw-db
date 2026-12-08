---
'@otwdesign/db-core': minor
'@otwdesign/db-ui': minor
'@otwdesign/plugin-db': minor
'@otwdesign/db-next': minor
'@otwdesign/db-node': minor
---

The SQL editor has a bar under it: how many statements it holds, **Run statement** (⌘↵), which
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
