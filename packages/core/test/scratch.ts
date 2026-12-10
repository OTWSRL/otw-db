import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

/*
 * A server of its own for one test file, started with settings the shared test servers mustn't
 * have while other files run on them: MySQL with partial_revokes on, MariaDB with its binary log.
 * Its `env` names a server of your own instead (CI's service, or one kept between runs).
 */

export interface Scratch {
  /** The root login's URL, naming no database. */
  url: string
  /** Removes the container, with its volume; nothing where `env` gave the server. */
  stop(): void
}

interface Spec {
  /** Set it to the URL of a server of your own, started with `args`. */
  env: string
  /** MySQL 8.0.23 is the last whose ANALYZE TABLE flushes the table. */
  image: 'mysql:8.4' | 'mariadb:11.4' | 'mysql:8.0.23'
  /** The server's own options, after the image. */
  args: string[]
}

/** Images with no build for an arm64 machine (a Mac): run as amd64, which Docker emulates there. */
const AMD64_ONLY: ReadonlySet<Spec['image']> = new Set(['mysql:8.0.23'])

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/**
 * Starts the server, or takes `env`'s, and answers once it takes connections over TCP, past
 * the image's first-start setup: however long that takes here, up to five minutes.
 */
export async function scratchServer({ env, image, args }: Spec): Promise<Scratch> {
  const given = process.env[env]
  if (given) return { url: given, stop: () => {} }
  const mariadb = image.startsWith('mariadb')
  const name = `otw-db-scratch-${mariadb ? 'mariadb' : 'mysql'}-${process.pid}-${Date.now()}`
  const password = mariadb ? 'MARIADB_ROOT_PASSWORD=test' : 'MYSQL_ROOT_PASSWORD=test'
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-e',
    password,
    '-p',
    '127.0.0.1::3306',
    ...(AMD64_ONLY.has(image) ? ['--platform', 'linux/amd64'] : []),
    image,
    ...args,
  )
  const stop = () => {
    try {
      docker('rm', '-f', '-v', name)
    } catch (error) {
      console.error(`otw-db tests: container ${name} could not be removed`, error)
    }
  }
  try {
    const port = docker('port', name, '3306/tcp').split('\n')[0]!.split(':').pop()!
    const client = mariadb ? 'mariadb' : 'mysql'
    for (let tries = 0; ; tries++) {
      try {
        docker('exec', name, client, '-h', '127.0.0.1', '-uroot', '-ptest', '-e', 'SELECT 1')
        break
      } catch (error) {
        if (tries > 600) throw error
        await sleep(500)
      }
    }
    return { url: `${mariadb ? 'mariadb' : 'mysql'}://root:test@127.0.0.1:${port}/`, stop }
  } catch (error) {
    stop()
    throw error
  }
}
