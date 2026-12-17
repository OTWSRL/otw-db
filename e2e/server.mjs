// The e2e server: PostgreSQL and MariaDB in Docker (or E2E_POSTGRES_URL and E2E_MARIADB_URL),
// seeded, a SQLite file, and OTW DB's built standalone server in front of them with a known
// token. Playwright starts and stops it.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { startServer } from '@otwdesign/db-node/cli'
import { connectionsFromEnv } from '@otwdesign/db-core'
import { loginUrl, startMariaDb } from './mariadb.mjs'
import { startPostgres } from './postgres.mjs'

const PORT = Number(process.env.E2E_PORT ?? 3472)
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token'
// Both servers start at once. PostgreSQL has another database on the same server, for the
// database picker. MariaDB is what SQL files are imported into: `shop`, and `depot` beside it for
// a file to leave to. Its login `clerk` may read and add rows in `shop` and nothing else: an
// import says before it runs what such a login may not run.
const CLERK = { name: 'clerk', password: 'e2e-clerk' }
// New's logins: `maker` may make users and no database; `builder` may make tables in `shop`
// alone, and sees `depot`.
const MAKER = { name: 'maker', password: 'e2e-maker' }
const BUILDER = { name: 'builder', password: 'e2e-builder' }
// Drop's logins on `trim`: `trimmer` may change rows and drop nothing, as a site's own login
// may (DELETE, no DROP); `pruner` may read it and drop `trim`.`logs` alone.
const TRIMMER = { name: 'trimmer', password: 'e2e-trimmer' }
const PRUNER = { name: 'pruner', password: 'e2e-pruner' }
const [url, shop] = await Promise.all([
  startPostgres(readFileSync(new URL('./seed.sql', import.meta.url), 'utf8'), {
    archive: `CREATE TABLE public.letters (id integer PRIMARY KEY, sender text NOT NULL);
    INSERT INTO public.letters VALUES (1, 'Ada'), (2, 'Grace');`,
  }),
  startMariaDb(
    'shop',
    {
      shop: `CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL);
    INSERT INTO customers VALUES (1, 'Ada'), (2, 'Grace');`,
      depot: '',
      trim: `CREATE TABLE logs (id INT PRIMARY KEY, line VARCHAR(80));
    INSERT INTO logs VALUES (1, 'boot');`,
    },
    {
      [CLERK.name]: { password: CLERK.password, grants: ['SELECT, INSERT ON `shop`.*'] },
      [MAKER.name]: {
        password: MAKER.password,
        grants: ['CREATE USER ON *.*', 'SELECT ON `shop`.*'],
      },
      [BUILDER.name]: {
        password: BUILDER.password,
        grants: ['CREATE, SELECT, INSERT ON `shop`.*', 'SELECT ON `depot`.*'],
      },
      [TRIMMER.name]: {
        password: TRIMMER.password,
        grants: ['SELECT, INSERT, UPDATE, DELETE ON `trim`.*'],
      },
      [PRUNER.name]: {
        password: PRUNER.password,
        grants: ['SELECT ON `trim`.*', 'DROP ON `trim`.`logs`'],
      },
    },
  ),
])

// The MariaDB server's root login, its URL naming no database: what New makes databases on.
const server = new URL(shop)
server.pathname = '/'
// The same server at `trim`, which Drop's logins open.
const trim = new URL(shop)
trim.pathname = '/trim'

// A SQLite file beside it, for the same app on another database.
const notes = join(mkdtempSync(join(tmpdir(), 'otw-db-e2e-')), 'notes.db')
const sqlite = new DatabaseSync(notes)
sqlite.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
  INSERT INTO notes (title, done) VALUES ('Buy milk', 0), ('Ship OTW DB', 1), ('Write docs', 0);`)
sqlite.close()

const connections = connectionsFromEnv({
  DB_ADMIN_LOCAL_URL: `sqlite:${notes}`,
  DB_ADMIN_LOCAL_ACCESS: 'write',
  DB_ADMIN_LOCAL_LABEL: 'Notes',
  DB_ADMIN_LOCAL_TAG: 'local',
  DB_ADMIN_MAIN_URL: url,
  DB_ADMIN_MAIN_ACCESS: 'write',
  DB_ADMIN_MAIN_LABEL: 'Blog',
  DB_ADMIN_MAIN_TAG: 'development',
  DB_ADMIN_LIVE_URL: url,
  DB_ADMIN_LIVE_LABEL: 'Blog (read-only)',
  DB_ADMIN_LIVE_TAG: 'staging',
  DB_ADMIN_OPS_URL: url,
  DB_ADMIN_OPS_ACCESS: 'write',
  DB_ADMIN_OPS_LABEL: 'Operations',
  DB_ADMIN_OPS_TAG: 'production',
  DB_ADMIN_OPS_DATABASES: 'one',
  DB_ADMIN_SHOP_URL: shop,
  DB_ADMIN_SHOP_ACCESS: 'write',
  DB_ADMIN_SHOP_LABEL: 'Shop',
  DB_ADMIN_SHOP_TAG: 'production',
  // The same database through a connection of its own, for the test that changes the server's
  // sql_mode: the sessions opened meanwhile keep that mode, and no other test is given one.
  DB_ADMIN_SHOP_MODES_URL: shop,
  DB_ADMIN_SHOP_MODES_ACCESS: 'write',
  DB_ADMIN_SHOP_MODES_LABEL: 'Shop (another sql_mode)',
  DB_ADMIN_SHOP_MODES_TAG: 'production',
  // The same database as a login with few grants. Not tagged production: its import asks no
  // second question.
  DB_ADMIN_SHOP_FEW_URL: loginUrl(shop, CLERK.name, CLERK.password),
  DB_ADMIN_SHOP_FEW_ACCESS: 'write',
  DB_ADMIN_SHOP_FEW_LABEL: 'Shop (few grants)',
  DB_ADMIN_SHOP_FEW_TAG: 'development',
  // The same database on a connection pinned to it: Drop greys everything in the others.
  DB_ADMIN_SHOP_PIN_URL: shop,
  DB_ADMIN_SHOP_PIN_ACCESS: 'write',
  DB_ADMIN_SHOP_PIN_LABEL: 'Shop (pinned)',
  DB_ADMIN_SHOP_PIN_TAG: 'development',
  DB_ADMIN_SHOP_PIN_DATABASES: 'one',
  DB_ADMIN_SHOP_RO_URL: shop,
  DB_ADMIN_SHOP_RO_LABEL: 'Shop (read-only)',
  DB_ADMIN_SHOP_RO_TAG: 'staging',
  // Logins with some of New's grants: users and no database; tables in `shop` alone.
  DB_ADMIN_USERS_ONLY_URL: loginUrl(shop, MAKER.name, MAKER.password),
  DB_ADMIN_USERS_ONLY_ACCESS: 'write',
  DB_ADMIN_USERS_ONLY_LABEL: 'Users only',
  DB_ADMIN_USERS_ONLY_TAG: 'development',
  DB_ADMIN_SHOP_TABLES_URL: loginUrl(shop, BUILDER.name, BUILDER.password),
  DB_ADMIN_SHOP_TABLES_ACCESS: 'write',
  DB_ADMIN_SHOP_TABLES_LABEL: 'Shop (tables)',
  DB_ADMIN_SHOP_TABLES_TAG: 'development',
  // Drop's logins: rows changed and nothing dropped; one table dropped and nothing else.
  DB_ADMIN_TRIM_URL: loginUrl(trim.href, TRIMMER.name, TRIMMER.password),
  DB_ADMIN_TRIM_ACCESS: 'write',
  DB_ADMIN_TRIM_LABEL: 'Trim (delete only)',
  DB_ADMIN_TRIM_TAG: 'development',
  DB_ADMIN_TRIM_ONE_URL: loginUrl(trim.href, PRUNER.name, PRUNER.password),
  DB_ADMIN_TRIM_ONE_ACCESS: 'write',
  DB_ADMIN_TRIM_ONE_LABEL: 'Trim (one table)',
  DB_ADMIN_TRIM_ONE_TAG: 'development',
  // The server as root, its URL naming no database, tagged production: New asks there.
  DB_ADMIN_SERVER_URL: server.href,
  DB_ADMIN_SERVER_ACCESS: 'write',
  DB_ADMIN_SERVER_LABEL: 'Server (root)',
  DB_ADMIN_SERVER_TAG: 'production',
})
await startServer({ connections, port: PORT, token: TOKEN })
// The same, as a host that opens in Classic view: the port after, so its own origin, whose
// browser storage holds no one's choice yet.
await startServer({ connections, port: PORT + 1, token: TOKEN, view: 'classic' })
console.log(`e2e server on http://127.0.0.1:${PORT}, and in Classic view on ${PORT + 1}`)
