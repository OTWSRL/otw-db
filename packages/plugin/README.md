# @otwdesign/plugin-db

Database for [OTW CMS](https://github.com/OTWSRL/otw-cms): browse, query and edit the site's
database, and any other you connect, in the admin.

```sh
npm install @otwdesign/plugin-db
```

Add it to `cms.config.json`'s `plugins`. Administrators get Database in the admin menu (the
`db.manage` capability). The site's own database is read-only unless `DB_ADMIN_SITE_ACCESS=write`;
other databases come from `DB_ADMIN_<NAME>_URL`. On an embedded database (PGlite), a heavy statement
holds the whole site until it finishes, and the screen says so.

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

The Database screen itself downloads 104 KB the first time (the app's script and stylesheet,
compressed) and the SQL editor's 131 KB when the first editor opens; browsers keep both a year. The
server loads the tool on the first request to it, and holds about 4 MB for it from then on.

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
