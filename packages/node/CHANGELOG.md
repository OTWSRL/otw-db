# @otwdesign/db-node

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
  - @otwdesign/db-core@1.5.0

## 1.4.2

### Patch Changes

- @otwdesign/db-core@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [5a696fb]
  - @otwdesign/db-core@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [e2fa796]
  - @otwdesign/db-core@1.4.0

## 1.3.2

### Patch Changes

- @otwdesign/db-core@1.3.2

## 1.3.1

### Patch Changes

- Updated dependencies [e187960]
  - @otwdesign/db-core@1.3.1

## 1.3.0

### Patch Changes

- Updated dependencies [f6b729b]
  - @otwdesign/db-core@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies [2bbcc89]
  - @otwdesign/db-core@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [ab60209]
  - @otwdesign/db-core@1.1.0

## 1.0.2

### Patch Changes

- @otwdesign/db-core@1.0.2

## 1.0.1

### Patch Changes

- Updated dependencies [175e4a1]
  - @otwdesign/db-core@1.0.1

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
  - @otwdesign/db-core@1.0.0
