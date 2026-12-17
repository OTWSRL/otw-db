import { expect, test, type Page } from '@playwright/test'

/*
 * Classic view: the same app laid out a page at a time, with a tree of databases, a breadcrumb
 * and the level's tabs. The host on the port after the suite's opens in it; the suite's own opens
 * in Tabbed view, and the toolbar switches.
 */

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
/** The e2e server's second host, whose default view is Classic. */
const CLASSIC = 'http://127.0.0.1:3473'
/** In every name made, so that a test run again finds none of its own there. */
const run = Date.now().toString(36)

const tree = (page: Page) => page.getByRole('tree', { name: 'Databases and tables' })
const treeItem = (page: Page, name: string) =>
  tree(page)
    .getByRole('treeitem')
    .filter({ has: page.locator('.name').getByText(name, { exact: true }) })
const crumbs = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb' })
const pages = (page: Page, level: string) =>
  page.getByRole('navigation', { name: `${level} pages` })
const grid = (page: Page, name: string) => page.getByRole('grid', { name })
const cell = (page: Page, gridName: string, row: number, col: number) =>
  grid(page, gridName).locator(
    `[role=row][aria-rowindex="${row + 1}"] [role=gridcell][aria-colindex="${col}"]`,
  )

/** Whether leaving the page now would ask first. */
const warnsOnLeaving = (page: Page) =>
  page.evaluate(() => {
    const leaving = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leaving)
    return leaving.defaultPrevented
  })

/** Signs in on the Classic host and opens a connection there. */
async function openClassic(page: Page, label: string) {
  await page.goto(`${CLASSIC}/?token=e2e-token`)
  await page.getByRole('button', { name: label, exact: true }).click()
  await expect(tree(page)).toBeVisible()
  await expect(crumbs(page)).toContainText(/PostgreSQL 17|MariaDB 11\.4|SQLite 3/)
}

/** Goes to a place by its address, as a link from elsewhere does. */
async function visit(page: Page, hash: string) {
  await page.goto(`${CLASSIC}/#${hash}`)
  await expect(tree(page)).toBeVisible()
}

/** One statement through the API, on a connection that may write; on another of its databases. */
async function query(page: Page, connection: string, sql: string, database?: string) {
  const response = await page.request.post(`${CLASSIC}/api/query`, {
    // The token, as the command's own clients send it: no sign-in needed first.
    headers: { 'x-db-admin': '1', authorization: 'Bearer e2e-token' },
    data: { connection, sql, ...(database ? { database } : {}) },
  })
  expect(response.ok(), await response.text()).toBe(true)
  return (await response.json()) as { rows: string[][] }
}

/** The editor of the SQL tab shown. */
const editor = (page: Page) => page.locator('.tab-body:not([hidden]) .cm-content')

/** The editor's completion, open, and an option in it by its label. */
const completions = (page: Page) => page.locator('.cm-tooltip-autocomplete')
const completion = (page: Page, label: string) =>
  completions(page).locator('.cm-completionLabel').getByText(label, { exact: true })

/** The tree's New under the database (or schema) the page is of. */
const newUnderPlace = (page: Page) =>
  tree(page).locator('.classic-treeitem.schema[aria-selected="true"] + .classic-treeitem.new')

/** Blog's server page, its SQL tab's Go running: what a step to another page would stop. */
async function runGo(page: Page) {
  await openClassic(page, 'Blog')
  await treeItem(page, 'users').click()
  await crumbs(page)
    .getByRole('link', { name: /^Server:/ })
    .click()
  await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
  await editor(page).click()
  await page.keyboard.insertText('SELECT pg_sleep(20)')
  await page.keyboard.press(`Shift+${MOD}+Enter`)
  const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
  await expect(cancel).toBeVisible()
  return cancel
}

test.describe('switching views', () => {
  test('switches from Tabbed’s toolbar to Classic and back, at the same connection, database and table; the choice survives a reload', async ({
    page,
  }) => {
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await page.getByRole('button', { name: /^users/ }).click()
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')

    await page.getByRole('button', { name: 'Classic view' }).click()
    await expect(tree(page)).toBeVisible()
    expect(new URL(page.url()).hash).toBe('#main?schema=public&table=users')
    await expect(crumbs(page)).toContainText('Table:users')
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    await page.reload()
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    expect(await page.evaluate(() => localStorage.getItem('otw-db:view'))).toBe('classic')

    await page.getByRole('button', { name: 'Tabbed view' }).click()
    await expect(page.getByRole('tab', { name: /users/ })).toHaveAttribute('aria-selected', 'true')
    await expect(tree(page)).toHaveCount(0)
    expect(new URL(page.url()).hash).toBe('#main')
    await page.reload()
    await expect(page.getByRole('button', { name: 'Classic view' })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('otw-db:view'))).toBe('tabbed')
  })

  test('opens in Classic on a host whose default it is, and the person’s own choice wins', async ({
    page,
  }) => {
    await openClassic(page, 'Shop')
    expect(await page.evaluate(() => localStorage.getItem('otw-db:view'))).toBeNull()
    await page.getByRole('button', { name: 'Tabbed view' }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText('MariaDB 11.4')
    await page.reload()
    await expect(page.getByRole('button', { name: 'Classic view' })).toBeVisible()
    // A value that is no view is the host's default again.
    await page.evaluate(() => localStorage.setItem('otw-db:view', 'Classic'))
    await page.reload()
    await expect(tree(page)).toBeVisible()
  })

  test('fetches no code of Classic view in Tabbed view, and one file when it first shows', async ({
    page,
  }) => {
    const scripts: string[] = []
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname)
    })
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await page.getByRole('button', { name: /^users/ }).click()
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toMatch(/\/assets\/index-[\w-]+\.js$/)

    await page.getByRole('button', { name: 'Classic view' }).click()
    await expect(tree(page)).toBeVisible()
    expect(scripts.slice(1)).toEqual([expect.stringMatching(/\/assets\/Classic-[\w-]+\.js$/)])
    // Its look came with the first stylesheet: the frame is laid out before its script is here.
    expect(
      await page.locator('.classic').evaluate((frame) => getComputedStyle(frame).display),
    ).toBe('grid')
  })

  test('keeps staged edits through a switch both ways, and asks before Connections would lose them', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await cell(page, 'public.users', 1, 3).dblclick()
    await page.getByLabel('Edit name').fill('Staged across')
    await page.getByLabel('Edit name').press('Enter')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    expect(await warnsOnLeaving(page)).toBe(true)

    await page.getByRole('button', { name: 'Tabbed view' }).click()
    await expect(page.getByRole('tab', { name: /users/ })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('Staged across')
    await page.getByRole('button', { name: 'Classic view' }).click()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('Staged across')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()

    // Elsewhere, the edits are said to wait, with a way back to them.
    await treeItem(page, 'posts').click()
    const waiting = page.getByRole('status').filter({ hasText: 'Staged and not committed' })
    await expect(waiting).toContainText('users (1 change)')

    await page.getByRole('button', { name: 'Connections' }).click()
    const ask = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(ask).toContainText('1 staged change in one table is not committed, and goes.')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(tree(page)).toBeVisible()
    await waiting.getByRole('link', { name: 'users' }).click()
    await page.getByRole('button', { name: 'Discard' }).click()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('User 1')
    expect(await warnsOnLeaving(page)).toBe(false)
    await page.getByRole('button', { name: 'Connections' }).click()
    await expect(page.getByRole('list', { name: 'Connections' })).toBeVisible()
  })

  test('asks before a switch or another page would stop a Go that runs', async ({ page }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?tab=sql')
    await editor(page).click()
    await page.keyboard.insertText('SELECT pg_sleep(30)')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()
    await page.getByRole('button', { name: 'Tabbed view' }).click()
    const ask = page.getByRole('alertdialog', { name: 'Switch the view?' })
    await expect(ask).toContainText('A Go runs: it stops, and what it left open is rolled back.')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await treeItem(page, 'users').click()
    const leave = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await expect(leave).toBeVisible()
    await leave.getByRole('button', { name: 'Cancel' }).click()
    await expect(tree(page)).toBeVisible()
    // Another tab of the same page keeps the editor, and its Go, running.
    await pages(page, 'Server').getByRole('link', { name: 'Databases' }).click()
    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('alert')).toContainText('canceled')
  })
})

test.describe('the navigation', () => {
  test('lists every database, the connection’s own first, opens them, filters and moves with the keys', async ({
    page,
  }) => {
    await openClassic(page, 'Shop')
    const rows = tree(page).getByRole('treeitem')
    await expect(rows.first()).toContainText('New')
    await expect(rows.nth(1)).toContainText('shop')
    await expect(treeItem(page, 'depot')).toHaveAttribute('aria-expanded', 'false')
    await treeItem(page, 'depot').locator('.classic-twisty').click()
    await expect(treeItem(page, 'depot')).toHaveAttribute('aria-expanded', 'true')
    // The click opened it, and went nowhere.
    expect(new URL(page.url()).hash).toBe('#shop')

    await page.getByLabel('Filter databases and tables').fill('CUST')
    await expect(rows).toHaveText(['shop1', 'customers'].map((t) => new RegExp(`^${t}`)))
    await page.getByLabel('Filter databases and tables').press('ArrowDown')
    await expect(treeItem(page, 'shop')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(treeItem(page, 'customers')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(crumbs(page)).toContainText('Table:customers')
    await expect(treeItem(page, 'customers')).toHaveAttribute('aria-selected', 'true')

    await page.getByLabel('Filter databases and tables').fill('')
    await treeItem(page, 'customers').focus()
    await page.keyboard.press('ArrowLeft')
    await expect(treeItem(page, 'shop')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(treeItem(page, 'shop')).toHaveAttribute('aria-expanded', 'false')
    await page.keyboard.press('ArrowRight')
    await expect(treeItem(page, 'shop')).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('End')
    await expect(rows.last()).toBeFocused()
    await page.keyboard.press('Home')
    await expect(rows.first()).toBeFocused()
    await expect(rows.first()).toHaveAttribute('aria-level', '1')
    await expect(treeItem(page, 'customers')).toHaveAttribute('aria-level', '2')
  })

  test('shows a name from the database on one line, with nothing that hides or turns it', async ({
    page,
  }) => {
    const name = `two\nlines\u202e${run}`
    await query(page, 'main', `CREATE TABLE public."${name}" (id integer PRIMARY KEY)`)
    try {
      await openClassic(page, 'Blog')
      const shownName = `two lines\ufffd${run}`
      const item = treeItem(page, shownName)
      await expect(item).toBeVisible()
      await expect(item.locator('.name')).toHaveText(shownName)
      const box = await item.locator('.name').boundingBox()
      expect(box!.height).toBeLessThan(20)
      await item.click()
      await expect(crumbs(page)).toContainText(`Table:${shownName}`)
      await expect(crumbs(page)).not.toContainText('\u202e')
    } finally {
      await query(page, 'main', `DROP TABLE IF EXISTS public."${name}"`)
    }
  })

  test('stays quick with thousands of tables in one schema: it draws what shows', async ({
    page,
  }) => {
    const schema = `wide_${run}`
    await query(
      page,
      'main',
      `DO $$ BEGIN CREATE SCHEMA ${schema}; FOR i IN 1..3000 LOOP EXECUTE format('CREATE TABLE ${schema}.%I (id int)', 't_' || lpad(i::text, 4, '0')); END LOOP; END $$`,
    )
    try {
      await openClassic(page, 'Blog')
      const started = Date.now()
      await treeItem(page, schema).locator('.classic-twisty').click()
      await expect(treeItem(page, 't_0001')).toBeVisible()
      const opened = Date.now() - started
      const drawn = await tree(page).getByRole('treeitem').count()
      expect(drawn).toBeLessThan(120)
      await expect(treeItem(page, schema)).toHaveAttribute('aria-expanded', 'true')
      await expect(treeItem(page, 't_0001')).toHaveAttribute('aria-setsize', '3000')
      // To the end by the keys: the last one is drawn once it is reached.
      await treeItem(page, 't_0001').focus()
      await page.keyboard.press('End')
      await expect(treeItem(page, 't_3000')).toBeFocused()
      await page.getByLabel('Filter databases and tables').fill('t_2999')
      await expect(tree(page).getByRole('treeitem')).toHaveCount(2)
      // The schema's Structure lists a page of its tables at a time.
      await treeItem(page, schema).click()
      await expect(
        page.getByRole('table', { name: 'Tables and views' }).locator('tbody tr'),
      ).toHaveCount(250)
      await expect(page.getByText('1–250 of 3,000')).toBeVisible()
      console.log(`opened a schema of 3,000 tables in ${opened} ms, ${drawn} rows drawn`)
      expect(opened).toBeLessThan(2_000)
    } finally {
      await query(page, 'main', `DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    }
  })

  test('goes to each level from the breadcrumb, and back and forth with the browser', async ({
    page,
  }) => {
    await openClassic(page, 'Shop')
    await treeItem(page, 'shop').click()
    await page.getByRole('link', { name: 'customers', exact: true }).click()
    await pages(page, 'Table').getByRole('link', { name: 'Structure' }).click()
    await expect(page.getByRole('table', { name: 'Columns' })).toContainText('name')
    expect(new URL(page.url()).hash).toBe('#shop?schema=shop&table=customers&tab=structure')

    await page.goBack()
    await expect(cell(page, 'shop.customers', 1, 2)).toHaveText('Ada')
    await page.goBack()
    await expect(page.getByRole('table', { name: 'Tables and views' })).toBeVisible()
    await page.goForward()
    await expect(cell(page, 'shop.customers', 1, 2)).toHaveText('Ada')
    await page.reload()
    await expect(cell(page, 'shop.customers', 1, 2)).toHaveText('Ada')
    await expect(crumbs(page).getByRole('link', { name: /customers/ })).toHaveAttribute(
      'aria-current',
      'page',
    )

    await crumbs(page)
      .getByRole('link', { name: /^Database:\s*shop/ })
      .click()
    await expect(page.getByRole('table', { name: 'Tables and views' })).toBeVisible()
    await crumbs(page)
      .getByRole('link', { name: /^Server:/ })
      .click()
    await expect(page.getByRole('table', { name: 'Databases' })).toContainText('depot')
    expect(new URL(page.url()).hash).toBe('#shop')
  })

  test('opens the database picker from the breadcrumb on PostgreSQL, and lists the server’s databases', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    const listed = page.getByRole('table', { name: 'Databases on the server' })
    await expect(listed).toContainText('archive')
    await expect(page.getByRole('table', { name: 'Schemas' })).toContainText('public')
    await listed.getByRole('button', { name: 'archive' }).click()
    await expect(crumbs(page)).toContainText('Database:archive')
    await expect(treeItem(page, 'letters')).toBeVisible()
    await crumbs(page)
      .getByRole('button', { name: /Database:\s*archive/ })
      .click()
    const picker = page.getByRole('dialog', { name: 'Open database' })
    await expect(picker.getByRole('option', { name: /postgres/ })).toBeVisible()
    await picker.getByLabel('Database name').fill('postgres')
    await picker.getByLabel('Database name').press('Enter')
    await expect(crumbs(page)).toContainText('Database:postgres')
    await expect(treeItem(page, 'posts')).toBeVisible()
  })
})

test.describe('a table’s pages', () => {
  test('Browse pages through rows, sorts, filters and counts, saying which rows show and the statement', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'posts').click()
    await expect(page.getByText('Rows 1–25 of ~1,500')).toBeVisible()
    await expect(page.locator('.classic-statement')).toHaveText(
      'SELECT * FROM public.posts LIMIT 25 OFFSET 0',
    )
    await page.getByRole('button', { name: 'Next page' }).click()
    await expect(page.getByText('Rows 26–50 of ~1,500')).toBeVisible()
    await expect(cell(page, 'public.posts', 1, 3)).toHaveText('Post number 26')
    await page.getByLabel('Rows per page').selectOption('50')
    await expect(page.getByText('Rows 1–50 of ~1,500')).toBeVisible()
    await expect(page.getByLabel('Rows per page').getByRole('option')).toHaveText([
      '25',
      '50',
      '100',
      '250',
      '500',
    ])
    await page.getByRole('columnheader', { name: /views/ }).click()
    await page.getByRole('columnheader', { name: /views/ }).click()
    await expect(cell(page, 'public.posts', 1, 5)).toHaveText('10500')

    await page.keyboard.press(`${MOD}+f`)
    const bar = page.getByRole('form', { name: 'Filters' })
    await bar.getByLabel('Column').selectOption('title')
    await bar.getByLabel('Operator').selectOption('contains')
    await bar.getByLabel('Value').fill('number 14')
    await bar.getByLabel('Value').press('Enter')
    await expect(page.locator('.classic-statement')).toHaveText(
      'SELECT * FROM public.posts WHERE title contains … LIMIT 50 OFFSET 0',
    )
    await page.getByRole('button', { name: 'Count', exact: true }).click()
    // Titles with "number 14": 14, 140–149, 1400–1499.
    await expect(page.getByText('Rows 1–50 of 111')).toBeVisible()
    // The rows per page are the person's, next time.
    await page.reload()
    await expect(page.getByText('Rows 1–50 of ~1,500')).toBeVisible()
  })

  test('edits a cell in place, and commits it through the review', async ({ page }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await cell(page, 'public.users', 1, 3).dblclick()
    await page.getByLabel('Edit name').fill('Ada')
    await page.getByLabel('Edit name').press('Enter')
    await expect(cell(page, 'public.users', 1, 3)).toHaveClass(/changed/)
    await page.getByRole('button', { name: 'Commit', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Commit changes?' })
    await expect(dialog.locator('pre')).toHaveText(
      `UPDATE "public"."users" SET "name" = 'Ada' WHERE "id" = '1';`,
    )
    await dialog.getByRole('button', { name: 'Commit' }).click()
    await expect(dialog).toBeHidden()
    await expect(cell(page, 'public.users', 1, 3)).not.toHaveClass(/changed/)
    await page.reload()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('Ada')
    // Back as it was, by Edit, and ⌘S.
    await page.getByRole('button', { name: 'Edit row 1', exact: true }).click()
    await expect(page.getByLabel('Edit email')).toBeFocused()
    await page.keyboard.press('Escape')
    await cell(page, 'public.users', 1, 3).dblclick()
    await page.getByLabel('Edit name').fill('User 1')
    await page.getByLabel('Edit name').press('Enter')
    await page.keyboard.press(`${MOD}+s`)
    await page.getByRole('alertdialog').getByRole('button', { name: 'Commit' }).click()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('User 1')
    await expect(cell(page, 'public.users', 1, 3)).not.toHaveClass(/changed/)
  })

  test('stages Edit, Copy and Delete of a row, and Delete of the rows ticked; Copy leaves the key to the database', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?schema=shop&table=products')
    await expect(cell(page, 'shop.products', 1, 2)).toHaveText('Pen')
    await page.getByRole('button', { name: 'Copy row 1', exact: true }).click()
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="5"]')).toHaveClass(/inserted/)
    await expect(cell(page, 'shop.products', 4, 1)).toHaveText('DEFAULT')
    await expect(cell(page, 'shop.products', 4, 2)).toHaveText('Pen')
    await page.getByRole('button', { name: 'Delete row 2', exact: true }).click()
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="3"]')).toHaveClass(/deleted/)
    await expect(page.getByRole('button', { name: 'Keep row 2', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit row 2', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'Commit', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Commit changes?' })
    await expect(dialog.locator('pre')).toHaveText(
      `DELETE FROM "shop"."products" WHERE "id" = '2';\nINSERT INTO "shop"."products" ("name", "price") VALUES ('Pen', '1.50');`,
    )
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('button', { name: 'Discard' }).click()
    await expect(page.getByText(/\d changes?$/)).toHaveCount(0)

    await page.getByLabel('Select row 1', { exact: true }).check()
    await page.getByLabel('Select row 3', { exact: true }).check()
    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(page.getByText('2 changes', { exact: true })).toBeVisible()
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="2"]')).toHaveClass(/deleted/)
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="4"]')).toHaveClass(/deleted/)
    await expect(page.getByLabel('Select row 1', { exact: true })).not.toBeChecked()
    // ⌘Z takes the whole step back.
    await grid(page, 'shop.products').focus()
    await page.keyboard.press(`${MOD}+z`)
    await expect(page.getByText(/\d changes?$/)).toHaveCount(0)

    await page.getByRole('button', { name: 'Edit row 1', exact: true }).click()
    await expect(page.getByLabel('Edit id')).toBeFocused()
    await page.keyboard.press('Escape')
  })

  test('offers no edit, copy, delete or operation on a read-only connection, nor a view’s edits', async ({
    page,
  }) => {
    await openClassic(page, 'Blog (read-only)')
    await expect(crumbs(page)).toContainText('read-only')
    await treeItem(page, 'users').click()
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    await expect(page.getByRole('button', { name: /^(Edit|Copy|Delete) row/ })).toHaveCount(0)
    await expect(page.getByRole('checkbox')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Row', exact: true })).toHaveCount(0)
    await expect(page.getByText('With selected:')).toHaveCount(0)
    await cell(page, 'public.users', 1, 3).dblclick()
    await expect(page.getByLabel('Edit name')).toHaveCount(0)
    await expect(pages(page, 'Table').getByRole('link')).toHaveText([
      'Browse',
      'Structure',
      'SQL',
      'Export',
    ])

    await page.getByRole('button', { name: 'Connections' }).click()
    await page.getByRole('button', { name: 'Shop (read-only)', exact: true }).click()
    // No tab of a feature the viewer can't use: Import and New are a write viewer's.
    await expect(pages(page, 'Server').getByRole('link')).toHaveText(['Databases', 'SQL'])
    await expect(pages(page, 'Server').getByRole('button')).toHaveCount(0)
    await treeItem(page, 'shop').click()
    await expect(pages(page, 'Database').getByRole('link')).toHaveText(['Structure', 'SQL'])
    await expect(pages(page, 'Database').getByRole('button')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Empty|Drop) / })).toHaveCount(0)
    await expect(tree(page).getByRole('treeitem', { name: 'New' })).toHaveCount(0)

    await page.getByRole('button', { name: 'Connections' }).click()
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await treeItem(page, 'admins').click()
    await expect(page.getByText('Read-only: no primary key')).toBeVisible()
    await expect(page.getByRole('button', { name: /^Edit row/ })).toHaveCount(0)
  })

  test('shows the table’s structure, and the database’s tables with links to each', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'public').click()
    const listed = page.getByRole('table', { name: 'Tables and views' })
    await expect(listed.locator('tbody th')).toHaveText([
      'comments',
      'posts',
      'users',
      'admins',
      'post_counts',
    ])
    await expect(listed.getByRole('row', { name: /^admins/ })).toContainText('View')
    await listed.getByRole('link', { name: 'Structure of posts' }).click()
    await expect(page.getByRole('table', { name: 'Columns' })).toContainText('author')
    await expect(page.getByRole('table', { name: 'Foreign keys' })).toContainText('users')
    await expect(pages(page, 'Table').getByRole('link', { name: 'Structure' })).toHaveAttribute(
      'aria-current',
      'page',
    )
  })

  test('runs the SQL tab’s statement at the cursor, and all of them with Go; its text is kept per page', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await page.keyboard.press(`${MOD}+e`)
    await expect(editor(page)).toHaveText('SELECT * FROM "public"."users" LIMIT 100;')
    await editor(page).click()
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(
      page
        .locator('.bottombar')
        .getByText(/^40 rows · \d+ ms$/)
        .first(),
    ).toBeVisible()
    await expect(grid(page, 'Result')).toContainText('@example.com')
    await editor(page).fill('SELECT 1 AS one;\nSELECT 2 AS two;')
    await page.getByRole('toolbar', { name: 'Run' }).getByRole('button', { name: 'Go' }).click()
    await expect(page.getByRole('tablist', { name: 'Results' }).getByRole('tab')).toHaveCount(2)
    await expect(cell(page, 'Result', 1, 1)).toHaveText('2')
    // Another tab and back: the editor and its results are still there.
    await pages(page, 'Table').getByRole('link', { name: 'Browse' }).click()
    await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
    await expect(cell(page, 'Result', 1, 1)).toHaveText('2')
    await page.reload()
    await expect(editor(page)).toHaveText('SELECT 1 AS one;SELECT 2 AS two;')
    // The server's page has its own.
    await crumbs(page)
      .getByRole('link', { name: /^Server:/ })
      .click()
    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await expect(editor(page)).toBeVisible()
    await expect(editor(page)).not.toContainText('SELECT 1 AS one')
    await expect(editor(page)).not.toContainText('"users"')
  })

  test('exports the rows as Browse has them filtered, as a file', async ({ page }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await page.getByRole('button', { name: 'Filter' }).click()
    const bar = page.getByRole('form', { name: 'Filters' })
    await bar.getByLabel('Column').selectOption('id')
    await bar.getByLabel('Operator').selectOption('<=')
    await bar.getByLabel('Value').fill('2')
    await bar.getByLabel('Value').press('Enter')
    await expect(page.getByText('Rows 1–2')).toBeVisible()
    await pages(page, 'Table').getByRole('link', { name: 'Export' }).click()
    await expect(page.getByRole('button', { name: 'SQL INSERTs' })).toBeVisible()
    const saved = page.waitForEvent('download')
    await page.getByRole('button', { name: 'CSV' }).click()
    const file = await saved
    expect(file.suggestedFilename()).toBe('users.csv')
    const text = await new Response(
      (await file.createReadStream()) as unknown as ReadableStream,
    ).text()
    expect(text.split('\r\n')).toHaveLength(4)
  })

  test('opens Back up and restore from a PostgreSQL schema’s tab, the focus back on it after', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'public').click()
    const tab = pages(page, 'Schema').getByRole('button', { name: 'Back up and restore' })
    await tab.click()
    const dialog = page.getByRole('dialog', { name: 'Back up and restore' })
    await expect(dialog).toBeVisible()
    // Its Cancel, once the server has said what there is to back up: Close is there only before.
    await dialog
      .getByRole('tabpanel', { name: 'Back up' })
      .getByRole('button', { name: 'Cancel' })
      .click()
    await expect(dialog).toHaveCount(0)
    await expect(tab).toBeFocused()
  })

  test('puts the focus on the page when Back up and restore closes over a page the browser’s Back moved to', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await treeItem(page, 'public').click()
    await pages(page, 'Schema').getByRole('link', { name: 'SQL' }).click()
    await editor(page).click()
    await page.keyboard.insertText('SELECT pg_sleep(20)')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
    await expect(cancel).toBeVisible()
    await pages(page, 'Schema').getByRole('button', { name: 'Back up and restore' }).click()
    const dialog = page.getByRole('dialog', { name: 'Back up and restore' })
    const close = dialog.getByRole('tabpanel', { name: 'Back up' }).getByRole('button', {
      name: 'Cancel',
    })
    await expect(close).toBeVisible()

    // Back to the schema's Structure: the same page, nothing asked. Back to the table: its Go
    // would stop. The person leaves, and the page moves under the dialog, which stays open.
    await page.goBack()
    await expect(page).toHaveURL(/#main\?schema=public$/)
    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await ask.getByRole('button', { name: 'Leave' }).click()
    await expect(page).toHaveURL(/#main\?schema=public&table=users$/)
    await expect(dialog).toBeVisible()
    await close.click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('.classic-page')).toBeFocused()
  })
})

test('works the same on SQLite: its one schema, Browse, a staged edit and its review, Structure', async ({
  page,
}) => {
  await openClassic(page, 'Notes')
  await expect(treeItem(page, 'main')).toHaveAttribute('aria-expanded', 'true')
  await treeItem(page, 'notes').click()
  await expect(crumbs(page)).toContainText('Database:main')
  await expect(cell(page, 'main.notes', 1, 2)).toHaveText('Buy milk')
  await page.getByRole('button', { name: 'Copy row 1', exact: true }).click()
  await page.getByRole('button', { name: 'Commit', exact: true }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Commit changes?' })
  // The INTEGER PRIMARY KEY is SQLite's rowid: the copy leaves it to the database.
  await expect(dialog.locator('pre')).toHaveText(
    `INSERT INTO "main"."notes" ("title", "done") VALUES ('Buy milk', '0');`,
  )
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Discard' }).click()
  await pages(page, 'Table').getByRole('link', { name: 'Structure' }).click()
  await expect(page.getByRole('table', { name: 'Columns' })).toContainText('title')
  await expect(pages(page, 'Table').getByRole('link')).toHaveText([
    'Browse',
    'Structure',
    'SQL',
    'Export',
  ])
})

test.describe('MariaDB’s dialogs from Classic’s tabs and links', () => {
  test.afterEach(async ({ page }) => {
    // An import a failed test left open would hold its connection for five minutes.
    await page.request.post(`${CLASSIC}/api/import-end`, {
      headers: { 'x-db-admin': '1', authorization: 'Bearer e2e-token' },
      data: { connection: 'shop-pin', current: true },
    })
  })

  test('imports a file from the database’s Import tab, and the tree shows what it made', async ({
    page,
  }) => {
    const table = `classic_import_${run}`
    try {
      await openClassic(page, 'Shop (pinned)')
      await treeItem(page, 'shop').click()
      const tab = pages(page, 'Database').getByRole('button', { name: 'Import' })
      await tab.click()
      const dialog = page.getByRole('dialog', { name: 'Import SQL' })
      await expect(dialog.getByLabel('Database to import into')).toHaveValue('shop')
      await dialog.getByLabel('SQL file').setInputFiles({
        name: 'small.sql',
        mimeType: 'application/sql',
        buffer: Buffer.from(
          `CREATE TABLE ${table} (id INT PRIMARY KEY);\nINSERT INTO ${table} VALUES (1), (2);\n`,
        ),
      })
      await dialog.getByRole('button', { name: 'Check file' }).click()
      await dialog.getByLabel('Database name, to confirm').fill('shop')
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
        'Imported 2 statements',
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(tab).toBeFocused()
      await expect(treeItem(page, table)).toBeVisible()
      await page.getByRole('link', { name: table, exact: true }).click()
      await expect(cell(page, `shop.${table}`, 2, 1)).toHaveText('2')
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('empties a table from the Structure, and drops it from its Operations: the page moves up to its database', async ({
    page,
  }) => {
    const table = `classic_drop_${run}`
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY, note TEXT)`)
    await query(page, 'server', `INSERT INTO shop.${table} VALUES (1, 'a'), (2, 'b')`)
    try {
      await openClassic(page, 'Shop (pinned)')
      await treeItem(page, 'shop').click()
      const listed = page.getByRole('table', { name: 'Tables and views' })
      await listed.getByRole('button', { name: `Empty ${table}` }).click()
      const empty = page.getByRole('dialog', { name: 'Empty table' })
      await expect(empty.getByRole('list', { name: 'What it holds' })).toContainText('2 rows')
      await empty.getByRole('button', { name: 'Review' }).click()
      await empty.getByLabel('Name, to confirm').fill(table)
      await empty.getByRole('button', { name: 'Empty', exact: true }).click()
      await expect(empty.getByRole('status')).toHaveText(
        'The table is empty. The sidebar was read again.',
      )
      await empty.getByRole('button', { name: 'Close' }).click()
      await expect(listed.getByRole('button', { name: `Empty ${table}` })).toBeFocused()
      expect((await query(page, 'server', `SELECT COUNT(*) FROM shop.${table}`)).rows).toEqual([
        ['0'],
      ])

      // Another database of a pinned connection: greyed, with the server's why.
      await treeItem(page, 'trim').click()
      const greyed = page.getByRole('button', { name: 'Drop logs' })
      await expect(greyed).toHaveAttribute('aria-disabled', 'true')
      await expect(greyed).toHaveAccessibleDescription(/.+/)

      await visit(page, `shop-pin?schema=shop&table=${table}&tab=operations`)
      await page.getByRole('button', { name: 'Drop table…' }).click()
      const drop = page.getByRole('dialog', { name: 'Drop table' })
      await drop.getByRole('button', { name: 'Review' }).click()
      await expect(drop.getByRole('region', { name: 'Statement' })).toHaveText(
        `DROP TABLE \`shop\`.\`${table}\`;`,
      )
      await drop.getByLabel('Name, to confirm').fill(table)
      await drop.getByRole('button', { name: 'Drop', exact: true }).click()
      await expect(drop.getByRole('status')).toHaveText(
        'The table is gone. The sidebar was read again.',
      )
      await drop.getByRole('button', { name: 'Close' }).click()
      await expect(drop).toHaveCount(0)
      expect(new URL(page.url()).hash).toBe('#shop-pin?schema=shop')
      await expect(page.getByRole('table', { name: 'Tables and views' })).not.toContainText(table)
      await expect(treeItem(page, table)).toHaveCount(0)
      await expect(page.locator('.classic-page')).toBeFocused()
      // The page it was on is no step back to.
      await page.goBack()
      expect(new URL(page.url()).hash).not.toContain(table)
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('says before a drop that takes the page that the Go its SQL tab runs stops, and puts the focus on the page after it; Empty asks nothing', async ({
    page,
  }) => {
    const table = `classic_go_drop_${run}`
    const database = `classic_go_dropdb_${run}`
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    await query(page, 'server', `CREATE DATABASE \`${database}\``)
    try {
      await openClassic(page, 'Shop (pinned)')
      await visit(page, `shop-pin?schema=shop&table=${table}&tab=sql`)
      await editor(page).click()
      await page.keyboard.press(`${MOD}+a`)
      await page.keyboard.insertText('SELECT SLEEP(20)')
      await page.keyboard.press(`Shift+${MOD}+Enter`)
      const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
      await expect(cancel).toBeVisible()
      await pages(page, 'Table').getByRole('link', { name: 'Operations' }).click()
      const ask = page.getByRole('alertdialog', { name: 'Drop this table?' })

      // Empty leaves the page where it is, and its Go running.
      await page.getByRole('button', { name: 'Empty table…' }).click()
      const empty = page.getByRole('dialog', { name: 'Empty table' })
      await expect(empty).toBeVisible()
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      await empty.getByRole('button', { name: 'Cancel' }).click()
      await expect(empty).toHaveCount(0)

      // Drop takes the page, and the Go with it once it has run: that is said before the dialog
      // opens, which it goes on to.
      const dropTable = page.getByRole('button', { name: 'Drop table…' })
      const drop = page.getByRole('dialog', { name: 'Drop table' })
      await dropTable.click()
      await expect(ask).toContainText(
        'A Go runs on this page: it stops if the table is dropped, and what it left open is rolled back.',
      )
      await expect(ask.getByRole('button')).toHaveText(['Cancel', 'Continue'])
      await ask.getByRole('button', { name: 'Cancel' }).click()
      await expect(ask).toHaveCount(0)
      await expect(drop).toHaveCount(0)
      await expect(dropTable).toBeFocused()
      await dropTable.click()
      await ask.getByRole('button', { name: 'Continue' }).click()
      await expect(drop).toBeVisible()
      await drop.getByRole('button', { name: 'Cancel' }).click()
      await expect(drop).toHaveCount(0)
      await expect(dropTable).toBeFocused()

      // Nothing was dropped, so the Go runs on.
      await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
      await expect(cancel).toBeVisible()

      // Dropped: the page moves up to its database, and takes the focus, as after a drop with
      // no Go running.
      await pages(page, 'Table').getByRole('link', { name: 'Operations' }).click()
      await dropTable.click()
      await ask.getByRole('button', { name: 'Continue' }).click()
      await drop.getByRole('button', { name: 'Review' }).click()
      await drop.getByLabel('Name, to confirm').fill(table)
      await drop.getByRole('button', { name: 'Drop', exact: true }).click()
      await expect(drop.getByRole('status')).toHaveText(
        'The table is gone. The sidebar was read again.',
      )
      await drop.getByRole('button', { name: 'Close' }).click()
      await expect(drop).toHaveCount(0)
      expect(new URL(page.url()).hash).toBe('#shop-pin?schema=shop')
      await expect.soft(page.locator('.classic-page'), 'after the table').toBeFocused()

      // A database's page, from its Operations: up to the server's page, which takes the focus.
      await openClassic(page, 'Server (root)')
      await visit(page, `server?schema=${database}&tab=sql`)
      await editor(page).click()
      await page.keyboard.insertText('SELECT SLEEP(20)')
      await page.keyboard.press(`Shift+${MOD}+Enter`)
      await expect(cancel).toBeVisible()
      await pages(page, 'Database').getByRole('link', { name: 'Operations' }).click()
      await page.getByRole('button', { name: 'Drop database…' }).click()
      const askDatabase = page.getByRole('alertdialog', { name: 'Drop this database?' })
      await expect(askDatabase).toContainText(
        'A Go runs on this page: it stops if the database is dropped, and what it left open is rolled back.',
      )
      await askDatabase.getByRole('button', { name: 'Continue' }).click()
      const dropDatabase = page.getByRole('dialog', { name: 'Drop database' })
      await dropDatabase.getByRole('button', { name: 'Review' }).click()
      await dropDatabase.getByLabel('Name, to confirm').fill(database)
      await dropDatabase.getByRole('button', { name: 'Drop on production' }).click()
      await page
        .getByRole('alertdialog', { name: 'Drop on production?' })
        .getByRole('button', { name: 'Drop on production' })
        .click()
      await expect(dropDatabase.getByRole('status')).toHaveText(
        'The database is gone. The sidebar was read again.',
      )
      await dropDatabase.getByRole('button', { name: 'Close' }).click()
      await expect(dropDatabase).toHaveCount(0)
      expect(new URL(page.url()).hash).toBe('#server')
      await expect.soft(page.locator('.classic-page'), 'after the database').toBeFocused()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
      await query(page, 'server', `DROP DATABASE IF EXISTS \`${database}\``)
    }
  })

  test('makes a database with New, goes to it, and drops it from its Operations: the page moves up to the server', async ({
    page,
  }) => {
    const database = `classic_db_${run}`
    try {
      await openClassic(page, 'Server (root)')
      const tab = pages(page, 'Server').getByRole('button', { name: 'New' })
      await tab.click()
      const dialog = page.getByRole('dialog', { name: 'New' })
      await dialog.getByLabel('Name').fill(database)
      await dialog.getByRole('button', { name: 'Review' }).click()
      await dialog.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(crumbs(page)).toContainText(`Database:${database}`)
      await expect(treeItem(page, database)).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByText('No tables or views here.')).toBeVisible()

      await pages(page, 'Database').getByRole('link', { name: 'Operations' }).click()
      await page.getByRole('button', { name: 'Drop database…' }).click()
      const drop = page.getByRole('dialog', { name: 'Drop database' })
      await drop.getByRole('button', { name: 'Review' }).click()
      await drop.getByLabel('Name, to confirm').fill(database)
      await drop.getByRole('button', { name: 'Drop on production' }).click()
      await page
        .getByRole('alertdialog', { name: 'Drop on production?' })
        .getByRole('button', { name: 'Drop on production' })
        .click()
      await expect(drop.getByRole('status')).toHaveText(
        'The database is gone. The sidebar was read again.',
      )
      await drop.getByRole('button', { name: 'Close' }).click()
      expect(new URL(page.url()).hash).toBe('#server')
      await expect(page.getByRole('table', { name: 'Databases' })).not.toContainText(database)
      await expect(treeItem(page, database)).toHaveCount(0)
    } finally {
      await query(page, 'server', `DROP DATABASE IF EXISTS \`${database}\``)
    }
  })

  test('opens Import on another database’s page with that database chosen, and the page stays there after', async ({
    page,
  }) => {
    const table = `classic_import_depot_${run}`
    try {
      await openClassic(page, 'Shop')
      await visit(page, 'shop?schema=depot')
      await pages(page, 'Database').getByRole('button', { name: 'Import' }).click()
      const dialog = page.getByRole('dialog', { name: 'Import SQL' })
      await expect(dialog.getByLabel('Database to import into')).toHaveValue('depot')
      await dialog.getByLabel('SQL file').setInputFiles({
        name: 'small.sql',
        mimeType: 'application/sql',
        buffer: Buffer.from(
          `CREATE TABLE ${table} (id INT PRIMARY KEY);\nINSERT INTO ${table} VALUES (1), (2);\n`,
        ),
      })
      await dialog.getByRole('button', { name: 'Check file' }).click()
      await dialog.getByLabel('Database name, to confirm').fill('depot')
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      await page
        .getByRole('alertdialog', { name: 'Import into production?' })
        .getByRole('button', { name: 'Import' })
        .click()
      await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
        'Imported 2 statements',
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(treeItem(page, table)).toBeVisible()
      expect(new URL(page.url()).hash).toBe('#shop?schema=depot')
      expect((await query(page, 'server', `SELECT COUNT(*) FROM depot.${table}`)).rows).toEqual([
        ['2'],
      ])
    } finally {
      await page.request.post(`${CLASSIC}/api/import-end`, {
        headers: { 'x-db-admin': '1', authorization: 'Bearer e2e-token' },
        data: { connection: 'shop', current: true },
      })
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${table}`)
    }
  })
})

/** The SQL tab's line that says where its statements run. */
const runsIn = (page: Page) => page.getByRole('note', { name: 'Where it runs' })

/**
 * The texts and labels of the page that hold a character a name may hide behind or turn the line
 * with (Unicode's format characters), or, in a label, a line break.
 */
const unshown = (page: Page) =>
  page.evaluate(() => {
    const found: string[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (/\p{Cf}/u.test(node.nodeValue ?? '')) {
        found.push(`text in .${node.parentElement?.className}: ${JSON.stringify(node.nodeValue)}`)
      }
    }
    const labels = ['aria-label', 'title', 'placeholder', 'alt', 'aria-description']
    for (const element of document.body.querySelectorAll('*')) {
      for (const label of labels) {
        const value = element.getAttribute(label)
        if (value && /[\p{Cf}\n\r\u2028\u2029]/u.test(value)) {
          found.push(
            `${label} of ${element.tagName}.${element.className}: ${JSON.stringify(value)}`,
          )
        }
      }
    }
    if (/[\p{Cf}\n]/u.test(document.title)) found.push(`the title: ${document.title}`)
    return found
  })

/** What a dialog says in place of its field where a database's name can't be typed to confirm. */
const cantType = /name holds characters that can’t be shown or typed here/

test.describe('where the SQL tab’s statements run', () => {
  test('says on MariaDB that every level runs in the connection’s own database, and that another’s names go in full', async ({
    page,
  }) => {
    const table = `where_${run}`
    for (const database of ['depot', 'shop']) {
      await query(
        page,
        'server',
        `CREATE TABLE ${database}.${table} (id INT PRIMARY KEY, note VARCHAR(20))`,
      )
      await query(page, 'server', `INSERT INTO ${database}.${table} VALUES (1, 'in ${database}')`)
    }
    try {
      await openClassic(page, 'Shop')
      await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
      await expect(runsIn(page)).toContainText(
        'Runs in database shop: the connection’s own, as SELECT DATABASE() answers.',
      )
      await expect(runsIn(page)).not.toContainText('in full')

      await visit(page, 'shop?schema=depot&tab=sql')
      await expect(runsIn(page)).toContainText('Runs in database shop')
      await expect(runsIn(page)).toContainText(
        `This is database depot’s page, not where its statements run: write depot’s names in full, such as \`depot\`.\`${table}\`.`,
      )
      // What the line says is so: a name without its database is shop's.
      await editor(page).click()
      await page.keyboard.insertText(`SELECT note FROM ${table}`)
      await page.keyboard.press(`${MOD}+Enter`)
      await expect(cell(page, 'Result', 1, 1)).toHaveText('in shop')

      // A table's select names it in full, so it reads the table shown.
      await visit(page, `shop?schema=depot&table=${table}&tab=sql`)
      await expect(editor(page)).toHaveText(`SELECT * FROM \`depot\`.\`${table}\` LIMIT 100;`)
      await editor(page).click()
      await page.keyboard.press(`${MOD}+Enter`)
      await expect(cell(page, 'Result', 1, 2)).toHaveText('in depot')

      // On production a write asks first, and the question says where it runs too.
      await editor(page).fill(`UPDATE depot.${table} SET note = 'x' WHERE id = 0`)
      await page.keyboard.press(`${MOD}+Enter`)
      const ask = page.getByRole('alertdialog', { name: 'Run on production?' })
      await expect(ask).toContainText('Runs in database shop')
      await ask.getByRole('button', { name: 'Cancel' }).click()

      // The server's own login opens no database.
      await page.getByRole('button', { name: 'Connections' }).click()
      await page.getByRole('button', { name: 'Server (root)', exact: true }).click()
      await visit(page, 'server?tab=sql')
      await expect(runsIn(page)).toContainText('Runs with no database selected')
      await visit(page, 'server?schema=depot&tab=sql')
      await expect(runsIn(page)).toContainText(`such as \`depot\`.\`${table}\``)
    } finally {
      for (const database of ['depot', 'shop']) {
        await query(page, 'server', `DROP TABLE IF EXISTS ${database}.${table}`)
      }
    }
  })

  test('says on PostgreSQL which database it runs in, and that a schema’s names go in full; the select reads the table shown in any database', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?tab=sql')
    await expect(runsIn(page)).toContainText('Runs in database postgres.')
    await expect(runsIn(page)).toContainText('search_path')
    await visit(page, 'main?schema=shop&tab=sql')
    await expect(runsIn(page)).toContainText('write them in full, such as "shop"."products"')

    await visit(page, 'main?schema=shop&table=products&tab=sql')
    await expect(editor(page)).toHaveText('SELECT * FROM "shop"."products" LIMIT 100;')
    await editor(page).click()
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(cell(page, 'Result', 1, 2)).toHaveText('Pen')

    await visit(page, 'main/archive?schema=public&table=letters&tab=sql')
    await expect(runsIn(page)).toContainText('Runs in database archive.')
    await expect(editor(page)).toHaveText('SELECT * FROM "public"."letters" LIMIT 100;')
    await editor(page).click()
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(cell(page, 'Result', 1, 2)).toHaveText('Ada')
  })

  test('says SQLite runs in its file', async ({ page }) => {
    await openClassic(page, 'Notes')
    await visit(page, 'local?schema=main&tab=sql')
    await expect(runsIn(page)).toContainText('Runs in notes.db')
    await expect(runsIn(page)).not.toContainText('in full')
  })

  test('completes on another database’s page no name of the session’s own unqualified, and on its own page its names as they are', async ({
    page,
  }) => {
    const ours = `sh_ledger_${run}`
    const theirs = `dp_ledger_${run}`
    await query(page, 'server', `CREATE TABLE shop.${ours} (id INT PRIMARY KEY)`)
    await query(page, 'server', `CREATE TABLE depot.${theirs} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop')
      // depot's page runs in shop: a name of shop's without its database is shop's, not the
      // page's. What is offered there names its database: the databases, and their tables after.
      await visit(page, 'shop?schema=depot&tab=sql')
      await editor(page).click()
      await page.keyboard.insertText('SELECT * FROM sh')
      await page.keyboard.press('Control+Space')
      await expect(completion(page, 'shop')).toBeVisible()
      await expect(completions(page)).not.toContainText(ours)
      await page.keyboard.press('Escape')
      await page.keyboard.press(`${MOD}+a`)
      await page.keyboard.insertText('SELECT * FROM depot.dp')
      await page.keyboard.press('Control+Space')
      await expect(completion(page, theirs)).toBeVisible()
      await page.keyboard.press('Escape')

      // On shop's own page a name without its database means what the page says: shop's.
      await visit(page, 'shop?schema=shop&tab=sql')
      await editor(page).click()
      await page.keyboard.insertText('SELECT * FROM sh')
      await page.keyboard.press('Control+Space')
      await expect(completion(page, ours)).toBeVisible()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${ours}`)
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${theirs}`)
    }
  })

  test('says in the production question which database’s page it runs from', async ({ page }) => {
    await openClassic(page, 'Shop')
    await visit(page, 'shop?schema=depot&tab=sql')
    await editor(page).click()
    await page.keyboard.insertText('UPDATE shop.customers SET name = name WHERE id = 0')
    await page.keyboard.press(`${MOD}+Enter`)
    const ask = page.getByRole('alertdialog', { name: 'Run on production?' })
    await expect(ask).toContainText('Runs in database shop')
    await expect(ask).toContainText(
      'This is database depot’s page, not where its statements run: write depot’s names in full',
    )
    await ask.getByRole('button', { name: 'Cancel' }).click()
  })

  test('gives as its example a name that shows as it is, and none where no name there does', async ({
    page,
  }) => {
    const some = `ex_${run}`
    const none = `exn_${run}`
    // First in the catalog's order: a name that turns the line around.
    const turned = `a_turn_${run}\u202etxt`
    const plain = `b_plain_${run}`
    for (const database of [some, none]) {
      await query(page, 'server', `CREATE DATABASE ${database}`)
      await query(page, 'server', `CREATE TABLE ${database}.\`${turned}\` (id INT PRIMARY KEY)`)
    }
    await query(page, 'server', `CREATE TABLE ${some}.${plain} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop')
      const example = `such as \`${some}\`.\`${plain}\`.`
      await visit(page, `shop?schema=${some}&tab=sql`)
      await expect(runsIn(page)).toContainText(example)
      // On the page of a table whose name doesn't show as it is, another table's.
      await visit(page, `shop?schema=${some}&table=${encodeURIComponent(turned)}&tab=sql`)
      await expect(runsIn(page)).toContainText(example)
      await editor(page).click()
      await page.keyboard.insertText('UPDATE shop.customers SET name = name WHERE id = 0')
      await page.keyboard.press(`${MOD}+Enter`)
      const ask = page.getByRole('alertdialog', { name: 'Run on production?' })
      await expect(ask).toContainText(example)
      await ask.getByRole('button', { name: 'Cancel' }).click()

      await visit(page, `shop?schema=${none}&tab=sql`)
      await expect(runsIn(page)).toContainText(
        `This is database ${none}’s page, not where its statements run: write ${none}’s names in full.`,
      )
      await expect(runsIn(page)).not.toContainText('such as')
    } finally {
      for (const database of [some, none]) {
        await query(page, 'server', `DROP DATABASE IF EXISTS ${database}`)
      }
    }
  })
})

test.describe('names from the database', () => {
  test('shows each one cleaned wherever the view shows it: tree, pages, labels, statement, dialogs, console', async ({
    page,
  }) => {
    const schema = `s\u202ech_${run}`
    const turned = `evil${run}\u202etxt.exe`
    const hidden = `zero\u200bwidth_${run}`
    const html = `<img src=x onerror=alert(1)>${run}`
    const column = `co\u202elumn`
    const quotedIn = (name: string) => `"${schema}"."${name}"`
    const opened: string[] = []
    page.on('dialog', (dialog) => {
      opened.push(dialog.message())
      void dialog.dismiss()
    })
    await query(page, 'main', `CREATE SCHEMA "${schema}"`)
    try {
      for (const name of [turned, hidden, html]) {
        await query(
          page,
          'main',
          `CREATE TABLE ${quotedIn(name)} (id integer PRIMARY KEY, "${column}" text)`,
        )
        await query(page, 'main', `INSERT INTO ${quotedIn(name)} VALUES (1, 'a'), (2, 'b')`)
      }
      await openClassic(page, 'Blog')
      const shownSchema = `s\ufffdch_${run}`
      await treeItem(page, shownSchema).click()
      await expect(page.getByRole('table', { name: 'Tables and views' })).toContainText(
        `evil${run}\ufffdtxt.exe`,
      )
      expect(await unshown(page)).toEqual([])

      await page.getByRole('link', { name: `evil${run}\ufffdtxt.exe`, exact: true }).click()
      await expect(page.locator('.classic-statement')).toHaveText(
        `SELECT * FROM ${shownSchema}.evil${run}\ufffdtxt.exe LIMIT 25 OFFSET 0`,
      )
      await expect(grid(page, `${shownSchema}.evil${run}\ufffdtxt.exe`)).toBeVisible()
      expect(await unshown(page)).toEqual([])

      await pages(page, 'Table').getByRole('link', { name: 'Structure' }).click()
      await expect(page.getByRole('table', { name: 'Columns' })).toContainText('co\ufffdlumn')
      expect(await unshown(page)).toEqual([])

      // No select is written for a name that would show as something else.
      await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
      await expect(runsIn(page)).toContainText('No select of this table is written here')
      await expect(editor(page).locator('.cm-placeholder')).toBeVisible()
      await expect(editor(page)).not.toContainText(`evil${run}`)
      expect(await unshown(page)).toEqual([])

      // A staged edit: its review, the filter bar, and the line that says it waits elsewhere.
      await pages(page, 'Table').getByRole('link', { name: 'Browse' }).click()
      await cell(page, `${shownSchema}.evil${run}\ufffdtxt.exe`, 1, 2).dblclick()
      await page.getByLabel('Edit co\ufffdlumn').fill('c')
      await page.getByLabel('Edit co\ufffdlumn').press('Enter')
      await page.getByRole('button', { name: 'Commit', exact: true }).click()
      await expect(page.getByRole('alertdialog', { name: 'Commit changes?' })).toContainText(
        'co\ufffdlumn',
      )
      expect(await unshown(page)).toEqual([])
      await page
        .getByRole('alertdialog', { name: 'Commit changes?' })
        .getByRole('button', { name: 'Cancel' })
        .click()
      await page.getByRole('button', { name: 'Filter', exact: true }).click()
      expect(await unshown(page)).toEqual([])
      await treeItem(page, 'public').click()
      await expect(page.getByRole('status').filter({ hasText: 'Staged' })).toContainText(
        `${shownSchema}.evil${run}\ufffdtxt.exe (1 change)`,
      )
      expect(await unshown(page)).toEqual([])

      // The console, and ⌘P.
      await page.getByRole('button', { name: /^Console/ }).click()
      await expect(page.getByRole('log', { name: 'Console' })).toContainText(`evil${run}`)
      expect(await unshown(page)).toEqual([])
      await page.keyboard.press(`${MOD}+p`)
      await page.getByLabel('Table name').fill(`zero`)
      await expect(
        page.getByRole('option', { name: new RegExp(`zero.width_${run}`) }),
      ).toBeVisible()
      expect(await unshown(page)).toEqual([])
      await page.keyboard.press('Escape')

      // A table the server doesn't list, named in the address.
      await visit(
        page,
        `main?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(`gone\u202e${run}`)}`,
      )
      await expect(page.getByRole('alert')).toContainText(`gone\ufffd${run}`)
      expect(await unshown(page)).toEqual([])

      // What looks like HTML is text.
      await visit(page, `main?schema=${encodeURIComponent(schema)}`)
      await expect(page.getByRole('link', { name: html, exact: true })).toBeVisible()
      await page.getByRole('link', { name: html, exact: true }).click()
      await expect(crumbs(page)).toContainText(html)
      expect(await page.locator('.otw-db img').count()).toBe(0)
      expect(opened).toEqual([])
      await page.getByRole('button', { name: 'Connections' }).click()
      await page
        .getByRole('alertdialog', { name: 'Leave this database?' })
        .getByRole('button', { name: 'Leave' })
        .click()
    } finally {
      await query(page, 'main', `DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    }
  })

  test('keeps a long name on one bounded line in the tree, the breadcrumb and the list, at 768, 1024 and 1440 wide', async ({
    page,
  }) => {
    const name = `long_${run}_`.padEnd(64, 'x')
    const turned = `op${run}\u202etxt.exe`
    await query(page, 'server', `CREATE TABLE shop.\`${name}\` (id INT PRIMARY KEY)`)
    await query(page, 'server', `CREATE TABLE shop.\`${turned}\` (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop (pinned)')
      for (const width of [768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 800 })
        await visit(page, 'shop-pin?schema=shop')
        const listed = page.getByRole('table', { name: 'Tables and views' })
        const row = listed.getByRole('row').filter({ hasText: name })
        await expect(row).toBeVisible()
        const fits = await row.evaluate((tr) => {
          const actions = tr.lastElementChild!.getBoundingClientRect()
          const page = tr.closest('.classic-page-body')!.getBoundingClientRect()
          return actions.right <= page.right + 1
        })
        expect(fits, `${width} wide`).toBe(true)
        const link = row.getByRole('link', { name, exact: true })
        await expect(link).toHaveAttribute('title', name)
        expect(await link.evaluate((a) => a.scrollWidth > a.clientWidth)).toBe(true)
        const item = treeItem(page, name)
        await expect(item).toHaveAttribute('title', `shop.${name}`)
        expect(await item.locator('.name').evaluate((n) => n.scrollWidth > n.clientWidth)).toBe(
          true,
        )
        await link.click()
        const crumb = crumbs(page).getByRole('link', { name: new RegExp(name) })
        await expect(crumb).toHaveAttribute('title', name)
        const box = await crumb.boundingBox()
        expect(box!.height).toBeLessThan(30)
      }
      // A MariaDB table's own Operations and the Structure list's Drop and Empty, named cleaned.
      await page.setViewportSize({ width: 1280, height: 760 })
      await visit(page, 'shop-pin?schema=shop')
      await expect(
        page.getByRole('button', { name: `Drop op${run}\ufffdtxt.exe`, exact: true }),
      ).toBeVisible()
      expect(await unshown(page)).toEqual([])
      await visit(page, `shop-pin?schema=shop&table=${encodeURIComponent(turned)}&tab=operations`)
      await expect(page.getByRole('button', { name: 'Drop table…' })).toBeVisible()
      expect(await unshown(page)).toEqual([])
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.\`${name}\``)
      await query(page, 'server', `DROP TABLE IF EXISTS shop.\`${turned}\``)
    }
  })

  test('completes in Classic’s SQL tab no name that doesn’t show as it is, and Tabbed’s completion is as it was', async ({
    page,
  }) => {
    const plain = `sh_plain_${run}`
    const turned = `sh_turn_${run}\u202etxt`
    await query(page, 'server', `CREATE TABLE shop.${plain} (id INT PRIMARY KEY)`)
    await query(page, 'server', `CREATE TABLE shop.\`${turned}\` (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop')
      await visit(page, 'shop?schema=shop&tab=sql')
      await editor(page).click()
      await page.keyboard.insertText('SELECT * FROM sh_')
      await page.keyboard.press('Control+Space')
      await expect(completion(page, plain)).toBeVisible()
      await expect(completions(page)).not.toContainText(`sh_turn_${run}`)
      expect(await unshown(page)).toEqual([])
      await page.keyboard.press('Escape')

      // Tabbed view completes every name as it is, as it always has.
      await page.goto('/?token=e2e-token')
      await page.getByRole('button', { name: 'Shop', exact: true }).click()
      await page.getByRole('button', { name: 'New SQL editor' }).click()
      await editor(page).click()
      await page.keyboard.insertText('SELECT * FROM sh_')
      await page.keyboard.press('Control+Space')
      await expect(completion(page, plain)).toBeVisible()
      await expect(completion(page, turned)).toBeVisible()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${plain}`)
      await query(page, 'server', `DROP TABLE IF EXISTS shop.\`${turned}\``)
    }
  })

  test('shows the names in the dialogs Classic opens cleaned: Import’s databases and its check, a restore’s warning', async ({
    page,
  }) => {
    const database = `imp_${run}\u202etxt`
    const table = `made_${run}`
    await query(page, 'server', `CREATE DATABASE \`${database}\``)
    try {
      await openClassic(page, 'Server (root)')
      await visit(page, `server?schema=${encodeURIComponent(database)}`)
      await expect(crumbs(page)).toContainText(`imp_${run}\ufffdtxt`)
      expect(await unshown(page)).toEqual([])

      // Import: the databases to choose from, and what the check says of the one chosen.
      await pages(page, 'Database').getByRole('button', { name: 'Import' }).click()
      const imports = page.getByRole('dialog', { name: 'Import SQL' })
      await imports.getByLabel('Database to import into').selectOption(database)
      await imports.getByLabel('SQL file').setInputFiles({
        name: 'small.sql',
        mimeType: 'application/sql',
        buffer: Buffer.from(`CREATE TABLE ${table} (id INT PRIMARY KEY);\n`),
      })
      await imports.getByRole('button', { name: 'Check file' }).click()
      await expect(imports.getByRole('status').filter({ hasText: cantType })).toBeVisible()
      expect(await unshown(page)).toEqual([])
      await imports.getByRole('button', { name: 'Cancel' }).click()
      await expect(imports).toHaveCount(0)

      // A restore whose file says it comes from a newer server, by a name that turns the line.
      await openClassic(page, 'Blog')
      await visit(page, 'main?schema=public')
      await pages(page, 'Schema').getByRole('button', { name: 'Back up and restore' }).click()
      const backup = page.getByRole('dialog', { name: 'Back up and restore' })
      await backup.getByRole('tab', { name: 'Restore' }).click()
      const header = {
        format: 'otw-db',
        version: 1,
        createdAt: new Date().toISOString(),
        database: 'postgres',
        server: `PostgreSQL 99.0 ${run}\u202e`,
        serverVersion: 990000,
        schemas: ['public'],
        roles: [],
        notIncluded: [],
      }
      await backup.getByLabel('Backup file').setInputFiles({
        name: 'newer.sql',
        mimeType: 'application/sql',
        buffer: Buffer.from(`-- otw-db backup ${JSON.stringify(header)}\n`),
      })
      await expect(backup.getByText(/^The backup comes from PostgreSQL 99\.0/)).toBeVisible()
      expect(await unshown(page)).toEqual([])
    } finally {
      await query(page, 'server', `DROP DATABASE IF EXISTS \`${database}\``)
    }
  })

  test('says where a database’s name can’t be typed to confirm an import or a restore, and what to do instead; Tabbed’s Import is as it was', async ({
    page,
  }) => {
    const database = `typed_${run}\u202etxt`
    const restored = `restored_${run}\u202etxt`
    const file = {
      name: 'small.sql',
      mimeType: 'application/sql',
      buffer: Buffer.from(`CREATE TABLE typed_${run} (id INT PRIMARY KEY);\n`),
    }
    await query(page, 'server', `CREATE DATABASE \`${database}\``)
    await query(page, 'main', `CREATE DATABASE "${restored}"`)
    // A table, so that the server lists its schema, whose page offers Back up and restore.
    await query(page, 'main', 'CREATE TABLE public.kept (id integer PRIMARY KEY)', restored)
    try {
      await openClassic(page, 'Server (root)')
      await visit(page, `server?schema=${encodeURIComponent(database)}`)
      await pages(page, 'Database').getByRole('button', { name: 'Import' }).click()
      const imports = page.getByRole('dialog', { name: 'Import SQL' })
      await expect(imports.getByLabel('Database to import into')).toHaveValue(database)
      await imports.getByLabel('SQL file').setInputFiles(file)
      await imports.getByRole('button', { name: 'Check file' }).click()
      await expect(imports.getByText('can’t undo an import')).toBeVisible()
      await expect
        .soft(imports.getByRole('status').filter({ hasText: cantType }))
        .toContainText(
          'import into it with the MariaDB command-line client, by the name the server lists.',
        )
      await expect.soft(imports.getByLabel('Database name, to confirm')).toHaveCount(0)
      await expect(imports.getByRole('button', { name: 'Import', exact: true })).toBeDisabled()
      await imports.getByRole('button', { name: 'Cancel' }).click()
      await expect(imports).toHaveCount(0)

      // Tabbed view's Import is as it was: the name as the server lists it, to type.
      await page.goto('/?token=e2e-token')
      await page.getByRole('button', { name: 'Server (root)', exact: true }).click()
      await page.getByRole('button', { name: 'Import SQL' }).click()
      const tabbed = page.getByRole('dialog', { name: 'Import SQL' })
      await tabbed.getByLabel('Database to import into').selectOption(database)
      await tabbed.getByLabel('SQL file').setInputFiles(file)
      await tabbed.getByRole('button', { name: 'Check file' }).click()
      await expect(tabbed.getByLabel('Database name, to confirm')).toBeVisible()
      await expect(tabbed.getByRole('status').filter({ hasText: cantType })).toHaveCount(0)
      await tabbed.getByRole('button', { name: 'Cancel' }).click()

      // A PostgreSQL database's restore.
      await openClassic(page, 'Blog')
      await visit(page, `main/${encodeURIComponent(restored)}?schema=public`)
      await pages(page, 'Schema').getByRole('button', { name: 'Back up and restore' }).click()
      const backup = page.getByRole('dialog', { name: 'Back up and restore' })
      await backup.getByRole('tab', { name: 'Restore' }).click()
      await backup.getByLabel('Backup file').setInputFiles({
        name: 'archive.dump',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('PGDMP, as pg_dump’s archives start'),
      })
      await expect(backup.getByText(/^pg_dump archive/)).toBeVisible()
      await expect
        .soft(backup.getByRole('status').filter({ hasText: cantType }))
        .toContainText('restore into it with psql or pg_restore, by the name the server lists.')
      await expect.soft(backup.getByLabel('Database name, to confirm')).toHaveCount(0)
      await expect(backup.getByRole('button', { name: 'Restore', exact: true })).toBeDisabled()
    } finally {
      await query(page, 'server', `DROP DATABASE IF EXISTS \`${database}\``)
      await query(page, 'main', `DROP DATABASE IF EXISTS "${restored}" WITH (FORCE)`)
    }
  })
})

test.describe('the Structure list', () => {
  test('keeps each row’s actions clear of the next row’s, its greyed reasons shown, at 1440 and 1024 wide', async ({
    page,
  }) => {
    const made = ['shop', 'trim'].flatMap((database) =>
      ['a', 'b', 'c'].map((n) => `${database}.layout_${run}_${n}`),
    )
    for (const table of made)
      await query(page, 'server', `CREATE TABLE ${table} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop (few grants)')
      for (const [width, height] of [
        [1440, 900],
        [1024, 700],
      ] as const) {
        await page.setViewportSize({ width, height })
        for (const hash of ['shop-few?schema=shop', 'trim?schema=trim']) {
          await visit(page, hash)
          const listed = page.getByRole('table', { name: 'Tables and views' })
          await expect(listed.getByRole('row').filter({ hasText: `layout_${run}_c` })).toBeVisible()
          const greyed = listed.getByRole('button', { name: `Drop layout_${run}_a` })
          await expect(greyed).toHaveAttribute('aria-disabled', 'true')
          await expect(greyed).toHaveAccessibleDescription(/.+/)
          const covered = await listed.evaluate((table) =>
            [...table.querySelectorAll<HTMLElement>('tbody a, tbody button')].flatMap((control) => {
              control.scrollIntoView({ block: 'center' })
              const box = control.getBoundingClientRect()
              const at = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
              return at && (at === control || control.contains(at))
                ? []
                : [
                    `${control.getAttribute('aria-label') ?? control.textContent} under ${at?.textContent}`,
                  ]
            }),
          )
          expect(covered, `${hash} at ${width}`).toEqual([])
        }
      }
    } finally {
      for (const table of made) await query(page, 'server', `DROP TABLE IF EXISTS ${table}`)
    }
  })

  test('wraps long greyed reasons in their row: nothing scrolls sideways at 1024 and 768 wide', async ({
    page,
  }) => {
    const made = ['shop', 'trim'].flatMap((database) =>
      ['a', 'b'].map((n) => `${database}.${`wrap_${run}_${n}_`.padEnd(64, 'x')}`),
    )
    for (const table of made)
      await query(page, 'server', `CREATE TABLE ${table} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop (few grants)')
      for (const [width, height] of [
        [1024, 700],
        [768, 700],
      ] as const) {
        await page.setViewportSize({ width, height })
        for (const hash of ['shop-few?schema=shop', 'trim?schema=trim']) {
          await visit(page, hash)
          const listed = page.getByRole('table', { name: 'Tables and views' })
          const greyed = listed.getByRole('button', { name: new RegExp(`^Drop wrap_${run}_a_`) })
          await expect(greyed).toHaveAttribute('aria-disabled', 'true')
          const sideways = await page.evaluate(() => {
            const body = document.querySelector('.classic-page-body')!
            const whole = document.documentElement
            return {
              page: body.scrollWidth - body.clientWidth,
              window: whole.scrollWidth - whole.clientWidth,
            }
          })
          expect(sideways, `${hash} at ${width}`).toEqual({ page: 0, window: 0 })
        }
      }
    } finally {
      for (const table of made) await query(page, 'server', `DROP TABLE IF EXISTS ${table}`)
    }
  })
})

test.describe('the browser’s Back and Forward', () => {
  test('ask before a step would stop a statement that runs, and put the address back where the person stays', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await crumbs(page)
      .getByRole('link', { name: /^Server:/ })
      .click()
    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await editor(page).click()
    await page.keyboard.insertText('SELECT pg_sleep(20)')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
    await expect(cancel).toBeVisible()
    const steps = await page.evaluate(() => history.length)

    // Back to the server's Databases: the same page, whose SQL tab stays open: nothing asked.
    await page.goBack()
    await expect(page).toHaveURL(/#main$/)
    await expect(page.getByRole('table', { name: 'Schemas' })).toBeVisible()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)

    // Back to the table: the SQL tab would close with its run.
    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await expect(ask).toContainText('A Go runs: it stops')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/#main$/)
    await expect(page.getByRole('table', { name: 'Schemas' })).toBeVisible()
    expect(await page.evaluate(() => history.length)).toBe(steps)
    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await expect(cancel).toBeVisible()

    // Back twice to the table, and Leave this time: the run stops.
    await page.goBack()
    await expect(page).toHaveURL(/#main$/)
    await page.goBack()
    await ask.getByRole('button', { name: 'Leave' }).click()
    await expect(page).toHaveURL(/#main\?schema=public&table=users$/)
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    await page.goForward()
    await expect(page).toHaveURL(/#main$/)
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
  })

  test('ask before a step to another database would take its staged edits, and keep them where the person stays', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await page
      .getByRole('table', { name: 'Databases on the server' })
      .getByRole('button', { name: 'archive' })
      .click()
    await expect(crumbs(page)).toContainText('Database:archive')
    await treeItem(page, 'letters').click()
    await cell(page, 'public.letters', 1, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Staged in archive')
    await page.getByLabel('Edit sender').press('Enter')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    const steps = await page.evaluate(() => history.length)

    // Back within the database: its edits wait there, nothing asked.
    await page.goBack()
    await expect(page).toHaveURL(/#main\/archive$/)
    await expect(page.getByRole('status').filter({ hasText: 'Staged' })).toContainText(
      'letters (1 change)',
    )
    // Back to the connection's own database would take them.
    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(ask).toContainText('1 staged change in one table is not committed, and goes.')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/#main\/archive$/)
    await expect(page.getByRole('status').filter({ hasText: 'Staged' })).toBeVisible()
    expect(await page.evaluate(() => history.length)).toBe(steps)

    // An address typed asks the same.
    await page.evaluate(() => {
      location.hash = '#local'
    })
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/#main\/archive$/)
    await expect(crumbs(page)).toContainText('Database:archive')

    await page.goBack()
    await ask.getByRole('button', { name: 'Leave' }).click()
    await expect(page).toHaveURL(/#main$/)
    await expect(crumbs(page)).toContainText('Database:postgres')
    expect(await warnsOnLeaving(page)).toBe(false)
  })

  test('count what Leave takes once the question has the focus: an edit typed in a cell, kept as the cell loses it, too', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main/archive?schema=public&table=letters')
    await cell(page, 'public.letters', 1, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Staged first')
    await page.getByLabel('Edit sender').press('Enter')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    // A second cell typed in, with no Enter: the question takes the focus from it, which keeps it.
    await cell(page, 'public.letters', 2, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Typed, no Enter')

    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(ask).toContainText('2 staged changes in one table are not committed, and go.')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText('2 changes', { exact: true })).toBeVisible()

    // What it said is what Leave takes.
    await page.goBack()
    await expect(ask).toContainText('2 staged changes in one table are not committed, and go.')
    await ask.getByRole('button', { name: 'Leave' }).click()
    await expect(crumbs(page)).toContainText('Database:postgres')
    expect(await warnsOnLeaving(page)).toBe(false)
  })

  test('keep what is typed in a cell before they count: Back with nothing else staged asks, and a move that keeps edits keeps it', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main/archive?schema=public&table=letters')
    // Typed, with no Enter, and nothing staged yet: the browser's move takes the focus from no
    // cell, so the cell's edit is kept first, as leaving the cell keeps it.
    await cell(page, 'public.letters', 1, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Typed only, no Enter')

    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(ask).toContainText('1 staged change')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()

    // An address typed for another page of the table keeps its edits: the one being typed, too.
    await cell(page, 'public.letters', 2, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Typed, then an address')
    await page.goto(`${CLASSIC}/#main/archive?schema=public&table=letters&tab=structure`)
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await page.goBack()
    await expect(page.getByText('2 changes', { exact: true })).toBeVisible()
  })

  test('ask again when the browser moves on while they ask: a second Back to another database says its staged edits go too', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await page
      .getByRole('table', { name: 'Databases on the server' })
      .getByRole('button', { name: 'archive' })
      .click()
    await expect(crumbs(page)).toContainText('Database:archive')
    await treeItem(page, 'letters').click()
    await cell(page, 'public.letters', 1, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Staged, then Back twice')
    await page.getByLabel('Edit sender').press('Enter')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
    await editor(page).click()
    await page.keyboard.press(`${MOD}+a`)
    await page.keyboard.insertText('SELECT pg_sleep(20)')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
    await expect(cancel).toBeVisible()

    // Back to Browse: the same page, nothing asked. Back to archive's own page: its Go would stop.
    await page.goBack()
    await expect(page).toHaveURL(/#main\/archive\?schema=public&table=letters$/)
    await page.goBack()
    await expect(page.getByRole('alertdialog', { name: 'Leave this page?' })).toBeVisible()
    // Back again while it asks, to the connection's own database: the staged edit would go too.
    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(ask).toContainText(
      '1 staged change in one table is not committed, and goes; a Go runs: it stops',
    )
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/#main\/archive\?schema=public&table=letters$/)
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()

    await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
    await cancel.click()
    await pages(page, 'Table').getByRole('link', { name: 'Browse' }).click()
    await page.getByRole('button', { name: 'Discard' }).click()
    expect(await warnsOnLeaving(page)).toBe(false)
  })

  test('keep their question in front: the page behind is inert, no shortcut opens over it, and the next Back asks again', async ({
    page,
  }) => {
    const cancel = await runGo(page)
    await page.goBack()
    await expect(page).toHaveURL(/#main$/)
    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await expect(ask).toBeVisible()
    await expect(page.locator('.classic')).toHaveAttribute('inert', '')
    await page.keyboard.press(`${MOD}+p`)
    await page.keyboard.press(`${MOD}+k`)
    await expect(page.getByRole('dialog', { name: 'Open anything' })).toHaveCount(0)
    await expect(page.getByRole('dialog', { name: 'Open database' })).toHaveCount(0)
    await expect(ask).toBeVisible()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/#main$/)
    await expect(page.locator('.classic')).not.toHaveAttribute('inert')

    // That question is over: the next Back is asked about as the first was.
    await page.goBack()
    await expect(ask).toBeVisible()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/#main$/)
    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await cancel.click()
  })

  test('go on following the browser after the person stays on a move that replaced the step it was at', async ({
    page,
  }) => {
    const cancel = await runGo(page)
    await page.goBack()
    await page.goBack()
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await expect(ask).toBeVisible()
    // Forward, to the page shown, while it asks: nothing of it would go, and the question goes.
    await page.goForward()
    await expect(page).toHaveURL(/#main$/)
    await expect(ask).toHaveCount(0)

    // A move that replaces the step the browser is at, as location.replace() does: staying goes
    // back to that same step, a traverse that moves nothing and tells nothing.
    await page.evaluate(() => location.replace('#main?schema=public&table=users'))
    await expect(ask).toBeVisible()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(ask).toHaveCount(0)
    await expect(page).toHaveURL(/#main$/)
    await expect(page.getByRole('table', { name: 'Schemas' })).toBeVisible()

    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await cancel.click()
    await expect(cancel).toHaveCount(0)
    await treeItem(page, 'posts').click()
    await expect(page).toHaveURL(/table=posts$/)
    await page.goBack()
    await expect(page).toHaveURL(/#main\?tab=sql$/)
    await expect(runsIn(page)).toBeVisible()
    await page.goForward()
    await expect(cell(page, 'public.posts', 1, 1)).toBeVisible()
  })

  test('open their question on Cancel, and keep Tab inside it; Tabbed’s production question still opens on Run', async ({
    page,
  }) => {
    const cancel = await runGo(page)
    await treeItem(page, 'posts').click()
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(ask.getByRole('button', { name: 'Leave' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(ask.getByRole('button', { name: 'Leave' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(ask).toHaveCount(0)
    await cancel.click()

    // Every other question opens as it did: on what it asks to do.
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Shop', exact: true }).click()
    await page.getByRole('button', { name: 'New SQL editor' }).click()
    await editor(page).click()
    await page.keyboard.insertText('UPDATE customers SET name = name WHERE id = 0')
    await page.keyboard.press(`${MOD}+Enter`)
    const production = page.getByRole('alertdialog', { name: 'Run on production?' })
    await expect(production.getByRole('button', { name: 'Run' })).toBeFocused()
    await production.getByRole('button', { name: 'Cancel' }).click()
  })

  test('hear Escape and Tab after a click on their text; every other question is no stop of its own', async ({
    page,
  }) => {
    const cancel = await runGo(page)
    await treeItem(page, 'posts').click()
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    const text = ask.getByText('A Go runs: it stops')
    await text.click()
    await page.keyboard.press('Tab')
    await expect.soft(ask.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await text.click()
    await page.keyboard.press('Shift+Tab')
    await expect.soft(ask.getByRole('button', { name: 'Leave' })).toBeFocused()
    await text.click()
    await page.keyboard.press('Escape')
    await expect(ask).toHaveCount(0)
    await expect(page).toHaveURL(/#main\?tab=sql$/)
    await expect(cancel).toBeVisible()
    await cancel.click()

    // A question that keeps no Tab inside it is as it was: Tab never stops on the dialog itself.
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Shop', exact: true }).click()
    await page.getByRole('button', { name: 'New SQL editor' }).click()
    await editor(page).click()
    await page.keyboard.insertText('UPDATE customers SET name = name WHERE id = 0')
    await page.keyboard.press(`${MOD}+Enter`)
    const production = page.getByRole('alertdialog', { name: 'Run on production?' })
    await expect(production.getByRole('button', { name: 'Run' })).toBeFocused()
    await expect(production).not.toHaveAttribute('tabindex')
    await production.getByRole('button', { name: 'Cancel' }).click()
  })

  test('take a click beside them as Cancel, the focus where Cancel puts it; every other question is as it was', async ({
    page,
  }) => {
    const cancel = await runGo(page)
    const posts = treeItem(page, 'posts')
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await posts.click()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(ask).toHaveCount(0)
    await expect(posts).toBeFocused()
    await posts.click()
    await expect(ask).toBeVisible()
    // Beside the question, on the overlay: staying, as Cancel does.
    await page.mouse.click(5, 5)
    await expect(ask).toHaveCount(0)
    await expect(page).toHaveURL(/#main\?tab=sql$/)
    await expect(posts).toBeFocused()
    await cancel.click()

    // A question that keeps no Tab inside it takes such a click as it did: the browser moves the
    // focus as it would.
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Shop', exact: true }).click()
    await page.getByRole('button', { name: 'New SQL editor' }).click()
    await editor(page).click()
    await page.keyboard.insertText('UPDATE customers SET name = name WHERE id = 0')
    await page.keyboard.press(`${MOD}+Enter`)
    const production = page.getByRole('alertdialog', { name: 'Run on production?' })
    await expect(production).toBeVisible()
    await page.evaluate(() => {
      const seen = window as unknown as { kept?: boolean }
      window.addEventListener('mousedown', (event) => (seen.kept = event.defaultPrevented), {
        once: true,
      })
    })
    await page.mouse.click(5, 5)
    await expect(production).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(false)
  })

  test('open a question asked anew on Cancel, as a dialog of its own, whichever button had the focus', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await page
      .getByRole('table', { name: 'Databases on the server' })
      .getByRole('button', { name: 'archive' })
      .click()
    await expect(crumbs(page)).toContainText('Database:archive')
    await treeItem(page, 'letters').click()
    await cell(page, 'public.letters', 1, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Asked anew')
    await page.getByLabel('Edit sender').press('Enter')
    const changes = page.getByText('1 change', { exact: true })
    await expect(changes).toBeVisible()
    await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
    await editor(page).click()
    await page.keyboard.press(`${MOD}+a`)
    await page.keyboard.insertText('SELECT pg_sleep(20)')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
    await expect(cancel).toBeVisible()

    await page.goBack()
    await page.goBack()
    const first = page.getByRole('alertdialog', { name: 'Leave this page?' })
    await expect(first.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await first.evaluate((dialog) => dialog.setAttribute('data-asked', 'first'))
    await page.keyboard.press('Tab')
    await expect(first.getByRole('button', { name: 'Leave' })).toBeFocused()
    // Back again while it asks: another question, which asks of more.
    await page.goBack()
    const again = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(again).toContainText('1 staged change in one table is not committed')
    await expect(again.getByRole('button', { name: 'Cancel' })).toBeFocused()
    // Not the first one with another title: a dialog of its own, announced as it opens.
    await expect(page.locator('[data-asked]')).toHaveCount(0)
    await page.keyboard.press('Enter')
    await expect(again).toHaveCount(0)
    await expect(changes).toBeVisible()

    await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
    await cancel.click()
    await pages(page, 'Table').getByRole('link', { name: 'Browse' }).click()
    await page.getByRole('button', { name: 'Discard' }).click()
  })

  test('close ⌘P and the database picker when they ask, the question alone in front, and put the focus on the page after', async ({
    page,
  }) => {
    const cancel = await runGo(page)
    await page.goBack()
    await expect(page).toHaveURL(/#main$/)
    const ask = page.getByRole('alertdialog', { name: 'Leave this page?' })
    for (const [keys, name] of [
      [`${MOD}+p`, 'Open anything'],
      [`${MOD}+k`, 'Open database'],
    ] as const) {
      await page.keyboard.press(keys)
      const overlay = page.getByRole('dialog', { name })
      await expect(overlay).toBeVisible()
      await page.goBack()
      await expect(ask).toBeVisible()
      await expect(overlay).toHaveCount(0)
      await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused()
      await ask.getByRole('button', { name: 'Cancel' }).click()
      await expect(page).toHaveURL(/#main$/)
      await expect(page.locator('.classic-page')).toBeFocused()
    }
    await pages(page, 'Server').getByRole('link', { name: 'SQL' }).click()
    await cancel.click()
  })
})

test.describe('⌘S and ⌘Z', () => {
  /** How many reviews of staged edits the page asked the server for: ⌘S's, and Commit's. */
  const reviewsAsked = (page: Page) => {
    const asked = { count: 0 }
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/apply') asked.count++
    })
    return asked
  }

  test('do nothing in Classic while a question asks before a step, nor behind any dialog', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await page
      .getByRole('table', { name: 'Databases on the server' })
      .getByRole('button', { name: 'archive' })
      .click()
    await expect(crumbs(page)).toContainText('Database:archive')
    await treeItem(page, 'letters').click()
    await cell(page, 'public.letters', 1, 2).dblclick()
    await page.getByLabel('Edit sender').fill('Kept behind a question')
    await page.getByLabel('Edit sender').press('Enter')
    const changes = page.getByText('1 change', { exact: true })
    await expect(changes).toBeVisible()
    const review = page.getByRole('alertdialog', { name: 'Commit changes?' })
    const reviews = reviewsAsked(page)

    // An address typed to another connection: what the question counts stays as it says.
    await page.evaluate(() => {
      location.hash = '#local'
    })
    const ask = page.getByRole('alertdialog', { name: 'Leave this database?' })
    await expect(ask).toContainText('1 staged change in one table is not committed, and goes.')
    await page.keyboard.press(`${MOD}+s`)
    await page.keyboard.press(`${MOD}+z`)
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(ask).toHaveCount(0)
    // Each said apart: ⌘Z would take the edit the question counted, ⌘S review under it.
    await expect.soft(changes).toBeVisible()
    await expect.soft(cell(page, 'public.letters', 1, 2)).toHaveText('Kept behind a question')
    await expect.soft(review).toHaveCount(0)
    expect.soft(reviews.count).toBe(0)

    // Behind the review: ⌘Z takes back nothing of what it shows.
    await page.getByRole('button', { name: 'Commit', exact: true }).click()
    await expect(review).toContainText('Kept behind a question')
    await page.keyboard.press(`${MOD}+z`)
    await review.getByRole('button', { name: 'Cancel' }).click()
    await expect(review).toHaveCount(0)
    await expect(changes).toBeVisible()
    expect(reviews.count).toBe(1)

    // Behind ⌘P: ⌘S opens no review under it.
    await page.keyboard.press(`${MOD}+p`)
    const quick = page.getByRole('dialog', { name: 'Open anything' })
    await expect(quick).toBeVisible()
    await page.keyboard.press(`${MOD}+s`)
    await page.keyboard.press('Escape')
    await expect(quick).toHaveCount(0)
    await expect(changes).toBeVisible()
    await expect(review).toHaveCount(0)
    expect(reviews.count).toBe(1)

    // With nothing over the page they work: ⌘S reviews, and ⌘Z steps back.
    await cell(page, 'public.letters', 1, 1).click()
    await page.keyboard.press(`${MOD}+s`)
    await expect(review).toBeVisible()
    expect(reviews.count).toBe(2)
    await review.getByRole('button', { name: 'Cancel' }).click()
    await cell(page, 'public.letters', 1, 1).click()
    await page.keyboard.press(`${MOD}+z`)
    await expect(changes).toHaveCount(0)
    await expect(cell(page, 'public.letters', 1, 2)).not.toHaveText('Kept behind a question')
  })

  test('do nothing in Tabbed view while it asks before a switch', async ({ page }) => {
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await page.getByRole('button', { name: 'New SQL editor' }).click()
    await editor(page).click()
    await page.keyboard.insertText('SELECT pg_sleep(20)')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    const running = page.locator('.tab-body:not([hidden]) .bottombar')
    await expect(running.getByRole('button', { name: 'Cancel' })).toBeVisible()
    await page.getByRole('button', { name: /^users/ }).click()
    await cell(page, 'public.users', 1, 2).dblclick()
    await page.getByLabel('Edit email').fill('switch@example.com')
    await page.getByLabel('Edit email').press('Enter')
    const changes = page.getByText('1 change', { exact: true })
    await expect(changes).toBeVisible()
    const review = page.getByRole('alertdialog', { name: 'Commit changes?' })
    const reviews = reviewsAsked(page)

    await page.getByRole('button', { name: 'Classic view' }).click()
    const ask = page.getByRole('alertdialog', { name: 'Switch the view?' })
    await expect(ask).toContainText('A Go runs: it stops')
    await page.keyboard.press(`${MOD}+s`)
    await page.keyboard.press(`${MOD}+z`)
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(ask).toHaveCount(0)
    await expect.soft(changes).toBeVisible()
    await expect.soft(cell(page, 'public.users', 1, 2)).toHaveText('switch@example.com')
    await expect.soft(review).toHaveCount(0)
    expect.soft(reviews.count).toBe(0)

    await page.getByRole('button', { name: 'Discard' }).click()
    await page
      .getByRole('tablist', { name: 'Open tabs' })
      .getByRole('tab', { name: /^Query/ })
      .click()
    await running.getByRole('button', { name: 'Cancel' }).click()
  })
})

test.describe('Classic’s shortcuts', () => {
  test('do nothing behind ⌘P or Back up and restore: neither another dialog over it, nor a move under it', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?schema=public&table=users')
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    const quick = page.getByRole('dialog', { name: 'Open anything' })
    const picker = page.getByRole('dialog', { name: 'Open database' })
    const filters = page.getByRole('form', { name: 'Filters' })
    await page.keyboard.press(`${MOD}+p`)
    await expect(quick).toBeVisible()
    for (const key of ['k', 'e', 'f']) await page.keyboard.press(`${MOD}+${key}`)
    await expect.soft(page.getByLabel('Table name')).toBeFocused()
    await quick.getByLabel('Table name').press('Escape')
    await expect(quick).toHaveCount(0)
    await expect.soft(picker).toHaveCount(0)
    await expect.soft(filters).toHaveCount(0)
    await expect.soft(page).toHaveURL(/table=users$/)

    await visit(page, 'main?schema=public')
    await pages(page, 'Schema').getByRole('button', { name: 'Back up and restore' }).click()
    const backup = page.getByRole('dialog', { name: 'Back up and restore' })
    await expect(backup.getByRole('button', { name: 'Download backup' })).toBeVisible()
    for (const key of ['p', 'e']) await page.keyboard.press(`${MOD}+${key}`)
    await expect.soft(quick).toHaveCount(0)
    await backup.getByRole('button', { name: 'Cancel' }).click()
    await expect(backup).toHaveCount(0)
    await expect.soft(page).toHaveURL(/schema=public$/)

    // With nothing over the page, they work.
    await page.keyboard.press(`${MOD}+e`)
    await expect(page).toHaveURL(/schema=public&tab=sql$/)
  })
})

test.describe('New from Classic', () => {
  test('puts its statement in the SQL tab after what was written there, and stops no Go', async ({
    page,
  }) => {
    const name = `from_new_${run}`
    await openClassic(page, 'Server (root)')
    await visit(page, 'server?tab=sql')
    await editor(page).click()
    await page.keyboard.insertText('SELECT SLEEP(20);')
    await page.keyboard.press(`Shift+${MOD}+Enter`)
    const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
    await expect(cancel).toBeVisible()
    await pages(page, 'Server').getByRole('button', { name: 'New' }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await dialog.getByRole('radio', { name: 'Table' }).check()
    await dialog.getByRole('combobox', { name: 'Database' }).selectOption('depot')
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Open in a SQL editor' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(editor(page)).toContainText('SELECT SLEEP(20);')
    await expect(editor(page)).toContainText(`CREATE TABLE \`depot\`.\`${name}\` (`)
    await expect(cancel).toBeVisible()
    await cancel.click()
  })

  test('opens on Table from the tree’s New under a database the login may make tables in', async ({
    page,
  }) => {
    await openClassic(page, 'Server (root)')
    await treeItem(page, 'depot').focus()
    await page.keyboard.press('ArrowRight')
    // New is under it once the login's lists say a table may be made there.
    await expect(
      tree(page).locator('.classic-treeitem.schema:has(.name:text-is("depot")) + .new'),
    ).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await expect(page.locator('.classic-treeitem.new.level-2:focus')).toHaveCount(1)
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'New' })
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await expect(dialog.getByRole('combobox', { name: 'Database' })).toHaveValue('depot')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    // The top one makes a database, as before.
    await tree(page).getByRole('treeitem', { name: 'New' }).first().click()
    await expect(dialog.getByRole('heading', { name: 'New database' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('asks before the table it made or an import moves the page away from a Go that runs', async ({
    page,
  }) => {
    const name = `moved_${run}`
    const imported = `moved_import_${run}`
    try {
      await openClassic(page, 'Server (root)')
      await visit(page, 'server?tab=sql')
      await editor(page).click()
      await page.keyboard.insertText('SELECT SLEEP(20);')
      await page.keyboard.press(`Shift+${MOD}+Enter`)
      const cancel = page.locator('.bottombar').getByRole('button', { name: 'Cancel' })
      await expect(cancel).toBeVisible()
      const leave = page.getByRole('alertdialog', { name: 'Leave this page?' })

      await pages(page, 'Server').getByRole('button', { name: 'New' }).click()
      const made = page.getByRole('dialog', { name: 'New' })
      await made.getByRole('radio', { name: 'Table' }).check()
      await made.getByRole('combobox', { name: 'Database' }).selectOption('depot')
      await made.getByLabel('Name', { exact: true }).fill(name)
      await made.getByRole('button', { name: 'Review' }).click()
      await made.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(leave).toContainText('A Go runs: it stops')
      await leave.getByRole('button', { name: 'Cancel' }).click()
      await expect(made.getByRole('heading', { name: 'Done' })).toBeVisible()
      await made.getByRole('button', { name: 'Close' }).click()
      await expect(page).toHaveURL(/#server\?tab=sql$/)
      await expect(cancel).toBeVisible()

      await pages(page, 'Server').getByRole('button', { name: 'Import' }).click()
      const imports = page.getByRole('dialog', { name: 'Import SQL' })
      await imports.getByLabel('Database to import into').selectOption('depot')
      await imports.getByLabel('SQL file').setInputFiles({
        name: 'small.sql',
        mimeType: 'application/sql',
        buffer: Buffer.from(`CREATE TABLE ${imported} (id INT PRIMARY KEY);\n`),
      })
      await imports.getByRole('button', { name: 'Check file' }).click()
      await imports.getByLabel('Database name, to confirm').fill('depot')
      await imports.getByRole('button', { name: 'Import', exact: true }).click()
      await page
        .getByRole('alertdialog', { name: 'Import into production?' })
        .getByRole('button', { name: 'Import' })
        .click()
      await expect(imports.getByRole('status').filter({ hasText: 'Imported' })).toBeVisible()
      await expect(leave).toContainText('A Go runs: it stops')
      await leave.getByRole('button', { name: 'Cancel' }).click()
      await imports.getByRole('button', { name: 'Close' }).click()
      await expect(page).toHaveURL(/#server\?tab=sql$/)
      await expect(cancel).toBeVisible()
      await cancel.click()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${name}`)
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${imported}`)
    }
  })

  test('offers the tree’s New under a database only where the login may make a table there; Operations’ New opens on Table', async ({
    page,
  }) => {
    await openClassic(page, 'Shop (tables)')
    const under = tree(page).locator('.classic-treeitem.new.level-2')
    await expect(treeItem(page, 'shop')).toHaveAttribute('aria-expanded', 'true')
    await expect(under).toHaveCount(1)
    await treeItem(page, 'shop').locator('.classic-twisty').click()
    await expect(treeItem(page, 'shop')).toHaveAttribute('aria-expanded', 'false')
    await expect(under).toHaveCount(0)
    // depot: the login reads it, and may make nothing there.
    await treeItem(page, 'depot').locator('.classic-twisty').click()
    await expect(treeItem(page, 'depot')).toHaveAttribute('aria-expanded', 'true')
    await expect(under).toHaveCount(0)

    await openClassic(page, 'Server (root)')
    await visit(page, 'server?schema=depot&tab=operations')
    await page.getByRole('button', { name: 'New…' }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await expect(dialog.getByRole('combobox', { name: 'Database' })).toHaveValue('depot')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('opens the table it made on its Structure without saying first that the server lists no such table', async ({
    page,
  }) => {
    const name = `made_${run}`
    try {
      await openClassic(page, 'Server (root)')
      await page.evaluate(() => {
        const seen: string[] = []
        ;(window as unknown as { seen: string[] }).seen = seen
        new MutationObserver(() => {
          for (const alert of document.querySelectorAll('.classic-page [role=alert]')) {
            if (alert.textContent?.includes('lists no')) seen.push(alert.textContent)
          }
        }).observe(document.body, { subtree: true, childList: true, characterData: true })
      })
      await treeItem(page, 'depot').click()
      await newUnderPlace(page).click()
      const dialog = page.getByRole('dialog', { name: 'New' })
      await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
      await dialog.getByLabel('Name', { exact: true }).fill(name)
      await dialog.getByRole('button', { name: 'Review' }).click()
      await dialog.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
      await expect(dialog.getByRole('status')).toHaveText(
        `The sidebar shows depot, and ${name} is open on its Structure.`,
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(crumbs(page)).toContainText(`Table:${name}`)
      await expect(page.getByRole('table', { name: 'Columns' })).toBeVisible()
      expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual([])
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${name}`)
    }
  })

  test('says so in Done and on its page, with Refresh, where the tables can’t be read again after the table it made; an import later goes where it went', async ({
    page,
  }) => {
    const name = `unread_made_${run}`
    const imported = `unread_import_${run}`
    const unread = '**/api/tables?*'
    try {
      await openClassic(page, 'Server (root)')
      await treeItem(page, 'depot').click()
      await newUnderPlace(page).click()
      const dialog = page.getByRole('dialog', { name: 'New' })
      await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
      await dialog.getByLabel('Name', { exact: true }).fill(name)
      await dialog.getByRole('button', { name: 'Review' }).click()
      await page.route(unread, (route) => route.fulfill({ status: 503, body: 'Away' }))
      await dialog.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
      // Done says what is so: the table was made, and the page can't show it yet.
      await expect(dialog.getByRole('status')).toHaveText(
        `${name} was made in depot, and can’t be shown yet: the server’s tables couldn’t be read again.`,
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(crumbs(page)).toContainText(`Table:${name}`)
      const body = page.locator('.classic-page')
      await expect(page.getByRole('alert').first()).toContainText('The server answered 503.')
      const refresh = body.getByRole('button', { name: 'Refresh', exact: true })
      await expect(refresh).toBeVisible()
      await expect(body).not.toContainText('Loading…')
      // Read again, and refused again: it still says so.
      await refresh.click()
      await expect(refresh).toBeVisible()
      await expect(body).not.toContainText('Loading…')

      // Elsewhere, an import into that database goes there once the server lists it again.
      await treeItem(page, 'shop').click()
      await expect(crumbs(page)).toContainText('Database:shop')
      await page.unroute(unread)
      await pages(page, 'Database').getByRole('button', { name: 'Import' }).click()
      const imports = page.getByRole('dialog', { name: 'Import SQL' })
      await imports.getByLabel('Database to import into').selectOption('depot')
      await imports.getByLabel('SQL file').setInputFiles({
        name: 'small.sql',
        mimeType: 'application/sql',
        buffer: Buffer.from(`CREATE TABLE ${imported} (id INT PRIMARY KEY);\n`),
      })
      await imports.getByRole('button', { name: 'Check file' }).click()
      await imports.getByLabel('Database name, to confirm').fill('depot')
      await imports.getByRole('button', { name: 'Import', exact: true }).click()
      await page
        .getByRole('alertdialog', { name: 'Import into production?' })
        .getByRole('button', { name: 'Import' })
        .click()
      await expect(imports.getByRole('status').filter({ hasText: 'Imported' })).toBeVisible()
      await imports.getByRole('button', { name: 'Close' }).click()
      await expect(page).toHaveURL(/#server\?schema=depot$/)
      const listed = page.getByRole('table', { name: 'Tables and views' })
      await expect(listed.getByRole('link', { name, exact: true })).toBeVisible()
      await expect(listed.getByRole('link', { name: imported, exact: true })).toBeVisible()
    } finally {
      await page.unroute(unread)
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${name}`)
      await query(page, 'server', `DROP TABLE IF EXISTS depot.${imported}`)
    }
  })
})

test.describe('Tabbed view’s tabs through Classic', () => {
  test('closes a table’s tab that a drop made in Classic took', async ({ page }) => {
    const table = `tab_drop_${run}`
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop (pinned)')
      await page.getByRole('button', { name: 'Tabbed view' }).click()
      await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
      await expect(page.getByRole('tab', { name: new RegExp(table) })).toBeVisible()
      await page.getByRole('button', { name: 'Classic view' }).click()
      await pages(page, 'Table').getByRole('link', { name: 'Operations' }).click()
      await page.getByRole('button', { name: 'Drop table…' }).click()
      const drop = page.getByRole('dialog', { name: 'Drop table' })
      await drop.getByRole('button', { name: 'Review' }).click()
      await drop.getByLabel('Name, to confirm').fill(table)
      await drop.getByRole('button', { name: 'Drop', exact: true }).click()
      await expect(drop.getByRole('status')).toContainText('The table is gone.')
      await drop.getByRole('button', { name: 'Close' }).click()
      await page.getByRole('button', { name: 'Tabbed view' }).click()
      await expect(page.getByLabel('Connection', { exact: true })).toContainText('MariaDB')
      await expect(page.getByRole('tab', { name: new RegExp(table) })).toHaveCount(0)
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('keeps its tabs, their SQL and Classic’s staged tables through a switch when the browser keeps nothing', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      }
    })
    await page.goto('/?token=e2e-token')
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await page.getByRole('button', { name: /^posts/ }).click()
    await page.keyboard.press(`${MOD}+e`)
    await page.locator('.tab-body:not([hidden]) .cm-content').click()
    await page.keyboard.insertText('SELECT 42')
    await page.getByRole('button', { name: 'Classic view' }).click()
    await treeItem(page, 'users').click()
    await cell(page, 'public.users', 1, 3).dblclick()
    await page.getByLabel('Edit name').fill('Kept in memory')
    await page.getByLabel('Edit name').press('Enter')
    await page.getByRole('button', { name: 'Tabbed view' }).click()
    await expect(page.getByRole('tab', { name: /posts/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /users/ })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    await page.getByRole('tab', { name: /Query 1/ }).click()
    await expect(page.locator('.tab-body:not([hidden]) .cm-content')).toHaveText('SELECT 42')
  })
})

test.describe('a table’s pages, as reviewed', () => {
  test('names ticked rows by who they are: a new row removed before them leaves the tick on its row', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?schema=shop&table=products')
    await expect(cell(page, 'shop.products', 1, 2)).toHaveText('Pen')
    const rows = await grid(page, 'shop.products').locator('[role=row][aria-rowindex]').count()
    const loaded = rows - 1
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Row', exact: true }).click()
    for (const [i, name] of ['A', 'B', 'C'].entries()) {
      await cell(page, 'shop.products', loaded + i + 1, 2).dblclick()
      await page.getByLabel('Edit name').fill(name)
      await page.getByLabel('Edit name').press('Enter')
    }
    await page.getByLabel('Select row new 2', { exact: true }).check()
    await page.getByRole('button', { name: 'Delete row new 1', exact: true }).click()
    await expect(page.getByLabel('Select row new 1', { exact: true })).toBeChecked()
    await expect(page.getByLabel('Select row new 2', { exact: true })).not.toBeChecked()
    await page
      .locator('.classic-under')
      .getByRole('button', { name: 'Delete', exact: true })
      .click()
    await expect(cell(page, 'shop.products', loaded + 1, 2)).toHaveText('C')
    await expect(page.getByLabel('Select every row on this page')).toBeVisible()
    await page.getByRole('button', { name: 'Discard' }).click()
  })

  test('leaves to the database a key with a default of any kind when a row is copied, and says so of a key it keeps', async ({
    page,
  }) => {
    const pg = `copy_uuid_${run}`
    const maria = `copy_uuid_${run}`
    await query(
      page,
      'main',
      `CREATE TABLE public.${pg} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text)`,
    )
    await query(page, 'main', `INSERT INTO public.${pg} (name) VALUES ('Ada')`)
    await query(
      page,
      'server',
      `CREATE TABLE shop.${maria} (id CHAR(36) PRIMARY KEY DEFAULT (uuid()), name VARCHAR(20))`,
    )
    await query(page, 'server', `INSERT INTO shop.${maria} (name) VALUES ('Ada')`)
    try {
      for (const [label, hash, gridName] of [
        ['Blog', `main?schema=public&table=${pg}`, `public.${pg}`],
        ['Shop (pinned)', `shop-pin?schema=shop&table=${maria}`, `shop.${maria}`],
      ] as const) {
        await openClassic(page, label)
        await visit(page, hash)
        await expect(cell(page, gridName, 1, 2)).toHaveText('Ada')
        await page.getByRole('button', { name: 'Copy row 1', exact: true }).click()
        await expect(cell(page, gridName, 2, 1)).toHaveText('DEFAULT')
        await page.getByRole('button', { name: 'Commit', exact: true }).click()
        await page
          .getByRole('alertdialog')
          .getByRole('button', { name: /^Commit/ })
          .click()
        await expect(page.getByRole('alertdialog')).toHaveCount(0)
        await expect(page.getByText(/^Rows 1–2/)).toBeVisible()
      }

      // A key with no default is copied as it is: said at once, and the commit that fails on it
      // keeps its dialog, says why, and writes nothing.
      await visit(page, 'shop-pin?schema=shop&table=customers')
      await expect(cell(page, 'shop.customers', 1, 2)).toHaveText('Ada')
      await page.getByRole('button', { name: 'Copy row 1', exact: true }).click()
      await expect(page.getByRole('status').filter({ hasText: 'primary key' })).toContainText(
        'The copy keeps id, its primary key, which has no default: change it before Commit.',
      )
      await page.getByRole('button', { name: 'Commit', exact: true }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Commit changes?' })
      await dialog.getByRole('button', { name: 'Commit' }).click()
      await expect(dialog.getByRole('alert')).toContainText(/Duplicate/i)
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await page.getByRole('button', { name: 'Discard' }).click()
      expect((await query(page, 'server', 'SELECT COUNT(*) FROM shop.customers')).rows).toEqual([
        ['2'],
      ])
    } finally {
      await query(page, 'main', `DROP TABLE IF EXISTS public.${pg}`)
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${maria}`)
    }
  })

  test('edits a table with a composite key and NULLs: a cell set to NULL, a copy, a delete', async ({
    page,
  }) => {
    const table = `pairs_${run}`
    await query(
      page,
      'main',
      `CREATE TABLE public.${table} (a integer, b text, note text, PRIMARY KEY (a, b))`,
    )
    await query(page, 'main', `INSERT INTO public.${table} VALUES (1, 'x', NULL), (1, 'y', 'kept')`)
    try {
      await openClassic(page, 'Blog')
      await visit(page, `main?schema=public&table=${table}`)
      await expect(cell(page, `public.${table}`, 1, 3)).toHaveText('NULL')
      await cell(page, `public.${table}`, 2, 3).click()
      await page.keyboard.press(`${MOD}+Backspace`)
      await page.getByRole('button', { name: 'Delete row 1', exact: true }).click()
      await page.getByRole('button', { name: 'Commit', exact: true }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Commit changes?' })
      await expect(dialog.locator('pre')).toHaveText(
        `DELETE FROM "public"."${table}" WHERE "a" = '1' AND "b" = 'x';\nUPDATE "public"."${table}" SET "note" = NULL WHERE "a" = '1' AND "b" = 'y';`,
      )
      await dialog.getByRole('button', { name: 'Commit' }).click()
      await expect(dialog).toHaveCount(0)
      expect((await query(page, 'main', `SELECT a, b, note FROM public.${table}`)).rows).toEqual([
        ['1', 'y', null],
      ])
    } finally {
      await query(page, 'main', `DROP TABLE IF EXISTS public.${table}`)
    }
  })

  test('shows an address’s table the server doesn’t list as a page of its own: a way up, Refresh, nothing to write, no rows asked for', async ({
    page,
  }) => {
    const table = `later_${run}`
    const asked: string[] = []
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (path === '/api/rows' || path === '/api/table') asked.push(path)
    })
    await openClassic(page, 'Shop (pinned)')
    await visit(page, `shop-pin?schema=shop&table=${table}`)
    await expect(page.getByRole('alert')).toContainText(
      `The server lists no table ${table} in database shop.`,
    )
    await expect(pages(page, 'Table')).toHaveCount(0)
    await expect(page.getByRole('grid')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Drop|Empty/ })).toHaveCount(0)
    expect(asked).toEqual([])
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    try {
      await page.getByRole('button', { name: 'Refresh', exact: true }).last().click()
      await expect(grid(page, `shop.${table}`)).toBeVisible()
      await expect(pages(page, 'Table').getByRole('link', { name: 'Browse' })).toBeVisible()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('goes Back to a dropped table’s page as one the server doesn’t list, and Forward again', async ({
    page,
  }) => {
    const table = `back_drop_${run}`
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Shop (pinned)')
      await treeItem(page, 'shop').click()
      await page.getByRole('link', { name: table, exact: true }).click()
      await pages(page, 'Table').getByRole('link', { name: 'Structure' }).click()
      await pages(page, 'Table').getByRole('link', { name: 'Operations' }).click()
      await page.getByRole('button', { name: 'Drop table…' }).click()
      const drop = page.getByRole('dialog', { name: 'Drop table' })
      await drop.getByRole('button', { name: 'Review' }).click()
      await drop.getByLabel('Name, to confirm').fill(table)
      await drop.getByRole('button', { name: 'Drop', exact: true }).click()
      await drop.getByRole('button', { name: 'Close' }).click()
      await expect(page).toHaveURL(/#shop-pin\?schema=shop$/)
      await page.goBack()
      await expect(page).toHaveURL(new RegExp(`table=${table}&tab=structure$`))
      await expect(page.getByRole('alert')).toContainText(`The server lists no table ${table}`)
      await expect(pages(page, 'Table')).toHaveCount(0)
      await page.goForward()
      await expect(page.getByRole('table', { name: 'Tables and views' })).toBeVisible()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('says an empty table has no rows, lines a view’s Drop up with the tables’, and gives Browse’s controls a cell', async ({
    page,
  }) => {
    const table = `empty_${run}`
    const view = `view_${run}`
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    await query(page, 'server', `CREATE VIEW shop.${view} AS SELECT * FROM shop.customers`)
    try {
      await openClassic(page, 'Shop (pinned)')
      await treeItem(page, 'shop').click()
      const listed = page.getByRole('table', { name: 'Tables and views' })
      const x = async (name: string) =>
        (await listed.getByRole('button', { name, exact: true }).boundingBox())!.x
      expect(await x(`Drop ${view}`)).toBeCloseTo(await x(`Drop ${table}`), 0)
      await page.getByRole('link', { name: table, exact: true }).click()
      await expect(page.locator('.classic-rows')).toHaveText(/^No rows( · \d+ ms)?$/)
      await visit(page, 'shop-pin?schema=shop&table=customers')
      await expect(cell(page, 'shop.customers', 1, 2)).toHaveText('Ada')
      expect(
        await grid(page, 'shop.customers')
          .locator('[role=row] > :not([role=gridcell], [role=columnheader])')
          .count(),
      ).toBe(0)
    } finally {
      await query(page, 'server', `DROP VIEW IF EXISTS shop.${view}`)
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('says which columns of its primary key a copy leaves to a default every copy takes, and which it keeps', async ({
    page,
  }) => {
    const table = `tenants_${run}`
    await query(
      page,
      'main',
      `CREATE TABLE public.${table} (tenant integer NOT NULL DEFAULT 1, id integer NOT NULL, name text, PRIMARY KEY (tenant, id))`,
    )
    await query(page, 'main', `INSERT INTO public.${table} VALUES (7, 1, 'Ada')`)
    try {
      await openClassic(page, 'Blog')
      await visit(page, `main?schema=public&table=${table}`)
      await expect(cell(page, `public.${table}`, 1, 3)).toHaveText('Ada')
      await page.getByRole('button', { name: 'Copy row 1', exact: true }).click()
      await expect(page.getByRole('status').filter({ hasText: 'primary key' })).toHaveText(
        'The copy keeps id, a column of its primary key, which has no default: change it before Commit. It leaves tenant, a column of its primary key, to its default (1), which every copy takes: change it before Commit where the copy needs another.',
      )
      await expect(cell(page, `public.${table}`, 2, 1)).toHaveText('DEFAULT')
      await expect(cell(page, `public.${table}`, 2, 2)).toHaveText('1')
      await page.getByRole('button', { name: 'Discard' }).click()
    } finally {
      await query(page, 'main', `DROP TABLE IF EXISTS public.${table}`)
    }
  })

  test('shows a table’s page as loading, with no tabs, until the server has said what it lists', async ({
    page,
  }) => {
    const table = `unread_${run}`
    await openClassic(page, 'Shop (pinned)')
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/api/tables?*', async (route) => {
      await held
      await route.continue()
    })
    // A page loaded anew, as from a link elsewhere: a move of the hash alone reads nothing again.
    await page.goto('about:blank')
    await page.goto(`${CLASSIC}/#shop-pin?schema=shop&table=${table}`)
    await expect(page.locator('.classic-page')).toContainText('Loading…')
    await expect(pages(page, 'Table')).toHaveCount(0)
    release()
    await expect(page.getByRole('alert')).toContainText(`The server lists no table ${table}`)
    await expect(pages(page, 'Table')).toHaveCount(0)
  })

  test('names a page by what it shows, for a page the server doesn’t list too', async ({
    page,
  }) => {
    const table = `named_${run}`
    await openClassic(page, 'Shop (pinned)')
    await visit(page, `shop-pin?schema=shop&table=${table}&tab=structure`)
    await expect(page.getByRole('alert')).toContainText(`The server lists no table ${table}`)
    await expect(page.locator('.classic-page h1')).toHaveText(`Structure · Table ${table}`)
    await expect(page.locator('.classic-page')).toHaveAccessibleName(`Structure: ${table}`)
    await visit(page, 'shop-pin?schema=shop&table=customers')
    await expect(page.locator('.classic-page h1')).toHaveText('Browse · Table customers')
  })

  test('keeps the focus on the page when its Refresh finds the table it didn’t list', async ({
    page,
  }) => {
    const table = `refocus_${run}`
    await openClassic(page, 'Shop (pinned)')
    await visit(page, `shop-pin?schema=shop&table=${table}`)
    await expect(page.getByRole('alert')).toContainText(`The server lists no table ${table}`)
    await query(page, 'server', `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    try {
      await page
        .locator('.classic-page')
        .getByRole('button', { name: 'Refresh', exact: true })
        .click()
      await expect(grid(page, `shop.${table}`)).toBeVisible()
      await expect(page.locator('.classic-page')).toBeFocused()
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('puts the focus on the page after Back from its SQL tab, whose editor had it, to another of its tabs', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?schema=public&table=users')
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    await pages(page, 'Table').getByRole('link', { name: 'SQL' }).click()
    await editor(page).click()
    await expect(editor(page)).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(/table=users$/)
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    await expect(page.locator('.classic-page')).toBeFocused()
  })

  test('scrolls nothing sideways on a Structure with generated columns, from 1440 to 768 wide, light and dark, its names and plain types each on one line', async ({
    page,
  }) => {
    const table = `gen_${run}`
    await query(
      page,
      'server',
      `CREATE TABLE shop.${table} (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        price DECIMAL(10,2) NOT NULL DEFAULT 0.00,
        quantity INT NOT NULL DEFAULT 1,
        total DECIMAL(12,2) GENERATED ALWAYS AS (price * quantity) STORED,
        label VARCHAR(120) GENERATED ALWAYS AS (concat_ws('-', id, price, quantity)) VIRTUAL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        status ENUM('draft','published','archived') NOT NULL DEFAULT 'draft' COMMENT 'Where it is'
      )`,
    )
    try {
      await openClassic(page, 'Shop (pinned)')
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        for (const width of [1440, 1280, 1024, 768]) {
          await page.setViewportSize({ width, height: 700 })
          await visit(page, `shop-pin?schema=shop&table=${table}&tab=structure`)
          await expect(page.getByRole('table', { name: 'Columns' })).toContainText('created_at')
          const sideways = await page.evaluate(() => {
            const body = document.querySelector('.classic-page-body')!
            const whole = document.documentElement
            return {
              page: body.scrollWidth - body.clientWidth,
              window: whole.scrollWidth - whole.clientWidth,
            }
          })
          expect.soft(sideways, `${scheme} at ${width}`).toEqual({ page: 0, window: 0 })
          // A name, and a type but an ENUM's values, is one line: it never breaks inside a word.
          const wrapped = await page.getByRole('table', { name: 'Columns' }).evaluate((columns) =>
            [...columns.querySelectorAll('tbody tr')].flatMap((row) => {
              const [, name, type] = [...row.children] as HTMLElement[]
              return [name!, type!]
                .filter((cell) => !/^enum\(/.test(cell.textContent!.trim()))
                .filter((cell) => {
                  const range = document.createRange()
                  range.selectNodeContents(cell.lastChild!)
                  const tops = [...range.getClientRects()].map((rect) => Math.round(rect.top))
                  return new Set(tops).size > 1
                })
                .map((cell) => cell.textContent!.trim())
            }),
          )
          expect.soft(wrapped, `${scheme} at ${width}`).toEqual([])
        }
      }
    } finally {
      await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('reads the rows again at ⌘R from a row’s tick, and the ticks go with the rows they were of', async ({
    page,
  }) => {
    await openClassic(page, 'Blog')
    await visit(page, 'main?schema=public&table=users')
    const tick = page.getByLabel('Select row 1', { exact: true })
    await tick.check()
    await expect(tick).toBeFocused()
    const read = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/rows', {
      timeout: 5_000,
    })
    await page.keyboard.press(`${MOD}+r`)
    await read
    await expect(tick).not.toBeChecked()
    // Its own keys are still its own: a letter or Space on it edits no cell.
    await tick.focus()
    await page.keyboard.press('x')
    await page.keyboard.press('Space')
    await expect(tick).toBeChecked()
    await expect(grid(page, 'public.users').locator('input.cell-editor')).toHaveCount(0)
  })

  test('reads the rows per page the browser keeps once a page, not at each render', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const read = Storage.prototype.getItem
      const counted = window as unknown as { pageSizeReads: number }
      counted.pageSizeReads = 0
      Storage.prototype.getItem = function (this: Storage, key: string) {
        if (key === 'otw-db:classic:rows') counted.pageSizeReads++
        return read.call(this, key)
      }
    })
    await openClassic(page, 'Blog')
    await treeItem(page, 'users').click()
    await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
    await grid(page, 'public.users').getByRole('columnheader').nth(2).click()
    await page.getByRole('button', { name: 'Count' }).click()
    await expect(page.locator('.classic-rows')).toContainText(/ of \d/)
    await cell(page, 'public.users', 2, 2).click()
    expect(
      await page.evaluate(() => (window as unknown as { pageSizeReads: number }).pageSizeReads),
    ).toBe(1)
  })
})

test.describe('Classic’s colors', () => {
  test('read at 4.5:1 or more, each text on its ground, in light and dark', async ({ page }) => {
    const table = `colors_${run}`
    for (const n of ['a', 'b'])
      await query(page, 'server', `CREATE TABLE shop.${table}_${n} (id INT PRIMARY KEY)`)
    try {
      await openClassic(page, 'Blog')
      const low: string[] = []
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await visit(page, 'main?schema=public&table=users')
        await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
        await cell(page, 'public.users', 1, 3).click()
        await page.getByRole('button', { name: 'Delete row 2', exact: true }).click()
        low.push(...(await lowContrast(page, scheme)))
        await page.getByRole('button', { name: 'Discard' }).click()
        await cell(page, 'public.users', 1, 3).dblclick()
        await page.getByLabel('Edit name').fill('Staged')
        await page.getByLabel('Edit name').press('Enter')
        await treeItem(page, 'posts').click()
        await page.getByRole('button', { name: /^Console/ }).click()
        low.push(...(await lowContrast(page, scheme)))
        await page.getByRole('status').filter({ hasText: 'Staged' }).getByRole('link').click()
        await page.getByRole('button', { name: 'Discard' }).click()
      }
      await page.getByRole('button', { name: 'Connections' }).click()
      await page.getByRole('button', { name: 'Shop (few grants)', exact: true }).click()
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await visit(page, 'shop-few?schema=shop')
        await expect(page.getByRole('table', { name: 'Tables and views' })).toBeVisible()
        low.push(...(await lowContrast(page, scheme)))
        await visit(page, 'shop-pin?schema=shop')
        await expect(page.getByRole('button', { name: `Drop ${table}_b` })).toBeVisible()
        await page.getByRole('button', { name: `Drop ${table}_b` }).hover()
        low.push(...(await lowContrast(page, scheme)))
        await visit(page, 'shop-pin?schema=shop&table=nothing_here')
        await expect(page.getByRole('alert')).toBeVisible()
        low.push(...(await lowContrast(page, scheme)))
      }
      expect(low).toEqual([])
    } finally {
      for (const n of ['a', 'b'])
        await query(page, 'server', `DROP TABLE IF EXISTS shop.${table}_${n}`)
    }
  })
})

/**
 * Each text of Classic's own, and of what it shows of the shared grid, whose contrast on the
 * ground it is drawn on (its backgrounds, alpha composited) is under 4.5:1.
 */
function lowContrast(page: Page, scheme: string) {
  return page.evaluate((scheme) => {
    const parse = (text: string): number[] => {
      const rgb = text.match(/rgba?\(([^)]+)\)/)
      if (rgb) {
        const [r, g, b, a = 1] = rgb[1]!
          .split(/[\s,/]+/)
          .filter(Boolean)
          .map(Number)
        return [r!, g!, b!, a]
      }
      const srgb = text.match(/color\(srgb ([^)]+)\)/)
      if (srgb) {
        const [r, g, b, a = 1] = srgb[1]!
          .split(/[\s/]+/)
          .filter(Boolean)
          .map(Number)
        return [r! * 255, g! * 255, b! * 255, a]
      }
      throw new Error(`A color not read: ${text}`)
    }
    const ground = (element: Element) => {
      const layers: number[][] = []
      for (let at: Element | null = element; at; at = at.parentElement) {
        const color = parse(getComputedStyle(at).backgroundColor)
        if (color[3]! > 0) layers.push(color)
        if (color[3]! >= 1) break
      }
      return layers
        .reverse()
        .reduce(
          (under, [r, g, b, a]) => [r, g, b].map((c, i) => c! * a! + under[i]! * (1 - a!)),
          [255, 255, 255],
        )
    }
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((c) => {
        const v = c / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const selectors = [
      '.classic .classic-link',
      '.classic .classic-why',
      '.classic .classic-tab',
      '.classic .classic-treeitem .name',
      '.classic .classic-treeitem .count',
      '.classic .classic-crumb-kind',
      '.classic .classic-crumb-meta',
      '.classic .classic-statement',
      '.classic .classic-rows',
      '.classic .muted',
      '.classic .classic-staged',
      '.classic .classic-staged a',
      '.classic .classic-console-bar span',
      '.classic .console-entry span',
      '.classic .classic-field',
      '.classic .classic-table a',
      '.classic .classic-table th',
      '.classic .classic-table td',
      '.classic .head-cell span',
      '.classic .cell',
      '.classic .cell .null',
      '.classic .changes',
      '.classic .button',
      '.classic .notice',
    ]
    const low: string[] = []
    for (const selector of selectors) {
      for (const element of document.querySelectorAll<HTMLElement>(selector)) {
        if (!element.textContent?.trim() || element.closest('[aria-disabled="true"], :disabled'))
          continue
        const box = element.getBoundingClientRect()
        if (!box.width || !box.height) continue
        const [r, g, b, a] = parse(getComputedStyle(element).color)
        const back = ground(element)
        const fore = [r!, g!, b!].map((c, i) => c * a! + back[i]! * (1 - a!))
        const [hi, lo] = [luminance(fore), luminance(back)].sort((x, y) => y - x)
        const ratio = (hi! + 0.05) / (lo! + 0.05)
        if (ratio < 4.5) {
          low.push(
            `${scheme} ${selector} "${element.textContent.trim().slice(0, 30)}": ${ratio.toFixed(2)}`,
          )
        }
      }
    }
    return [...new Set(low)]
  }, scheme)
}
