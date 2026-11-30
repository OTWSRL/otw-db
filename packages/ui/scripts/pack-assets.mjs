// Turns vite's build into one module of strings, which db-core imports and serves, so it works
// wherever the host runs: no file paths to find, nothing for a bundler to miss.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
}
// fileURLToPath, not .pathname, which keeps a space in the path as %20.
const app = fileURLToPath(new URL('../dist/app/', import.meta.url))
const placeholder = '/__OTW_DB_BASE__'
// What a visit downloads before anything is opened. The SQL editor is a file of its own, fetched
// when an editor opens; a heavy part added to the first script instead would be paid by every
// visit, so the build stops here and says so.
const FIRST_SCRIPT_LIMIT = 360 * 1024
const files = {}
for (const name of readdirSync(join(app, 'assets'))) {
  const type = TYPES[extname(name)]
  if (!type) throw new Error(`pack-assets: no type for ${name}; add it, or keep binary files out.`)
  const body = readFileSync(join(app, 'assets', name), 'utf8')
  // Only the page has the base filled in. A file that names it would ask for an address nobody serves.
  if (body.includes(placeholder))
    throw new Error(
      `pack-assets: ${name} names the base path, which is filled in for the page only.`,
    )
  files[name] = { type, body }
}
const index = readFileSync(join(app, 'index.html'), 'utf8').replaceAll(placeholder, '%OTW_DB_BASE%')
// The script and stylesheet the page loads, for hosts that embed the app in their own pages.
const entry = {
  script: /src="%OTW_DB_BASE%\/assets\/([^"]+\.js)"/.exec(index)?.[1],
  style: /href="%OTW_DB_BASE%\/assets\/([^"]+\.css)"/.exec(index)?.[1],
}
if (!entry.script || !entry.style)
  throw new Error('pack-assets: the page has no script or stylesheet.')
writeFileSync(
  new URL('../dist/assets.js', import.meta.url),
  `export const assets = ${JSON.stringify({ index, files, entry })}\n`,
)
// The two names alone, for a host's admin page that loads them: nothing else comes with them.
writeFileSync(
  new URL('../dist/entry.js', import.meta.url),
  `export const entry = ${JSON.stringify(entry)}\n`,
)
const firstScript = Buffer.byteLength(files[entry.script].body)
if (firstScript > FIRST_SCRIPT_LIMIT)
  throw new Error(
    `pack-assets: the first script is ${Math.round(firstScript / 1024)} KB, over its ${FIRST_SCRIPT_LIMIT / 1024} KB limit. Fetch a heavy part on demand, as the editor is.`,
  )
const size = Object.values(files).reduce((sum, f) => sum + Buffer.byteLength(f.body), 0)
console.log(
  `pack-assets: ${Object.keys(files).length} files, ${Math.round(size / 1024)} KB; the first script ${Math.round(firstScript / 1024)} KB`,
)
