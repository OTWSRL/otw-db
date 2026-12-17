# @otwdesign/db-ui

OTW DB's browser app, prebuilt: the page, scripts and stylesheet `@otwdesign/db-core` serves, as one
module of strings. You don't use it directly; `@otwdesign/db-core` depends on it.

A visit downloads one script (357 KB, 112 KB compressed) and one stylesheet (35 KB, 7 KB
compressed). Six more scripts are fetched when they're first needed: the SQL editor's (407 KB,
131 KB compressed) with the first editor; the Import SQL dialog's (81 KB, 27 KB compressed),
which reads and checks a file in the browser, when that dialog first opens; the splitter that
cuts MySQL's statements, which both of those use (8 KB, 3 KB compressed), with whichever comes
first; the New dialog's (33 KB, 10 KB compressed), its database, user and table forms, when
New first opens; the Drop dialog's (14 KB, 5 KB compressed), when a ⋯ menu or a Drop first asks
for it; and Classic view's (38 KB, 12 KB compressed), when it first shows. Their names change
with their content, so browsers keep them a year. The build stops if the first script grows past
368,640 bytes; it's 357,148.

The app works the way TablePlus does: a connection list in environment colors, a sidebar of tables,
tabs, a fast grid with a filter bar, edits reviewed as SQL before they're committed, a SQL editor
whose Go runs all its statements, and on MySQL and MariaDB an import of SQL files, and tables,
views and databases dropped or emptied from the sidebar's ⋯ menus. Classic view lays the same out
a page at a time: a tree of databases, a breadcrumb, each level's tabs, and the console docked;
its rules are in the one stylesheet, each under its own frame.

While the Import SQL dialog is open, Tab stays inside it and the workspace behind it takes no
focus (`inert`), so the keyboard can't leave a running import for what is behind it.

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
