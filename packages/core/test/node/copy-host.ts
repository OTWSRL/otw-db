import { createDbAdmin } from '../../src/index.ts'

/*
 * A host in a process of its own, as a site runs one, that sends PostgreSQL a COPY … FROM STDIN
 * and a COPY … TO STDOUT, through a query and through a Go, and then asks again. An error thrown
 * where the driver reads its socket would end the whole process, which a test runner's own
 * handlers would hide. It prints what each request answered, as one line of JSON.
 */

const admin = createDbAdmin({
  basePath: '/db',
  connections: [{ name: 'w', url: process.env.OTW_POSTGRES_URL!, access: 'write' }],
  authorize: () => ({ id: 'ana' }),
  audit: false,
  ui: false,
  limits: { timeoutMs: 5_000, scriptMs: 20_000 },
})

async function ask(path: string, body: unknown): Promise<{ status: number; body: string }> {
  const response = await admin.fetch(
    new Request(`http://example.com/db/api${path}`, {
      method: 'POST',
      headers: { host: 'example.com', 'x-db-admin': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.text() }
}

const query = (sql: string) => ask('/query', { connection: 'w', sql })
const go = (statements: string[], scriptId: string) =>
  ask('/script?connection=w', { statements, scriptId })

const answers = [
  await query('COPY otw_copy.t FROM STDIN'),
  await query('SELECT 1 AS one'),
  await query('COPY otw_copy.t TO STDOUT'),
  await query('SELECT 2 AS two'),
  // A pg_dump file's data, as the editor cuts it: the COPY, then its rows as a statement.
  await go(
    [
      'SET statement_timeout = 0',
      "SET client_encoding = 'UTF8'",
      'BEGIN',
      'INSERT INTO otw_copy.t VALUES (9, 9)',
      'COPY otw_copy.t (id, v) FROM stdin',
      '1\t2\n3\t4\n\\.\n\nSELECT 1',
    ],
    'copy-in',
  ),
  await go(['COPY otw_copy.t TO STDOUT', 'SELECT 3'], 'copy-out'),
  await query('SELECT count(*) AS n FROM otw_copy.t'),
]
await admin.close()
console.log(JSON.stringify(answers))
