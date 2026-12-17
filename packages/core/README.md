# @otwdesign/db-core

OTW DB's engine and HTTP API, as one standard Fetch handler: browse, query and edit PostgreSQL,
MySQL, MariaDB and SQLite from any app. Next.js route handlers, Hono, Bun and Deno take the
handler as it is; Node servers mount it with `@otwdesign/db-node`.

```sh
npm install @otwdesign/db-core pg pg-cursor   # mysql2 for MySQL and MariaDB; SQLite needs nothing
```

```ts
import { connectionsFromEnv, createDbAdmin } from '@otwdesign/db-core'

export const dbAdmin = createDbAdmin({
  basePath: '/db',
  connections: connectionsFromEnv(), // DB_ADMIN_<NAME>_URL, _ACCESS, _LABEL, _TAG
  authorize: async (request) => ((await isAdmin(request)) ? { id: 'you' } : null),
})
```

`view: 'classic'` opens the app in Classic view, a page at a time with a tree of databases, until
each person chooses theirs in its toolbar, which their browser keeps; `tabbed` is the default.

## Importing SQL

A MySQL or MariaDB connection with `write` access takes `.sql` and `.sql.gz` files from the
toolbar's Import SQL. The browser reads and splits the file; the server holds one connection for
each import, in the memory of one process, and keeps nothing of the file beyond the batch it's
running. So it needs a server that stays up and is the only instance: the
[guide](https://github.com/OTWSRL/otw-db#importing-sql) says what an import does, what it can't
undo and what a proxy in front of it needs.

`createDbAdmin` takes `imports`, each a whole number from 1 to 2,147,483,647:

| Option                       | Default    | What                                                                                     |
| ---------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| `imports.statementTimeoutMs` | 30 minutes | How long one statement of a file may run, before it's stopped                            |
| `imports.idleMs`             | 5 minutes  | How long an import stays open with no request for it, before it's closed                 |
| `imports.pauseMs`            | 2 minutes  | How long the choice after a failed statement or a pause has, before the import is closed |
| `imports.perDriver`          | 2          | Imports open at once on one connection, all viewers together; a viewer has one           |

What else it adds for a host:

- **Capability:** a connection's `capabilities.import` is true where its driver has `importer()`,
  as the MySQL driver does. A driver of your own offers imports by having one (`Importer`).
- **Audit:** `AuditEvent.action` can be `import`, and such an event says which part of an import
  it is in `import` (`ImportAudit`): its `start` with the file, each `batch` before and after it
  runs, its `end` with why. A `switch` over every action needs the new case. A batch's event has
  its statements, each whole but an `INSERT` or `REPLACE` of nothing but rows of plain values that
  is longer than 1,024 characters, so a file's `CREATE USER` with its password and its short
  `INSERT`s go where `audit` sends them: the server's own output unless you give a function, or
  `audit: false`.
- **Errors:** a MySQL error has the server's number, as `QueryError`'s `details.errno` and as
  `error.errno` in the API's answer: 1062 for a duplicate key, say.
- **`@otwdesign/db-core/import`:** what the browser app shares with the server, with nothing from
  Node in it: a batch's format (`encodeFrames`, `decodeFrames`, `batchNumbers`, `batchLast`), the
  protocol's limits (`IMPORT_BATCH_BYTES`…) and its types.

A MySQL connection runs one statement a query, whatever its URL says: `?multipleStatements=true`
has no effect, in the SQL editor too.

## The SQL editor's Go

A `write` viewer's Go runs all the editor's statements on one connection of their own, closed at
the end: what is open after the last statement is committed, and rolled back after a failure, a
Cancel or the browser leaving. `POST /api/script?connection=…` (and `&database=…`) takes them
as `{ statements, scriptId }` and answers a line of JSON for each (`ScriptLine`), then one for
the end, which says what became of the transaction and who ended it (`by`, `since`).

- **Limits:** `limits.scriptMs` (5 minutes when left out, a whole number from 1 to
  2,147,483,647) is how long a whole Go may run, beside `limits.timeoutMs` for each statement.
  It is optional in `Limits`, so a `Limits` of your own written before it still fits. A Go takes
  1,000 statements and 4 MiB at most. A viewer has 2 runs at once on a connection and a
  connection 6, in the whole process (409 `script-limit`, before the body is read).
- **Capability:** `capabilities.script` is true where the driver has `script()`, as the MySQL
  and PostgreSQL drivers do, each opening a connection of its own for the run. A driver of your
  own offers it by having one (`ScriptSession`); without, a Go runs a statement at a time through
  `/api/query`, as it does for read viewers. `/api/connections` lists each connection's
  `maxRows`, which the editor keeps ten times of in such a run.
- **Audit:** a Go's statements are `query` events with the Go's id as `run` (`/api/query` takes
  one as `run` too), and so is what it did at its end: `COMMIT -- left open by the run`, or
  `ROLLBACK -- stopped at statement 3`; what the server did itself is a comment of its own.
- **`/api/tables`** also answers `sqlMode` on MySQL and MariaDB, the `sql_mode` a session starts
  with, which the editor splits statements under (`Driver.sqlMode()`).

## Drop and Empty

On MySQL and MariaDB a write viewer drops a table, a view or a database, or empties a table, from
the sidebar's ⋯ menus. `GET /api/drop-options` answers what the menus offer (`DropOptions`) and,
with `facts=1`, what the dialog shows (`DropFacts`); `POST /api/drop` answers a dry run's
statement and plan (`DropPlan`), or, with the plan and `confirm`, the name typed, its run
(`DropDone`). The statement runs on an import's connection of its own, with
`imports.statementTimeoutMs` as its limit, and for a `DROP` or `TRUNCATE` a `lock_wait_timeout` of
10 seconds; two drops run at once on a connection (409 `drop-limit`), dry runs aside. The plan is
the statement's and what it names as the server has it, so a table swapped under its name, or a
database that holds more, since the dry run is 409 `plan-changed`. `DropFacts` gives a table's
`engine` and whether it is `transactional` (InnoDB), as Delete every row is all or nothing only
there.

- **Capability:** `capabilities.drop` is true where the driver has `importer()`, as for `create`.
- **Audit:** `AuditEvent.action` can be `drop`, for emptying too, with `drop` (`DropAudit`): its
  `start` with the statement before it is sent, its `end` with the outcome. After an emptying on
  MySQL 8.0.24 or later, each `ANALYZE NO_WRITE_TO_BINLOG TABLE` (the table's, and those of the
  tables its cascade reached) is logged as a start and an end of its own, with `analyze: true`. A
  `switch` over every action needs the new case.

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
