---
'@otwdesign/db-core': minor
'@otwdesign/db-ui': minor
'@otwdesign/plugin-db': minor
'@otwdesign/db-next': minor
'@otwdesign/db-node': minor
---

On MySQL and MariaDB the sidebar lists every database the login sees, empty ones too, and opens on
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
