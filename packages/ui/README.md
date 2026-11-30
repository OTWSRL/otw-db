# @otwdesign/db-ui

OTW DB's browser app, prebuilt: the page, scripts and stylesheet `@otwdesign/db-core` serves, as one
module of strings. You don't use it directly; `@otwdesign/db-core` depends on it.

A visit downloads one script (320 KB, 99 KB compressed) and one stylesheet. The SQL editor's code
is a second script (405 KB, 131 KB compressed), fetched when the first editor opens. Their names
change with their content, so browsers keep them a year.

The app works the way TablePlus does: a connection list in environment colors, a sidebar of tables,
tabs, a fast grid with a filter bar, edits reviewed as SQL before they're committed, and a SQL
editor.

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
