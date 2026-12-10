---
'@otwdesign/db-core': minor
'@otwdesign/db-ui': minor
'@otwdesign/plugin-db': minor
'@otwdesign/db-next': minor
'@otwdesign/db-node': minor
---

On MySQL and MariaDB a write viewer drops tables, views and databases, and empties tables, from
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
