# @otwdesign/db-ui

OTW DB's browser app, prebuilt: the page, scripts and stylesheet `@otwdesign/db-core` serves, as one
module of strings. You don't use it directly; `@otwdesign/db-core` depends on it.

A visit downloads one script (325 KB, 101 KB compressed) and one stylesheet (20 KB, 5 KB
compressed). Three more scripts are fetched when they're first needed: the SQL editor's (405 KB,
132 KB compressed) with the first editor; the Import SQL dialog's (89 KB, 29 KB compressed),
which reads, splits and checks a file in the browser, when that dialog first opens; and the New
dialog's (33 KB, 10 KB compressed), its database, user and table forms, when New first opens.
Their names change with their content, so browsers keep them a year. The build stops if the
first script grows past 368,640 bytes; it's 325,109.

The app works the way TablePlus does: a connection list in environment colors, a sidebar of tables,
tabs, a fast grid with a filter bar, edits reviewed as SQL before they're committed, a SQL editor,
and on MySQL and MariaDB an import of SQL files.

While the Import SQL dialog is open, Tab stays inside it and the workspace behind it takes no
focus (`inert`), so the keyboard can't leave a running import for what is behind it.

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
