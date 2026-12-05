// MariaDB for the site's second connection, which SQL files are imported into, then the built
// site on a fresh embedded database, so the first visit sets it up. Playwright starts and stops it.
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { startMariaDb } from '../../../e2e/mariadb.mjs'

rmSync(process.env.CMS_DATA_DIR, { recursive: true, force: true })
const shop = await startMariaDb('shop', { shop: '' })
const next = spawn('npx', ['next', 'start', '-p', '3471'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    DB_ADMIN_SHOP_URL: shop,
    DB_ADMIN_SHOP_ACCESS: 'write',
    DB_ADMIN_SHOP_LABEL: 'Shop',
  },
})
const stop = () => next.kill()
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
next.once('exit', (code) => process.exit(code ?? 0))
