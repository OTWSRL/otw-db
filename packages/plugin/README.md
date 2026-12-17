# @otwdesign/plugin-db

Database for [OTW CMS](https://github.com/OTWSRL/otw-cms): browse, query and edit the site's
database, and any other you connect, in the admin.

```sh
npm install @otwdesign/plugin-db
```

Add it to `cms.config.json`'s `plugins`. Administrators get Database in the admin menu (the
`db.manage` capability). The site's own database is read-only unless `DB_ADMIN_SITE_ACCESS=write`;
other databases come from `DB_ADMIN_<NAME>_URL`. On an embedded database (PGlite), a heavy statement
holds the whole site until it finishes, and the screen says so. The toolbar's Classic view shows
the same tool a page at a time, with a tree of databases, and each administrator's browser keeps
their choice.

## What it costs a site

Measured on a site built from npm with OTW CMS 1.11, once without the plugin and once with it:

| Where                       | Without the plugin | With it, active | The difference                           |
| --------------------------- | ------------------ | --------------- | ---------------------------------------- |
| Browser files of the build  | 1,069,242 B        | 1,069,242 B     | None: the same files                     |
| A site page (HTML)          | 11,579 B           | 11,579 B        | None                                     |
| The sign-in pages (HTML)    | 16,466 B           | 16,466 B        | None                                     |
| Another admin screen (HTML) | 35,100 B           | 35,682 B        | The menu entry, 0.1 KB compressed        |
| Time per request            | 3.1 to 5.3 ms      | 3.1 to 5.3 ms   | Within 0.1 ms either way: not measurable |
| The server's memory, unused | 47.9 MB            | 48.4 MB         | 0.5 MB                                   |

The Database screen itself downloads 105 KB the first time (the app's script, 100 KB compressed,
and its stylesheet, 5 KB), the SQL editor's 131 KB when the first editor opens, the Import SQL
dialog's 29 KB and the New dialog's 9.9 KB when each first opens; browsers keep them all a year.
The server loads the tool on the first request to it, and holds about 4 MB for it from then on;
the code that imports loads with the first import, and the code that makes databases, users and
tables with the first request about one.

## Importing SQL

A MySQL or MariaDB connection (`DB_ADMIN_<NAME>_URL`, with `DB_ADMIN_<NAME>_ACCESS=write` and
`mysql2` installed in the site) has Import SQL in its toolbar, for `.sql` and `.sql.gz` files. The
site's own database is PostgreSQL, which has Back up and restore instead.

An import's connection is held by the site's server process, so the site must run as one: a
server or a container, not serverless functions. The CMS builds the plugin's handler again when
settings change, and an import that is open is still found afterwards. Each administrator's
import is their own, and they can end it from another window too. Behind nginx or another proxy,
see [Importing SQL](https://github.com/OTWSRL/otw-db#importing-sql) in the guide.

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
