import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { expect, test, type Page } from '@playwright/test'

// The Database plugin in a CMS site on its embedded database. One site, set up by the first test.
test.describe.configure({ mode: 'serial' })

const ADMIN = { name: 'Ada Admin', email: 'ada@example.com', password: 'a strong e2e password' }
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

async function signIn(page: Page) {
  await page.goto('/admin')
  await expect(page).toHaveURL(/\/admin\/login\?next=/)
  await page.getByLabel('Email').fill(ADMIN.email)
  await page.getByLabel('Password').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Log In' }).click()
  await expect(page).not.toHaveURL(/\/admin\/login/)
}

/** The app: it lives in the element's shadow root, which Playwright's locators go into. */
const app = (page: Page) => page.locator('otw-db-app')

async function openDatabase(page: Page) {
  await signIn(page)
  await page
    .getByRole('navigation', { name: 'Main menu' })
    .getByRole('link', { name: 'Database' })
    .click()
  await expect(page).toHaveURL(/\/admin\/db$/)
  await app(page).getByRole('button', { name: 'This site', exact: true }).click()
  await expect(app(page).getByLabel('Connection', { exact: true })).toContainText(/PGlite \d+\.\d+/)
}

test('the first visit sets up the administrator', async ({ page }) => {
  await page.goto('/admin')
  await expect(page).toHaveURL('/admin/setup')
  await page.getByLabel('Name').fill(ADMIN.name)
  await page.getByLabel('Email').fill(ADMIN.email)
  await page.getByLabel('Password').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Create administrator' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Your site is ready.' })).toBeVisible()
})

test('Database opens the tool in the admin, on the site’s own database', async ({ page }) => {
  await openDatabase(page)
  await expect(app(page).getByLabel('Connection', { exact: true })).toContainText('read-only')
  await app(page)
    .getByRole('button', { name: /^cms_users/ })
    .click()
  const users = app(page).getByRole('grid', { name: 'public.cms_users' })
  await expect(users.getByRole('gridcell', { name: ADMIN.email })).toBeVisible()
  await app(page).getByRole('button', { name: 'Structure' }).click()
  await expect(app(page).getByRole('table', { name: 'Columns' })).toContainText('email')
})

// The plugin's whole cost on a screen that isn't its own is its menu entry: nothing is asked of
// it, and none of its code reaches the page.
test('asks nothing of the plugin on the admin’s other screens', async ({ page }) => {
  const asked: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/api/p/db/')) asked.push(pathname)
  })
  await signIn(page)
  await page.goto('/admin/settings')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.waitForLoadState('networkidle')
  expect(asked).toEqual([])
  const html = await (await page.request.get('/admin/settings')).text()
  expect(html).not.toContain('otw-db-app')
  expect(html).not.toContain('/api/p/db/')
})

// The editor is CodeMirror, more than half of the app's script: opening Database to browse
// doesn't download it. The splitter that cuts MySQL's statements comes with it, in a small file
// of its own, as the Import SQL dialog uses it too.
test('fetches the SQL editor’s code when the first editor opens, and not before', async ({
  page,
}) => {
  const scripts: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/api/p/db/assets/') && pathname.endsWith('.js')) scripts.push(pathname)
  })
  await openDatabase(page)
  await app(page)
    .getByRole('button', { name: /^cms_users/ })
    .click()
  await expect(app(page).getByRole('grid', { name: 'public.cms_users' })).toBeVisible()
  expect(scripts).toHaveLength(1)
  await app(page).getByRole('button', { name: 'New SQL editor' }).click()
  await expect(app(page).locator('.tab-body:not([hidden]) .cm-content')).toBeVisible()
  expect(scripts).toHaveLength(3)
  expect(scripts.slice(1).sort()).toEqual([
    expect.stringMatching(/^\/api\/p\/db\/assets\/Editor-[\w-]+\.js$/),
    expect.stringMatching(/^\/api\/p\/db\/assets\/lex-[\w-]+\.js$/),
  ])
})

test('runs SQL on it, with the warning in view, and read-only', async ({ page }) => {
  await openDatabase(page)
  await app(page).getByRole('button', { name: 'New SQL editor' }).click()
  await expect(app(page).getByRole('note')).toContainText('a heavy statement holds the whole site')
  await app(page).locator('.tab-body:not([hidden]) .cm-content').click()
  await page.keyboard.insertText('SELECT count(*) AS users FROM cms_users')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
  await expect(app(page).getByRole('grid', { name: 'Result' }).getByRole('gridcell')).toHaveText([
    '1',
  ])
  await app(page)
    .locator('.tab-body:not([hidden]) .cm-content')
    .fill("UPDATE cms_users SET name = 'x'")
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
  await expect(app(page).getByRole('alert')).toContainText(
    'This connection is read-only: Read access runs SELECT, WITH, VALUES, TABLE, SHOW and EXPLAIN, not UPDATE.',
  )
})

test('keeps its styles to itself: the admin’s page has none of its elements', async ({ page }) => {
  await openDatabase(page)
  // Every element of the app is inside the shadow root: none of its classes reach the admin.
  expect(
    await page.evaluate(() => document.querySelectorAll('.grid, .toolbar, .tabbar').length),
  ).toBe(0)
  expect(
    await page.evaluate(
      () => document.querySelector('otw-db-app')!.shadowRoot!.querySelectorAll('.toolbar').length,
    ),
  ).toBe(1)
})

// Classic view in the admin: its frame, tree, links and keys inside the shadow root, laid out by
// the one stylesheet the element loads, and none of it on the admin's page.
test('switches to Classic view inside its shadow root, and back', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  await openDatabase(page)
  await app(page).getByRole('button', { name: 'Classic view' }).click()
  const tree = app(page).getByRole('tree', { name: 'Databases and tables' })
  await expect(tree).toBeVisible()
  expect(
    await app(page)
      .locator('.classic')
      .evaluate((frame) => getComputedStyle(frame).display),
  ).toBe('grid')
  expect(await page.evaluate(() => document.querySelectorAll('.classic').length)).toBe(0)
  await tree
    .getByRole('treeitem')
    .filter({ hasText: /^cms_users$/ })
    .click()
  const users = app(page).getByRole('grid', { name: 'public.cms_users' })
  await expect(users.getByRole('gridcell', { name: ADMIN.email })).toBeVisible()
  await expect(page).toHaveURL(/\/admin\/db#site\?schema=public&table=cms_users$/)
  // A read-only connection: nothing to edit, copy or delete.
  await expect(app(page).getByRole('button', { name: /^Edit row/ })).toHaveCount(0)
  await app(page)
    .getByRole('navigation', { name: 'Table pages' })
    .getByRole('link', { name: 'Structure' })
    .click()
  await expect(app(page).getByRole('table', { name: 'Columns' })).toContainText('email')
  // The keys move through the tree, the focus found inside the shadow root.
  await app(page).getByLabel('Filter databases and tables').fill('cms_users')
  await app(page).getByLabel('Filter databases and tables').press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(users.getByRole('gridcell', { name: ADMIN.email })).toBeVisible()
  await app(page)
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByRole('link', { name: /^Server:/ })
    .click()
  await expect(app(page).getByRole('table', { name: 'Schemas' })).toContainText('public')
  await app(page).getByRole('button', { name: 'Tabbed view' }).click()
  await expect(app(page).getByLabel('Connection', { exact: true })).toContainText(/PGlite/)
  expect(failures).toEqual([])
})

// The browser's Back in Classic view, where the host's router owns the address's path: a step
// that would stop a statement asks first, and staying puts the address back, path and all.
test('asks before Back would stop a statement in Classic view, and stays where it was', async ({
  page,
}) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  await openDatabase(page)
  await app(page).getByRole('button', { name: 'Classic view' }).click()
  const tree = app(page).getByRole('tree', { name: 'Databases and tables' })
  await tree
    .getByRole('treeitem')
    .filter({ hasText: /^cms_users$/ })
    .click()
  await app(page)
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByRole('link', { name: /^Server:/ })
    .click()
  await app(page)
    .getByRole('navigation', { name: 'Server pages' })
    .getByRole('link', { name: 'SQL' })
    .click()
  await expect(page).toHaveURL(/\/admin\/db#site\?tab=sql$/)
  const steps = await page.evaluate(() => history.length)
  await app(page).locator('.tab-body:not([hidden]) .cm-content').click()
  await page.keyboard.insertText('SELECT count(*) FROM generate_series(1, 10000000)')
  await page.keyboard.press(`${MOD}+Enter`)
  const cancel = app(page).locator('.bottombar').getByRole('button', { name: 'Cancel' })
  await expect(cancel).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/\/admin\/db#site$/)
  await page.goBack()
  const ask = app(page).getByRole('alertdialog', { name: 'Leave this page?' })
  await expect(ask).toContainText('A statement runs: it stops')
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL(/\/admin\/db#site$/)
  expect(await page.evaluate(() => history.length)).toBe(steps)
  await expect(app(page).getByRole('table', { name: 'Schemas' })).toBeVisible()
  // The statement ran on meanwhile, and is over before the view switches.
  await app(page)
    .getByRole('navigation', { name: 'Server pages' })
    .getByRole('link', { name: 'SQL' })
    .click()
  await expect(cancel).toHaveCount(0, { timeout: 60_000 })
  await app(page).getByRole('button', { name: 'Tabbed view' }).click()
  await expect(app(page).getByLabel('Connection', { exact: true })).toContainText(/PGlite/)
  expect(failures).toEqual([])
})

test('opens and closes the console, which lists what ran', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  await openDatabase(page)
  await app(page).getByRole('button', { name: 'New SQL editor' }).click()
  const editor = app(page).locator('.tab-body:not([hidden]) .cm-content')
  await editor.click()
  await page.keyboard.insertText('SELECT 1 AS one')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(app(page).getByRole('grid', { name: 'Result' })).toBeVisible()
  await app(page).getByRole('button', { name: 'Console' }).click()
  const log = app(page).getByRole('log', { name: 'Console' })
  await expect(log).toContainText('SELECT 1 AS one')
  await editor.fill('SELECT 2 AS two')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(log.locator('.console-entry')).toHaveCount(2)
  await app(page).getByRole('button', { name: 'Console' }).click()
  await expect(log).toBeHidden()
  await expect(app(page).getByLabel('Connection', { exact: true })).toBeVisible()
  expect(failures).toEqual([])
})

// From inside a shadow root, a listener on the window sees the host as every click's target:
// the export menu once took a click on a format for a click outside it, and closed first.
test('exports a table and a query’s result from inside its shadow root', async ({ page }) => {
  await openDatabase(page)
  await app(page)
    .getByRole('button', { name: /^cms_users/ })
    .click()
  await expect(
    app(page)
      .getByRole('grid', { name: 'public.cms_users' })
      .getByRole('gridcell', { name: ADMIN.email }),
  ).toBeVisible()
  await app(page).getByRole('button', { name: 'Export' }).click()
  let saved = page.waitForEvent('download')
  await app(page).getByRole('menuitem', { name: 'CSV' }).click()
  let file = await saved
  expect(file.suggestedFilename()).toBe('cms_users.csv')
  const read = async () =>
    new Response((await file.createReadStream()) as unknown as ReadableStream).text()
  expect(await read()).toContain(ADMIN.email)

  await app(page).getByRole('button', { name: 'New SQL editor' }).click()
  await app(page).locator('.tab-body:not([hidden]) .cm-content').click()
  await page.keyboard.insertText("SELECT 1 AS n, 'x' AS t")
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(app(page).getByRole('grid', { name: 'Result' })).toBeVisible()
  await app(page).getByRole('button', { name: 'Export' }).click()
  saved = page.waitForEvent('download')
  await app(page).getByRole('menuitem', { name: 'JSON' }).click()
  file = await saved
  expect(JSON.parse(await read())).toEqual([{ n: '1', t: 'x' }])
})

test('backs up the site’s embedded database, and keeps restoring for write access', async ({
  page,
}) => {
  await openDatabase(page)
  await app(page).getByRole('button', { name: 'Back up and restore' }).click()
  const dialog = app(page).getByRole('dialog', { name: 'Back up and restore' })
  await expect(dialog.getByText('the site waits while the backup is taken')).toBeVisible()
  await expect(dialog.getByRole('radio', { name: /pg_dump/ })).toBeDisabled()
  const saved = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Download backup' }).click()
  const file = await saved
  expect(file.suggestedFilename()).toMatch(/^site-postgres-.+\.sql\.gz$/)
  const sql = gunzipSync(readFileSync(await file.path())).toString()
  expect(sql).toMatch(/^-- otw-db backup \{"format":"otw-db"/)
  expect(sql).toContain('CREATE TABLE "public"."cms_users"')
  expect(sql).toContain(ADMIN.email)
  expect(sql.trimEnd().split('\n').pop()).toMatch(
    /^-- otw-db backup complete \{"tables":\d+,"rows":\d+\}$/,
  )

  await app(page).getByRole('button', { name: 'Back up and restore' }).click()
  await dialog.getByRole('tab', { name: 'Restore' }).click()
  await expect(
    dialog.getByText('Restoring needs write access, and this connection is read-only.'),
  ).toBeVisible()
})

// An import's answer is lines the server writes as it goes, one every ten seconds while a
// statement runs. A host that held the answer back until its end would show none of them, and a
// proxy in front of it would call a long statement a dead request. The site's own router has the
// browser's history here: a step back is held under it too, and the import runs on.
test('imports an SQL file into MariaDB, hears of a long statement while it runs, and stays through the browser’s Back', async ({
  page,
}) => {
  test.setTimeout(90_000)
  const table = `slow_${Date.now().toString(36)}`
  await signIn(page)
  await page
    .getByRole('navigation', { name: 'Main menu' })
    .getByRole('link', { name: 'Database' })
    .click()
  await app(page).getByRole('button', { name: 'Shop', exact: true }).click()
  await expect(app(page).getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)

  await app(page).getByRole('button', { name: 'Import SQL' }).click()
  const dialog = app(page).getByRole('dialog', { name: 'Import SQL' })
  await dialog.getByLabel('SQL file').setInputFiles({
    name: 'slow.sql',
    mimeType: 'application/sql',
    buffer: Buffer.from(
      `CREATE TABLE ${table} (id INT PRIMARY KEY);\nDO SLEEP(25);\nINSERT INTO ${table} VALUES (1), (2);\n`,
    ),
  })
  await dialog.getByRole('button', { name: 'Check file' }).click()
  await dialog.getByLabel('Database name, to confirm').fill('shop')
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()

  // Two of the server's lines about the sleeping statement, each seen while it still sleeps. They
  // come every ten seconds by a timer, which Node may fire a millisecond early: 9.9 s, shown as
  // the dialog shows times, never rounded up.
  const progress = dialog.getByRole('status', { name: 'Import progress' })
  const running = dialog.getByRole('status', { name: 'Statement running' })
  await expect(running).toHaveText(/^Statement 2 has been running for (9\.9|10(\.\d)?) s\.$/, {
    timeout: 15_000,
  })
  await expect(progress).toContainText('Statement 1 of 3')
  const address = page.url()
  await page.evaluate(() => history.back())
  await expect(dialog.getByRole('status', { name: 'Page kept' })).toContainText(
    'The browser’s Back was held: leaving this page ends the import.',
  )
  expect(page.url()).toBe(address)
  await expect(running).toHaveText(/^Statement 2 has been running for (19\.9|20(\.\d)?) s\.$/, {
    timeout: 15_000,
  })
  await expect(progress).toContainText('Statement 1 of 3')
  await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
    /^Imported 3 statements in 2\d(\.\d)? s: 2 rows changed, 0 warnings\.$/,
    { timeout: 15_000 },
  )
  await dialog.getByRole('button', { name: 'Close' }).click()
  await app(page)
    .getByRole('button', { name: new RegExp(`^${table}`) })
    .click()
  await expect(app(page).getByRole('grid', { name: `shop.${table}` })).toBeVisible()
})

// In the admin the app is an element whose shadow root holds it, between the admin's own menu
// and links: the document sees the element alone as having the focus. While an import runs,
// Tab and Shift+Tab go round inside the dialog, never out to the admin's links around the app,
// nor to the workspace behind the dialog, which takes no focus then.
test('keeps the keys inside the import dialog while an import runs, in the admin’s page', async ({
  page,
}) => {
  test.setTimeout(60_000)
  const table = `keys_${Date.now().toString(36)}`
  await signIn(page)
  await page
    .getByRole('navigation', { name: 'Main menu' })
    .getByRole('link', { name: 'Database' })
    .click()
  await app(page).getByRole('button', { name: 'Shop', exact: true }).click()
  await expect(app(page).getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
  // What Tab would reach of the admin's own: links before the app and after it.
  expect(
    await page.evaluate(
      () => [...document.querySelectorAll('a[href]')].filter((a) => a.checkVisibility()).length,
    ),
  ).toBeGreaterThan(0)

  await app(page).getByRole('button', { name: 'Import SQL' }).click()
  const dialog = app(page).getByRole('dialog', { name: 'Import SQL' })
  await dialog.getByLabel('SQL file').setInputFiles({
    name: 'keys.sql',
    mimeType: 'application/sql',
    // A sleep far longer than the test takes: every key below is pressed while it runs.
    buffer: Buffer.from(`CREATE TABLE ${table} (id INT PRIMARY KEY);\nDO SLEEP(60);\n`),
  })
  await dialog.getByRole('button', { name: 'Check file' }).click()
  await dialog.getByLabel('Database name, to confirm').fill('shop')
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  const progress = dialog.getByRole('status', { name: 'Import progress' })
  await expect(progress).toContainText('Statement 1 of 2')
  const workspace = app(page).locator('.workspace')
  await expect(workspace).toHaveAttribute('inert', '')

  /** Whether the admin's page has the focus on the app, and the app's shadow root in the dialog. */
  const focus = () =>
    page.evaluate(() => {
      const host = document.querySelector('otw-db-app')!
      const root = host.shadowRoot!
      const box = root.querySelector('[role="dialog"][aria-label="Import SQL"]')!
      return {
        onTheApp: document.activeElement === host,
        inTheDialog: box.contains(root.activeElement),
      }
    })
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let pressed = 0; pressed < 6; pressed += 1) {
      await page.keyboard.press(key)
      expect(await focus(), `after ${key}, ${pressed + 1} times`).toEqual({
        onTheApp: true,
        inTheDialog: true,
      })
    }
  }
  // All of that while the statement ran: Stop is the only button, and nothing failed.
  await expect(dialog.locator('.dialog-actions').getByRole('button')).toHaveText(['Stop'])
  await expect(progress).toContainText('Statement 1 of 2')
  await expect(dialog.getByRole('alert')).toHaveCount(0)

  await dialog.getByRole('button', { name: 'Stop' }).click()
  await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
    /^Stopped after statement [12] of 2\. What ran stays\.$/,
    { timeout: 15_000 },
  )
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(workspace).not.toHaveAttribute('inert')
})

test('serves its API to administrators only', async ({ request }) => {
  const anonymous = await request.get('/api/p/db/api/connections', {
    headers: { 'x-db-admin': '1' },
  })
  expect(anonymous.status()).toBe(401)
  const noHeader = await request.get('/api/p/db/api/connections')
  expect(noHeader.status()).toBe(403)
})
