// MariaDB for an e2e run: E2E_MARIADB_URL when set (CI's service), or a throwaway mariadb:11.4
// container. Used by the standalone server's suite and the CMS example's, to import SQL files.
import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

const require = createRequire(new URL('../packages/core/package.json', import.meta.url))
const mysql = require('mysql2/promise')

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()

/**
 * The URL of `database` on the server, as its root login. Every name in `databases` is made
 * afresh there and filled with its SQL, which may be several statements. Every name in `logins`
 * is made a login afresh, with its password and nothing but what its grants say (`SELECT,
 * INSERT ON shop.*`): `loginUrl` gives its URL. The container goes when this process does,
 * however it ends.
 */
export async function startMariaDb(database, databases = {}, logins = {}) {
  let url = process.env.E2E_MARIADB_URL
  if (!url) {
    const name = `otw-db-e2e-mariadb-${process.pid}`
    docker(
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      '-e',
      'MARIADB_ROOT_PASSWORD=e2e',
      '-p',
      '127.0.0.1::3306',
      'mariadb:11.4',
    )
    // Playwright ends its web server with SIGKILL, which no handler sees: a watchdog of its own
    // removes the container once this process is gone. With its volume, which a forced removal
    // would otherwise leave behind. Started before the wait, which a kill can end too.
    const watchdog = `
      const { execFileSync } = require('node:child_process')
      setInterval(() => {
        try { process.kill(${process.pid}, 0) } catch {
          try { execFileSync('docker', ['rm', '-f', '-v', ${JSON.stringify(name)}], { stdio: 'ignore' }) } catch {}
          process.exit(0)
        }
      }, 500)`
    spawn(process.execPath, ['-e', watchdog], { detached: true, stdio: 'ignore' }).unref()
    const port = docker('port', name, '3306/tcp').split('\n')[0].split(':').pop()
    for (let tries = 0; ; tries++) {
      try {
        // Over TCP: the image's first start serves its socket alone while it sets itself up.
        execFileSync(
          'docker',
          ['exec', name, 'mariadb', '-h', '127.0.0.1', '-uroot', '-pe2e', '-e', 'SELECT 1'],
          { stdio: 'ignore' },
        )
        break
      } catch (error) {
        if (tries > 240) throw error
        await sleep(500)
      }
    }
    url = `mariadb://root:e2e@127.0.0.1:${port}/`
  }
  const at = new URL(url)
  const connection = await mysql.createConnection({
    host: at.hostname,
    port: Number(at.port || 3306),
    user: decodeURIComponent(at.username),
    password: decodeURIComponent(at.password),
    multipleStatements: true,
  })
  for (const [name, sql] of Object.entries(databases)) {
    await connection.query(`DROP DATABASE IF EXISTS \`${name}\``)
    await connection.query(`CREATE DATABASE \`${name}\``)
    await connection.query(`USE \`${name}\``)
    if (sql.trim()) await connection.query(sql)
  }
  for (const [name, { password, grants }] of Object.entries(logins)) {
    const login = `${connection.escape(name)}@'%'`
    await connection.query(`CREATE OR REPLACE USER ${login} IDENTIFIED BY ?`, [password])
    for (const grant of grants) await connection.query(`GRANT ${grant} TO ${login}`)
  }
  await connection.end()
  at.pathname = `/${database}`
  return at.href
}

/** `url`, which startMariaDb gave, as another of the server's logins. */
export function loginUrl(url, name, password) {
  const at = new URL(url)
  at.username = encodeURIComponent(name)
  at.password = encodeURIComponent(password)
  return at.href
}
