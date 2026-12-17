---
'@otwdesign/db-core': minor
'@otwdesign/db-ui': minor
'@otwdesign/plugin-db': minor
'@otwdesign/db-next': minor
'@otwdesign/db-node': minor
---

The app has a second view, Classic view: the same tool a page at a time, a server laid out as a tree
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
