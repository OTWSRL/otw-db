# @otwdesign/db-node

OTW DB in Node servers: node:http, Express, Connect, Fastify and Koa.

```sh
npm install @otwdesign/db-node @otwdesign/db-core pg pg-cursor
```

```ts
import { fastifyPlugin, koaMiddleware, toNodeHandler } from '@otwdesign/db-node'

app.use('/db', toNodeHandler(dbAdmin)) // Express or Connect
http.createServer(toNodeHandler(dbAdmin)) // node:http
await fastify.register(fastifyPlugin(dbAdmin)) // Fastify
koa.use(koaMiddleware(dbAdmin)) // Koa
```

`dbAdmin` comes from `createDbAdmin()` in `@otwdesign/db-core`.

## Importing SQL

Import SQL, in the toolbar of a MySQL or MariaDB connection with `write` access, needs `mysql2`
installed and one server process: an import's connection is in that process's memory, so with
Node's cluster, or PM2 with more than one worker, a request that reaches another worker finds no
such import.

Nothing else is to set up. A batch of statements arrives as a raw body
(`application/octet-stream`, 4 MB at most), which `express.json()` and `koa-bodyparser` leave
unread, and its answer is streamed a line per statement, with
`Cache-Control: no-store, no-transform` so that a compressing middleware hands the lines on as
they come and nothing keeps them. Behind nginx or another proxy, see the
[guide](https://github.com/OTWSRL/otw-db#importing-sql).

The whole guide: [github.com/OTWSRL/otw-db](https://github.com/OTWSRL/otw-db#readme).
