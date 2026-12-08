import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

/*
 * PostgreSQL's COPY … FROM STDIN and COPY … TO STDOUT, which a statement sent from the SQL editor
 * may be: a pasted pg_dump file's data comes as one. The client has no rows to send and reads
 * none, so the statement fails, and says what to use, and the host goes on. In a process of its
 * own, run by Node as a site runs it: there, an error thrown where pg reads its socket ends the
 * process, which this runner's own handlers would catch.
 */

const HOST = fileURLToPath(new URL('./node/copy-host.ts', import.meta.url))
const REGISTER = fileURLToPath(new URL('./node/register.mjs', import.meta.url))

interface Answer {
  status: number
  body: string
}

describe('COPY … FROM STDIN and TO STDOUT on PostgreSQL', () => {
  let root: pg.Client

  beforeAll(async () => {
    root = new pg.Client({ connectionString: inject('postgresUrl') })
    await root.connect()
    await root.query('DROP SCHEMA IF EXISTS otw_copy CASCADE')
    await root.query('CREATE SCHEMA otw_copy')
    await root.query('CREATE TABLE otw_copy.t (id int, v int)')
  })

  afterAll(async () => {
    await root.query('DROP SCHEMA IF EXISTS otw_copy CASCADE')
    await root.end()
  })

  it('fails the statement with what to use instead, and the process and the next request go on', async () => {
    const { code, stdout, stderr } = await new Promise<{
      code: number | null
      stdout: string
      stderr: string
    }>((resolve) => {
      const child = execFile(
        process.execPath,
        ['--import', REGISTER, HOST],
        { env: { ...process.env, OTW_POSTGRES_URL: inject('postgresUrl') }, timeout: 60_000 },
        (_error, out, err) => resolve({ code: child.exitCode, stdout: out, stderr: err }),
      )
    })
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' })
    const answers = JSON.parse(stdout.trim().split('\n').at(-1)!) as Answer[]
    const [copyIn, one, copyOut, two, goIn, goOut, count] = answers.map((answer) => ({
      status: answer.status,
      body: answer.body.includes('\n')
        ? answer.body
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as unknown)
        : (JSON.parse(answer.body) as unknown),
    }))
    const COPY_IN =
      'COPY … FROM STDIN reads its rows from the client, and the SQL editor has none to send: run it with psql, or restore a backup with Back up and restore.'
    const COPY_OUT =
      'COPY … TO STDOUT sends its rows to the client, and the SQL editor doesn’t read them: run it with psql, or download a table with Export.'
    expect(copyIn).toMatchObject({ status: 400, body: { error: { message: COPY_IN } } })
    expect(one).toMatchObject({ status: 200, body: { rows: [['1']] } })
    expect(copyOut).toMatchObject({ status: 400, body: { error: { message: COPY_OUT } } })
    expect(two).toMatchObject({ status: 200, body: { rows: [['2']] } })
    // The Go stops at the COPY, as at any error: its rows are never sent as a statement, and the
    // transaction open there is rolled back.
    expect(goIn).toMatchObject({
      status: 200,
      body: [
        { index: 1 },
        { index: 2 },
        { index: 3 },
        { index: 4 },
        { index: 5, error: { message: COPY_IN } },
        { type: 'end', ran: 5, stoppedAt: 5, why: 'failed', transaction: 'rolled-back' },
      ],
    })
    expect(goOut).toMatchObject({
      status: 200,
      body: [
        { index: 1, error: { message: COPY_OUT } },
        { type: 'end', ran: 1, stoppedAt: 1, why: 'failed', transaction: 'none' },
      ],
    })
    expect(count).toMatchObject({ status: 200, body: { rows: [['0']] } })
  }, 90_000)
})
