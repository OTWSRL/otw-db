import { expect, test, type Locator, type Page, type Request, type Route } from '@playwright/test'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

async function signIn(page: Page) {
  await page.goto('/?token=e2e-token')
  await expect(page.getByRole('list', { name: 'Connections' })).toBeVisible()
}

async function open(page: Page, label: string) {
  await signIn(page)
  await page.getByRole('button', { name: label, exact: true }).click()
  await expect(page.getByLabel('Connection', { exact: true })).toContainText('PostgreSQL 17')
}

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

async function sql(page: Page, text: string) {
  await page.keyboard.press(`${MOD}+e`)
  const editor = page.locator('.tab-body:not([hidden]) .cm-content')
  await editor.click()
  await page.keyboard.insertText(text)
}

test.beforeEach(async ({ page }) => {
  // Tabs are remembered per browser; each test starts with none.
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
})

test('asks to sign in without the token, and lists connections with it', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Sign in to continue' })).toBeVisible()
  await signIn(page)
  const list = page.getByRole('list', { name: 'Connections' })
  // In the order of their names: live, local, main, ops, server, shop, shop-few, shop-modes,
  // shop-pin, shop-ro, shop-tables, trim, trim-one, users-only.
  await expect(list.getByRole('button')).toHaveText([
    /Blog \(read-only\)\s*PostgreSQL · live\s*staging/i,
    /Notes\s*SQLite · local\s*local/i,
    /Blog\s*PostgreSQL · main\s*development/i,
    /Operations\s*PostgreSQL · ops\s*production/i,
    /Server \(root\)\s*MySQL · server\s*production/i,
    /Shop\s*MySQL · shop\s*production/i,
    /Shop \(few grants\)\s*MySQL · shop-few\s*development/i,
    /Shop \(another sql_mode\)\s*MySQL · shop-modes\s*production/i,
    /Shop \(pinned\)\s*MySQL · shop-pin\s*development/i,
    /Shop \(read-only\)\s*MySQL · shop-ro\s*staging/i,
    /Shop \(tables\)\s*MySQL · shop-tables\s*development/i,
    /Trim \(delete only\)\s*MySQL · trim\s*development/i,
    /Trim \(one table\)\s*MySQL · trim-one\s*development/i,
    /Users only\s*MySQL · users-only\s*development/i,
  ])
  await expect(list.getByRole('button', { name: 'Operations' })).toHaveAccessibleDescription(
    'PostgreSQL · ops',
  )
  await expect(list.getByRole('img', { name: 'Read-only' })).toHaveCount(2)
})

test('shows the server and the schema’s tables by kind', async ({ page }) => {
  await open(page, 'Blog')
  await expect(page.getByLabel('Connection', { exact: true })).toContainText(
    /PostgreSQL 17\.\d+\s*:\s*Blog\s*:\s*postgres/,
  )
  await expect(
    page.getByRole('list', { name: 'Tables', exact: true }).getByRole('button'),
  ).toHaveText([/comments/, /posts\s*1\.5K/, /users\s*40/])
  await expect(
    page.getByRole('list', { name: 'Views', exact: true }).getByRole('button'),
  ).toHaveText([/admins/])
  await expect(
    page.getByRole('list', { name: 'Materialized views' }).getByRole('button'),
  ).toHaveText([/post_counts/])
  await page.getByLabel('Schema').selectOption('shop')
  await expect(
    page.getByRole('list', { name: 'Tables', exact: true }).getByRole('button'),
  ).toHaveText([/products/])
  await page.getByLabel('Search for item').fill('prod')
  await expect(
    page.getByRole('list', { name: 'Tables', exact: true }).getByRole('button'),
  ).toHaveCount(1)
})

test('pages through a table, sorts it, and keeps the row numbers going', async ({ page }) => {
  await open(page, 'Blog')
  await page.getByRole('button', { name: /^posts/ }).click()
  await expect(cell(page, 'public.posts', 1, 3)).toHaveText('Post number 1')
  await expect(page.getByText('Rows 1–300 of ~1,500')).toBeVisible()
  await page.getByRole('button', { name: 'Next page' }).click()
  await expect(page.getByText('Rows 301–600 of ~1,500')).toBeVisible()
  await expect(cell(page, 'public.posts', 1, 3)).toHaveText('Post number 301')
  await expect(grid(page, 'public.posts').locator('[aria-rowindex="2"] .number-cell')).toHaveText(
    '301',
  )
  await page.getByRole('button', { name: 'Previous page' }).click()
  await page.getByRole('columnheader', { name: /views/ }).click()
  await page.getByRole('columnheader', { name: /views/ }).click()
  await expect(page.getByRole('columnheader', { name: /views/ })).toHaveAttribute(
    'aria-sort',
    'descending',
  )
  await expect(cell(page, 'public.posts', 1, 5)).toHaveText('10500')
  await page.getByLabel('Rows per page').selectOption('1000')
  await expect(page.getByText('Rows 1–1,000 of ~1,500')).toBeVisible()
})

test('filters with the filter bar, and counts exactly', async ({ page }) => {
  await open(page, 'Blog')
  await page.getByRole('button', { name: /^posts/ }).click()
  await expect(cell(page, 'public.posts', 1, 1)).toHaveText('1')
  await page.keyboard.press(`${MOD}+f`)
  const bar = page.getByRole('form', { name: 'Filters' })
  await bar.getByLabel('Column').selectOption('title')
  await bar.getByLabel('Operator').selectOption('contains')
  await bar.getByLabel('Value').fill('number 14')
  await bar.getByLabel('Value').press('Enter')
  await expect(cell(page, 'public.posts', 1, 3)).toHaveText('Post number 14')
  await page.getByRole('button', { name: 'Add condition' }).click()
  await bar.getByLabel('Column').nth(1).selectOption('views')
  await bar.getByLabel('Operator').nth(1).selectOption('>')
  await bar.getByLabel('Value').nth(1).fill('10000')
  await bar.getByRole('button', { name: 'Apply' }).click()
  await expect(cell(page, 'public.posts', 1, 3)).toHaveText('Post number 1429')
  await page.getByRole('button', { name: 'Count', exact: true }).click()
  // Titles with "number 14" (14, 140–149, 1400–1499) past 10,000 views: posts 1429–1499.
  await expect(page.getByText('Rows 1–71 of 71')).toBeVisible()
  await bar.getByRole('button', { name: 'Clear' }).click()
  await expect(bar).toBeHidden()
  await expect(cell(page, 'public.posts', 1, 3)).toHaveText('Post number 1')
})

test('filters on a column whose name holds two spaces in a row, or starts with one', async ({
  page,
}) => {
  const table = `spaced_${Date.now().toString(36)}`
  const name = `shop.${table}`
  const query = (sql: string) =>
    page.request.post('/api/query', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'shop', sql },
    })
  await signIn(page)
  const made = await query(
    `CREATE TABLE ${name} (id INT PRIMARY KEY, \`a  b\` INT, \` lead\` VARCHAR(20))`,
  )
  expect(made.ok(), await made.text()).toBe(true)
  try {
    const filled = await query(`INSERT INTO ${name} VALUES (1, 10, 'first'), (2, 20, 'second')`)
    expect(filled.ok(), await filled.text()).toBe(true)
    await page.getByRole('button', { name: 'Shop', exact: true }).click()
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, name, 2, 1)).toHaveText('2')
    await page.keyboard.press(`${MOD}+f`)
    const bar = page.getByRole('form', { name: 'Filters' })
    /** Applies the bar, and says what the server answered for the rows. */
    const apply = async () => {
      const rows = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/rows')
      await bar.getByLabel('Value').press('Enter')
      const answer = await rows
      expect(answer.ok(), await answer.text()).toBe(true)
    }
    // Chosen as a person sees them: a browser shows a name's spaces run together.
    await bar.getByLabel('Column').selectOption({ label: 'a b' })
    await bar.getByLabel('Operator').selectOption('=')
    await bar.getByLabel('Value').fill('20')
    await apply()
    await expect(cell(page, name, 1, 1)).toHaveText('2')
    await expect(cell(page, name, 2, 1)).toHaveCount(0)
    await bar.getByLabel('Column').selectOption({ label: 'lead' })
    await bar.getByLabel('Value').fill('first')
    await apply()
    await expect(cell(page, name, 1, 1)).toHaveText('1')
    await expect(cell(page, name, 2, 1)).toHaveCount(0)
  } finally {
    expect((await query(`DROP TABLE IF EXISTS ${name}`)).ok()).toBe(true)
  }
})

test('shows a table’s structure: columns, indexes, keys and checks', async ({ page }) => {
  await open(page, 'Blog')
  await page.getByRole('button', { name: /^posts/ }).click()
  await page.getByRole('button', { name: 'Structure' }).click()
  const columns = page.getByRole('table', { name: 'Columns' })
  await expect(columns.getByRole('row').nth(1)).toContainText(/1\s*id\s*integer\s*NO/)
  await expect(columns.getByRole('img', { name: 'Primary key' })).toHaveCount(1)
  await expect(page.getByRole('table', { name: 'Indexes' })).toContainText(
    'CREATE INDEX posts_author ON public.posts USING btree (author)',
  )
  await expect(page.getByRole('table', { name: 'Foreign keys' })).toContainText(
    'FOREIGN KEY (author) REFERENCES users(id)',
  )
  await expect(page.getByRole('table', { name: 'Checks' })).toContainText('CHECK ((views >= 0))')
})

test('moves through the grid with the keys, and shows the row whole in the panel', async ({
  page,
}) => {
  await open(page, 'Blog')
  await page.getByRole('button', { name: /^posts/ }).click()
  await cell(page, 'public.posts', 1, 4).click()
  await page.keyboard.press('ArrowDown')
  await expect(cell(page, 'public.posts', 2, 4)).toHaveAttribute('aria-selected', 'true')
  await expect(cell(page, 'public.posts', 2, 4)).toHaveText('Line one of post 2 …')
  await page.getByRole('button', { name: 'Row panel' }).click()
  const panel = page.getByRole('complementary', { name: 'Row' })
  await expect(panel).toContainText('Line one of post 2\nLine two')
  await expect(panel).toContainText(/meta\s*jsonb\s*NULL/)
})

test('runs the statement at the cursor, or all of them, from the SQL editor', async ({ page }) => {
  await open(page, 'Blog')
  await sql(
    page,
    "SELECT id, email FROM users WHERE id <= 3 ORDER BY id;\nSELECT 'second' AS which",
  )
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 3, 2)).toHaveText('user3@example.com')
  await page.keyboard.press(`Shift+${MOD}+Enter`)
  await expect(page.getByRole('tab', { name: '2 SELECT · 1 row' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(cell(page, 'Result', 1, 1)).toHaveText('second')
  await page.getByRole('tab', { name: '1 SELECT · 3 rows' }).click()
  await expect(cell(page, 'Result', 1, 2)).toHaveText('user1@example.com')
})

test('says under the editor how many statements it holds; Go runs them all, whatever is selected', async ({
  page,
}) => {
  await open(page, 'Blog')
  await page.keyboard.press(`${MOD}+e`)
  const bar = page.getByRole('toolbar', { name: 'Run' })
  await expect(bar).toContainText('No statement')
  await expect(bar.getByRole('button', { name: 'Go', exact: true })).toBeDisabled()
  await expect(bar.getByRole('button', { name: 'Run statement' })).toBeDisabled()
  const editor = page.locator('.tab-body:not([hidden]) .cm-content')
  await editor.click()
  await page.keyboard.insertText('SELECT 1 AS one;\nSELECT 2 AS two;\nSELECT 3 AS three')
  await expect(bar).toContainText('3 statements')
  // The first line selected, the cursor on it: Go runs every statement all the same. A line is
  // reached by a click: no key moves to the top on both a Mac and the others alike.
  const lines = editor.locator('.cm-line')
  await lines.first().click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await bar.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByRole('tab', { name: /^\d/ })).toHaveText([
    '1 SELECT · 1 row',
    '2 SELECT · 1 row',
    '3 SELECT · 1 row',
  ])
  await expect(page.getByRole('tab', { name: '3 SELECT · 1 row' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(cell(page, 'Result', 1, 1)).toHaveText('3')
  await expect(page.getByText(/^3 of 3 ran · [\d,]+ ms$/)).toBeVisible()
  // Run statement runs the one at the cursor: the second line's.
  await lines.nth(1).click()
  await bar.getByRole('button', { name: 'Run statement' }).click()
  await expect(page.getByRole('tab', { name: /^\d/ })).toHaveCount(0)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('2')
})

test('stops at the first statement that fails, shows it, and lists those not run', async ({
  page,
}) => {
  await open(page, 'Blog')
  await sql(page, 'SELECT 1 AS one;\nSELECT * FROM nowhere;\nSELECT 3;\nSELECT 4')
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  const tabs = page.getByRole('tablist', { name: 'Results' }).getByRole('tab')
  await expect(tabs).toHaveText(['1 SELECT · 1 row', '⚠ 2 failed', '3 not run', '4 not run'])
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(tabs.nth(2)).toBeDisabled()
  await expect(tabs.nth(3)).toBeDisabled()
  await expect(page.getByRole('alert')).toContainText(
    'relation "nowhere" does not exist (line 2, column 15)',
  )
  await expect(page.getByText(/^2 of 4 ran · [\d,]+ ms · stopped at 2$/)).toBeVisible()
  await tabs.nth(0).click()
  await expect(cell(page, 'Result', 1, 1)).toHaveText('1')
})

test('says which statement runs while a Go runs, and Cancel stops it and runs no more', async ({
  page,
}) => {
  await open(page, 'Blog')
  await sql(page, 'SELECT 1;\nSELECT pg_sleep(30);\nSELECT 3')
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Running 2 of 3…' })).toBeDisabled()
  await page.getByRole('button', { name: 'Cancel' }).click()
  const tabs = page.getByRole('tablist', { name: 'Results' }).getByRole('tab')
  await expect(tabs).toHaveText(['1 SELECT · 1 row', '⚠ 2 canceled', '3 not run'])
  await expect(page.getByRole('alert')).toContainText('The query was canceled.')
  await expect(page.getByRole('button', { name: 'Go', exact: true })).toBeEnabled()
})

// The editor is CodeMirror, more than half of the app's script. A visit that only browses tables
// must not download it. The splitter that cuts MySQL's statements comes with it, in a small file
// of its own, as the Import SQL dialog uses it too.
test('fetches the SQL editor’s code when the first editor opens, and not before', async ({
  page,
}) => {
  const scripts: string[] = []
  page.on('request', (request) => {
    if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname)
  })
  await open(page, 'Blog')
  await page.getByRole('button', { name: /^users/ }).click()
  await expect(cell(page, 'public.users', 1, 2)).toHaveText('user1@example.com')
  expect(scripts).toHaveLength(1)

  const editor = page.locator('.tab-body:not([hidden]) .cm-content')
  await page.keyboard.press(`${MOD}+e`)
  await expect(editor).toBeVisible()
  expect(scripts).toHaveLength(3)
  expect(scripts.slice(1).sort()).toEqual([
    expect.stringMatching(/\/assets\/Editor-[\w-]+\.js$/),
    expect.stringMatching(/\/assets\/lex-[\w-]+\.js$/),
  ])
  // A second editor has the code already.
  await page.keyboard.press(`${MOD}+e`)
  await expect(editor).toBeVisible()
  expect(scripts).toHaveLength(3)
})

test('says so when the editor’s code can’t be fetched, and tries again when asked', async ({
  page,
}) => {
  await open(page, 'Blog')
  let refuse = true
  await page.route('**/assets/Editor-*.js', (route) => (refuse ? route.abort() : route.continue()))
  await page.keyboard.press(`${MOD}+e`)
  const failed = page.getByRole('alert').filter({ hasText: 'The editor didn’t load.' })
  await expect(failed).toBeVisible()
  refuse = false
  await failed.getByRole('button', { name: 'Try again' }).click()
  const editor = page.locator('.tab-body:not([hidden]) .cm-content')
  await editor.click()
  await page.keyboard.insertText('SELECT 7 AS seven')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('7')
})

test('shows where a statement went wrong', async ({ page }) => {
  await open(page, 'Blog')
  await sql(page, 'SELECT 1;\n\nSELECT *\n  FROM nowhere')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(page.getByRole('alert')).toContainText(
    'relation "nowhere" does not exist (line 4, column 8)',
  )
  await expect(page.getByRole('alert')).toContainText('SQLSTATE 42P01')
})

test('keeps Go and the summary in view after a Go of many statements: the result tabs scroll', async ({
  page,
}) => {
  await open(page, 'Blog')
  await sql(
    page,
    Array.from({ length: 40 }, (_, i) => `SELECT ${i} AS statement_number_${i}`).join(';\n'),
  )
  const bar = page.getByRole('toolbar', { name: 'Run' })
  await bar.getByRole('button', { name: 'Go', exact: true }).click()
  const summary = page.locator('.results-summary')
  await expect(summary).toHaveText(/^40 of 40 ran · [\d,]+ ms$/)
  const tabs = page.getByRole('tablist', { name: 'Results' })
  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 760 })
    const inView = async (locator: Locator) => {
      const box = (await locator.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width)
    }
    await inView(bar.getByRole('button', { name: 'Go', exact: true }))
    await inView(bar.getByRole('button', { name: 'Run statement' }))
    await inView(bar.getByText('40 statements'))
    await inView(summary)
    // The last tab is past the edge until the tabs are scrolled, as a wheel or a trackpad does.
    const last = tabs.getByRole('tab', { name: /^40 SELECT/ })
    await tabs.hover()
    await page.mouse.wheel(20_000, 0)
    await expect
      .poll(async () => {
        const box = (await last.boundingBox())!
        return box.x >= 0 && box.x + box.width <= width
      })
      .toBe(true)
    await last.click()
    await expect(last).toHaveAttribute('aria-selected', 'true')
    await expect(cell(page, 'Result', 1, 1)).toHaveText('39')
    await tabs.evaluate((el) => el.scrollTo({ left: 0 }))
  }
})

test('keeps the focus in the bar while a Go started from the keyboard runs, and says when it starts and ends', async ({
  page,
}) => {
  await open(page, 'Blog')
  await sql(page, 'SELECT pg_sleep(1);\nSELECT pg_sleep(1);\nSELECT 3 AS three')
  const bar = page.getByRole('toolbar', { name: 'Run' })
  const go = bar.getByRole('button', { name: 'Go', exact: true })
  /** What the focused element says, where it is in the editor's bar. */
  const focusedInBar = () =>
    page.evaluate(() => {
      const focused = document.activeElement
      const bar = focused?.closest('[role=toolbar]')
      return bar?.getAttribute('aria-label') === 'Run' ? focused!.textContent : null
    })
  await go.focus()
  await page.keyboard.press('Enter')
  const live = page.locator('.tab-body:not([hidden]) .bottombar [aria-live]')
  await expect(live).toHaveText('Running 3 statements…')
  await expect(bar.getByRole('button', { name: /^Running \d of 3…$/ })).toBeDisabled()
  expect(await focusedInBar()).toMatch(/^Running \d of 3…$/)
  await expect(live).toHaveText(/^Done: 3 of 3 ran · [\d,]+ ms$/)
  await expect(go).toBeEnabled()
  expect(await focusedInBar()).toMatch(/^Go/)
  // The focus is where it was: Enter runs it all again.
  await page.keyboard.press('Enter')
  await expect(live).toHaveText('Running 3 statements…')
  await expect(live).toHaveText(/^Done: 3 of 3 ran/)
})

test('says what stopped a read viewer’s Go between two statements: Cancel, before statement 4', async ({
  page,
}) => {
  await open(page, 'Blog (read-only)')
  // The third statement's answer is held until Cancel is clicked: the run stops before the fourth.
  let answers = 0
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/api/query', async (route) => {
    answers += 1
    const response = await route.fetch()
    if (answers === 3) await held
    await route.fulfill({ response })
  })
  await sql(page, Array.from({ length: 5 }, (_, i) => `SELECT ${i + 1} AS n`).join(';\n'))
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Running 3 of 5…' })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  release()
  const tabs = page.getByRole('tablist', { name: 'Results' }).getByRole('tab')
  await expect(tabs).toHaveText([
    '1 SELECT · 1 row',
    '2 SELECT · 1 row',
    '3 SELECT · 1 row',
    '4 not run',
    '5 not run',
  ])
  await expect(page.getByText('Canceled before statement 4.')).toBeVisible()
  await expect(page.getByText(/^3 of 5 ran · [\d,]+ ms · stopped at 4$/)).toBeVisible()
})

test('shows a Go refused in the browser alone, and the empty results’ hint with this keyboard’s keys', async ({
  page,
}) => {
  await open(page, 'Blog')
  await page.keyboard.press(`${MOD}+e`)
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform))
  const hint = mac
    ? 'Results show here. ⌘↵ runs the statement at the cursor, ⇧⌘↵ all of them.'
    : 'Results show here. Ctrl+Enter runs the statement at the cursor, Shift+Ctrl+Enter all of them.'
  await expect(page.getByText(hint)).toBeVisible()
  const editor = page.locator('.tab-body:not([hidden]) .cm-content')
  await editor.click()
  await page.keyboard.insertText(Array(1_001).fill('SELECT 1').join(';\n'))
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText(
    'A Go runs 1,000 statements at most: Import SQL runs more.',
  )
  await expect(page.getByText('Results show here.', { exact: false })).toBeHidden()
})

test('cancels a running statement', async ({ page }) => {
  await open(page, 'Blog')
  await sql(page, 'SELECT pg_sleep(30)')
  await page.keyboard.press(`${MOD}+Enter`)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('alert')).toContainText('The query was canceled.')
})

test('a read-only connection refuses writes', async ({ page }) => {
  await open(page, 'Blog (read-only)')
  await expect(page.getByLabel('Connection', { exact: true })).toContainText('read-only')
  await sql(page, "UPDATE users SET name = 'x' WHERE id = 1")
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(page.getByRole('alert')).toContainText(
    'This connection is read-only: Read access runs SELECT, WITH, VALUES, TABLE, SHOW and EXPLAIN, not UPDATE.',
  )
})

test('runs a Go on one session: a transaction it leaves open is committed, and it says so', async ({
  page,
}) => {
  await open(page, 'Blog')
  await sql(
    page,
    'BEGIN;\nCREATE TABLE public.otw_e2e_kept (a int);\nINSERT INTO public.otw_e2e_kept VALUES (1)',
  )
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByText('The statements left a transaction open: committed.')).toBeVisible()
  await page
    .locator('.tab-body:not([hidden]) .cm-content')
    .fill('SELECT count(*) AS n FROM public.otw_e2e_kept;\nDROP TABLE public.otw_e2e_kept')
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByRole('tablist', { name: 'Results' }).getByRole('tab')).toHaveText([
    '1 SELECT · 1 row',
    '2 DROP',
  ])
  await expect(page.getByText(/left a transaction open/)).toBeHidden()
})

test('stops a Go whose editor is closed, and rolls back what it left open', async ({ page }) => {
  await open(page, 'Blog')
  await sql(page, 'BEGIN;\nCREATE TABLE public.otw_e2e_closed (a int);\nSELECT pg_sleep(2)')
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Running 3 of 3…' })).toBeVisible()
  await page.getByRole('button', { name: 'Close Query 1' }).click()
  // Past the sleep: a run left going would have ended and committed by now.
  await page.waitForTimeout(3_000)
  await sql(page, "SELECT to_regclass('public.otw_e2e_closed') IS NULL AS gone")
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('t')
})

test('rolls back what a Go left open when a statement of it fails', async ({ page }) => {
  await open(page, 'Blog')
  await sql(page, 'BEGIN;\nCREATE TABLE public.otw_e2e_gone (a int);\nSELECT * FROM nowhere')
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  await expect(
    page.getByText(
      'The statements left a transaction open: rolled back, since they didn’t all run.',
    ),
  ).toBeVisible()
  await page
    .locator('.tab-body:not([hidden]) .cm-content')
    .fill("SELECT to_regclass('public.otw_e2e_gone') IS NULL AS gone")
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('t')
})

test('asks once before a Go on production, saying how many of its statements may change it', async ({
  page,
}) => {
  await open(page, 'Operations')
  await sql(
    page,
    "SELECT 1;\nUPDATE shop.products SET price = price WHERE name = 'Pen';\nDELETE FROM shop.products WHERE false",
  )
  await page.getByRole('button', { name: 'Go', exact: true }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Run on production?' })
  await expect(dialog).toContainText('2 of these 3 statements may change it:')
  await expect(dialog.locator('pre')).toHaveText(
    "UPDATE shop.products SET price = price WHERE name = 'Pen';\n\nDELETE FROM shop.products WHERE false",
  )
  await dialog.getByRole('button', { name: 'Run' }).click()
  await expect(page.getByRole('alertdialog')).toBeHidden()
  await expect(page.getByRole('tablist', { name: 'Results' }).getByRole('tab')).toHaveText([
    '1 SELECT · 1 row',
    '2 UPDATE · 1 affected',
    '3 DELETE · 0 affected',
  ])
})

test('asks before a write on production, and runs it only when told', async ({ page }) => {
  await open(page, 'Operations')
  await sql(page, "UPDATE shop.products SET price = price WHERE name = 'Pen'")
  await page.keyboard.press(`${MOD}+Enter`)
  const dialog = page.getByRole('alertdialog', { name: 'Run on production?' })
  await expect(dialog).toContainText("UPDATE shop.products SET price = price WHERE name = 'Pen'")
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('status')).toBeHidden()
  await page.keyboard.press(`${MOD}+Enter`)
  await page.getByRole('alertdialog').getByRole('button', { name: 'Run' }).click()
  await expect(page.getByRole('status')).toContainText('UPDATE · 1 rows affected')
})

test('opens any table with ⌘P, and closes tabs with ⌥W', async ({ page }) => {
  await open(page, 'Blog')
  await page.keyboard.press(`${MOD}+p`)
  await page.getByLabel('Table name').fill('cmts')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: /comments/ })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Alt+w')
  await expect(page.getByRole('tab')).toHaveCount(0)
})

// React calls whatever an effect returns as its cleanup: the console's scroll once returned
// scrollIntoView()'s promise (Chrome's, since scroll methods return one), and the app fell over.
test('opens and closes the console, which lists every statement run', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  await open(page, 'Blog')
  await sql(page, 'SELECT 42 AS answer')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('42')
  await page.getByRole('button', { name: 'Console' }).click()
  const log = page.getByRole('log', { name: 'Console' })
  await expect(log).toContainText('SELECT 42 AS answer')
  await page.locator('.tab-body:not([hidden]) .cm-content').fill('SELECT 43 AS answer')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(log.locator('.console-entry')).toHaveCount(2)
  await page.getByRole('button', { name: 'Console' }).click()
  await expect(log).toBeHidden()
  await expect(page.getByLabel('Connection', { exact: true })).toBeVisible()
  expect(failures).toEqual([])
})

test('keeps the history of statements run, and its tabs across a reload', async ({ page }) => {
  await open(page, 'Blog')
  await sql(page, 'SELECT 42 AS answer')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('42')
  await page.getByRole('button', { name: /^posts/ }).click()
  await page.reload()
  await expect(page.getByRole('tab')).toHaveText([/Query 1/, /posts/])
  await page.getByRole('button', { name: 'History' }).click()
  await page
    .getByRole('list', { name: 'History' })
    .getByRole('button', { name: /SELECT 42 AS answer/ })
    .click()
  await expect(page.getByRole('tab', { name: /Query 2/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.tab-body:not([hidden]) .cm-content')).toHaveText(
    'SELECT 42 AS answer',
  )
})

test.describe('editing', () => {
  async function openTable(page: Page, schema: string, table: string) {
    if (schema !== 'public') await page.getByLabel('Schema').selectOption(schema)
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, `${schema}.${table}`, 1, 1)).not.toBeEmpty()
  }

  async function editCell(
    page: Page,
    gridName: string,
    row: number,
    col: number,
    column: string,
    value: string,
  ) {
    await cell(page, gridName, row, col).dblclick()
    await page.getByLabel(`Edit ${column}`).fill(value)
    await page.getByLabel(`Edit ${column}`).press('Enter')
  }

  test('edits a cell, shows the SQL with ⌘S, and commits it', async ({ page }) => {
    await open(page, 'Blog')
    await openTable(page, 'public', 'users')
    await editCell(page, 'public.users', 1, 3, 'name', 'Ada')
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('Ada')
    await expect(cell(page, 'public.users', 1, 3)).toHaveClass(/changed/)
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    await page.keyboard.press(`${MOD}+s`)
    const dialog = page.getByRole('alertdialog', { name: 'Commit changes?' })
    await expect(dialog.locator('pre')).toHaveText(
      `UPDATE "public"."users" SET "name" = 'Ada' WHERE "id" = '1';`,
    )
    await dialog.getByRole('button', { name: 'Commit' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText('1 change', { exact: true })).toBeHidden()
    await expect(cell(page, 'public.users', 1, 3)).not.toHaveClass(/changed/)
    await page.reload()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('Ada')
    // Back as it was, for the other tests.
    await editCell(page, 'public.users', 1, 3, 'name', 'User 1')
    await page.getByRole('button', { name: 'Commit', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Commit' }).click()
    await expect(cell(page, 'public.users', 1, 3)).toHaveText('User 1')
  })

  test('adds and deletes rows, ⌘Z steps back, and Discard drops what’s left', async ({ page }) => {
    await open(page, 'Blog')
    await openTable(page, 'shop', 'products')
    await page.getByRole('button', { name: 'Row', exact: true }).click()
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="5"]')).toHaveClass(/inserted/)
    await expect(cell(page, 'shop.products', 4, 2)).toHaveText('DEFAULT')
    await editCell(page, 'shop.products', 4, 2, 'name', 'Lamp shade')
    await editCell(page, 'shop.products', 4, 3, 'price', '9.99')
    await cell(page, 'shop.products', 3, 2).click()
    await page.keyboard.press('Delete')
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="4"]')).toHaveClass(/deleted/)
    await expect(page.getByText('2 changes')).toBeVisible()
    await page.keyboard.press(`${MOD}+z`)
    await expect(grid(page, 'shop.products').locator('[aria-rowindex="4"]')).not.toHaveClass(
      /deleted/,
    )
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    await page.keyboard.press('Delete')
    await page.keyboard.press(`${MOD}+s`)
    const dialog = page.getByRole('alertdialog')
    await expect(dialog.locator('pre')).toHaveText(
      `DELETE FROM "shop"."products" WHERE "id" = '3';\nINSERT INTO "shop"."products" ("name", "price") VALUES ('Lamp shade', '9.99');`,
    )
    await dialog.getByRole('button', { name: 'Commit' }).click()
    await expect(cell(page, 'shop.products', 3, 2)).toHaveText('Lamp shade')
    await expect(cell(page, 'shop.products', 3, 1)).toHaveText('4')
    // Put the lamp back: a staged edit, then Discard, then the real change.
    await editCell(page, 'shop.products', 3, 2, 'name', 'Never saved')
    await page.getByRole('button', { name: 'Discard' }).click()
    await expect(cell(page, 'shop.products', 3, 2)).toHaveText('Lamp shade')
    await sql(page, "UPDATE shop.products SET id = 3, name = 'Lamp', price = 30.25 WHERE id = 4")
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(page.getByRole('status')).toContainText('UPDATE · 1 rows affected')
  })

  test('saves nothing when a row changed in the meantime', async ({ page }) => {
    await open(page, 'Blog')
    await openTable(page, 'shop', 'products')
    await editCell(page, 'shop.products', 2, 3, 'price', '99')
    await sql(page, 'UPDATE shop.products SET id = 200 WHERE id = 2')
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(page.getByRole('status')).toContainText('UPDATE · 1 rows affected')
    await page.getByRole('tab', { name: /products/ }).click()
    await page.getByRole('button', { name: 'Commit', exact: true }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByRole('button', { name: 'Commit' }).click()
    await expect(dialog.getByRole('alert')).toContainText(
      'Nothing was saved: its row is gone or its key changed.',
    )
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText('1 change', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Discard' }).click()
    await page.getByRole('tab', { name: /Query/ }).click()
    await page
      .locator('.tab-body:not([hidden]) .cm-content')
      .fill('UPDATE shop.products SET id = 2 WHERE id = 200')
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(page.getByRole('status')).toContainText('UPDATE · 1 rows affected')
  })

  test('offers no editing on a read-only connection or a view', async ({ page }) => {
    await open(page, 'Blog (read-only)')
    await openTable(page, 'public', 'users')
    await expect(page.getByRole('button', { name: 'Row', exact: true })).toBeHidden()
    await cell(page, 'public.users', 1, 3).dblclick()
    await expect(page.getByLabel('Edit name')).toBeHidden()
    await page.getByRole('button', { name: 'Connections' }).click()
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await page.getByRole('button', { name: /^admins/ }).click()
    await expect(page.getByText('Read-only: no primary key')).toBeVisible()
  })
})

test.describe('exporting', () => {
  test('downloads a table, filtered and in order, as CSV', async ({ page }) => {
    await open(page, 'Blog')
    await page.getByRole('button', { name: /^users/ }).click()
    await page.keyboard.press(`${MOD}+f`)
    const bar = page.getByRole('form', { name: 'Filters' })
    await bar.getByLabel('Column').selectOption('id')
    await bar.getByLabel('Operator').selectOption('<=')
    await bar.getByLabel('Value').fill('2')
    await bar.getByLabel('Value').press('Enter')
    await expect(page.getByText('Rows 1–2')).toBeVisible()
    await page.getByRole('button', { name: 'Export' }).click()
    const saved = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'CSV' }).click()
    const file = await saved
    expect(file.suggestedFilename()).toBe('users.csv')
    const text = await new Response(
      (await file.createReadStream()) as unknown as ReadableStream,
    ).text()
    expect(text).toBe(
      'id,email,name,joined,admin\r\n1,user1@example.com,User 1,2026-01-01 09:00:00+00,t\r\n2,user2@example.com,User 2,2026-01-01 09:00:00+00,f\r\n',
    )
  })

  test('downloads a query’s result as JSON', async ({ page }) => {
    await open(page, 'Blog')
    await sql(page, "SELECT 1 AS n, NULL AS nothing, 'x' AS t")
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(cell(page, 'Result', 1, 3)).toHaveText('x')
    await page.getByRole('button', { name: 'Export' }).click()
    const saved = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'JSON' }).click()
    const file = await saved
    const text = await new Response(
      (await file.createReadStream()) as unknown as ReadableStream,
    ).text()
    expect(JSON.parse(text)).toEqual([{ n: '1', nothing: null, t: 'x' }])
  })
})

test('lists a MySQL server’s empty databases in the sidebar, and stays on one that is chosen', async ({
  page,
}) => {
  const run = Date.now().toString(36)
  const vacant = `vacant_${run}`
  const marker = `marker_${run}`
  await signIn(page)
  await page.getByRole('button', { name: 'Shop', exact: true }).click()
  await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
  const query = (sql: string) =>
    page.request.post('/api/query', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'shop', sql },
    })
  const schema = page.getByLabel('Schema')
  /** Refreshes, and waits until the list read again holds `made`, a database made just before. */
  const refreshed = async (made: string) => {
    expect((await query(`CREATE DATABASE ${made}`)).ok()).toBe(true)
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(schema.getByRole('option', { name: made, exact: true })).toBeAttached()
  }
  try {
    await refreshed(vacant)
    await expect(schema).toHaveValue('shop')
    await schema.selectOption(vacant)
    await expect(page.getByRole('list', { name: 'Items' })).toContainText('No tables here.')
    await refreshed(marker)
    await expect(schema).toHaveValue(vacant)
    await expect(page.getByRole('list', { name: 'Items' })).toContainText('No tables here.')
  } finally {
    for (const name of [vacant, marker]) {
      expect((await query(`DROP DATABASE IF EXISTS ${name}`)).ok()).toBe(true)
    }
  }
})

test.describe('the SQL editor on MariaDB', () => {
  async function openMariaDb(page: Page, label: string) {
    await signIn(page)
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
  }

  test('cuts statements as MariaDB reads them: a backslash, backticks and # hold a semicolon', async ({
    page,
  }) => {
    await openMariaDb(page, 'Shop (read-only)')
    await sql(page, "SELECT 'it\\'s; fine' AS a;\nSELECT 2 AS `b;c` # not; here\n;")
    const bar = page.getByRole('toolbar', { name: 'Run' })
    await expect(bar).toContainText('2 statements')
    await bar.getByRole('button', { name: 'Go', exact: true }).click()
    const tabs = page.getByRole('tablist', { name: 'Results' }).getByRole('tab')
    await expect(tabs).toHaveText(['1 SELECT · 1 row', '2 SELECT · 1 row'])
    await expect(grid(page, 'Result').getByRole('columnheader')).toContainText(['b;c'])
    await tabs.first().click()
    await expect(cell(page, 'Result', 1, 1)).toHaveText("it's; fine")
  })

  test('runs a Go on one session: a variable one statement sets reaches the next', async ({
    page,
  }) => {
    await openMariaDb(page, 'Shop')
    await sql(page, 'SET @x := 5;\nSELECT @x AS x')
    await page.getByRole('button', { name: 'Go', exact: true }).click()
    await expect(page.getByRole('tablist', { name: 'Results' }).getByRole('tab')).toHaveText([
      '1 SET',
      '2 SELECT · 1 row',
    ])
    await expect(cell(page, 'Result', 1, 1)).toHaveText('5')
  })

  test('runs each statement of a read viewer’s Go on a session of its own', async ({ page }) => {
    await openMariaDb(page, 'Shop (read-only)')
    await sql(page, 'SELECT @x := 5 AS x;\nSELECT @x AS x')
    await page.getByRole('button', { name: 'Go', exact: true }).click()
    await expect(page.getByRole('tablist', { name: 'Results' }).getByRole('tab')).toHaveText([
      '1 SELECT · 1 row',
      '2 SELECT · 1 row',
    ])
    await expect(cell(page, 'Result', 1, 1)).toHaveText('NULL')
  })

  test('runs the statement under a comment line at the cursor, not the one above it', async ({
    page,
  }) => {
    // This login may not UPDATE: were the statement above run, the server would refuse it.
    await openMariaDb(page, 'Shop (few grants)')
    await sql(
      page,
      "UPDATE customers SET name = 'x' WHERE id = 0;\n# now look at it\nSELECT COUNT(*) AS n FROM customers",
    )
    await page.getByText('# now look at it').click()
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(cell(page, 'Result', 1, 1)).toHaveText(/^\d+$/)
    await expect(page.getByRole('alert')).toBeHidden()
  })

  test('asks before a Go on production of an IF that holds an INSERT', async ({ page }) => {
    await openMariaDb(page, 'Shop')
    await sql(
      page,
      [
        'DELIMITER //',
        "IF 0 THEN INSERT INTO customers VALUES (9, 'via if'); END IF//",
        'DELIMITER ;',
        'SELECT 1',
      ].join('\n'),
    )
    await page.getByRole('button', { name: 'Go', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Run on production?' })
    await expect(dialog).toContainText('1 of these 2 statements may change it:')
    await expect(dialog.locator('pre')).toContainText('IF 0 THEN INSERT INTO customers')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('tablist', { name: 'Results' })).toBeHidden()
  })

  test('runs a procedure written under DELIMITER again from History, as one statement', async ({
    page,
  }) => {
    await openMariaDb(page, 'Shop')
    await sql(
      page,
      [
        'DROP PROCEDURE IF EXISTS otw_e2e_again;',
        'DELIMITER $$',
        'CREATE PROCEDURE otw_e2e_again() BEGIN SELECT 1 AS one; SELECT 2 AS two; END$$',
        'DELIMITER ;',
        'DROP PROCEDURE otw_e2e_again',
      ].join('\n'),
    )
    await page.getByRole('button', { name: 'Go', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Run' }).click()
    await expect(page.getByRole('tablist', { name: 'Results' }).getByRole('tab')).toHaveText([
      '1 DROP',
      '2 CREATE',
      '3 DROP',
    ])
    await page.getByRole('button', { name: 'History' }).click()
    await page
      .getByRole('list', { name: 'History' })
      .getByRole('button', { name: /CREATE PROCEDURE otw_e2e_again/ })
      .click()
    await expect(page.locator('.tab-body:not([hidden]) .cm-content')).toHaveText(
      'DELIMITER $$CREATE PROCEDURE otw_e2e_again() BEGIN SELECT 1 AS one; SELECT 2 AS two; END$$DELIMITER ;',
    )
    const bar = page.getByRole('toolbar', { name: 'Run' })
    await expect(bar).toContainText('1 statement')
    await bar.getByRole('button', { name: 'Go', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Run' }).click()
    await expect(page.getByRole('status')).toContainText('CREATE')
    await expect(page.getByRole('alert')).toBeHidden()
    await page.locator('.tab-body:not([hidden]) .cm-content').fill('DROP PROCEDURE otw_e2e_again')
    await page.keyboard.press(`${MOD}+Enter`)
    await page.getByRole('alertdialog').getByRole('button', { name: 'Run' }).click()
    await expect(page.getByRole('status')).toContainText('DROP')
  })

  test('runs a procedure written under DELIMITER whole', async ({ page }) => {
    await openMariaDb(page, 'Shop')
    await sql(
      page,
      [
        'DELIMITER $$',
        'CREATE PROCEDURE otw_e2e_two()',
        'BEGIN',
        '  SELECT 1 AS one;',
        '  SELECT 2 AS two;',
        'END$$',
        'DELIMITER ;',
        'CALL otw_e2e_two();',
        'DROP PROCEDURE otw_e2e_two',
      ].join('\n'),
    )
    const bar = page.getByRole('toolbar', { name: 'Run' })
    await expect(bar).toContainText('3 statements')
    await bar.getByRole('button', { name: 'Go', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Run on production?' })
    await expect(dialog).toContainText('3 of these 3 statements may change it:')
    await dialog.getByRole('button', { name: 'Run' }).click()
    const tabs = page.getByRole('tablist', { name: 'Results' }).getByRole('tab')
    await expect(tabs).toHaveText(['1 CREATE', '2 CALL · 1 row', '3 DROP'])
    await tabs.nth(1).click()
    await expect(cell(page, 'Result', 1, 1)).toHaveText('1')
  })
})

test.describe('making a database with New', () => {
  /** In every name made, so that a test run again finds none of its databases there. */
  const run = Date.now().toString(36)
  /** The databases a test made, dropped after it. */
  let made: string[] = []

  /** One statement on the server's root connection. */
  const query = (page: Page, sql: string) =>
    page.request.post('/api/query', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'server', sql },
    })

  test.afterEach(async ({ page }) => {
    for (const name of made) {
      expect((await query(page, `DROP DATABASE IF EXISTS \`${name}\``)).ok()).toBe(true)
    }
    made = []
  })

  /** Opens the connection by its label, and answers with what create-options said on opening. */
  async function openServer(page: Page, label = 'Server (root)') {
    await signIn(page)
    const asked = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/create-options')
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
    return (await asked).json() as Promise<{ may: object }>
  }

  /** How many databases of this name the server lists. */
  const listed = async (page: Page, name: string) =>
    (
      await (
        await query(
          page,
          `SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${name}'`,
        )
      ).json()
    ).rows[0][0]

  /** The New dialog, with its form shown. */
  async function newDialog(page: Page) {
    await page.getByRole('button', { name: 'New', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await expect(dialog.getByLabel('Name')).toBeVisible()
    return dialog
  }

  /** The requests the page sends to make something, dry runs and runs alike. */
  const creates = (page: Page) => {
    const sent: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/create') sent.push(request.postData() ?? '')
    })
    return sent
  }

  test('makes a database on production after asking, and the sidebar shows it, empty', async ({
    page,
  }) => {
    const name = `made_${run}`
    made.push(name)
    await openServer(page)
    const dialog = await newDialog(page)
    await expect(dialog.getByRole('heading', { name: 'New database' })).toBeVisible()
    // The server's own collation is chosen, and the others of its set are a choice away.
    await expect(dialog.getByLabel('Collation', { exact: true })).toHaveValue(
      'utf8mb4_uca1400_ai_ci',
    )
    await expect(
      dialog
        .getByLabel('Collation', { exact: true })
        .locator('option', { hasText: 'latin1_swedish_ci' }),
    ).toHaveCount(0)
    await dialog.getByLabel('Show every character set’s collations').check()
    await dialog.getByLabel('Collation', { exact: true }).selectOption('latin1_swedish_ci')
    await dialog.getByLabel('Name').fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()

    // On production the Review asks, in red, as the grid's commit does.
    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    await expect(dialog.getByRole('region', { name: 'Statements' })).toHaveText(
      `CREATE DATABASE \`${name}\` CHARACTER SET latin1 COLLATE latin1_swedish_ci;`,
    )
    await expect(dialog).toContainText('Server (root) is tagged production.')
    const create = dialog.getByRole('button', { name: 'Create', exact: true })
    await expect(create).toHaveClass(/danger/)
    await create.click()

    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText(
      `CREATE DATABASE \`${name}\` CHARACTER SET latin1 COLLATE latin1_swedish_ci;Ran`,
    )
    await expect(dialog.getByRole('status')).toHaveText(`The sidebar shows ${name}, empty.`)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByLabel('Schema')).toHaveValue(name)
    await expect(page.getByRole('list', { name: 'Items' })).toContainText('No tables here.')
    // The focus is back on New, where it was.
    await expect(page.getByRole('button', { name: 'New', exact: true })).toBeFocused()
    const collation = await query(
      page,
      `SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${name}'`,
    )
    expect((await collation.json()).rows).toEqual([['latin1_swedish_ci']])
  })

  test('says the server is likely to refuse a name it has, and shows its refusal', async ({
    page,
  }) => {
    await openServer(page)
    const dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill('shop')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(
      'The server lists a database named "shop" already. The server is likely to refuse it; it decides.',
    )
    await dialog.getByRole('button', { name: 'Create anyway' }).click()
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText(
      "Refused: ERROR 1007 (HY000): Can't create database 'shop'; database exists",
    )
    await expect(dialog.getByRole('status')).toHaveCount(0)
    // The table that was there still is.
    await dialog.getByRole('button', { name: 'Close' }).click()
    await page.getByLabel('Schema').selectOption('shop')
    await expect(page.getByRole('button', { name: /^customers/ })).toBeVisible()
  })

  test('says the outcome is unknown when the run’s answer is lost, and offers no Create again', async ({
    page,
  }) => {
    /** The run reaches the server, which makes the database; what it answered never arrives. */
    const losses: [string, (route: Route) => Promise<void>][] = [
      ['a reset connection', (route) => route.abort('connectionreset')],
      [
        'a proxy’s own answer',
        (route) =>
          route.fulfill({
            status: 504,
            contentType: 'text/html',
            body: '<h1>Gateway Timeout</h1>',
          }),
      ],
    ]
    for (const [how, lose] of losses) {
      const name = `lost_${how.length}_${run}`
      made.push(name)
      await page.unrouteAll()
      await page.route('**/api/create', async (route) => {
        if (!JSON.parse(route.request().postData() ?? '{}').plan) return route.continue()
        await route.fetch()
        await lose(route)
      })
      await openServer(page)
      const dialog = await newDialog(page)
      await dialog.getByLabel('Name').fill(name)
      await dialog.getByRole('button', { name: 'Review' }).click()
      await dialog.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(dialog.getByRole('heading', { name: 'Done' }), how).toBeVisible()
      await expect(dialog.getByRole('status')).toHaveText(
        'The answer was lost: the database may have been made. The sidebar was read again.',
      )
      await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText(
        `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci;In doubt`,
      )
      await expect(dialog.getByRole('button', { name: /^Create/ })).toHaveCount(0)
      await expect(dialog.getByRole('alert')).toHaveCount(0)
      await dialog.getByRole('button', { name: 'Close' }).click()
      // The server made it, and the sidebar, read again, shows it.
      await expect(page.getByLabel('Schema')).toHaveValue(name)
      expect(await listed(page, name)).toBe('1')
    }
  })

  test('reads the sidebar again after a run whose outcome is in doubt', async ({ page }) => {
    const name = `doubt_${run}`
    made.push(name)
    // The server makes it, and its answer says it can't tell: as after a lost connection.
    await page.route('**/api/create', async (route) => {
      if (!JSON.parse(route.request().postData() ?? '{}').plan) return route.continue()
      const response = await route.fetch()
      const { outcomes } = (await response.json()) as { outcomes: { statement: string }[] }
      const error = { errno: 2013, code: 'HY000', message: 'Lost connection to MySQL server' }
      await route.fulfill({
        response,
        json: { outcomes: outcomes.map((o) => ({ ...o, state: 'in-doubt', error })) },
      })
    })
    await openServer(page)
    const dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText(
      'In doubt: whether it ran isn’t known, and MySQL can’t undo it: ERROR 2013 (HY000): Lost connection to MySQL server',
    )
    await expect(dialog.getByRole('status')).toHaveText('The sidebar was read again.')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByLabel('Schema')).toHaveValue(name)
  })

  test('keeps the Review when the server refuses the run before sending it, and Back clears that', async ({
    page,
  }) => {
    const message =
      'Connection "server" has 2 creates running, the most it takes at once. Try again in a moment.'
    await page.route('**/api/create', async (route) => {
      if (!JSON.parse(route.request().postData() ?? '{}').plan) return route.continue()
      await route.fulfill({ status: 409, json: { error: { code: 'create-limit', message } } })
    })
    await openServer(page)
    const dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill(`refused_${run}`)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('alert')).toHaveText(message)
    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeEnabled()
    await dialog.getByRole('button', { name: 'Back' }).click()
    await expect(dialog.getByLabel('Name')).toHaveValue(`refused_${run}`)
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    expect(await listed(page, `refused_${run}`)).toBe('0')
  })

  test('sends nothing when cancelled, from the form or after the Review', async ({ page }) => {
    const sent = creates(page)
    await openServer(page)
    let dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill(`cancelled_${run}`)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill(`cancelled_${run}`)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(sent).toEqual([])
    // A Review asks the server what it would run, and runs nothing; Back and Cancel send no more.
    dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill(`cancelled_${run}`)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Back' }).click()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent.map((body) => JSON.parse(body).dryRun)).toEqual([true])
    expect(await listed(page, `cancelled_${run}`)).toBe('0')
  })

  test('does nothing on Escape or a click outside while it runs, nor once it is done', async ({
    page,
  }) => {
    const name = `held_${run}`
    made.push(name)
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let reached!: () => void
    const running = new Promise<void>((resolve) => (reached = resolve))
    await page.route('**/api/create', async (route) => {
      if (JSON.parse(route.request().postData() ?? '{}').plan) {
        reached()
        await released
      }
      await route.continue()
    })
    await openServer(page)
    const dialog = await newDialog(page)
    await dialog.getByLabel('Name').fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await running
    await expect(dialog.getByRole('button', { name: 'Creating…' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(dialog).toBeVisible()
    // Nothing behind it takes a shortcut meanwhile: no editor opens.
    await page.keyboard.press(`${MOD}+e`)
    // Nor does the browser's Back take it away, and leaving the page asks first.
    await expect(page.goBack({ timeout: 2_000 })).rejects.toThrow(/Timeout/)
    await expect(dialog.getByRole('status', { name: 'Page kept' })).toHaveText(
      'The browser’s Back was held: the statements are on their way, and leaving now would hide what became of them.',
    )
    expect(new URL(page.url()).hash).toBe('#server')
    expect(await warnsOnLeaving(page)).toBe(true)
    release()
    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(dialog).toBeVisible()
    // A database's Done has nothing that leaving would lose: the sidebar shows it.
    expect(await warnsOnLeaving(page)).toBe(false)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByText('Open a table from the sidebar, or')).toBeVisible()
    expect(await listed(page, name)).toBe('1')
  })

  test('isn’t offered to a login that may only read and add rows', async ({ page }) => {
    expect((await openServer(page, 'Shop (few grants)')).may).toEqual({
      database: false,
      user: false,
      table: false,
    })
    await expect(page.getByRole('button', { name: /^customers/ })).toBeVisible()
    await expect(page.getByRole('button', { name: 'New', exact: true })).toHaveCount(0)
  })

  test('asks nothing for a read-only viewer, and offers nothing', async ({ page }) => {
    const asked: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.startsWith('/api/create')) asked.push(pathname)
    })
    await signIn(page)
    await page.getByRole('button', { name: 'Shop (read-only)', exact: true }).click()
    await expect(page.getByRole('button', { name: /^customers/ })).toBeVisible()
    // What the workspace asks as it opens is asked by now: a request made after it has its answer.
    await page.evaluate(() => fetch('/api/connections', { headers: { 'x-db-admin': '1' } }))
    expect(asked).toEqual([])
    await expect(page.getByRole('button', { name: 'New', exact: true })).toHaveCount(0)
  })

  // The dialog and its forms are one file of their own: a visit that makes nothing never
  // downloads it, and New downloads nothing else.
  test('fetches New’s code when it is first opened: one script', async ({ page }) => {
    const scripts: string[] = []
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname)
    })
    await openServer(page)
    await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible()
    expect(scripts).toHaveLength(1)
    let dialog = await newDialog(page)
    expect(scripts).toHaveLength(2)
    expect(scripts[1]).toMatch(/\/assets\/CreateDialog-[\w-]+\.js$/)
    // The User and Table forms are in the same file.
    await dialog.getByRole('radio', { name: 'User' }).check()
    await expect(dialog.getByRole('heading', { name: 'New user' })).toBeVisible()
    await dialog.getByRole('radio', { name: 'Table' }).check()
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    dialog = await newDialog(page)
    await expect(dialog.getByLabel('Name', { exact: true })).toBeVisible()
    expect(scripts).toHaveLength(2)
  })
})

test.describe('making a user with New', () => {
  /** In every name made, so that a test run again finds none of its logins there. */
  const run = Date.now().toString(36)
  /** The logins and databases a test made, dropped after it. */
  let logins: string[] = []
  let databases: string[] = []

  /** One statement on the server's root connection, and its rows. */
  const query = async (page: Page, sql: string) => {
    const response = await page.request.post('/api/query', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'server', sql },
    })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { rows: (string | null)[][] }).rows
  }

  test.afterEach(async ({ page }) => {
    for (const name of logins) {
      for (const [host] of await query(
        page,
        `SELECT Host FROM mysql.user WHERE User = '${name}'`,
      )) {
        await query(page, `DROP USER '${name}'@'${host}'`)
      }
    }
    for (const name of databases) await query(page, `DROP DATABASE IF EXISTS \`${name}\``)
    logins = []
    databases = []
  })

  /** Opens the root connection, and answers with the host the server sees the tool come from. */
  async function openServer(page: Page): Promise<string> {
    await signIn(page)
    await page.getByRole('button', { name: 'Server (root)', exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
    const [[user]] = await query(page, 'SELECT USER()')
    return user!.slice(user!.lastIndexOf('@') + 1)
  }

  /** The New dialog with its User form. */
  async function userDialog(page: Page) {
    await page.getByRole('button', { name: 'New', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await dialog.getByRole('radio', { name: 'User' }).check()
    await expect(dialog.getByRole('heading', { name: 'New user' })).toBeVisible()
    return dialog
  }

  /** Every value the page keeps in its storage and cookies, as one text. */
  const stored = (page: Page) =>
    page.evaluate(async () => {
      const values = [document.cookie]
      for (const storage of [localStorage, sessionStorage]) {
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i)!
          values.push(key, storage.getItem(key) ?? '')
        }
      }
      const databases = (await indexedDB.databases?.()) ?? []
      values.push(...databases.map((d) => d.name ?? ''))
      return values.join('\n')
    })

  /** The bodies of the requests the page sends to make something. */
  const creates = (page: Page) => {
    const sent: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/create') sent.push(request.postData() ?? '')
    })
    return sent
  }

  test('makes a login on production with a password made in the browser, shown once, and kept nowhere', async ({
    page,
  }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    const name = `u_${run}`
    logins.push(name)
    const sent = creates(page)
    const here = await openServer(page)
    const dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    // The host the tool comes from is chosen; the password is made here.
    await expect(dialog.getByRole('radio', { name: `This machine (${here})` })).toBeChecked()
    await expect(
      dialog.getByRole('radio', {
        name: 'Generate one: 24 characters, shown once the login is made',
      }),
    ).toBeChecked()
    await dialog.getByRole('radio', { name: 'Databases the server has' }).check()
    await dialog.getByLabel('Database 1', { exact: true }).selectOption('shop')
    await dialog.getByLabel('Privileges on database 1').selectOption('Read and write rows')
    await dialog.getByRole('button', { name: 'Review' }).click()

    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    const account = `\`${name}\`@\`${here}\``
    await expect(dialog.getByRole('region', { name: 'Statements' })).toHaveText(
      [
        `CREATE USER ${account} IDENTIFIED BY PASSWORD <password>;`,
        "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER');",
        `GRANT SELECT, INSERT, UPDATE, DELETE ON \`shop\`.* TO ${account};`,
      ].join('\n'),
    )
    await expect(dialog.getByRole('status')).toHaveText(
      'MariaDB is sent the password’s mysql_native_password hash, not the password: its logs and replicas get the hash alone.',
    )
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()

    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await expect(
      dialog.getByRole('list', { name: 'Statements run' }).getByRole('listitem'),
    ).toHaveText([
      `CREATE USER ${account} IDENTIFIED BY PASSWORD <password>;Ran`,
      "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER');Ran",
      `GRANT SELECT, INSERT, UPDATE, DELETE ON \`shop\`.* TO ${account};Ran`,
    ])
    const shown = dialog.getByRole('region', { name: 'Password' })
    await expect(shown).toContainText(`The password of ${name}@${here}, shown this once`)
    const password = (await shown.locator('code').textContent())!
    expect(password).toMatch(/^[A-Za-z0-9\-_.~]{24}$/)
    await shown.getByRole('button', { name: 'Copy' }).click()
    await expect(shown.getByRole('status')).toHaveText('Copied.')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(password)

    // While it shows, Escape and a click outside leave it there.
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(shown.locator('code')).toHaveText(password)
    // The password went with the run alone, and nothing in the page's storage has it.
    expect(sent.map((body) => JSON.parse(body).password)).toEqual([undefined, password])
    expect(await stored(page)).not.toContain(password)

    // It is the login's: the server's hash of it is the one it keeps.
    const [[same]] = await query(
      page,
      `SELECT authentication_string = PASSWORD('${password}') FROM mysql.user WHERE User = '${name}' AND Host = '${here}'`,
    )
    expect(same).toBe('1')
    const grants = (await query(page, `SHOW GRANTS FOR '${name}'@'${here}'`)).map(([g]) => g)
    expect(grants).toContain(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON \`shop\`.* TO \`${name}\`@\`${here}\``,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    expect(await stored(page)).not.toContain(password)
  })

  test('keeps the page while Done shows the password, and says to copy it by hand where the browser has no clipboard', async ({
    page,
  }) => {
    const name = `keep_${run}`
    logins.push(name)
    await openServer(page)
    const dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    const shown = dialog.getByRole('region', { name: 'Password' })
    const password = (await shown.locator('code').textContent())!
    expect(password).toMatch(/^[A-Za-z0-9\-_.~]{24}$/)

    // A page that isn't a secure context (http on a LAN address) is given no clipboard.
    await page.evaluate(() =>
      Object.defineProperty(Navigator.prototype, 'clipboard', {
        get: () => undefined,
        configurable: true,
      }),
    )
    await shown.getByRole('button', { name: 'Copy' }).click()
    await expect(shown.getByRole('status')).toHaveText(
      'The browser wouldn’t copy it: select it and copy it.',
    )

    // The browser's Back, as a person presses it, is held, and said; the password stays.
    const kept = dialog.getByRole('status', { name: 'Page kept' })
    await expect(kept).toHaveCount(0)
    await expect(page.goBack({ timeout: 2_000 })).rejects.toThrow(/Timeout/)
    await expect(kept).toHaveText(
      'The browser’s Back was held: leaving now loses the password, shown this once. Copy it first, then Close.',
    )
    await expect(shown.locator('code')).toHaveText(password)
    expect(new URL(page.url()).hash).toBe('#server')
    // A reload, or closing the tab, asks first.
    expect(await warnsOnLeaving(page)).toBe(true)

    // Once Done is closed, nothing is held: Back goes back.
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    expect(await warnsOnLeaving(page)).toBe(false)
    await page.goBack()
    await expect(page.getByRole('list', { name: 'Connections' })).toBeVisible()
  })

  test('says at its field what holds the Review back, and names each warning for a screen reader', async ({
    page,
  }) => {
    await openServer(page)
    const dialog = await userDialog(page)
    const review = dialog.getByRole('button', { name: 'Review' })
    const name = dialog.getByLabel('Name', { exact: true })
    await expect(name).toHaveAccessibleDescription(
      'Another app’s login of this name, at a wider host such as %, loses its connections from this login’s host to this one.',
    )
    await name.fill(`fields_${run}`)
    const anyHost = dialog.getByRole('radio', { name: 'Any host (%)' })
    await anyHost.check()
    await expect(anyHost).toHaveAccessibleDescription(
      'Anyone who reaches the server may sign in as this login, with its password.',
    )

    // A password pasted with a tab in it is refused here, in the server's words.
    await dialog.getByRole('radio', { name: 'Type one' }).check()
    const typed = dialog.getByLabel('New password')
    await typed.fill('abc\tdef-GH1')
    await expect(typed).toHaveValue('abc\tdef-GH1')
    await expect(typed).toHaveAccessibleDescription('The password can’t hold control characters.')
    await expect(typed).toHaveAttribute('aria-invalid', 'true')
    await expect(review).toBeDisabled()
    await typed.fill('abc-def-GH1')
    await expect(typed).toHaveAccessibleDescription('')
    await expect(review).toBeEnabled()

    // A row with nothing ticked says so; moved to another database, it starts again from Read.
    await dialog.getByRole('radio', { name: 'Databases the server has' }).check()
    await expect(dialog.getByLabel('Database 1', { exact: true })).toHaveValue('depot')
    const privileges = dialog.getByLabel('Privileges on database 1')
    await privileges.selectOption('Choose…')
    await expect(dialog.getByRole('group', { name: 'Grant 1' })).toContainText(
      'Nothing is ticked: tick what it may do here, or remove this database.',
    )
    await expect(review).toBeDisabled()
    await dialog.getByLabel('Database 1', { exact: true }).selectOption('shop')
    await expect(privileges).toHaveValue('read')
    await expect(review).toBeEnabled()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
  })

  test('sends nothing when cancelled, and a Review sends no password', async ({ page }) => {
    const sent = creates(page)
    await openServer(page)
    let dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(`cancelled_${run}`)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(`cancelled_${run}`)
    await dialog.getByRole('radio', { name: 'Type one' }).check()
    const typed = dialog.getByLabel('New password')
    await expect(typed).toHaveAttribute('autocomplete', 'new-password')
    await expect(typed).toHaveAttribute('type', 'password')
    await typed.fill('Typed-pw-123')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('region', { name: 'Statements' })).toContainText('<password>')
    await dialog.getByRole('button', { name: 'Back' }).click()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent.map((body) => JSON.parse(body))).toEqual([
      expect.objectContaining({ dryRun: true, make: expect.objectContaining({ kind: 'user' }) }),
    ])
    expect(sent.join('')).not.toContain('Typed-pw-123')
    expect(
      await query(page, `SELECT User FROM mysql.user WHERE User = 'cancelled_${run}'`),
    ).toEqual([])
  })

  test('brings the form back when CREATE USER is refused: nothing was made', async ({ page }) => {
    const name = `twice_${run}`
    logins.push(name)
    await openServer(page)
    await query(page, `CREATE USER '${name}'@'%' IDENTIFIED BY 'first-pw-1'`)
    const dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('radio', { name: 'Any host (%)' }).check()
    await expect(dialog).toContainText('Anyone who reaches the server may sign in as this login')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('alert')).toHaveText(
      'CREATE USER was refused: ERROR 1396 (HY000): The server has a login of this name at this host already, or won’t make it.',
    )
    await expect(dialog.getByRole('heading', { name: 'New user' })).toBeVisible()
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(name)
    await expect(dialog.getByRole('region', { name: 'Password' })).toHaveCount(0)
  })

  test('hands the SQL editor only what didn’t run, once the login was made, and never its password', async ({
    page,
  }) => {
    const name = `half_${run}`
    logins.push(name)
    databases.push(name)
    const here = await openServer(page)
    // A database of its name is there already: its CREATE DATABASE is refused after the login.
    await query(page, `CREATE DATABASE \`${name}\``)
    const dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('radio', { name: 'Type one' }).check()
    // With a quote and a backslash, which JSON and SQL write otherwise, and a part that no name
    // or statement here has and nothing writes otherwise.
    const unique = `Kept${run}Nowhere`
    const typed = `Typed'pw\\-${unique}`
    await dialog.getByLabel('New password').fill(typed)
    await dialog
      .getByRole('radio', { name: 'A new database of its name, with every privilege' })
      .check()
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(
      `The server lists a database named "${name}" already. The server is likely to refuse it; it decides.`,
    )
    await dialog.getByRole('button', { name: 'Create anyway' }).click()
    const account = `\`${name}\`@\`${here}\``
    const escaped = name.replaceAll('_', '\\_')
    await expect(
      dialog.getByRole('list', { name: 'Statements run' }).getByRole('listitem'),
    ).toHaveText([
      `CREATE USER ${account} IDENTIFIED BY PASSWORD <password>;Ran`,
      `CREATE DATABASE \`${name}\`;Refused: ERROR 1007 (HY000): Can't create database '${name}'; database exists`,
      "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER');Not run",
      `GRANT ALL PRIVILEGES ON \`${escaped}\`.* TO ${account};Not run`,
    ])
    // The login was made: its password shows, typed as it was.
    await expect(dialog.getByRole('region', { name: 'Password' }).locator('code')).toHaveText(typed)
    // On MariaDB, what the editor's GRANTs could do without this run's session is said.
    const offer = dialog.getByRole('button', { name: 'Open them in a SQL editor' })
    await expect(offer).toHaveAccessibleDescription(
      'The editor runs each statement on a connection of its own, without the NO_AUTO_CREATE_USER this run added: where the server’s sql_mode lacks it, a GRANT to a login that is gone by then makes that login again, with no password.',
    )
    await offer.click()
    await expect(
      dialog.getByRole('button', { name: 'Opened in a SQL editor, behind this' }),
    ).toBeDisabled()
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    const editor = page.locator('.tab-body:not([hidden]) .cm-content')
    await expect(editor).toHaveText(
      `CREATE DATABASE \`${name}\`;GRANT ALL PRIVILEGES ON \`${escaped}\`.* TO ${account};`,
    )
    // Its saved tabs, its history and the page's storage hold no password: as typed, as JSON
    // writes it, or any part of it that no way of writing changes.
    const kept = await stored(page)
    expect(kept).toContain(`GRANT ALL PRIVILEGES ON`)
    for (const form of [typed, JSON.stringify(typed).slice(1, -1), unique]) {
      expect(kept).not.toContain(form)
    }
  })

  test('offers no SQL editor where CREATE USER is in doubt, and shows the password in case it was made', async ({
    page,
  }) => {
    const name = `doubt_${run}`
    logins.push(name)
    // The server makes the login; its answer says the first statement's outcome can't be told.
    await page.route('**/api/create', async (route) => {
      if (!JSON.parse(route.request().postData() ?? '{}').plan) return route.continue()
      const response = await route.fetch()
      const { outcomes } = (await response.json()) as { outcomes: { statement: string }[] }
      const error = {
        errno: 2013,
        code: 'HY000',
        message: 'No answer came: whether it ran isn’t known.',
      }
      await route.fulfill({
        response,
        json: {
          outcomes: outcomes.map((o, i) =>
            i === 0
              ? { ...o, state: 'in-doubt', error }
              : { statement: o.statement, state: 'not-run' },
          ),
        },
      })
    })
    await openServer(page)
    const dialog = await userDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('radio', { name: 'Databases the server has' }).check()
    await dialog.getByLabel('Database 1', { exact: true }).selectOption('shop')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText(
      'In doubt: whether it ran isn’t known, and MySQL can’t undo it: ERROR 2013 (HY000): No answer came',
    )
    await expect(dialog.getByRole('region', { name: 'Password' })).toContainText(
      `If it was made, the password of ${name}@`,
    )
    await expect(dialog.getByRole('button', { name: /SQL editor/ })).toHaveCount(0)
  })

  test('offers a user for a database just made, granted everything there', async ({ page }) => {
    const name = `forit_${run}`
    logins.push(name)
    databases.push(name)
    const here = await openServer(page)
    await page.getByRole('button', { name: 'New', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await dialog.getByRole('button', { name: 'New user for it' }).click()
    await expect(dialog.getByRole('heading', { name: 'New user' })).toBeVisible()
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(name)
    await expect(dialog.getByLabel('Database 1', { exact: true })).toHaveValue(name)
    await expect(dialog.getByLabel('Privileges on database 1')).toHaveValue('all')
    await dialog.getByRole('button', { name: 'Review' }).click()
    const account = `\`${name}\`@\`${here}\``
    await expect(dialog.getByRole('region', { name: 'Statements' })).toContainText(
      `GRANT ALL PRIVILEGES ON \`${name.replaceAll('_', '\\_')}\`.* TO ${account};`,
    )
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('region', { name: 'Password' })).toBeVisible()
    expect(await query(page, `SELECT User FROM mysql.user WHERE User = '${name}'`)).toEqual([
      [name],
    ])
  })
})

test.describe('making a table with New', () => {
  /** In every name made, so that a test run again finds none of its tables there. */
  const run = Date.now().toString(36)
  /** The tables and databases a test made, dropped after it. */
  let tables: [string, string][] = []
  let databases: string[] = []

  /** One statement on the server's root connection, and its rows. */
  const query = async (page: Page, sql: string) => {
    const response = await page.request.post('/api/query', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'server', sql },
    })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { rows: (string | null)[][] }).rows
  }

  test.afterEach(async ({ page }) => {
    for (const [database, name] of tables) {
      await query(page, `DROP TABLE IF EXISTS \`${database}\`.\`${name}\``)
    }
    for (const name of databases) await query(page, `DROP DATABASE IF EXISTS \`${name}\``)
    tables = []
    databases = []
  })

  /** Opens a connection by its label, its sidebar on `schema`. */
  async function openAt(page: Page, schema: string, label = 'Server (root)') {
    await signIn(page)
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
    await page.getByLabel('Schema').selectOption(schema)
    await expect(page.getByLabel('Schema')).toHaveValue(schema)
  }

  /** The New dialog with its Table form. */
  async function tableDialog(page: Page, choose = true) {
    await page.getByRole('button', { name: 'New', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    if (choose) await dialog.getByRole('radio', { name: 'Table' }).check()
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    return dialog
  }

  /** The requests the page sends to make something, dry runs and runs alike. */
  const creates = (page: Page) => {
    const sent: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/create') sent.push(request.postData() ?? '')
    })
    return sent
  }

  /** The tables of this name in `database`, as the server lists them. */
  const listed = async (page: Page, database: string, name: string) =>
    (
      await query(
        page,
        `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${database}' AND TABLE_NAME = '${name}'`,
      )
    ).length

  test('makes a table in the sidebar’s database on production, and opens it there on its Structure', async ({
    page,
  }) => {
    const name = `items_${run}`
    tables.push(['depot', name])
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    // The sidebar's database is chosen, and the first row is the usual id.
    await expect(dialog.getByRole('combobox', { name: 'Database' })).toHaveValue('depot')
    const id = dialog.getByRole('group', { name: 'Column 1' })
    await expect(id.getByLabel('Column name')).toHaveValue('id')
    await expect(id.getByLabel('Type')).toHaveValue('BIGINT')
    await expect(id.getByLabel('Unsigned')).toBeChecked()
    await expect(id.getByLabel('Auto-increment')).toBeChecked()
    await expect(id.getByLabel('Primary key')).toBeChecked()
    await expect(id.getByLabel('Null')).not.toBeChecked()
    await dialog.getByLabel('Name', { exact: true }).fill(name)

    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const title = dialog.getByRole('group', { name: 'Column 2' })
    await title.getByLabel('Column name').fill('title')
    await title.getByLabel('Length').fill('80')
    await title.getByLabel('Index').selectOption('unique')

    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const price = dialog.getByRole('group', { name: 'Column 3' })
    await price.getByLabel('Column name').fill('price')
    await price.getByLabel('Type').selectOption('DECIMAL')
    await expect(price.getByLabel('Length')).toHaveValue('10,2')
    await price.getByLabel('Default', { exact: true }).selectOption('value')
    await price.getByLabel('Default value').fill('0.00')

    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const made = dialog.getByRole('group', { name: 'Column 4' })
    await made.getByLabel('Column name').fill('made')
    await made.getByLabel('Type').selectOption('DATETIME')
    // Now is a default of DATETIME's and TIMESTAMP's alone.
    await expect(
      made.getByLabel('Default', { exact: true }).locator('option[value="now"]'),
    ).toBeEnabled()
    await made.getByLabel('Default', { exact: true }).selectOption('now')
    await made.getByLabel('On update now').check()

    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const state = dialog.getByRole('group', { name: 'Column 5' })
    await state.getByLabel('Column name').fill('state')
    await state.getByLabel('Type').selectOption('ENUM')
    await state.getByLabel('Values').fill("new\nit's")
    await state.getByLabel('Null').check()
    await state.getByLabel('Default', { exact: true }).selectOption('null')
    await expect(state.getByLabel('Unsigned')).toHaveCount(0)

    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    const statement = [
      `CREATE TABLE \`depot\`.\`${name}\` (`,
      '  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,',
      '  `title` VARCHAR(80) NOT NULL,',
      '  `price` DECIMAL(10,2) NOT NULL DEFAULT 0.00,',
      '  `made` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,',
      "  `state` ENUM('new','it''s') NULL DEFAULT NULL,",
      '  PRIMARY KEY (`id`),',
      '  UNIQUE (`title`)',
      ');',
    ].join('\n')
    await expect(dialog.getByRole('region', { name: 'Statements' })).toHaveText(statement)
    const create = dialog.getByRole('button', { name: 'Create', exact: true })
    await expect(create).toHaveClass(/danger/)
    await create.click()

    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText('Ran')
    await expect(dialog.getByRole('status')).toHaveText(
      `The sidebar shows depot, and ${name} is open on its Structure.`,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByLabel('Schema')).toHaveValue('depot')
    await expect(page.getByRole('button', { name: new RegExp(`^${name}`) })).toBeVisible()
    await expect(page.getByRole('tab', { name: new RegExp(name) })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Structure' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const columns = page.getByRole('table', { name: 'Columns' })
    await expect(columns.getByRole('row')).toHaveCount(6)
    await expect(columns).toContainText('decimal(10,2)')
    await expect(columns).toContainText("enum('new','it''s')")
    expect(
      await query(
        page,
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'depot' AND TABLE_NAME = '${name}' ORDER BY ORDINAL_POSITION`,
      ),
    ).toEqual([
      ['id', 'bigint(20) unsigned', 'NO', null, 'auto_increment'],
      ['title', 'varchar(80)', 'NO', null, ''],
      ['price', 'decimal(10,2)', 'NO', '0.00', ''],
      ['made', 'datetime', 'NO', 'current_timestamp()', 'on update current_timestamp()'],
      ['state', "enum('new','it''s')", 'YES', 'NULL', ''],
    ])
  })

  test('says what the server would refuse before anything is sent, at the Review', async ({
    page,
  }) => {
    const sent = creates(page)
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(`refused_${run}`)
    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const body = dialog.getByRole('group', { name: 'Column 2' })
    await body.getByLabel('Column name').fill('body')
    await body.getByLabel('Type').selectOption('TEXT')
    // TEXT takes no index here: there is none to choose, nor a VARCHAR too long for one.
    await expect(body.getByLabel('Index')).toBeDisabled()
    await body.getByLabel('Type').selectOption('VARCHAR')
    await body.getByLabel('Length').fill('1000')
    await expect(body.getByLabel('Index')).toBeDisabled()
    await body.getByLabel('Length').fill('700')
    await body.getByLabel('Index').selectOption('index')
    // What the form takes as typed, the server checks: a whole number's default is one.
    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const stock = dialog.getByRole('group', { name: 'Column 3' })
    await stock.getByLabel('Column name').fill('stock')
    await stock.getByLabel('Type').selectOption('INT')
    await stock.getByLabel('Default', { exact: true }).selectOption('value')
    await stock.getByLabel('Default value').fill('ten')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(
      'Column "stock": its default isn’t a whole number from -2147483648 to 2147483647.',
    )
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await stock.getByLabel('Default value').fill('10')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Back' }).click()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    expect(sent.map((b) => JSON.parse(b).dryRun)).toEqual([true, true])
    expect(await listed(page, 'depot', `refused_${run}`)).toBe(0)
  })

  test('sends nothing when cancelled, and opens the Review’s statement in a SQL editor for what the form can’t write', async ({
    page,
  }) => {
    const sent = creates(page)
    const name = `cancelled_${run}`
    await openAt(page, 'depot')
    let dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    dialog = await tableDialog(page)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(sent).toEqual([])
    dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Open in a SQL editor' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('.tab-body:not([hidden]) .cm-content')).toContainText(
      `CREATE TABLE \`depot\`.\`${name}\` (`,
    )
    expect(sent.map((b) => JSON.parse(b).dryRun)).toEqual([true])
    expect(await listed(page, 'depot', name)).toBe(0)
  })

  test('does nothing on Escape or a click outside while it runs, nor once it is done, and holds the page meanwhile', async ({
    page,
  }) => {
    const name = `held_${run}`
    tables.push(['depot', name])
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let reached!: () => void
    const running = new Promise<void>((resolve) => (reached = resolve))
    await page.route('**/api/create', async (route) => {
      if (JSON.parse(route.request().postData() ?? '{}').plan) {
        reached()
        await released
      }
      await route.continue()
    })
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await running
    await expect(dialog.getByRole('button', { name: 'Creating…' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(dialog).toBeVisible()
    await expect(page.goBack({ timeout: 2_000 })).rejects.toThrow(/Timeout/)
    await expect(dialog.getByRole('status', { name: 'Page kept' })).toBeVisible()
    expect(await warnsOnLeaving(page)).toBe(true)
    release()
    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(dialog).toBeVisible()
    expect(await warnsOnLeaving(page)).toBe(false)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('tab', { name: new RegExp(name) })).toBeVisible()
    expect(await listed(page, 'depot', name)).toBe(1)
  })

  test('offers a table in a database just made, there', async ({ page }) => {
    const database = `fortable_${run}`
    databases.push(database)
    await openAt(page, 'depot')
    await page.getByRole('button', { name: 'New', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await dialog.getByLabel('Name', { exact: true }).fill(database)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await dialog.getByRole('button', { name: 'New table' }).click()
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await expect(dialog.getByRole('combobox', { name: 'Database' })).toHaveValue(database)
    await dialog.getByLabel('Name', { exact: true }).fill('first')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText(
      `The sidebar shows ${database}, and first is open on its Structure.`,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByLabel('Schema')).toHaveValue(database)
    expect(await listed(page, database, 'first')).toBe(1)
  })

  test('offers a login that may make tables in its database alone the Table form, there', async ({
    page,
  }) => {
    const name = `own_${run}`
    tables.push(['shop', name])
    await openAt(page, 'shop', 'Shop (tables)')
    const dialog = await tableDialog(page, false)
    await expect(dialog.getByRole('radio')).toHaveCount(0)
    const database = dialog.getByRole('combobox', { name: 'Database' })
    await expect(database).toHaveValue('shop')
    // It sees depot, and may create nothing there.
    await expect(database.locator('option[value="depot"]')).toBeDisabled()
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    // Not tagged production: the Review asks nothing more.
    await expect(dialog.getByRole('heading', { name: 'Review' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText(
      `The sidebar shows shop, and ${name} is open on its Structure.`,
    )
    expect(await listed(page, 'shop', name)).toBe(1)
  })

  test('chooses no database where the sidebar’s isn’t one the login may create in', async ({
    page,
  }) => {
    await openAt(page, 'depot', 'Shop (tables)')
    const dialog = await tableDialog(page, false)
    await expect(dialog.getByRole('combobox', { name: 'Database' })).toHaveValue('')
    await dialog.getByLabel('Name', { exact: true }).fill(`none_${run}`)
    await expect(dialog.getByRole('button', { name: 'Review' })).toBeDisabled()
    await dialog.getByRole('combobox', { name: 'Database' }).selectOption('shop')
    await expect(dialog.getByRole('button', { name: 'Review' })).toBeEnabled()
  })

  test('brings the form back as it was when CREATE TABLE is refused: nothing was made', async ({
    page,
  }) => {
    const name = `due_${run}`
    tables.push(['depot', name])
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const due = dialog.getByRole('group', { name: 'Column 2' })
    await due.getByLabel('Column name').fill('due')
    await due.getByLabel('Type').selectOption('DATE')
    await due.getByLabel('Default', { exact: true }).selectOption('value')
    // A month that is none: the tool takes a date as text, and the server checks it.
    await due.getByLabel('Default value').fill('2024-13-45')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()

    const refused = dialog.getByRole('alert')
    await expect(refused).toHaveText(
      "CREATE TABLE was refused: ERROR 1067 (42000): Invalid default value for 'due'",
    )
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(name)
    await expect(dialog.getByRole('group', { name: /^Column \d/ })).toHaveCount(2)
    await expect(due.getByLabel('Column name')).toHaveValue('due')
    await expect(due.getByLabel('Type')).toHaveValue('DATE')
    await expect(due.getByLabel('Default value')).toHaveValue('2024-13-45')
    // At the top, where it is seen before the columns.
    const top = (locator: Locator) => locator.evaluate((e) => e.getBoundingClientRect().top)
    expect(await top(refused)).toBeLessThan(await top(dialog.getByLabel('Name', { exact: true })))
    expect(await listed(page, 'depot', name)).toBe(0)

    await due.getByLabel('Default value').fill('2024-12-25')
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText(
      `The sidebar shows depot, and ${name} is open on its Structure.`,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('tab', { name: new RegExp(name) })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Structure' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(await listed(page, 'depot', name)).toBe(1)
  })

  test('brings the form back when the table’s statement was never sent: nothing was made', async ({
    page,
  }) => {
    const name = `unsent_${run}`
    // The run's connection went before the statement could be sent: the server answers so.
    await page.route('**/api/create', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}')
      if (!body.plan) return route.continue()
      const shown = (await (
        await page.request.post('/api/create', {
          headers: { 'x-db-admin': '1' },
          data: { ...body, plan: undefined, dryRun: true },
        })
      ).json()) as { statements: string[] }
      await route.fulfill({
        json: { outcomes: [{ statement: shown.statements[0], state: 'not-run' }] },
      })
    })
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('alert')).toHaveText(
      'CREATE TABLE wasn’t sent: its connection went before it, so nothing was made.',
    )
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(name)
    expect(await listed(page, 'depot', name)).toBe(0)
  })

  test('shows the Review again with what changed when the plan no longer matches', async ({
    page,
  }) => {
    const name = `changed_${run}`
    tables.push(['depot', name])
    // The first run carries a plan the server no longer builds: it answers 409, and runs nothing.
    let stale = true
    await page.route('**/api/create', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}')
      if (!body.plan || !stale) return route.continue()
      stale = false
      await route.continue({ postData: JSON.stringify({ ...body, plan: '0'.repeat(64) }) })
    })
    const sent = creates(page)
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText(
      'The server would run other statements than those shown before: these are what it runs now.',
    )
    await expect(dialog.getByRole('heading', { name: 'Create on production?' })).toBeVisible()
    await expect(dialog.getByRole('region', { name: 'Statements' })).toContainText(
      `CREATE TABLE \`depot\`.\`${name}\` (`,
    )
    expect(await listed(page, 'depot', name)).toBe(0)
    // A run, a dry run asked again, and the run of what it showed.
    expect(sent.map((body) => JSON.parse(body).dryRun ?? false)).toEqual([true, false, true])
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText(
      `The sidebar shows depot, and ${name} is open on its Structure.`,
    )
    expect(await listed(page, 'depot', name)).toBe(1)
  })

  test('says the table may have been made when the run’s answer is lost, and reads the sidebar again', async ({
    page,
  }) => {
    const name = `lost_${run}`
    tables.push(['depot', name])
    // The run reaches the server, which makes the table; what it answered never arrives.
    await page.route('**/api/create', async (route) => {
      if (!JSON.parse(route.request().postData() ?? '{}').plan) return route.continue()
      await route.fetch()
      await route.abort('connectionreset')
    })
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await expect(dialog.getByRole('status')).toHaveText(
      'The answer was lost: the table may have been made. The sidebar was read again.',
    )
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText(
      `CREATE TABLE \`depot\`.\`${name}\` (`,
    )
    await expect(dialog.getByRole('list', { name: 'Statements run' })).toContainText('In doubt')
    await expect(dialog.getByRole('button', { name: /^Create/ })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close' }).click()
    // The server made it, and the sidebar, read again, lists it; nothing opened.
    await expect(page.getByLabel('Schema')).toHaveValue('depot')
    await expect(page.getByRole('button', { name: new RegExp(`^${name}`) })).toBeVisible()
    await expect(page.getByRole('tab', { name: new RegExp(name) })).toHaveCount(0)
    expect(await listed(page, 'depot', name)).toBe(1)
  })

  test('takes no NULL with AUTO_INCREMENT, and says so at the column', async ({ page }) => {
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    const id = dialog.getByRole('group', { name: 'Column 1' })
    const why = 'AUTO_INCREMENT takes no NULL: the server would make it NOT NULL unsaid.'
    await expect(id.getByLabel('Null')).toBeDisabled()
    await expect(id.getByLabel('Null')).toHaveAccessibleDescription(why)
    await id.getByLabel('Auto-increment').uncheck()
    await expect(id.getByLabel('Null')).toBeEnabled()
    await id.getByLabel('Null').check()
    await expect(id.getByLabel('Primary key')).not.toBeChecked()
    await id.getByLabel('Default', { exact: true }).selectOption('null')
    await id.getByLabel('Index').selectOption('index')
    await id.getByLabel('Auto-increment').check()
    await expect(id.getByLabel('Null')).not.toBeChecked()
    await expect(id.getByLabel('Null')).toBeDisabled()
    await expect(id.getByLabel('Null')).toHaveAccessibleDescription(why)
    // NULL is no default of a column that takes none.
    const fallback = id.getByLabel('Default', { exact: true })
    await expect(fallback).toHaveValue('none')
    await expect(fallback.locator('option[value="null"]')).toBeDisabled()
    await dialog.getByLabel('Name', { exact: true }).fill(`counted_${run}`)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('region', { name: 'Statements' })).toContainText(
      '`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,',
    )
  })

  test('takes no primary key, as no index, on a TEXT column, and says why at the column', async ({
    page,
  }) => {
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    const id = dialog.getByRole('group', { name: 'Column 1' })
    const primary = id.getByLabel('Primary key')
    const index = id.getByLabel('Index')
    await expect(primary).toBeChecked()
    await id.getByLabel('Type').selectOption('TEXT')
    const why =
      'TEXT takes no index here, nor a place in the primary key: MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.'
    await expect(primary).not.toBeChecked()
    await expect(primary).toBeDisabled()
    await expect(primary).toHaveAccessibleDescription(why)
    await expect(index).toBeDisabled()
    await expect(index).toHaveAccessibleDescription(why)
    await dialog.getByLabel('Name', { exact: true }).fill(`notes_${run}`)
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(dialog.getByRole('region', { name: 'Statements' })).toHaveText(
      `CREATE TABLE \`depot\`.\`notes_${run}\` (\n  \`id\` TEXT NOT NULL\n);`,
    )
    await dialog.getByRole('button', { name: 'Back' }).click()
    // Back to a type an index takes, and a VARCHAR too long for one.
    await id.getByLabel('Type').selectOption('VARCHAR')
    await expect(primary).toBeEnabled()
    await primary.check()
    await id.getByLabel('Length').fill('1000')
    await expect(primary).not.toBeChecked()
    await expect(primary).toHaveAccessibleDescription(
      'A VARCHAR over 768 characters takes no index here, nor a place in the primary key: MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.',
    )
  })

  test('holds a VARCHAR to what its database’s character set holds in a column, and says so there', async ({
    page,
  }) => {
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(`long_${run}`)
    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const body = dialog.getByRole('group', { name: 'Column 2' })
    await body.getByLabel('Column name').fill('body')
    const length = body.getByLabel('Length')
    await length.fill('20000')
    await expect(length).toHaveAttribute('aria-invalid', 'true')
    await expect(length).toHaveAccessibleDescription(
      'In utf8mb4, this database’s character set, a VARCHAR holds 16383 characters at most: 4 bytes each.',
    )
    await expect(dialog.getByRole('button', { name: 'Review' })).toBeDisabled()
    await length.fill('16000')
    await expect(length).toHaveAttribute('aria-invalid', 'false')
    await expect(dialog.getByRole('button', { name: 'Review' })).toBeEnabled()
  })

  test('keeps the focus in the form when a column is removed, and Escape still closes it', async ({
    page,
  }) => {
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    for (const name of ['a', 'b']) {
      await dialog.getByRole('button', { name: 'Add a column' }).click()
      await dialog
        .getByRole('group', { name: /^Column \d/ })
        .last()
        .getByLabel('Column name')
        .fill(name)
    }
    // The second row's Remove: the focus goes to the row now in its place, the next.
    await dialog.getByRole('button', { name: 'Remove column 2' }).focus()
    await page.keyboard.press('Enter')
    const second = dialog.getByRole('group', { name: 'Column 2' }).getByLabel('Column name')
    await expect(second).toHaveValue('b')
    await expect(second).toBeFocused()
    // The last row's: there is no next, and the focus goes to the one before.
    await dialog.getByRole('button', { name: 'Remove column 2' }).focus()
    await page.keyboard.press('Enter')
    const first = dialog.getByRole('group', { name: 'Column 1' }).getByLabel('Column name')
    await expect(first).toHaveValue('id')
    await expect(first).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })

  test('moves through what to make with the arrow keys; the Name takes the focus when the dialog opens', async ({
    page,
  }) => {
    await openAt(page, 'depot')
    await page.getByRole('button', { name: 'New', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New' })
    await expect(dialog.getByRole('heading', { name: 'New database' })).toBeVisible()
    await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused()
    await dialog.getByRole('radio', { name: 'Database' }).focus()
    await page.keyboard.press('ArrowRight')
    await expect(dialog.getByRole('radio', { name: 'User' })).toBeChecked()
    await expect(dialog.getByRole('heading', { name: 'New user' })).toBeVisible()
    await expect(dialog.getByRole('radio', { name: 'User' })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(dialog.getByRole('radio', { name: 'Table' })).toBeChecked()
    await expect(dialog.getByRole('heading', { name: 'New table' })).toBeVisible()
    await expect(dialog.getByRole('radio', { name: 'Table' })).toBeFocused()
  })

  test('moves a column up or down, the focus with it: the primary key is in the columns’ order', async ({
    page,
  }) => {
    const name = `moved_${run}`
    tables.push(['depot', name])
    await openAt(page, 'depot')
    const dialog = await tableDialog(page)
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    const id = dialog.getByRole('group', { name: 'Column 1' })
    // An AUTO_INCREMENT comes first in a key: id is a plain number here.
    await id.getByLabel('Auto-increment').uncheck()
    await dialog.getByRole('button', { name: 'Add a column' }).click()
    const shop = dialog.getByRole('group', { name: 'Column 2' })
    await shop.getByLabel('Column name').fill('shop')
    await shop.getByLabel('Type').selectOption('INT')
    await shop.getByLabel('Primary key').check()
    // At the ends, nothing to move to.
    await expect(dialog.getByRole('button', { name: 'Move column 1 (id) up' })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Move column 2 (shop) down' })).toBeDisabled()
    await dialog.getByRole('button', { name: 'Move column 2 (shop) up' }).focus()
    await page.keyboard.press('Enter')
    await expect(
      dialog.getByRole('group', { name: 'Column 1' }).getByLabel('Column name'),
    ).toHaveValue('shop')
    // The focus moved with the row, to its button, now at the top.
    const moved = dialog.getByRole('button', { name: 'Move column 1 (shop) up' })
    await expect(moved).toBeFocused()
    await expect(moved).toBeDisabled()
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('region', { name: 'Statements' })).toHaveText(
      [
        `CREATE TABLE \`depot\`.\`${name}\` (`,
        '  `shop` INT NOT NULL,',
        '  `id` BIGINT UNSIGNED NOT NULL,',
        '  PRIMARY KEY (`shop`, `id`)',
        ');',
      ].join('\n'),
    )
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    expect(
      await query(
        page,
        `SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = 'depot' AND TABLE_NAME = '${name}' AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`,
      ),
    ).toEqual([['shop'], ['id']])
  })
})

test('greys a new database of a user’s name for a login that may make users and no database', async ({
  page,
}) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Users only', exact: true }).click()
  await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
  await page.getByRole('button', { name: 'New', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New' })
  // Users alone: no choice of what to make.
  await expect(dialog.getByRole('heading', { name: 'New user' })).toBeVisible()
  const own = dialog.getByRole('radio', {
    name: 'A new database of its name, with every privilege',
  })
  await expect(own).toBeDisabled()
  await expect(own).toHaveAccessibleDescription(
    'By its grants, the login may not create a database.',
  )
  await expect(dialog.getByRole('radio', { name: 'None' })).toBeChecked()
})

test('works the same on SQLite: browse, edit, commit and query', async ({ page }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Notes', exact: true }).click()
  await expect(page.getByLabel('Connection', { exact: true })).toContainText(
    /SQLite 3\.\d+.*Notes.*notes\.db/,
  )
  // One schema: no schema picker.
  await expect(page.getByLabel('Schema')).toBeHidden()
  await page.getByRole('button', { name: /^notes/ }).click()
  await expect(cell(page, 'main.notes', 2, 2)).toHaveText('Ship OTW DB')
  await cell(page, 'main.notes', 1, 2).dblclick()
  await page.getByLabel('Edit title').fill('Buy oat milk')
  await page.getByLabel('Edit title').press('Enter')
  await page.keyboard.press(`${MOD}+s`)
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.locator('pre')).toHaveText(
    `UPDATE "main"."notes" SET "title" = 'Buy oat milk' WHERE "id" = '1';`,
  )
  await dialog.getByRole('button', { name: 'Commit' }).click()
  await expect(cell(page, 'main.notes', 1, 2)).toHaveText('Buy oat milk')
  await sql(page, 'SELECT title FROM notes WHERE done = 0 ORDER BY id')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(grid(page, 'Result').getByRole('gridcell')).toHaveText([
    'Buy oat milk',
    'Write docs',
  ])
})

test('opens the server’s other databases from the toolbar, each with its own tabs', async ({
  page,
}) => {
  await open(page, 'Blog')
  const pill = page.getByLabel('Connection', { exact: true })
  await pill.getByRole('button', { name: 'postgres' }).click()
  const picker = page.getByRole('dialog', { name: 'Open database' })
  await expect(picker.getByRole('option', { name: /postgres/ })).toHaveText(/postgres\s*open/)
  await expect(picker.getByRole('option', { name: /archive/ })).toBeVisible()
  await expect(picker.getByRole('option', { name: /template/ })).toHaveCount(0)
  await picker.getByLabel('Database name').fill('arch')
  await page.keyboard.press('Enter')

  await expect(page).toHaveURL(/#main\/archive$/)
  await expect(pill).toContainText(/Blog\s*:\s*archive/)
  await expect(
    page.getByRole('list', { name: 'Tables', exact: true }).getByRole('button'),
  ).toHaveText([/letters/])
  await page.getByRole('button', { name: /^letters/ }).click()
  await expect(cell(page, 'public.letters', 2, 2)).toHaveText('Grace')
  await sql(page, 'SELECT current_database()')
  await page.keyboard.press(`${MOD}+Enter`)
  await expect(cell(page, 'Result', 1, 1)).toHaveText('archive')

  // A reload comes back to the database, with its tabs.
  await page.reload()
  await expect(pill).toContainText(/Blog\s*:\s*archive/)
  await expect(page.getByRole('tab', { name: /letters/ })).toBeVisible()

  // The connection's own database keeps tabs of its own.
  await page.keyboard.press(`${MOD}+k`)
  await picker.getByRole('option', { name: /postgres/ }).click()
  await expect(page).toHaveURL(/#main$/)
  await expect(pill).toContainText(/Blog\s*:\s*postgres/)
  await expect(page.getByRole('tab', { name: /letters/ })).toHaveCount(0)
  await page.goBack()
  await expect(pill).toContainText(/Blog\s*:\s*archive/)
})

test('keeps a connection pinned to its own database there', async ({ page }) => {
  await open(page, 'Operations')
  const pill = page.getByLabel('Connection', { exact: true })
  await expect(pill.getByRole('button')).toHaveCount(0)
  await page.keyboard.press(`${MOD}+k`)
  await expect(page.getByRole('dialog', { name: 'Open database' })).toHaveCount(0)
  // Even when the address names another.
  await page.goto('/#ops/archive')
  await expect(pill).toContainText(/Operations\s*:\s*postgres/)
  await expect(page.getByRole('button', { name: /^users/ })).toBeVisible()
})

test.describe('backing up and restoring', () => {
  async function dialog(page: Page) {
    await page.getByRole('button', { name: 'Back up and restore' }).click()
    return page.getByRole('dialog', { name: 'Back up and restore' })
  }

  test('downloads a backup, and restores it over what changed since', async ({ page }) => {
    await signIn(page)
    await page.goto('/#main/archive')
    const pill = page.getByLabel('Connection', { exact: true })
    await expect(pill).toContainText(/Blog\s*:\s*archive/)

    const backup = await dialog(page)
    await expect(backup.getByText(/^archive on PostgreSQL 17/)).toBeVisible()
    await expect(backup.getByRole('checkbox', { name: /public/ })).toBeChecked()
    await expect(backup.getByRole('radio', { name: /SQL backup/ })).toBeChecked()
    const saved = page.waitForEvent('download')
    await backup.getByRole('button', { name: 'Download backup' }).click()
    const file = await saved
    expect(file.suggestedFilename()).toMatch(/^main-archive-\d{4}-\d{2}-\d{2}-\d{4}\.sql\.gz$/)
    await expect(backup).toHaveCount(0)
    const path = await file.path()

    await sql(page, "UPDATE public.letters SET sender = 'Changed' WHERE id = 1")
    await page.keyboard.press(`${MOD}+Enter`)
    await expect(page.getByRole('status')).toContainText('UPDATE · 1 rows affected')

    const restore = await dialog(page)
    await restore.getByRole('tab', { name: 'Restore' }).click()
    await restore.getByLabel('Backup file').setInputFiles(path)
    await expect(restore.getByText(/^Backup of archive \(PostgreSQL 17/)).toBeVisible()
    await expect(restore.getByText(/^Replaces in archive:/)).toBeVisible()
    await expect(restore.getByText(/1 table, 0 views, 0 functions/)).toBeVisible()
    const go = restore.getByRole('button', { name: 'Restore' })
    await expect(go).toBeDisabled()
    await restore.getByLabel('Database name, to confirm').fill('archiv')
    await expect(go).toBeDisabled()
    await restore.getByLabel('Database name, to confirm').fill('archive')
    await go.click()
    await expect(restore.getByRole('status')).toContainText(/^Restored 1 table and 2 rows in/)
    await restore.getByRole('button', { name: 'Close' }).click()

    await page.getByRole('button', { name: /^letters/ }).click()
    await expect(cell(page, 'public.letters', 1, 2)).toHaveText('Ada')
  })

  test('says a file isn’t a backup, and a read-only connection can’t restore', async ({ page }) => {
    await open(page, 'Blog')
    const restore = await dialog(page)
    await restore.getByRole('tab', { name: 'Restore' }).click()
    await restore.getByLabel('Backup file').setInputFiles({
      name: 'notes.sql',
      mimeType: 'application/sql',
      buffer: Buffer.from('DROP TABLE public.users;\n'),
    })
    await expect(restore.getByRole('alert')).toHaveText(
      'This isn’t a backup made here: choose a .sql.gz from Back up, or a .dump from pg_dump.',
    )
    await expect(restore.getByRole('button', { name: 'Restore' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(restore).toHaveCount(0)

    await page.getByRole('button', { name: 'Connections' }).click()
    await page.getByRole('button', { name: 'Blog (read-only)', exact: true }).click()
    const readOnly = await dialog(page)
    await readOnly.getByRole('tab', { name: 'Restore' }).click()
    await expect(
      readOnly.getByText('Restoring needs write access, and this connection is read-only.'),
    ).toBeVisible()
    await expect(readOnly.getByRole('button', { name: 'Restore' })).toHaveCount(0)
  })

  test('offers no backups on SQLite', async ({ page }) => {
    await signIn(page)
    await page.getByRole('button', { name: 'Notes', exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText('SQLite')
    await expect(page.getByRole('button', { name: 'Back up and restore' })).toHaveCount(0)
  })
})

// MariaDB: the `shop` connection is tagged production and may write; `shop-ro` is its read-only
// twin, `shop-modes` the same database for the one test that changes the server's sql_mode, and
// `shop-few` the same as a login that may only read and add rows.
test.describe('importing an SQL file', () => {
  /** In every table's name, so that a test run again finds none of its tables there. */
  const run = Date.now().toString(36)

  /** The connections the tests import into. */
  const IMPORTED = ['shop', 'shop-few', 'shop-modes']

  /** The page's import-start requests that have had no answer yet. */
  let unanswered: Set<Request>

  test.beforeEach(({ page }) => {
    unanswered = new Set()
    const starts = (request: Request) => new URL(request.url()).pathname === '/api/import-start'
    page.on('request', (request) => void (starts(request) && unanswered.add(request)))
    page.on('requestfinished', (request) => unanswered.delete(request))
    page.on('requestfailed', (request) => unanswered.delete(request))
  })

  // A test that fails with its import open leaves it open: the page goes without a word to the
  // server, which keeps the import for five minutes and refuses the same login another on that
  // connection until then. Every test after it would fail on that, the retry too. So the
  // viewer's open import on each connection is ended here, by `current`: the server finds it by
  // who asks, so it needs no id, and one whose answer the page never read is ended as well.
  // First every import-start is waited for, for a moment: one still on its way could open after
  // the look. Whatever the cleanup can't be sure of fails the test that left it: a cleanup that
  // quietly did nothing would show as a failure of some later test.
  test.afterEach(async ({ page }) => {
    const left: string[] = []
    // An answer a failed test still holds back never comes: the imports are ended all the same.
    await expect
      .poll(() => unanswered.size)
      .toBe(0)
      .catch(() => left.push(`import-start: ${unanswered.size} with no answer`))
    for (const connection of IMPORTED) {
      try {
        const response = await page.request.post('/api/import-end', {
          headers: { 'x-db-admin': '1' },
          data: { connection, current: true },
        })
        // None was open (404), or one was and is ended now.
        if (!response.ok() && response.status() !== 404) {
          left.push(`${connection}: import-end answered ${response.status()}`)
        }
      } catch (error) {
        // The others are ended all the same.
        left.push(`${connection}: ${String(error)}`)
      }
    }
    expect(left, 'imports the cleanup could not end').toEqual([])
  })

  /** Ends the viewer's open import on the connection, as any window of theirs can. */
  const endOpen = (page: Page, connection = 'shop') =>
    page.request.post('/api/import-end', {
      headers: { 'x-db-admin': '1' },
      data: { connection, current: true },
    })

  const sqlFile = (name: string, text: string) => ({
    name,
    mimeType: 'application/sql',
    buffer: Buffer.from(text),
  })

  async function openShop(page: Page, label = 'Shop') {
    await signIn(page)
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
  }

  async function importDialog(page: Page) {
    await page.getByRole('button', { name: 'Import SQL' }).click()
    return page.getByRole('dialog', { name: 'Import SQL' })
  }

  /** Takes the Navigation API from the page, as in a browser that has none: nothing holds a step back then. */
  const withoutNavigationApi = (page: Page) =>
    page.addInitScript(() => Object.defineProperty(window, 'navigation', { value: undefined }))

  /** Chooses the file, checks it, types the database's name and starts, past the production question. */
  async function start(page: Page, text: string) {
    const dialog = await importDialog(page)
    await dialog.getByLabel('SQL file').setInputFiles(sqlFile('import.sql', text))
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await page
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    return dialog
  }

  /** Whether the focus is in the dialog, or on it. */
  const holdsFocus = (dialog: Locator) =>
    dialog.evaluate((box) => box.contains((box.getRootNode() as Document).activeElement))

  /** The text of what has the focus. */
  const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent ?? '')

  /** The dialog's buttons along its foot, in order. */
  const actions = (dialog: Locator) => dialog.locator('.dialog-actions').getByRole('button')

  test('imports a small file through the dialog, and shows its rows in the grid', async ({
    page,
  }) => {
    const table = `fruit_${run}`
    const file = sqlFile(
      'fruit.sql',
      `-- Made by hand; with a semicolon in its comment
CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL);
INSERT INTO ${table} VALUES (1, 'apple'), (2, 'pear; not a statement'), (3, 'it''s');
INSERT INTO ${table} VALUES (4, 'plum');
`,
    )
    await openShop(page)
    const dialog = await importDialog(page)
    await expect(dialog.getByText(/^MariaDB 11\.4/)).toBeVisible()
    await expect(dialog.getByLabel('Database to import into')).toHaveValue('shop')
    // Every database the server lists but its own: `trim` is the drop tests'.
    await expect(dialog.getByLabel('Database to import into').getByRole('option')).toHaveText([
      'depot',
      'shop',
      'trim',
    ])
    await dialog.getByLabel('SQL file').setInputFiles(file)
    await dialog.getByRole('button', { name: 'Check file' }).click()
    const summary = dialog.getByRole('region', { name: 'What the file holds' })
    await expect(summary).toContainText(/3 statements, \d+ B of SQL\. Nothing has run yet\./)
    await expect(summary).toContainText('CREATE TABLE 1 · INSERT 2')
    await expect(summary.getByRole('list', { name: 'Tables in the file' })).toHaveText(
      `${table} created, filled by 2 statements`,
    )
    await expect(summary).toContainText(
      'MariaDB can’t undo an import. What ran stays if it stops partway.',
    )

    const go = dialog.getByRole('button', { name: 'Import', exact: true })
    await expect(go).toBeDisabled()
    await dialog.getByLabel('Database name, to confirm').fill('sho')
    await expect(go).toBeDisabled()
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await go.click()
    const ask = page.getByRole('alertdialog', { name: 'Import into production?' })
    await expect(ask).toContainText(
      'Shop is tagged production. The file’s 3 statements run on shop',
    )
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog.getByRole('status')).toHaveCount(0)
    await go.click()
    await ask.getByRole('button', { name: 'Import' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 3 statements in [\d.]+ s: 4 rows changed, 0 warnings\.$/,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)

    // The table list was read again: the new table is in it.
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, `shop.${table}`, 2, 2)).toHaveText('pear; not a statement')
    await expect(cell(page, `shop.${table}`, 3, 2)).toHaveText("it's")
    await expect(cell(page, `shop.${table}`, 4, 2)).toHaveText('plum')

    // The same file again: the check says what it would clash with, before anything runs.
    const again = await importDialog(page)
    await again.getByLabel('SQL file').setInputFiles(file)
    await again.getByRole('button', { name: 'Check file' }).click()
    await expect(again.getByRole('region', { name: 'What the file holds' })).toContainText(
      `shop already holds 1 table the file makes or drops:${table} is there, and the file makes it: that CREATE fails unless it says IF NOT EXISTS.`,
    )
  })

  test('shows the database a file went into once it is done; one chosen after a refresh that failed stays', async ({
    page,
  }) => {
    const into = `into_${run}`
    await openShop(page)
    const query = (sql: string) =>
      page.request.post('/api/query', {
        headers: { 'x-db-admin': '1' },
        data: { connection: 'shop', sql },
      })
    const schema = page.getByLabel('Schema')
    /** Refreshes, and waits until the list read again holds `made`, a database made just before. */
    const refreshed = async (made: string) => {
      expect((await query(`CREATE DATABASE ${made}`)).ok()).toBe(true)
      await page.getByRole('button', { name: 'Refresh' }).click()
      await expect(schema.getByRole('option', { name: made, exact: true })).toBeAttached()
    }
    const importInto = async (table: string) => {
      const dialog = await importDialog(page)
      await dialog.getByLabel('Database to import into').selectOption(into)
      await dialog
        .getByLabel('SQL file')
        .setInputFiles(sqlFile('into.sql', `CREATE TABLE ${table} (id INT);\n`))
      await dialog.getByRole('button', { name: 'Check file' }).click()
      await dialog.getByLabel('Database name, to confirm').fill(into)
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      await page
        .getByRole('alertdialog', { name: 'Import into production?' })
        .getByRole('button', { name: 'Import' })
        .click()
      await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toBeVisible()
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toHaveCount(0)
    }
    const made = [into, `mark1_${run}`, `mark2_${run}`]
    try {
      await refreshed(into)
      await expect(schema).toHaveValue('shop')

      // The sidebar showed shop: it goes where the file went, empty before.
      await importInto(`first_${run}`)
      await expect(schema).toHaveValue(into)
      await expect(page.getByRole('list', { name: 'Items' })).toContainText(`first_${run}`)

      // The table list can't be read after the next one. depot is chosen then, and a later
      // refresh leaves it there: the import's database no longer stands in for a choice made since.
      await schema.selectOption('shop')
      await page.route('**/api/tables?*', (route) => route.abort())
      await importInto(`second_${run}`)
      await expect(page.getByRole('alert')).toBeVisible()
      await page.unroute('**/api/tables?*')
      await schema.selectOption('depot')
      await refreshed(`mark1_${run}`)
      await expect(schema).toHaveValue('depot')

      // With no choice made since, the next refresh that works shows where the file went.
      await page.route('**/api/tables?*', (route) => route.abort())
      await importInto(`third_${run}`)
      await expect(page.getByRole('alert')).toBeVisible()
      await page.unroute('**/api/tables?*')
      await refreshed(`mark2_${run}`)
      await expect(schema).toHaveValue(into)
    } finally {
      await page.unroute('**/api/tables?*')
      for (const name of made) {
        expect((await query(`DROP DATABASE IF EXISTS ${name}`)).ok()).toBe(true)
      }
    }
  })

  // A batch's answer that came to its end is a request that completed: the app never cuts one.
  // Cut, it shows as a failed request wherever requests are listed, and an import that worked
  // reads as one that didn't. What a browser lists is its own: Playwright's Chromium lists a
  // streamed answer marked no-store as cancelled, read whole or not, and Google Chrome doesn't.
  // So what the app does is watched from inside the page: every answer to import-run is read a
  // second time beside the app, from a copy, and every abort of its request is counted.
  test('imports a file of several batches, and never cuts a batch’s answer that came to its end', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      type Watched = { start: string | null; ended: boolean; aborted: boolean; last: string | null }
      const runs: Watched[] = []
      Object.assign(window, { importRuns: runs })
      const fetched = window.fetch
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const href = input instanceof Request ? input.url : String(input)
        const url = new URL(href, location.href)
        if (url.pathname !== '/api/import-run') return fetched(input, init)
        const watched: Watched = {
          start: url.searchParams.get('start'),
          ended: false,
          aborted: false,
          last: null,
        }
        runs.push(watched)
        init?.signal?.addEventListener('abort', () => (watched.aborted = true))
        const response = await fetched(input, init)
        // A copy ends where the answer does: when its last byte has come, and not when it was cut.
        const copy = response.clone().body!.pipeThrough(new TextDecoderStream()).getReader()
        void (async () => {
          let text = ''
          for (let read = await copy.read(); !read.done; read = await copy.read()) {
            text += read.value
          }
          watched.ended = true
          watched.last = text.trim().split('\n').at(-1) ?? null
        })().catch(() => {})
        return response
      }
    })
    type Watched = { start: string; ended: boolean; aborted: boolean; last: string }
    const watched = () =>
      page.evaluate(() => (window as unknown as { importRuns: Watched[] }).importRuns)
    const table = `batches_${run}`
    const rows = Array.from({ length: 2_499 }, (_, i) => `INSERT INTO ${table} VALUES (${i + 1});`)
    await openShop(page)
    const dialog = await start(
      page,
      [`CREATE TABLE ${table} (id INT PRIMARY KEY);`, ...rows, ''].join('\n'),
    )
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 2,500 statements in [\d.]+ s: 2,499 rows changed, 0 warnings\.$/,
      { timeout: 60_000 },
    )
    // A thousand statements a batch, each answer read to its end and its last line `done`.
    await expect
      .poll(async () => (await watched()).map(({ start, ended }) => [start, ended]))
      .toEqual([
        ['1', true],
        ['1001', true],
        ['2001', true],
      ])
    const runs = await watched()
    expect(runs.map(({ last }) => JSON.parse(last) as { type: string; done: number })).toEqual([
      { type: 'done', done: 1_000, inTransaction: false },
      { type: 'done', done: 2_000, inTransaction: false },
      { type: 'done', done: 2_500, inTransaction: false },
    ])
    // And the app let go of none of them: an abort after the end would mark it failed.
    expect(runs.filter(({ aborted }) => aborted)).toEqual([])
  })

  test('stops at a statement that fails, and goes on without it when told to skip it', async ({
    page,
  }) => {
    const table = `veg_${run}`
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(40));
INSERT INTO ${table} VALUES (1, 'leek');
INSERT INTO ${table} VALUES (1, 'again');
INSERT INTO ${table} VALUES (2, 'kale');
`,
    )
    const failed = dialog.getByRole('alert')
    await expect(failed).toContainText('Statement 3, on line 3 of the file, failed.')
    await expect(failed).toContainText(/ERROR 1062 \(23000\): Duplicate entry '1' for key/)
    await expect(failed).toContainText(`INSERT INTO ${table} VALUES (1, 'again')`)
    await expect(dialog).toContainText('What ran before statement 3 is kept.')
    await expect(dialog.getByRole('timer')).toContainText(
      /The server waits [12]:\d\d for the choice, then closes the import/,
    )
    await expect(dialog.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 2 of 4',
    )
    await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Stop' })).toBeVisible()
    // The import is open and holds its connection: the dialog doesn't close under it.
    await page.keyboard.press('Escape')
    await expect(failed).toBeVisible()

    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 3 statements in [\d.]+ s: 2 rows changed, 0 warnings, 1 statement skipped\.$/,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, `shop.${table}`, 1, 2)).toHaveText('leek')
    await expect(cell(page, `shop.${table}`, 2, 2)).toHaveText('kale')
    await expect(cell(page, `shop.${table}`, 3, 2)).toHaveCount(0)
  })

  // Under gbk the server reads the bytes of the file's UTF-8 as other characters than the check
  // read, and could end a string where the check saw none end: the import sends no statement
  // with text beyond ASCII then. The check says so before anything runs, and the failure says
  // that the statement was not sent, why, and what to do.
  test('says before it runs, and where it stops, that a statement is not sent after the file sets gbk', async ({
    page,
  }) => {
    const table = `gbk_${run}`
    await openShop(page)
    const dialog = await importDialog(page)
    await dialog.getByLabel('SQL file').setInputFiles(
      sqlFile(
        'gbk.sql',
        `CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(40)) DEFAULT CHARSET=utf8mb4;
SET NAMES gbk;
INSERT INTO ${table} VALUES (1, 'plain');
INSERT INTO ${table} VALUES (2, '中');
SET NAMES utf8mb4;
INSERT INTO ${table} VALUES (3, '中');
`,
      ),
    )
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await expect(dialog.getByRole('group', { name: 'Statements that won’t be sent' })).toHaveText(
      'Statement 4, on line 4, will be refused and not sent: statement 2 sets the character set gbk, in which the server would read text beyond ASCII otherwise than this check did, and statement 4 holds such text. Have the file set utf8mb4 (SET NAMES utf8mb4) instead.',
    )
    // A help: the import may start all the same.
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await page
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    const refused = dialog.getByRole('alert')
    await expect(refused).toContainText('Statement 4, on line 4 of the file, was not sent.')
    await expect(refused).toContainText(/ERROR 1235 \(42000\): .*gbk/)
    await expect(refused).not.toContainText('failed')
    await expect(dialog).toContainText(
      'The file set a character set in which the server would read this statement otherwise than this import checked it, so nothing of it reached the server, and nothing changed. Trying it again is refused the same way. To import it, have the file set utf8mb4 (SET NAMES utf8mb4) in place of that set, and import the file again.',
    )
    await expect(dialog).toContainText('What ran before statement 4 is kept.')
    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 5 statements in [\d.]+ s: 2 rows changed, 0 warnings, 1 statement skipped\.$/,
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    // What was sent under utf8mb4 again is stored as the file has it.
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, `shop.${table}`, 1, 2)).toHaveText('plain')
    await expect(cell(page, `shop.${table}`, 2, 2)).toHaveText('中')
    await expect(cell(page, `shop.${table}`, 3, 2)).toHaveCount(0)
  })

  // The check followed the file's SET of sql_mode; the server refused it for its time zone, and
  // the person skipped it. Under the session's real sql_mode, what the check read as a string
  // is a DROP of a table in another database. Nothing more runs until the rest is checked again,
  // shown, and gone on with.
  test('checks the rest again when a skipped SET leaves the session reading it otherwise, and runs none of it until told to go on', async ({
    page,
  }) => {
    const victim = `victim_${run}`
    await openShop(page)
    const query = async (sql: string) => {
      const response = await page.request.post('/api/query', {
        headers: { 'x-db-admin': '1' },
        data: { connection: 'shop', sql },
      })
      expect(response.ok(), sql).toBe(true)
      return (await response.json()) as { rows: (string | number | null)[][] }
    }
    const there = async () =>
      Number(
        (
          await query(
            `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'depot' AND TABLE_NAME = '${victim}'`,
          )
        ).rows[0]![0],
      )
    await query(`CREATE TABLE depot.${victim} (id INT)`)
    const dialog = await importDialog(page)
    await dialog.getByLabel('SQL file').setInputFiles(
      sqlFile(
        'skipped.sql',
        `SET sql_mode = 'ANSI_QUOTES';
SET sql_mode = '', time_zone = 'no/such_zone';
SELECT 1 AS "a\\"; DROP TABLE depot.${victim}; -- ";
SELECT 2;
`,
      ),
    )
    await dialog.getByRole('button', { name: 'Check file' }).click()
    const summary = dialog.getByRole('region', { name: 'What the file holds' })
    // The first check read the DROP as a string: no DROP, nothing that leaves shop.
    await expect(summary).toContainText('4 statements')
    await expect(summary).not.toContainText('DROP TABLE')
    await expect(summary).not.toContainText('leaves shop')
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await page
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    await expect(dialog.getByRole('alert')).toContainText(
      'Statement 2, on line 2 of the file, failed.',
    )
    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()

    const why = dialog.getByRole('alert', { name: 'Checked again' })
    await expect(why).toHaveText(
      'Statement 2 was skipped, and the check had read the statements after it as if it had run: the server’s session reads them otherwise. Now its sql_mode has ANSI_QUOTES, where the check took neither NO_BACKSLASH_ESCAPES nor ANSI_QUOTES. So nothing more was sent, and the rest of the file, from statement 3, was checked again as that session reads it. Read what it holds now: the import goes on only when you choose to go on.',
    )
    const rest = dialog.getByRole('region', { name: 'What the file holds' })
    await expect(rest).toContainText('3 statements left, from statement 3')
    await expect(rest).toContainText('DROP TABLE 1')
    await expect(rest).toContainText(`depot.${victim} dropped`)
    await expect(rest).toContainText(
      `1 statement leaves shop:Statement 4, line 3: DROP TABLE depot.${victim}`,
    )
    await expect(dialog.getByRole('timer', { name: 'Time left to go on' })).toContainText(
      /The import waits [12]:\d\d, then it is stopped/,
    )
    // Nothing of the rest has run, and nothing runs until it is agreed to.
    expect(await there()).toBe(1)
    await expect(dialog.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 2 of 4',
    )
    const goOn = dialog.getByRole('button', { name: 'Go on with the rest' })
    await expect(goOn).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Stop' })).toBeEnabled()
    // The import is open: the dialog doesn't close under it.
    await page.keyboard.press('Escape')
    await expect(why).toBeVisible()
    expect(await there()).toBe(1)

    await rest.getByLabel('Run them too, outside shop').check()
    await goOn.click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 4 statements in [\d.]+ s: 0 rows changed, 0 warnings, 1 statement skipped\.$/,
    )
    expect(await there()).toBe(0)
  })

  test('stops an import that waits on the rest checked again, and nothing of the rest runs', async ({
    page,
  }) => {
    const victim = `kept_${run}`
    await openShop(page)
    const query = (sql: string) =>
      page.request.post('/api/query', {
        headers: { 'x-db-admin': '1' },
        data: { connection: 'shop', sql },
      })
    expect((await query(`CREATE TABLE depot.${victim} (id INT)`)).ok()).toBe(true)
    const dialog = await start(
      page,
      `SET sql_mode = 'ANSI_QUOTES';
SET sql_mode = '', time_zone = 'no/such_zone';
SELECT 1 AS "a\\"; DROP TABLE depot.${victim}; -- ";
`,
    )
    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()
    await expect(dialog.getByRole('region', { name: 'What the file holds' })).toContainText(
      'DROP TABLE 1',
    )
    await dialog.getByRole('button', { name: 'Stop' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toContainText(
      'Stopped after statement 2 of 3.',
    )
    const left = await query(
      `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'depot' AND TABLE_NAME = '${victim}'`,
    )
    expect(Number(((await left.json()) as { rows: unknown[][] }).rows[0]![0])).toBe(1)
  })

  test('keeps an import that waits on the rest open, and closes it when nobody goes on in time', async ({
    page,
  }) => {
    const victim = `late_rest_${run}`
    const asked: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname === '/api/import-status') asked.push(pathname)
    })
    await page.clock.install()
    await openShop(page)
    const query = (sql: string) =>
      page.request.post('/api/query', {
        headers: { 'x-db-admin': '1' },
        data: { connection: 'shop', sql },
      })
    expect((await query(`CREATE TABLE depot.${victim} (id INT)`)).ok()).toBe(true)
    const dialog = await start(
      page,
      `SET sql_mode = 'ANSI_QUOTES';
SET sql_mode = '', time_zone = 'no/such_zone';
SELECT 1 AS "a\\"; DROP TABLE depot.${victim}; -- ";
`,
    )
    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()
    const timer = dialog.getByRole('timer', { name: 'Time left to go on' })
    await expect(timer).toContainText(/The import waits (2:00|1:5\d), then it is stopped/)
    const before = asked.length
    // While it waits, the server is asked about it, as between batches: it keeps the import.
    await page.clock.fastForward('01:00')
    await expect.poll(() => asked.length).toBeGreaterThan(before)
    await expect(timer).toContainText(/The import waits (1:00|0:5\d)/)
    await page.clock.fastForward('01:00')
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      'No choice was made in time, so the import was closed. Stopped after statement 2 of 3. What ran stays.',
    )
    const left = await query(
      `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'depot' AND TABLE_NAME = '${victim}'`,
    )
    expect(Number(((await left.json()) as { rows: unknown[][] }).rows[0]![0])).toBe(1)
  })

  // MariaDB runs the statement after FOR of a SET STATEMENT: the check lists that one, and a
  // DROP in another database asks for the tick before the import may start.
  test('shows the statement a SET STATEMENT … FOR runs, and asks for the tick when it leaves the database', async ({
    page,
  }) => {
    const victim = `set_for_${run}`
    await openShop(page)
    const query = async (sql: string) => {
      const response = await page.request.post('/api/query', {
        headers: { 'x-db-admin': '1' },
        data: { connection: 'shop', sql },
      })
      expect(response.ok(), sql).toBe(true)
      return (await response.json()) as { rows: (string | number | null)[][] }
    }
    await query(`CREATE TABLE depot.${victim} (id INT)`)
    const dialog = await importDialog(page)
    await dialog
      .getByLabel('SQL file')
      .setInputFiles(
        sqlFile(
          'set-for.sql',
          `SET STATEMENT max_statement_time = 0 FOR DROP TABLE depot.${victim};\nSELECT 1;\n`,
        ),
      )
    await dialog.getByRole('button', { name: 'Check file' }).click()
    const summary = dialog.getByRole('region', { name: 'What the file holds' })
    await expect(summary).toContainText('DROP TABLE 1')
    await expect(summary).toContainText(`depot.${victim} dropped`)
    await expect(summary).toContainText(
      `1 statement leaves shop:Statement 1, line 1: SET STATEMENT max_statement_time = 0 FOR DROP TABLE depot.${victim}`,
    )
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    const go = dialog.getByRole('button', { name: 'Import', exact: true })
    await expect(go).toBeDisabled()
    await summary.getByLabel('Run them too, outside shop').check()
    await expect(go).toBeEnabled()
  })

  test('stops a running import when asked: what ran stays, and nothing after it runs', async ({
    page,
  }) => {
    const table = `slow_${run}`
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
INSERT INTO ${table} VALUES (1);
DO SLEEP(60);
INSERT INTO ${table} VALUES (2);
`,
    )
    await expect(dialog.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 2 of 4',
    )
    await dialog.getByRole('button', { name: 'Stop' }).click()
    // The sleep is stopped on the server, not waited for. Whether a stopped SLEEP counts as run
    // is the server's to say; the statement after it never ran either way.
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      /^Stopped after statement [23] of 4\. What ran stays\.$/,
      { timeout: 15_000 },
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, `shop.${table}`, 1, 1)).toHaveText('1')
    await expect(cell(page, `shop.${table}`, 2, 1)).toHaveCount(0)
  })

  test('stays open through Escape and a click outside while it runs, and warns on leaving', async ({
    page,
  }) => {
    const table = `calm_${run}`
    await openShop(page)
    expect(await warnsOnLeaving(page)).toBe(false)
    // A sleep far longer than the test takes: what is looked at while it runs is not looked at
    // in a few seconds that a slow machine may not have. Stop ends it.
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
DO SLEEP(60);
INSERT INTO ${table} VALUES (1);
`,
    )
    const progress = dialog.getByRole('status', { name: 'Import progress' })
    await expect(progress).toContainText('Statement 1 of 3')
    await page.keyboard.press('Escape')
    await page.mouse.click(4, 4)
    // The workspace's shortcuts are not for what lies under a dialog.
    await page.keyboard.press(`${MOD}+p`)
    await expect(progress).toContainText('Statement 1 of 3')
    await expect(page.getByRole('dialog', { name: 'Open anything' })).toHaveCount(0)
    expect(await warnsOnLeaving(page)).toBe(true)
    // It runs on, for all of that: there is still something to stop.
    await dialog.getByRole('button', { name: 'Stop' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      /^Stopped after statement [12] of 3\. What ran stays\.$/,
      { timeout: 15_000 },
    )
    expect(await warnsOnLeaving(page)).toBe(false)
    // Over, it closes as any dialog does.
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(grid(page, `shop.${table}`)).toBeVisible()
    await expect(cell(page, `shop.${table}`, 1, 1)).toHaveCount(0)
  })

  // Connections, in the toolbar behind the dialog, takes the workspace away, and an import that
  // is open with it. Nothing there is reached while the dialog is open: not by Tab, which goes
  // round inside the dialog, and not from outside the page, since the workspace takes no focus.
  test('keeps the keys inside the dialog while an import is open: Tab never reaches what lies behind it', async ({
    page,
  }) => {
    const table = `tabs_${run}`
    await openShop(page)
    // As a host's page has around the app: something Tab stops at, before it and after it.
    await page.evaluate(() => {
      for (const where of ['afterbegin', 'beforeend'] as const) {
        document.body.insertAdjacentHTML(where, '<a href="#elsewhere">A link of the host’s</a>')
      }
    })
    // A sleep far longer than the test takes: every key below is pressed while it runs, and the
    // test says so if the import has got anywhere else by the end of them.
    const running = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);\nDO SLEEP(60);\n`,
    )
    const progress = running.getByRole('status', { name: 'Import progress' })
    await expect(progress).toContainText('Statement 1 of 2')
    const workspace = page.locator('.workspace')
    await expect(workspace).toHaveAttribute('inert', '')
    for (const key of ['Shift+Tab', 'Tab']) {
      for (let pressed = 0; pressed < 8; pressed += 1) {
        await page.keyboard.press(key)
        expect(await holdsFocus(running), `after ${key}, ${pressed + 1} times`).toBe(true)
      }
    }
    await expect(actions(running)).toHaveText(['Stop'])
    await expect(progress).toContainText('Statement 1 of 2')
    await expect(running.getByRole('alert')).toHaveCount(0)
    // Nor does a script of the page's put the focus behind the dialog.
    const connections = page.locator('button[aria-label="Connections"]')
    expect(
      await connections.evaluate((button) => (button.focus(), document.activeElement === button)),
    ).toBe(false)
    // Stopped by the keys alone.
    while ((await focused(page)) !== 'Stop') await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(running.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      /^Stopped after statement [12] of 2\. What ran stays\.$/,
      { timeout: 15_000 },
    )
    await page.keyboard.press('Escape')
    await expect(running).toHaveCount(0)

    // The second statement fails: three buttons now, and Tab goes round them.
    const failed = await start(
      page,
      `INSERT INTO ${table} VALUES (1);\nINSERT INTO ${table} VALUES (1);\nINSERT INTO ${table} VALUES (2);\n`,
    )
    await expect(failed.getByRole('alert')).toContainText('Statement 2, on line 2 of the file')
    for (const key of ['Tab', 'Shift+Tab']) {
      const stops = new Set<string>()
      for (let pressed = 0; pressed < 7; pressed += 1) {
        await page.keyboard.press(key)
        expect(await holdsFocus(failed), `after ${key}, ${pressed + 1} times`).toBe(true)
        stops.add(await focused(page))
      }
      expect([...stops].sort(), key).toEqual(['Skip it and go on', 'Stop', 'Try again'])
    }
    expect(new URL(page.url()).hash).toBe('#shop')

    // By the keys alone, the import goes on to its end.
    while ((await focused(page)) !== 'Skip it and go on') await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(failed.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 2 statements in [\d.]+ s: 2 rows changed, 0 warnings, 1 statement skipped\.$/,
    )
    // What had the focus went with its step, and the dialog has it: Close is the one stop left.
    await page.keyboard.press('Tab')
    expect(await focused(page)).toBe('Close')
    await page.keyboard.press('Enter')
    await expect(failed).toHaveCount(0)
    // The workspace takes the focus again, where it was.
    await expect(workspace).not.toHaveAttribute('inert')
    await expect(page.getByRole('button', { name: 'Import SQL' })).toBeFocused()
  })

  test('starts no import until what leaves the database is agreed to, nor of a file it can’t split', async ({
    page,
  }) => {
    await openShop(page)
    const dialog = await importDialog(page)
    await dialog
      .getByLabel('SQL file')
      .setInputFiles(
        sqlFile('leaves.sql', 'USE depot;\nCREATE TABLE crates (id INT);\nDROP TABLE crates;\n'),
      )
    await dialog.getByRole('button', { name: 'Check file' }).click()
    const summary = dialog.getByRole('region', { name: 'What the file holds' })
    await expect(summary).toContainText('1 statement leaves shop:Statement 1, line 1: USE depot')
    await expect(summary.getByRole('list', { name: 'Tables in the file' })).toHaveText(
      'depot.crates dropped, created',
    )
    const go = dialog.getByRole('button', { name: 'Import', exact: true })
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await expect(go).toBeDisabled()
    await dialog.getByRole('checkbox', { name: 'Run them too, outside shop' }).check()
    await expect(go).toBeEnabled()

    // Another file: what was agreed to and typed was for the first.
    await dialog
      .getByLabel('SQL file')
      .setInputFiles(sqlFile('other.sql', 'USE depot;\nSELECT 1;\n'))
    await expect(summary).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await expect(summary).toContainText('2 statements')
    await expect(dialog.getByLabel('Database name, to confirm')).toHaveValue('')
    await expect(
      dialog.getByRole('checkbox', { name: 'Run them too, outside shop' }),
    ).not.toBeChecked()
    await expect(go).toBeDisabled()

    await dialog
      .getByLabel('SQL file')
      .setInputFiles(sqlFile('cut.sql', "SELECT 1;\nINSERT INTO t VALUES ('never ends;\n"))
    await expect(summary).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await expect(summary.getByRole('alert')).toContainText(
      /^The file can’t be imported as it is\. Statement 2, line 2: /,
    )
    await expect(dialog.getByLabel('Database name, to confirm')).toHaveCount(0)
    await expect(go).toBeDisabled()

    // A .zip is not read at all.
    await dialog.getByLabel('SQL file').setInputFiles({
      name: 'dump.sql.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('PK\u0003\u0004'),
    })
    await expect(dialog.getByRole('alert')).toHaveText(
      'A .zip can’t be imported: unpack it and choose the .sql in it, or a .sql.gz.',
    )
    await expect(dialog.getByRole('button', { name: 'Check file' })).toBeDisabled()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
  })

  test('only explains itself on a read-only connection, and isn’t offered on PostgreSQL', async ({
    page,
  }) => {
    const asked: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.startsWith('/api/import-')) asked.push(pathname)
    })
    await openShop(page, 'Shop (read-only)')
    const dialog = await importDialog(page)
    await expect(dialog).toContainText(
      'Importing needs write access, and this connection is read-only.',
    )
    // It knows that already, and asks the server nothing it would be refused. What a dialog asks
    // it asks once it is up: by the time a request made after that is back, it would have left.
    await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      await fetch('/api/connections', { headers: { 'x-db-admin': '1' } })
    })
    expect(asked).toEqual([])
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(dialog.getByLabel('SQL file')).toHaveCount(0)
    await expect(dialog.getByRole('button')).toHaveText(['Close'])
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)

    await page.getByRole('button', { name: 'Connections' }).click()
    await page.getByRole('button', { name: 'Blog', exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText('PostgreSQL 17')
    await expect(page.getByRole('button', { name: 'Import SQL' })).toHaveCount(0)
  })

  test('closes an import nobody chose for, when the time the server waits is over', async ({
    page,
  }) => {
    const table = `late_${run}`
    await page.clock.install()
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
INSERT INTO ${table} VALUES (1);
INSERT INTO ${table} VALUES (1);
INSERT INTO ${table} VALUES (2);
`,
    )
    const timer = dialog.getByRole('timer')
    await expect(timer).toContainText(/The server waits (2:00|1:5\d) for the choice/)
    await page.clock.fastForward('01:00')
    await expect(timer).toContainText(/The server waits (1:00|0:5\d) for the choice/)
    await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible()
    // The page's clock alone has run on: the server still waits, and is told to stop.
    await page.clock.fastForward('01:00')
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      'No choice was made in time, so the import was closed. Stopped after statement 2 of 4. What ran stays.',
    )
    await expect(actions(dialog)).toHaveText(['Close'])
  })

  test('stays on the page when the browser goes back while an import is open, and says so', async ({
    page,
  }) => {
    const table = `stay_${run}`
    await openShop(page)
    // A sleep far longer than the test takes, which Stop ends: nothing here is looked at in
    // the few seconds a shorter one would give.
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
DO SLEEP(60);
INSERT INTO ${table} VALUES (1);
`,
    )
    const progress = dialog.getByRole('status', { name: 'Import progress' })
    await expect(progress).toContainText('Statement 1 of 3')
    const held = dialog.getByRole('status', { name: 'Page kept' })
    await expect(held).toHaveCount(0)
    // The Back a person presses, as far as a test can press it: the browser's own step back,
    // which Chromium calls the user's (`userInitiated`), not a script's. No page comes of it,
    // so it is waited for in vain.
    await expect(page.goBack({ timeout: 2_000 })).rejects.toThrow(/Timeout/)
    await expect(held).toHaveText(
      'The browser’s Back was held: leaving this page ends the import. Stop it first, if that is what you want.',
    )
    await expect(progress).toBeVisible()
    expect(new URL(page.url()).hash).toBe('#shop')
    // A script's step back is held as well.
    await page.evaluate(() => history.back())
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)))
    await expect(progress).toBeVisible()
    expect(new URL(page.url()).hash).toBe('#shop')
    await dialog.getByRole('button', { name: 'Stop' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      /^Stopped after statement [12] of 3\. What ran stays\.$/,
      { timeout: 15_000 },
    )
    // Over, there is nothing to hold a step back for, and nothing more to say of the one held.
    await expect(held).toHaveCount(0)
    await page.goBack()
    await expect(page.getByRole('list', { name: 'Connections' })).toBeVisible()
  })

  // Where the browser can't hold a step back (it has no Navigation API, or the step is one it
  // lets no page hold), Back takes the workspace away, dialog and all, with no question asked.
  test('ends an import whose dialog is taken away, so that none runs on unseen', async ({
    page,
  }) => {
    const table = `away_${run}`
    await withoutNavigationApi(page)
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
DO SLEEP(60);
INSERT INTO ${table} VALUES (1);
`,
    )
    await expect(dialog.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 1 of 3',
    )
    const ended = page.waitForResponse('**/api/import-end')
    await page.goBack()
    await expect(page.getByRole('list', { name: 'Connections' })).toBeVisible()
    expect((await ended).ok()).toBe(true)

    // Its place is free again, and the sleep was stopped: another import runs at once.
    await page.getByRole('button', { name: 'Shop', exact: true }).click()
    const next = await start(page, 'DO 1;\n')
    await expect(next.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
    )
    await next.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(grid(page, `shop.${table}`)).toBeVisible()
    await expect(cell(page, `shop.${table}`, 1, 1)).toHaveCount(0)
  })

  // A dump made on a server that reads a backslash as a plain character ends its strings where
  // another server wouldn't: the file is cut into statements as the import's own session reads.
  test('checks the file as the server’s sessions read strings, and again when the import’s own reads them another way', async ({
    page,
  }) => {
    const table = `paths_${run}`
    // Through a connection of its own: a session the tool opens while the server's sql_mode is
    // another keeps that mode, and stays in that connection's pool for the tests after this one.
    await openShop(page, 'Shop (another sql_mode)')
    const query = async (sql: string) => {
      const response = await page.request.post('/api/query', {
        headers: { 'x-db-admin': '1' },
        data: { connection: 'shop-modes', sql },
      })
      expect(response.ok(), sql).toBe(true)
      return (await response.json()) as { rows: (string | null)[][] }
    }
    const before = (await query('SELECT @@GLOBAL.sql_mode')).rows[0]![0]!
    try {
      await query("SET GLOBAL sql_mode = 'NO_BACKSLASH_ESCAPES'")
      const dialog = await start(
        page,
        `CREATE TABLE ${table} (id INT PRIMARY KEY, path VARCHAR(40));
INSERT INTO ${table} VALUES (1, 'C:\\');
INSERT INTO ${table} VALUES (2, 'D:\\');
`,
      )
      await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
        'Imported 3 statements',
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
      await expect(cell(page, `shop.${table}`, 1, 2)).toHaveText('C:\\')
      await expect(cell(page, `shop.${table}`, 2, 2)).toHaveText('D:\\')

      // The server's word is taken for a plain session's here; the import's session says otherwise.
      await page.route('**/api/query', async (route) => {
        const asked = route.request().postDataJSON() as { sql: string }
        if (!asked.sql.includes('@@GLOBAL.sql_mode')) return route.continue()
        const response = await route.fetch()
        const answer = (await response.json()) as { rows: string[][] }
        await route.fulfill({ response, json: { ...answer, rows: [['STRICT_TRANS_TABLES']] } })
      })
      const ended = page.waitForResponse('**/api/import-end')
      const again = await start(page, 'DO 1;\n')
      const summary = again.getByRole('region', { name: 'What the file holds' })
      await expect(summary).toContainText(
        'The import’s session reads strings another way than the first check took it to (its sql_mode has NO_BACKSLASH_ESCAPES), so the file was checked again as that session reads it, and nothing was run.',
      )
      await expect(again.getByRole('status')).toHaveCount(0)
      // The name was typed under the first summary: this one is agreed to by typing it again.
      const go = again.getByRole('button', { name: 'Import', exact: true })
      await expect(again.getByLabel('Database name, to confirm')).toHaveValue('')
      await expect(go).toBeDisabled()
      await again.getByLabel('Database name, to confirm').fill('shop')
      // The session that said so is closed, which the check didn't wait for.
      expect((await ended).ok()).toBe(true)
      await go.click()
      await page
        .getByRole('alertdialog', { name: 'Import into production?' })
        .getByRole('button', { name: 'Import' })
        .click()
      await expect(again.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
        'Imported 1 statement',
      )
    } finally {
      await query(`SET GLOBAL sql_mode = '${before}'`)
    }
  })

  // The tool restarted under an import: it knows nothing of it, and the statement it was running
  // may run on. The next import says which connection that was, and waits for it.
  test('names its last import’s connection when it starts another, after losing sight of that one', async ({
    page,
  }) => {
    await openShop(page)
    const starts: {
      asked: { previousThread?: number }
      answered?: { import: string; thread: number }
    }[] = []
    let refuse = 0
    await page.route('**/api/import-start', async (route) => {
      const start: (typeof starts)[number] = { asked: route.request().postDataJSON() }
      starts.push(start)
      if (refuse > 0) {
        refuse -= 1
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'import-thread',
              message:
                'The server is still running a statement of your last import, on its connection 7. A new import can start when that has ended.',
            },
          },
        })
      }
      const response = await route.fetch()
      if (response.ok()) start.answered = await response.json()
      await route.fulfill({ response })
    })
    const gone = {
      status: 404,
      json: { error: { code: 'unknown-import', message: 'There’s no such import.' } },
    }
    const lost = '**/api/import-{run,status,end}*'
    await page.route(lost, (route) => route.fulfill(gone))

    const dialog = await start(page, 'DO 1;\n')
    await expect(dialog.getByRole('alert')).toHaveText('There’s no such import.')
    await expect(actions(dialog)).toHaveText(['Stop and close', 'Stop', 'Ask again'])
    await page.keyboard.press('Escape')
    await dialog.getByRole('button', { name: 'Stop', exact: true }).click()
    // Asked to end, it sends nothing more of the file: it can only be stopped again.
    await expect(actions(dialog)).toHaveText(['Stop and close', 'Stop'])
    // No button leaves the import open, and none is said to: closing asks the server to end it.
    await expect(dialog).toContainText(
      'Stop and close asks the same and closes this dialog without waiting for the answer.',
    )
    const asked = page.waitForRequest('**/api/import-end')
    await dialog.getByRole('button', { name: 'Stop and close' }).click()
    await expect(dialog).toHaveCount(0)
    expect((await asked).postDataJSON()).toEqual({
      connection: 'shop',
      import: starts[0]!.answered!.import,
    })

    // The import really is open still: ended here, so that the next one finds its place free.
    await page.unroute(lost)
    const first = starts[0]!.answered!
    const ended = await page.request.post('/api/import-end', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'shop', import: first.import },
    })
    expect(ended.ok()).toBe(true)

    refuse = 1
    const again = await start(page, 'DO 1;\n')
    await expect(again.getByRole('status')).toHaveText(
      'The server is still running a statement of your last import, on its connection 7. A new import can start when that has ended.',
    )
    await expect(actions(again)).toHaveText(['Cancel'])
    await expect(again.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
      { timeout: 15_000 },
    )
    expect(starts.map((s) => s.asked.previousThread)).toEqual([
      undefined,
      first.thread,
      first.thread,
    ])

    // That one ended in sight: the one after it has no connection to name.
    await again.getByRole('button', { name: 'Close' }).click()
    const third = await start(page, 'DO 1;\n')
    await expect(third.getByRole('status').filter({ hasText: 'Imported' })).toBeVisible()
    expect(starts[3]!.asked.previousThread).toBeUndefined()
  })

  // A proxy that holds the answer, a database that takes long to connect to: nobody is kept
  // waiting under a dialog with no button. And the import the server opened meanwhile is ended
  // when its answer comes, since only the answer says which one that is.
  test('can be cancelled while the server is asked to open the import, and ends the one that opens after that', async ({
    page,
  }) => {
    await openShop(page)
    let answer!: () => void
    const kept = new Promise<void>((resolve) => (answer = resolve))
    const started: string[] = []
    await page.route('**/api/import-start', async (route) => {
      const response = await route.fetch()
      const body = (await response.json()) as { import: string }
      if (response.ok()) started.push(body.import)
      // The first answer is kept from the page until the test lets it through.
      if (started.length === 1) await kept
      await route.fulfill({ response, json: body })
    })
    /** import-start and import-end, as the page sent them: an import-end with the id it ends. */
    const sent: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname === '/api/import-start') sent.push('start')
      if (pathname === '/api/import-end') sent.push(`end ${request.postDataJSON().import}`)
    })

    const dialog = await start(page, 'DO 1;\n')
    const opening = dialog.getByRole('status').filter({ hasText: 'Opening the import…' })
    await expect(opening).toBeVisible()
    await expect(actions(dialog)).toHaveText(['Cancel'])
    await expect.poll(() => started.length).toBe(1)
    // Not by Escape or a click outside, as with anything under way.
    await page.keyboard.press('Escape')
    await page.mouse.click(4, 4)
    await expect(opening).toBeVisible()

    await dialog.getByRole('button', { name: 'Cancel' }).click()
    const go = dialog.getByRole('button', { name: 'Import', exact: true })
    await expect(go).toBeEnabled()
    await expect(opening).toHaveCount(0)
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    expect(sent).toEqual(['start'])

    // Asked again before that answer came. The server holds the first import open, and would
    // refuse a second as one too many: this one waits for the first to be ended, as opening,
    // and can be cancelled meanwhile.
    await go.click()
    const production = page.getByRole('alertdialog', { name: 'Import into production?' })
    await production.getByRole('button', { name: 'Import' }).click()
    await expect(opening).toBeVisible()
    await expect(actions(dialog)).toHaveText(['Cancel'])
    expect(sent).toEqual(['start'])

    // The answer comes after all: its import is ended, and then the next one opens, and runs.
    answer()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
    )
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    expect(started).toHaveLength(2)
    expect(sent.slice(0, 3)).toEqual(['start', `end ${started[0]}`, 'start'])
  })

  // An import whose dialog is gone (a reload, a tab that crashed, another window) holds its
  // connection's place, and its locks, until the server's idle time is over. Another window of
  // the same viewer offers to end it, says first what that does, and then imports.
  test('ends the viewer’s import that another window has open, when asked, and then imports', async ({
    page,
  }) => {
    const table = `elsewhere_${run}`
    await openShop(page)
    const first = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);\nDO SLEEP(60);\nINSERT INTO ${table} VALUES (1);\n`,
    )
    await expect(first.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 1 of 3',
    )

    const other = await page.context().newPage()
    await openShop(other)
    const dialog = await importDialog(other)
    const notice = dialog.getByRole('group', { name: 'Import open elsewhere' })
    await expect(notice).toHaveText(
      'You have an import open on this connection, from another window or an earlier visit. A new one can start when that has ended. End it here, or the server closes it once nothing has asked about it for 5 minutes.End that import',
    )
    const ask = other.getByRole('alertdialog', { name: 'End that import?' })
    await notice.getByRole('button', { name: 'End that import' }).click()
    await expect(ask).toContainText(
      'Your import on Shop that another window or an earlier visit has open is ended: the statement it runs is stopped, and a transaction it has open is rolled back. What it committed stays.',
    )
    // Nothing is ended without a yes.
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(ask).toHaveCount(0)
    await expect(first.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 1 of 3',
    )
    await notice.getByRole('button', { name: 'End that import' }).click()
    const ended = other.waitForRequest('**/api/import-end')
    await ask.getByRole('button', { name: 'End import' }).click()
    expect((await ended).postDataJSON()).toEqual({ connection: 'shop', current: true })
    // The options were read again: nothing is open any more.
    await expect(notice).toHaveCount(0)
    await expect(dialog.getByRole('alert')).toHaveCount(0)

    // The first window hears that its import was ended, and how far it had got. Whether a
    // stopped SLEEP counts as run is the server's to say.
    await expect(first.getByRole('alert')).toHaveText(
      /^The server closed the import after statement [12]\.$/,
      { timeout: 15_000 },
    )
    await expect(actions(first)).toHaveText(['Close'])

    // And this one imports.
    await dialog.getByLabel('SQL file').setInputFiles(sqlFile('next.sql', 'DO 1;\n'))
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await other
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
    )
    await other.close()
  })

  // Told by the server that an import of the viewer's is open on the connection, the dialog
  // offers to end it there, as it does when it opens.
  test('offers to end the open import when the server refuses a start for it', async ({ page }) => {
    await openShop(page)
    const dialog = await importDialog(page)
    await dialog.getByLabel('SQL file').setInputFiles(sqlFile('one.sql', 'DO 1;\n'))
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    // Opened meanwhile from elsewhere: this dialog read the options before it was.
    const elsewhere = await page.request.post('/api/import-start', {
      headers: { 'x-db-admin': '1' },
      data: {
        connection: 'shop',
        database: 'shop',
        confirm: 'shop',
        file: { name: 'elsewhere.sql', size: 1, statements: 1 },
      },
    })
    expect(elsewhere.ok()).toBe(true)
    const notice = dialog.getByRole('group', { name: 'Import open elsewhere' })
    await expect(notice).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await page
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    await expect(dialog.getByRole('alert')).toContainText(
      'You already have an import open on connection "shop".',
    )
    // The end is held on its way: until it is through, the server would refuse an import here.
    let through!: () => void
    const held = new Promise<void>((resolve) => (through = resolve))
    await page.route('**/api/import-end', async (route) => {
      await held
      await route.continue()
    })
    await notice.getByRole('button', { name: 'End that import' }).click()
    await page
      .getByRole('alertdialog', { name: 'End that import?' })
      .getByRole('button', { name: 'End import' })
      .click()
    await expect(notice).toContainText('It is being ended.')
    await expect(notice.getByRole('button')).toHaveCount(0)
    const go = dialog.getByRole('button', { name: 'Import', exact: true })
    await expect(go).toBeDisabled()
    through()
    await expect(notice).toHaveCount(0)
    await page.unroute('**/api/import-end')
    await expect(go).toBeEnabled()
    await go.click()
    await page
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
    )
  })

  // What the options said when the dialog opened is of before its own import: once that has
  // ended, they are read again, and an import that was open elsewhere then isn't shown as open.
  test('shows no import open elsewhere after its own has ended, however the options said one was', async ({
    page,
  }) => {
    await openShop(page)
    const elsewhere = await page.request.post('/api/import-start', {
      headers: { 'x-db-admin': '1' },
      data: {
        connection: 'shop',
        database: 'shop',
        confirm: 'shop',
        file: { name: 'elsewhere.sql', size: 1, statements: 1 },
      },
    })
    expect(elsewhere.ok()).toBe(true)
    // The options are read when the dialog opens; any reading after that is held until let go.
    let asked = 0
    let reading!: () => void
    const read = new Promise<void>((resolve) => (reading = resolve))
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    await page.route('**/api/import-options*', async (route) => {
      asked += 1
      if (asked > 1) {
        reading()
        await answered
      }
      await route.continue()
    })
    const dialog = await importDialog(page)
    const notice = dialog.getByRole('group', { name: 'Import open elsewhere' })
    await expect(notice).toBeVisible()
    // Ended from elsewhere too, which this dialog doesn't hear of.
    expect((await endOpen(page)).ok()).toBe(true)
    await dialog.getByLabel('SQL file').setInputFiles(sqlFile('one.sql', 'DO 1;\n'))
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await page
      .getByRole('alertdialog', { name: 'Import into production?' })
      .getByRole('button', { name: 'Import' })
      .click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
    )
    // Not shown from what the options said before, while they are read again.
    await expect(notice).toHaveCount(0)
    await read
    await expect(notice).toHaveCount(0)
    // Nor once they were: the server says how this dialog's own import ended.
    const reread = page.waitForResponse('**/api/import-options*')
    answer()
    await reread
    await expect(notice).toHaveCount(0)
    await page.unroute('**/api/import-options*')
  })

  // The server may be ending the import already: by its own limits, or for another window.
  test('offers no End for an import open elsewhere that the server is ending', async ({ page }) => {
    await openShop(page)
    await page.route('**/api/import-options*', async (route) => {
      const response = await route.fetch()
      const options = (await response.json()) as object
      const ending = { state: 'running', done: 1, inTransaction: false, ending: true }
      await route.fulfill({
        response,
        json: { ...options, current: { ...ending, noBackslashEscapes: false, ansiQuotes: false } },
      })
    })
    const notice = (await importDialog(page)).getByRole('group', { name: 'Import open elsewhere' })
    await expect(notice).toHaveText(
      'You have an import open on this connection, from another window or an earlier visit. A new one can start when that has ended. It is being ended.',
    )
    await expect(notice.getByRole('button')).toHaveCount(0)
  })

  // A choice waits on an import that another window can end: the dialog keeps asking about it,
  // and hears so then.
  test('leaves the choice when another window ends the import that waits on it', async ({
    page,
  }) => {
    const table = `left_${run}`
    await page.clock.install()
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
INSERT INTO ${table} VALUES (1);
INSERT INTO ${table} VALUES (1);
`,
    )
    await expect(dialog.getByRole('alert')).toContainText(
      'Statement 3, on line 3 of the file, failed.',
    )
    expect((await endOpen(page)).ok()).toBe(true)
    await page.clock.fastForward(45_000)
    await expect(dialog.getByRole('alert')).toHaveText(
      'The server closed the import after statement 2.Statement 3 failed: ERROR 1062 (23000)',
    )
    await expect(actions(dialog)).toHaveText(['Close'])
    await expect(dialog.getByRole('timer')).toHaveCount(0)
  })

  // A dump that is one transaction from its first statement, longer than the text the runner
  // keeps: rolled back, it can't be sent again. A deadlock takes a second session at the right
  // moment, so the server's answers are played to the dialog, for the real file's text.
  test('offers only Stop after a rollback of a transaction longer than the text it keeps', async ({
    page,
  }) => {
    test.setTimeout(180_000)
    // A little over 1 MB each: 33 of them hold more than the 33,554,432 characters kept.
    const big = `DO '${'x'.repeat(1_048_576)}'`
    const statements = ['START TRANSACTION', ...Array.from({ length: 33 }, () => big), 'DO 1']
    const failing = statements.length
    const ran = (n: number) => ({ type: 'statement', n, affected: 0, warnings: 0, rows: 0, ms: 1 })
    await page.route('**/api/import-run*', (route) => {
      const query = new URL(route.request().url()).searchParams
      const first = Number(query.get('start'))
      const count = Number(query.get('count'))
      const numbers = Array.from({ length: count }, (_, i) => first + i)
      const lines: object[] = [{ type: 'accepted', start: first, count }]
      for (const n of numbers) {
        if (n === failing) {
          lines.push({
            type: 'failed',
            n,
            error: {
              errno: 1213,
              code: '40001',
              message: 'Deadlock found when trying to get lock',
            },
            state: 'rolled-back',
            done: 0,
            since: 1,
          })
          break
        }
        lines.push(ran(n))
      }
      if (!numbers.includes(failing)) {
        lines.push({ type: 'done', done: numbers.at(-1), inTransaction: true, since: 1 })
      }
      return route.fulfill({
        contentType: 'application/x-ndjson; charset=utf-8',
        body: lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
      })
    })
    // The import that was really opened is really ended; the dialog hears the played one's end.
    await page.route('**/api/import-end', async (route) => {
      await route.fetch()
      await route.fulfill({ json: { done: 0, rolledBack: false } })
    })
    await openShop(page)
    const dialog = await start(page, `${statements.join(';\n')};\n`)
    await expect(dialog.getByRole('alert')).toContainText(
      `Statement ${failing}, on line ${failing} of the file, failed.ERROR 1213 (40001): Deadlock found when trying to get lock`,
      { timeout: 120_000 },
    )
    await expect(dialog).toContainText(
      'The server rolled the file’s transaction back: what ran from statement 1 on is undone, and what ran before it is kept. Not undone with it: rows those statements put into tables without transactions (MyISAM, Aria), which the server kept.',
    )
    await expect(dialog.locator('.notice.warning')).toHaveText(
      'The server rolled the file’s transaction back from statement 1. To run it again the file’s text from there on is needed, and no more than its last 33,554,432 characters are kept. The import can only be stopped here.',
    )
    await expect(dialog.getByRole('timer', { name: 'Time left to stop' })).toHaveText(
      /^The server waits [12]:\d\d, then closes the import itself: its connection may hold locks on a live database\.$/,
    )
    await expect(dialog.getByRole('timer', { name: 'Time left to choose' })).toHaveCount(0)
    await expect(actions(dialog)).toHaveText(['Stop'])
    await dialog.getByRole('button', { name: 'Stop' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      `Stopped before statement 1 of ${failing} was done.When statement ${failing} failed, the server rolled the file’s open transaction back: what ran in it is undone. It was open from statement 1 at the earliest.`,
    )
  })

  test('gives up asking the server to open the import after a minute, and says what may be open', async ({
    page,
  }) => {
    await page.clock.install()
    await openShop(page)
    // Never answered, and never sent on: nothing opens.
    await page.route('**/api/import-start', () => {})
    const given: string[] = []
    page.on('requestfailed', (request) => {
      if (request.url().endsWith('/api/import-start')) given.push(request.failure()!.errorText)
    })
    const dialog = await start(page, 'DO 1;\n')
    await expect(dialog.getByRole('status')).toHaveText('Opening the import…')
    await page.clock.fastForward(59_000)
    await expect(dialog.getByRole('status')).toHaveText('Opening the import…')
    expect(given).toEqual([])
    await page.clock.fastForward(1_000)
    await expect(dialog.getByRole('alert')).toHaveText(
      'The server didn’t say within 60 seconds whether the import opened, and it wasn’t waited for longer. If one did open, the server closes it once nothing has asked about it for 5 minutes.',
    )
    await expect(dialog.getByRole('status')).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeEnabled()
    // The request was let go of, not left to hang.
    expect(given).toHaveLength(1)
  })

  // The e2e's other logins have every privilege: this one may read and add rows, no more.
  test('lists what the connection’s login may not run of the file, before anything runs', async ({
    page,
  }) => {
    const table = `grants_${run}`
    await openShop(page, 'Shop (few grants)')
    const dialog = await importDialog(page)
    await expect(dialog.getByLabel('Database to import into').getByRole('option')).toHaveText([
      'shop',
    ])
    await dialog.getByLabel('SQL file').setInputFiles(
      sqlFile(
        'grants.sql',
        `CREATE TABLE ${table} (id INT PRIMARY KEY);
ALTER TABLE ${table} ADD name VARCHAR(40);
INSERT INTO ${table} VALUES (1, 'Ada');
INSERT INTO customers VALUES (3, 'Edsger');
`,
      ),
    )
    await dialog.getByRole('button', { name: 'Check file' }).click()
    const summary = dialog.getByRole('region', { name: 'What the file holds' })
    const may = summary
      .locator('.notice')
      .filter({ hasText: 'By its grants, the connection’s login may not run all of this in shop:' })
    // INSERT, which two statements need, it may run: that is not listed.
    await expect(may.getByRole('listitem')).toHaveText([
      'CREATE, which 1 statement needs',
      'ALTER, which 1 statement needs',
    ])

    // The server says the same, at the first of them; and nothing ran.
    await dialog.getByLabel('Database name, to confirm').fill('shop')
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText(
      /Statement 1, on line 1 of the file, failed\.ERROR 1142 \(42000\): CREATE command denied to user 'clerk'@/,
    )
    await dialog.getByRole('button', { name: 'Stop' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Stopped' })).toHaveText(
      'Stopped before statement 1 of 4 was done.',
    )
  })

  test('stops checking a file when asked, and not for Escape or a click outside', async ({
    page,
  }) => {
    // The file of the first check is handed out a chunk at a time, and held once 2 MB of it are
    // out: what is read of it after the cancel is counted, and whether it was let go of.
    await page.addInitScript(() => {
      const stream = Blob.prototype.stream
      const read = { pulled: 0, ended: false, cancelled: false, open: () => {} }
      Object.assign(window, { fileRead: read })
      const held = new Promise<void>((resolve) => (read.open = resolve))
      let first = true
      Blob.prototype.stream = function (this: Blob) {
        if (this.size < 10_000_000 || !first) return stream.call(this)
        first = false
        const chunks = stream.call(this).getReader()
        // Handed on 64 KiB at a time: how much the browser's own stream gives at once differs
        // between systems, and on CI's Linux the file had all come before the cancel did.
        let rest = new Uint8Array(0)
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (read.pulled >= 2_097_152) await held
            if (rest.byteLength === 0) {
              const { done, value } = await chunks.read()
              if (done) {
                read.ended = true
                return controller.close()
              }
              rest = value
            }
            const piece = rest.slice(0, 65_536)
            rest = rest.subarray(piece.byteLength)
            read.pulled += piece.byteLength
            controller.enqueue(piece)
          },
          cancel(reason) {
            read.cancelled = true
            return chunks.cancel(reason)
          },
        })
      } as typeof Blob.prototype.stream
    })
    type Read = { pulled: number; ended: boolean; cancelled: boolean; open(): void }
    const fileRead = () => page.evaluate(() => (window as unknown as { fileRead: Read }).fileRead)
    await openShop(page)
    // What the check asks the server beside reading the file is kept waiting, so that it is
    // still checking whenever the test looks, however fast the file was read.
    let answer!: () => void
    const kept = new Promise<void>((resolve) => (answer = resolve))
    let hold = true
    await page.route('**/api/tables*', async (route) => {
      if (hold) await kept
      await route.continue()
    })
    const dialog = await importDialog(page)
    await expect(dialog.getByLabel('SQL file')).toBeVisible()
    // 24 MB of statements: long enough for its reading to show.
    const row =
      "INSERT INTO big VALUES (1, 'a row of a file that is long enough to take a while');\n"
    const statements = Math.ceil((24 * 1_048_576) / row.length)
    await dialog.getByLabel('SQL file').setInputFiles(sqlFile('big.sql', row.repeat(statements)))
    await dialog.getByRole('button', { name: 'Check file' }).click()
    const checking = dialog.getByRole('status').filter({ hasText: 'Checking the file' })
    await expect(checking).toHaveText(/^Checking the file: [\d.]+ MB read…$/)
    await expect(actions(dialog)).toHaveText(['Cancel check'])
    await page.keyboard.press('Escape')
    await page.mouse.click(4, 4)
    await expect(checking).toBeVisible()
    await expect(actions(dialog)).toHaveText(['Cancel check'])

    await dialog.getByRole('button', { name: 'Cancel check' }).click()
    const summary = dialog.getByRole('region', { name: 'What the file holds' })
    await expect(actions(dialog)).toHaveText(['Cancel', 'Check file'])
    await expect(checking).toHaveCount(0)
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    // The file is handed out again: the check that was cancelled reads no more of it than the
    // chunk it was waiting for, and lets it go.
    await page.evaluate(() => (window as unknown as { fileRead: Read }).fileRead.open())
    await expect.poll(async () => (await fileRead()).cancelled).toBe(true)
    const { pulled, ended } = await fileRead()
    expect(ended).toBe(false)
    expect(pulled).toBeLessThan(12 * 1_048_576)
    // What the server answers now is for a check nobody waits for: no summary comes of it.
    const listed = page.waitForResponse('**/api/tables*')
    hold = false
    answer()
    await listed
    await expect(summary).toHaveCount(0)
    await expect(actions(dialog)).toHaveText(['Cancel', 'Check file'])

    // Asked again, the file is read to its end.
    await dialog.getByRole('button', { name: 'Check file' }).click()
    await expect(summary).toContainText(
      `${statements.toLocaleString('en')} statements, ${((statements * row.length) / 1_048_576).toLocaleString('en', { maximumFractionDigits: 1 })} MB of SQL. Nothing has run yet.`,
      { timeout: 30_000 },
    )
  })

  // A phpMyAdmin data-only export is one transaction; so is a `mysqldump --no-autocommit` table.
  test('says what a rollback undid and what stays: at the end of a file that left its transaction open, and at a stop', async ({
    page,
  }) => {
    const table = `open_${run}`
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO ${table} VALUES (1);
START TRANSACTION;
INSERT INTO ${table} VALUES (2);
INSERT INTO ${table} VALUES (3);
`,
    )
    const ended = dialog.getByRole('status').filter({ hasText: 'Ran 5 statements' })
    await expect(ended).toHaveText(
      /^Ran 5 statements in [\d.]+ s: 0 warnings\. Not all of what they did is kept\.What ran before statement 3 stays\.The file left a transaction open from statement 3: it was rolled back, as the mysql client does at the end of a file, and what statements 3 to 5 did in it is undone\.The statements reported 3 rows changed, those undone among them\.$/,
    )
    // Not the green of an import that is all there.
    await expect(ended).toHaveClass(/\bwarning\b/)
    await expect(dialog).not.toContainText('Imported')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(cell(page, `shop.${table}`, 1, 1)).toHaveText('1')
    await expect(cell(page, `shop.${table}`, 2, 1)).toHaveCount(0)

    const stopped = await start(
      page,
      `INSERT INTO ${table} VALUES (4);
START TRANSACTION;
INSERT INTO ${table} VALUES (5);
DO SLEEP(60);
INSERT INTO ${table} VALUES (6);
`,
    )
    await expect(stopped.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 3 of 5',
    )
    await stopped.getByRole('button', { name: 'Stop' }).click()
    // Whether a stopped SLEEP counts as run is the server's to say.
    const said = stopped.getByRole('status').filter({ hasText: 'Stopped' })
    await expect(said).toHaveText(
      /^Stopped after statement ([34]) of 5\.What ran before statement 2 stays\.The file had a transaction open from statement 2: it was rolled back, and what statements 2 to \1 did in it is undone\.$/,
      { timeout: 15_000 },
    )
    await expect(said).not.toContainText('What ran stays')
    await stopped.getByRole('button', { name: 'Close' }).click()
    // As it says: the row from before the transaction is there, the one put in inside it is not.
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(cell(page, `shop.${table}`, 2, 1)).toHaveText('4')
    await expect(cell(page, `shop.${table}`, 3, 1)).toHaveCount(0)
  })

  // A deadlock takes a second session at the right moment. What the server says of one is played
  // to the dialog here in the server's place, and the dialog is held to it.
  test('says what the server rolled back when a statement failed: at the choice, after a stop there, and when the server closed the import on it', async ({
    page,
  }) => {
    const ran = (n: number) => ({ type: 'statement', n, affected: 1, warnings: 0, rows: 0, ms: 1 })
    const deadlock = {
      type: 'failed',
      n: 4,
      error: { errno: 1213, code: '40001', message: 'Deadlock found when trying to get lock' },
      state: 'rolled-back',
      // Back before the transaction that statement 2 opened.
      done: 1,
      since: 2,
    }
    let last: object = deadlock
    await page.route('**/api/import-run*', (route) =>
      route.fulfill({
        contentType: 'application/x-ndjson; charset=utf-8',
        body: [{ type: 'accepted', start: 1, count: 5 }, ran(1), ran(2), ran(3), last]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(''),
      }),
    )
    // The import that was really opened is really ended; the dialog hears the played one's end.
    await page.route('**/api/import-end', async (route) => {
      await route.fetch()
      await route.fulfill({ json: { done: 1, rolledBack: false } })
    })
    const file = `INSERT INTO a VALUES (1);
START TRANSACTION;
INSERT INTO a VALUES (2);
INSERT INTO a VALUES (3);
COMMIT;
`
    const undone =
      'When statement 4 failed, the server rolled the file’s open transaction back: what ran in it is undone. It was open from statement 2 at the earliest, and what ran before that stays.'
    await openShop(page)
    const dialog = await start(page, file)
    await expect(dialog.getByRole('alert')).toContainText(
      'Statement 4, on line 4 of the file, failed.ERROR 1213 (40001): Deadlock found when trying to get lock',
    )
    await expect(dialog).toContainText(
      'The server rolled the file’s transaction back: what ran from statement 2 on is undone, and what ran before it is kept. Trying again runs the file again from statement 2.',
    )
    await expect(dialog.getByRole('status', { name: 'Import progress' })).toContainText(
      'Statement 1 of 5',
    )
    await dialog.getByRole('button', { name: 'Stop' }).click()
    const stopped = dialog.getByRole('status').filter({ hasText: 'Stopped' })
    await expect(stopped).toHaveText(`Stopped after statement 1 of 5.${undone}`)
    await expect(stopped).not.toContainText('What ran stays')
    await dialog.getByRole('button', { name: 'Close' }).click()

    // The server couldn't have run what it undid again as it first ran, and closed the import.
    last = { ...deadlock, ended: true }
    const closed = await start(page, file)
    await expect(closed.getByRole('alert')).toHaveText(
      `The server closed the import after statement 4 failed.Statement 4 failed: ERROR 1213 (40001): Deadlock found when trying to get lock${undone}`,
    )
    await expect(actions(closed)).toHaveText(['Close'])
    await closed.getByRole('button', { name: 'Close' }).click()
    // The end that was played closed nothing on the server: the import that was really opened
    // is ended here, for the next one to find its place free.
    expect((await endOpen(page)).ok()).toBe(true)

    // A procedure's call failed, and the transaction is gone: committed inside, or rolled back
    // there. The server can't tell, so neither is said, and nothing is offered again.
    last = {
      ...deadlock,
      error: { errno: 1644, code: '45000', message: 'No stock' },
      state: 'unknown',
      ended: true,
    }
    const unknown = await start(page, file)
    await expect(unknown.getByRole('alert')).toHaveText(
      'The server closed the import when statement 4 failed.Statement 4 failed: ERROR 1644 (45000): No stockStatement 4 failed inside a transaction the file had opened at statement 2, and the server can’t tell what became of that transaction. Whether statements 2 to 3 were kept is not known: look at the tables before importing again.',
    )
    await expect(actions(unknown)).toHaveText(['Close'])
  })

  // A statement left out of a transaction that the server then rolls back is not left out any
  // more: it goes again with the transaction. That is said before the choice and after it ran,
  // and only what the server did leave out is counted as skipped, never a click. As above, the
  // server's answers are played to the dialog.
  test('says when a skipped statement is sent again with its transaction, and counts as skipped only what the server left out', async ({
    page,
  }) => {
    const ran = (n: number) => ({ type: 'statement', n, affected: 1, warnings: 0, rows: 0, ms: 1 })
    const failed = (n: number, state: string, done: number) => ({
      type: 'failed',
      n,
      error: { errno: 1062, code: '23000', message: `Duplicate entry '${n}' for key 'PRIMARY'` },
      state,
      done,
      since: 2,
    })
    // What each batch is answered, by where it starts: 3 fails in the transaction 2 opened, is
    // left out, and then 4 meets a deadlock that undoes the transaction, 3's place in it too.
    const answers: Record<string, object[]> = {
      '1': [ran(1), ran(2), failed(3, 'uncommitted', 2)],
      '3': [failed(4, 'rolled-back', 1)],
      '2': [ran(2), ran(3), ran(4), ran(5), { type: 'done', done: 5, inTransaction: false }],
    }
    await page.route('**/api/import-run*', (route) => {
      const query = new URL(route.request().url()).searchParams
      const accepted = {
        type: 'accepted',
        start: Number(query.get('start')),
        count: Number(query.get('count')),
      }
      return route.fulfill({
        contentType: 'application/x-ndjson; charset=utf-8',
        body: [accepted, ...answers[query.get('start')!]!]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(''),
      })
    })
    // The import that was really opened is really ended; the dialog hears the played one's end.
    await page.route('**/api/import-end', async (route) => {
      await route.fetch()
      await route.fulfill({ json: { done: 5, rolledBack: false } })
    })
    await openShop(page)
    const dialog = await start(
      page,
      'INSERT INTO a VALUES (1);\nSTART TRANSACTION;\nINSERT INTO a VALUES (1);\nINSERT INTO a VALUES (2);\nCOMMIT;\n',
    )
    await expect(dialog.getByRole('alert')).toContainText('Statement 3, on line 3 of the file')
    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()
    await expect(dialog.getByRole('alert')).toContainText('Statement 4, on line 4 of the file')
    await expect(dialog).toContainText(
      'Statement 3 was skipped before. The server rolled back the transaction it was in, and no longer takes it as one to skip: trying again, or skipping this one, sends it again.',
    )
    await dialog.getByRole('button', { name: 'Try again' }).click()
    // One click on Skip, and nothing skipped: statement 3 ran.
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toHaveText(
      /^Imported 5 statements in [\d.]+ s: 3 rows changed, 0 warnings\.Statement 3 was skipped at first, and ran after all: it was sent again with the transaction the server rolled back\.$/,
    )
  })

  // The server closes an import nothing has asked about for a while, and how long it waits for
  // the choice after a failure is a host's to set, to more than that too.
  test('keeps asking the server about an import that waits for a choice, and goes on when one is made', async ({
    page,
  }) => {
    // A name of its own: another describe's `run` may be the same, and its tables are in shop too.
    const table = `waiting_${run}`
    const asked: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname === '/api/import-status') asked.push(pathname)
    })
    await page.clock.install()
    await openShop(page)
    const dialog = await start(
      page,
      `CREATE TABLE ${table} (id INT PRIMARY KEY);
INSERT INTO ${table} VALUES (1);
INSERT INTO ${table} VALUES (1);
INSERT INTO ${table} VALUES (2);
`,
    )
    await expect(dialog.getByRole('timer')).toContainText(/The server waits (2:00|1:5\d) for/)
    expect(asked).toHaveLength(0)
    await page.clock.fastForward(45_000)
    await expect.poll(() => asked.length).toBe(1)
    await page.clock.fastForward(45_000)
    await expect.poll(() => asked.length).toBe(2)
    await dialog.getByRole('button', { name: 'Skip it and go on' }).click()
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 3 statements',
    )
    // The choice is made: the server was asked once more, how its session reads the file now,
    // before anything was sent. Then nothing is waited for, and nothing asked.
    expect(asked).toHaveLength(3)
    await page.clock.fastForward(90_000)
    await page.evaluate(() => fetch('/api/connections', { headers: { 'x-db-admin': '1' } }))
    expect(asked).toHaveLength(3)
  })

  // A fetch that stalls (a slow proxy) must not hold the workspace under an overlay nobody can close.
  test('can be closed while the dialog’s code is on its way, and opens once that has come', async ({
    page,
  }) => {
    await openShop(page)
    let arrive!: () => void
    const stalled = new Promise<void>((resolve) => (arrive = resolve))
    await page.route('**/assets/ImportDialog-*.js', async (route) => {
      await stalled
      await route.continue()
    })
    const open = page.getByRole('button', { name: 'Import SQL' })
    const loading = page.getByRole('dialog', { name: 'Import SQL' })
    await open.click()
    await expect(loading).toContainText('Loading…')
    await expect(loading.getByRole('button')).toHaveText(['Close'])
    await page.keyboard.press('Escape')
    await expect(loading).toHaveCount(0)
    // The focus is back where it was, and the workspace is there to use.
    await expect(open).toBeFocused()
    await page.getByRole('button', { name: /^customers/ }).click()
    await expect(cell(page, 'shop.customers', 1, 2)).toHaveText('Ada')

    await open.click()
    await loading.getByRole('button', { name: 'Close' }).click()
    await expect(loading).toHaveCount(0)
    await open.click()
    await expect(loading).toContainText('Loading…')
    await page.mouse.click(4, 4)
    await expect(loading).toHaveCount(0)

    await open.click()
    await expect(loading).toContainText('Loading…')
    arrive()
    await expect(loading.getByLabel('SQL file')).toBeVisible()
  })

  test('says so when the dialog’s code can’t be fetched, and tries again when asked', async ({
    page,
  }) => {
    await openShop(page)
    let refuse = true
    await page.route('**/assets/ImportDialog-*.js', (route) =>
      refuse ? route.abort() : route.continue(),
    )
    await page.getByRole('button', { name: 'Import SQL' }).click()
    const failed = page.getByRole('alertdialog', { name: 'Import SQL' })
    await expect(failed.getByRole('alert')).toHaveText('The import dialog didn’t load.')
    refuse = false
    await failed.getByRole('button', { name: 'Try again' }).click()
    await expect(
      page.getByRole('dialog', { name: 'Import SQL' }).getByLabel('SQL file'),
    ).toBeVisible()
  })

  // The dialog, and all that reads, checks and sends a file, are one file of their own, and the
  // splitter it shares with the SQL editor another: a visit that imports nothing never downloads
  // them, and an import downloads nothing else.
  test('fetches the import’s code when the dialog first opens: its own and the splitter’s, for the whole import', async ({
    page,
  }) => {
    const scripts: string[] = []
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname)
    })
    await openShop(page)
    await expect(page.getByRole('button', { name: /^customers/ })).toBeVisible()
    expect(scripts).toHaveLength(1)

    const dialog = await start(page, 'DO 1;\n')
    await expect(dialog.getByRole('status').filter({ hasText: 'Imported' })).toContainText(
      'Imported 1 statement',
    )
    expect(scripts).toHaveLength(3)
    expect(scripts.slice(1).sort()).toEqual([
      expect.stringMatching(/\/assets\/ImportDialog-[\w-]+\.js$/),
      expect.stringMatching(/\/assets\/lex-[\w-]+\.js$/),
    ])
    // A second dialog has the code already.
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect((await importDialog(page)).getByLabel('SQL file')).toBeVisible()
    expect(scripts).toHaveLength(3)
  })
})

test.describe('dropping and emptying from the sidebar', () => {
  /** In every name made, so that a test run again finds none of its own there. */
  const run = Date.now().toString(36)

  // Signed in first: what each test makes, it makes through the API.
  test.beforeEach(async ({ page }) => signIn(page))

  /** One statement on the server's root connection, which names no database. */
  const query = async (page: Page, sql: string) => {
    const response = await page.request.post('/api/query', {
      headers: { 'x-db-admin': '1' },
      data: { connection: 'server', sql },
    })
    expect(response.ok(), await response.text()).toBe(true)
    return (await response.json()) as { rows: string[][] }
  }

  async function openMariaDb(page: Page, label: string) {
    await signIn(page)
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(page.getByLabel('Connection', { exact: true })).toContainText(/MariaDB 11\.4/)
  }

  /** A table's or view's row in the sidebar. */
  const row = (page: Page, name: string) =>
    page
      .getByRole('list', { name: 'Items' })
      .getByRole('listitem')
      // The row itself, not the group's item that holds it.
      .filter({
        has: page.getByRole('button', { name: new RegExp(`^${name}`) }),
        hasNot: page.getByRole('list'),
      })

  /** Opens a row's ⋯ menu with the mouse, as a person does: the ⋯ shows once the row is hovered. */
  async function menuOf(page: Page, name: string) {
    await row(page, name).hover()
    await row(page, name).getByRole('button', { name: 'More' }).click()
    const menu = page.getByRole('menu', { name })
    await expect(menu).toBeVisible()
    return menu
  }

  test('drops a table on production, after its name is typed and the second question; its tab closes', async ({
    page,
  }) => {
    const table = `gone_${run}`
    await query(page, `CREATE TABLE shop.${table} (id INT PRIMARY KEY, note TEXT)`)
    await query(page, `INSERT INTO shop.${table} VALUES (1, 'a'), (2, 'b')`)
    await openMariaDb(page, 'Shop')
    await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
    await expect(page.getByRole('tab', { name: new RegExp(table) })).toBeVisible()
    const menu = await menuOf(page, table)
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Open',
      'Structure',
      'Empty table…',
      'Drop table…',
    ])
    await menu.getByRole('menuitem', { name: 'Drop table…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Drop table' })
    await expect(dialog.getByRole('list', { name: 'What goes' })).toContainText('2 rows')
    await expect(dialog.getByRole('list', { name: 'What goes' })).toContainText(
      'Its open tab closes.',
    )
    await dialog.getByRole('button', { name: 'Review' }).click()
    await expect(dialog.getByRole('region', { name: 'Statement' })).toHaveText(
      `DROP TABLE \`shop\`.\`${table}\`;`,
    )
    await expect(dialog).toContainText('MariaDB can’t undo this.')
    await expect(dialog.getByRole('button', { name: 'Copy CREATE TABLE' })).toBeVisible()
    const drop = dialog.getByRole('button', { name: 'Drop on production' })
    await expect(drop).toHaveClass(/danger/)
    await expect(drop).toBeDisabled()
    await dialog.getByLabel('Name, to confirm').fill(table.slice(0, -1))
    await expect(drop).toBeDisabled()
    await dialog.getByLabel('Name, to confirm').fill(table)
    await drop.click()
    // The second question, as Import SQL asks; cancelled, nothing is sent.
    const again = page.getByRole('alertdialog', { name: 'Drop on production?' })
    await expect(again).toContainText('Shop is tagged production.')
    await again.getByRole('button', { name: 'Cancel' }).click()
    await expect(again).toHaveCount(0)
    expect(
      (
        await query(
          page,
          `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'shop' AND TABLE_NAME = '${table}'`,
        )
      ).rows,
    ).toEqual([['1']])
    await drop.click()
    await again.getByRole('button', { name: 'Drop on production' }).click()
    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    await expect(dialog.getByRole('list', { name: 'Statement run' })).toContainText(
      `DROP TABLE \`shop\`.\`${table}\`;Ran`,
    )
    await expect(dialog.getByRole('status')).toHaveText(
      'The table is gone. The sidebar was read again.',
    )
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole('tab', { name: new RegExp(table) })).toHaveCount(0)
    await expect(page.getByRole('button', { name: new RegExp(`^${table}`) })).toHaveCount(0)
    // And its saved state with it: a reload opens no tab of it.
    await page.reload()
    await expect(page.getByRole('button', { name: /^customers/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: new RegExp(table) })).toHaveCount(0)
  })

  test('empties a table as a login with DELETE alone: Truncate is greyed, with why', async ({
    page,
  }) => {
    const table = `rows_${run}`
    await query(page, `CREATE TABLE trim.${table} (id INT AUTO_INCREMENT PRIMARY KEY)`)
    await query(page, `INSERT INTO trim.${table} VALUES (), (), ()`)
    try {
      await openMariaDb(page, 'Trim (delete only)')
      const menu = await menuOf(page, table)
      await menu.getByRole('menuitem', { name: 'Empty table…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Empty table' })
      await expect(dialog.getByRole('list', { name: 'What it holds' })).toContainText('3 rows')
      const truncate = dialog.getByRole('radio', { name: 'Truncate' })
      await expect(truncate).toBeDisabled()
      await expect(truncate).toHaveAccessibleDescription(
        `This login has no DROP on \`trim\`.\`${table}\`: Truncate needs it.`,
      )
      await expect(dialog.getByRole('radio', { name: 'Delete every row' })).toBeChecked()
      await dialog.getByRole('button', { name: 'Review' }).click()
      await expect(dialog.getByRole('region', { name: 'Statement' })).toHaveText(
        `DELETE FROM \`trim\`.\`${table}\`;`,
      )
      await dialog.getByLabel('Name, to confirm').fill(table)
      await dialog.getByRole('button', { name: 'Empty', exact: true }).click()
      await expect(dialog.getByRole('status')).toHaveText(
        'The table is empty. The sidebar was read again.',
      )
      expect((await query(page, `SELECT COUNT(*) FROM trim.${table}`)).rows).toEqual([['0']])
    } finally {
      await query(page, `DROP TABLE IF EXISTS trim.${table}`)
    }
  })

  test('drops a database, after which the sidebar moves to the connection’s own', async ({
    page,
  }) => {
    const database = `gone_db_${run}`
    await query(page, `CREATE DATABASE ${database}`)
    await query(page, `CREATE TABLE ${database}.t (id INT)`)
    try {
      await openMariaDb(page, 'Shop')
      const schema = page.getByLabel('Schema')
      await expect(schema.getByRole('option', { name: database, exact: true })).toBeAttached()
      await schema.selectOption(database)
      await page.getByRole('button', { name: /^t/ }).click()
      await page.getByRole('button', { name: 'More for the database' }).click()
      await page
        .getByRole('menu', { name: `Database ${database}` })
        .getByRole('menuitem', { name: 'Drop database…' })
        .click()
      const dialog = page.getByRole('dialog', { name: 'Drop database' })
      await expect(dialog.getByRole('list', { name: 'What goes' })).toContainText(
        '1 table, 0 views, 0 routines, 0 events, 0 triggers',
      )
      await dialog.getByRole('button', { name: 'Review' }).click()
      await expect(dialog.getByRole('region', { name: 'Statement' })).toHaveText(
        `DROP DATABASE \`${database}\`;`,
      )
      await expect(dialog).toContainText(
        'The tool keeps no backup of a database: take one with mysqldump first.',
      )
      await dialog.getByLabel('Name, to confirm').fill(database)
      await dialog.getByRole('button', { name: 'Drop on production' }).click()
      await page
        .getByRole('alertdialog', { name: 'Drop on production?' })
        .getByRole('button', { name: 'Drop on production' })
        .click()
      await expect(dialog.getByRole('status')).toHaveText(
        'The database is gone. The sidebar was read again.',
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(schema).toHaveValue('shop')
      await expect(page.getByRole('tab', { name: /^t\b/ })).toHaveCount(0)
      await expect(schema.getByRole('option', { name: database, exact: true })).toHaveCount(0)
    } finally {
      await query(page, `DROP DATABASE IF EXISTS ${database}`)
    }
  })

  test('greys what the login’s grants don’t allow, and the connection’s own database, with why', async ({
    page,
  }) => {
    const table = `kept_${run}`
    await query(page, `CREATE TABLE trim.${table} (id INT)`)
    try {
      await openMariaDb(page, 'Trim (one table)')
      let menu = await menuOf(page, table)
      const drop = menu.getByRole('menuitem', { name: 'Drop table…' })
      await expect(drop).toHaveAttribute('aria-disabled', 'true')
      await expect(drop).toHaveAccessibleDescription(
        `This login has no DROP on \`trim\`.\`${table}\`.`,
      )
      await expect(
        menu.getByRole('menuitem', { name: 'Empty table…' }),
      ).toHaveAccessibleDescription(`This login has no DROP or DELETE on \`trim\`.\`${table}\`.`)
      // Greyed, it opens nothing: clicked all the same, past Playwright's own wait for it.
      await drop.click({ force: true })
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await page.keyboard.press('Escape')
      // Its one table's DROP is its own.
      menu = await menuOf(page, 'logs')
      await expect(menu.getByRole('menuitem', { name: 'Drop table…' })).not.toHaveAttribute(
        'aria-disabled',
      )
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: 'More for the database' }).click()
      const own = page
        .getByRole('menu', { name: 'Database trim' })
        .getByRole('menuitem', { name: 'Drop database…' })
      await expect(own).toHaveAttribute('aria-disabled', 'true')
      await expect(own).toHaveAccessibleDescription(
        '`trim` is the database connection "trim-one" opens: without it no connection of it opens, so the tool never drops it.',
      )
    } finally {
      await query(page, `DROP TABLE IF EXISTS trim.${table}`)
    }
  })

  test('opens a row’s menu from the keyboard, and from a right-click, and moves through it with the arrows', async ({
    page,
  }) => {
    await openMariaDb(page, 'Shop')
    const customers = page.getByRole('button', { name: /^customers/ })
    await customers.focus()
    await page.keyboard.press('Tab')
    const more = row(page, 'customers').getByRole('button', { name: 'More' })
    await expect(more).toBeFocused()
    await expect(more).toHaveAccessibleDescription('customers')
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu', { name: 'customers' })
    await expect(menu.getByRole('menuitem', { name: 'Open' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem', { name: 'Structure' })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    await expect(menu.getByRole('menuitem', { name: 'Drop table…' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(more).toBeFocused()
    // ⇧F10, as the menu key, opens it from the row itself.
    await customers.focus()
    await page.keyboard.press('Shift+F10')
    await expect(menu.getByRole('menuitem', { name: 'Open' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect(menu).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /customers/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /customers/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    // A right-click opens it where the mouse is, and a click elsewhere closes it.
    await customers.click({ button: 'right' })
    await expect(menu).toBeVisible()
    await page.mouse.click(600, 400)
    await expect(menu).toHaveCount(0)
  })

  test('does nothing on Escape or a click outside while it runs, and holds the page meanwhile', async ({
    page,
  }) => {
    const table = `held_${run}`
    await query(page, `CREATE TABLE trim.${table} (id INT)`)
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let reached!: () => void
    const running = new Promise<void>((resolve) => (reached = resolve))
    await page.route('**/api/drop', async (route) => {
      if (JSON.parse(route.request().postData() ?? '{}').plan) {
        reached()
        await released
      }
      await route.continue()
    })
    try {
      await openMariaDb(page, 'Trim (delete only)')
      await (await menuOf(page, table)).getByRole('menuitem', { name: 'Empty table…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Empty table' })
      await dialog.getByRole('button', { name: 'Review' }).click()
      await dialog.getByLabel('Name, to confirm').fill(table)
      await dialog.getByRole('button', { name: 'Empty', exact: true }).click()
      await running
      await expect(dialog.getByRole('button', { name: 'Emptying…' })).toBeDisabled()
      await page.keyboard.press('Escape')
      await page.mouse.click(5, 5)
      await expect(dialog).toBeVisible()
      // Nothing behind it takes a shortcut meanwhile: no editor opens.
      await page.keyboard.press(`${MOD}+e`)
      expect(await warnsOnLeaving(page)).toBe(true)
      release()
      await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
      await page.keyboard.press('Escape')
      await page.mouse.click(5, 5)
      await expect(dialog).toBeVisible()
      expect(await warnsOnLeaving(page)).toBe(false)
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(page.getByText('Open a table from the sidebar, or')).toBeVisible()
    } finally {
      await query(page, `DROP TABLE IF EXISTS trim.${table}`)
    }
  })

  // The dialog is one file of its own: a visit that drops nothing never downloads it, and a drop
  // downloads nothing else.
  test('fetches the Drop dialog’s code when a menu first asks for it: one script', async ({
    page,
  }) => {
    const scripts: string[] = []
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname)
    })
    await openMariaDb(page, 'Shop')
    await (await menuOf(page, 'customers')).getByRole('menuitem', { name: 'Open' }).click()
    expect(scripts).toHaveLength(1)
    await (await menuOf(page, 'customers')).getByRole('menuitem', { name: 'Empty table…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Empty table' })
    await expect(dialog.getByRole('radio', { name: 'Truncate' })).toBeChecked()
    expect(scripts).toHaveLength(2)
    expect(scripts[1]).toMatch(/\/assets\/DropDialog-[\w-]+\.js$/)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await (await menuOf(page, 'customers')).getByRole('menuitem', { name: 'Drop table…' }).click()
    await expect(
      page.getByRole('dialog', { name: 'Drop table' }).getByRole('button', { name: 'Review' }),
    ).toBeVisible()
    expect(scripts).toHaveLength(2)
  })

  /** Whether the server lists the table `name` in `database`. */
  const listed = async (page: Page, database: string, name: string) =>
    (
      await query(
        page,
        `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${database}' AND TABLE_NAME = '${name}'`,
      )
    ).rows[0]![0] === '1'

  /** Drops a table of a production connection from its ⋯, its name typed and the question answered. */
  async function dropOnProduction(page: Page, name: string) {
    await (await menuOf(page, name)).getByRole('menuitem', { name: 'Drop table…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Drop table' })
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByLabel('Name, to confirm').fill(name)
    await dialog.getByRole('button', { name: 'Drop on production' }).click()
    await page
      .getByRole('alertdialog', { name: 'Drop on production?' })
      .getByRole('button', { name: 'Drop on production' })
      .click()
    await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    return dialog
  }

  test('asks production’s second question with the focus in it, by the keyboard alone: Escape closes the question alone, and Back asks for the name again', async ({
    page,
  }) => {
    const table = `ask_${run}`
    await query(page, `CREATE TABLE shop.${table} (id INT PRIMARY KEY)`)
    try {
      await openMariaDb(page, 'Shop')
      await (await menuOf(page, table)).getByRole('menuitem', { name: 'Drop table…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Drop table' })
      await dialog.getByRole('button', { name: 'Review' }).click()
      const typed = dialog.getByLabel('Name, to confirm')
      await typed.focus()
      await page.keyboard.type(table)
      await page.keyboard.press('Tab')
      const back = dialog.getByRole('button', { name: 'Back' })
      await expect(back).toBeFocused()
      await page.keyboard.press('Tab')
      const drop = dialog.getByRole('button', { name: 'Drop on production' })
      await expect(drop).toBeFocused()
      await page.keyboard.press('Enter')
      const again = page.getByRole('alertdialog', { name: 'Drop on production?' })
      const yes = again.getByRole('button', { name: 'Drop on production' })
      const no = again.getByRole('button', { name: 'Cancel' })
      await expect(yes).toBeFocused()
      // Tab goes round the question's two buttons: nothing behind it takes the focus.
      for (const next of [no, yes, no]) {
        await page.keyboard.press('Tab')
        await expect(next).toBeFocused()
      }
      await page.keyboard.press('Shift+Tab')
      await expect(yes).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(again).toHaveCount(0)
      await expect(dialog).toBeVisible()
      await expect(drop).toBeFocused()
      // Asked again from there, Escape again closes the question alone.
      await page.keyboard.press('Enter')
      await expect(yes).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(again).toHaveCount(0)
      await expect(drop).toBeFocused()
      await page.keyboard.press('Shift+Tab')
      await expect(back).toBeFocused()
      await page.keyboard.press('Enter')
      const review = dialog.getByRole('button', { name: 'Review' })
      await review.focus()
      await page.keyboard.press('Enter')
      await expect(dialog.getByRole('region', { name: 'Statement' })).toBeVisible()
      // No question until the name is typed again.
      await expect(again).toHaveCount(0)
      await expect(typed).toHaveValue('')
      await expect(drop).toBeDisabled()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      expect(await listed(page, 'shop', table)).toBe(true)
    } finally {
      await query(page, `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('greys every Drop and Empty in another database of a pinned connection, with the server’s why', async ({
    page,
  }) => {
    const database = `pin_${run}`
    await query(page, `CREATE DATABASE ${database}`)
    await query(page, `CREATE TABLE ${database}.t (id INT)`)
    await query(page, `CREATE VIEW ${database}.v AS SELECT 1 AS one`)
    try {
      await openMariaDb(page, 'Shop (pinned)')
      await page.getByLabel('Schema').selectOption(database)
      const why = 'Connection "shop-pin" opens its own database only: it drops nothing in another.'
      await page.getByRole('button', { name: 'More for the database' }).click()
      const whole = page
        .getByRole('menu', { name: `Database ${database}` })
        .getByRole('menuitem', { name: 'Drop database…' })
      await expect(whole).toHaveAttribute('aria-disabled', 'true')
      await expect(whole).toHaveAccessibleDescription(why)
      await page.keyboard.press('Escape')
      let menu = await menuOf(page, 't')
      for (const item of ['Empty table…', 'Drop table…']) {
        const greyed = menu.getByRole('menuitem', { name: item })
        await expect(greyed).toHaveAttribute('aria-disabled', 'true')
        await expect(greyed).toHaveAccessibleDescription(why)
      }
      await expect(menu.getByRole('menuitem', { name: 'Open' })).not.toHaveAttribute(
        'aria-disabled',
      )
      await page.keyboard.press('Escape')
      menu = await menuOf(page, 'v')
      await expect(menu.getByRole('menuitem', { name: 'Drop view…' })).toHaveAttribute(
        'aria-disabled',
        'true',
      )
      await expect(menu.getByRole('menuitem', { name: 'Drop view…' })).toHaveAccessibleDescription(
        why,
      )
      await page.keyboard.press('Escape')
      // In its own database, the grants decide.
      await page.getByLabel('Schema').selectOption('shop')
      menu = await menuOf(page, 'customers')
      await expect(menu.getByRole('menuitem', { name: 'Drop table…' })).not.toHaveAttribute(
        'aria-disabled',
      )
    } finally {
      await query(page, `DROP DATABASE IF EXISTS ${database}`)
    }
  })

  test('shows no count of rows from before an Empty', async ({ page }) => {
    const table = `count_${run}`
    await query(page, `CREATE TABLE trim.${table} (id INT PRIMARY KEY)`)
    await query(page, `INSERT INTO trim.${table} VALUES (1), (2)`)
    try {
      await openMariaDb(page, 'Trim (delete only)')
      await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
      const status = page
        .locator('.tab-body:not([hidden]) .bottombar span[aria-live=polite]')
        .filter({ hasText: /^(Loading…|Rows|No rows)/ })
      await page.getByRole('button', { name: 'Count', exact: true }).click()
      await expect(status).toHaveText('Rows 1–2 of 2')
      await (await menuOf(page, table)).getByRole('menuitem', { name: 'Empty table…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Empty table' })
      await dialog.getByRole('button', { name: 'Review' }).click()
      await dialog.getByLabel('Name, to confirm').fill(table)
      await dialog.getByRole('button', { name: 'Empty', exact: true }).click()
      await expect(dialog.getByRole('status')).toHaveText(
        'The table is empty. The sidebar was read again.',
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      // The count it had is gone with its rows: at most the server's guess, read again.
      await expect(status).toHaveText(/^No rows( of ~\d+)?$/)
    } finally {
      await query(page, `DROP TABLE IF EXISTS trim.${table}`)
    }
  })

  test('shows a name with a leading space or spaces in a row as it is, to be typed as shown', async ({
    page,
  }) => {
    const database = `spaces_${run}`
    // A name may start with a space, and hold spaces in a row; it can't end with one.
    const names = [' lead', 'two  spaces']
    await query(page, `CREATE DATABASE ${database}`)
    for (const name of names) await query(page, `CREATE TABLE ${database}.\`${name}\` (id INT)`)
    try {
      await openMariaDb(page, 'Shop')
      await page.getByLabel('Schema').selectOption(database)
      const rows = page.getByRole('list', { name: 'Items' }).locator('.tree-row')
      await expect(rows).toHaveCount(2)
      const shownNames = await rows.locator('.name').allInnerTexts()
      expect(shownNames.toSorted()).toEqual(names.toSorted())
      for (const name of names) {
        const each = rows.nth(shownNames.indexOf(name))
        await each.hover()
        await each.getByRole('button', { name: 'More' }).click()
        await page.getByRole('menuitem', { name: 'Drop table…' }).click()
        const dialog = page.getByRole('dialog', { name: 'Drop table' })
        const review = dialog.getByRole('button', { name: 'Review' })
        await expect(review).toBeEnabled()
        expect(await dialog.getByRole('heading').innerText()).toBe(`Drop table “${name}”`)
        await review.click()
        const prompt = dialog.locator('label.confirm > span')
        expect(await prompt.innerText()).toBe(`Type “${name}” to drop it`)
        // What is between the quotes, typed as seen.
        const seen = (await prompt.innerText()).slice('Type “'.length, -'” to drop it'.length)
        await dialog.getByLabel('Name, to confirm').fill(seen)
        await expect(dialog.getByRole('button', { name: 'Drop on production' })).toBeEnabled()
        await dialog.getByRole('button', { name: 'Back' }).click()
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await expect(dialog).toHaveCount(0)
      }
    } finally {
      await query(page, `DROP DATABASE IF EXISTS ${database}`)
    }
  })

  test('shows a name that holds a line break on one line: its row, its tab and its dialog', async ({
    page,
  }) => {
    const database = `breaks_${run}`
    // MariaDB takes a line break in a name, and a line separator, at which Safari breaks a line
    // even under nowrap: each is shown as a space. The spaces around them stay as they are.
    await query(page, `CREATE DATABASE ${database}`)
    await query(page, `CREATE TABLE ${database}.\`nl\nname\` (id INT)`)
    await query(page, `CREATE TABLE ${database}.\`two  nl\nx\` (id INT)`)
    await query(page, `CREATE TABLE ${database}.\`ls\u2028sep\` (id INT)`)
    await query(page, `CREATE TABLE ${database}.plain (id INT)`)
    try {
      await openMariaDb(page, 'Shop')
      await page.getByLabel('Schema').selectOption(database)
      const rows = page.getByRole('list', { name: 'Items' }).locator('.tree-row')
      await expect(rows).toHaveCount(4)
      const height = async (locator: Locator) => (await locator.boundingBox())!.height
      const plain = rows.filter({ hasText: 'plain' })
      for (const shown of ['nl name', 'two  nl x', 'ls sep']) {
        const each = rows.filter({ hasText: shown })
        expect(await height(each), shown).toBe(await height(plain))
        expect(await height(each.locator('.name')), shown).toBe(
          await height(plain.locator('.name')),
        )
      }
      expect((await rows.locator('.name').allInnerTexts()).toSorted()).toEqual([
        'ls sep',
        'nl name',
        'plain',
        'two  nl x',
      ])
      // Their tabs, beside another's.
      await plain.locator('.tree-item').click()
      const tabs = page.getByRole('tab')
      for (const [i, shown] of ['nl name', 'ls sep'].entries()) {
        await rows.filter({ hasText: shown }).locator('.tree-item').click()
        await expect(tabs).toHaveCount(i + 2)
        const title = tabs.last().locator('.title')
        expect(await title.innerText()).toBe(shown)
        expect(await height(title), shown).toBe(await height(tabs.first().locator('.title')))
      }
      // Its dialog's heading, beside another's.
      const headingOf = async (shown: string) => {
        const each = rows.filter({ hasText: shown })
        await each.hover()
        await each.getByRole('button', { name: 'More' }).click()
        await page.getByRole('menuitem', { name: 'Drop table…' }).click()
        const dialog = page.getByRole('dialog', { name: 'Drop table' })
        const heading = dialog.getByRole('heading')
        await expect(heading).toHaveText(`Drop table “${shown}”`)
        const box = await height(heading)
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await expect(dialog).toHaveCount(0)
        return box
      }
      expect(await headingOf('nl name')).toBe(await headingOf('plain'))
    } finally {
      await query(page, `DROP DATABASE IF EXISTS ${database}`)
    }
  })

  test('offers Truncate and Delete as one group of radios, each named by its title alone', async ({
    page,
  }) => {
    await openMariaDb(page, 'Shop')
    await (await menuOf(page, 'customers')).getByRole('menuitem', { name: 'Empty table…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Empty table' })
    const truncate = dialog.getByRole('radio', { name: 'Truncate' })
    const remove = dialog.getByRole('radio', { name: 'Delete every row' })
    await expect(remove).toHaveCount(1)
    await expect(truncate).toHaveAccessibleName('Truncate')
    await expect(remove).toHaveAccessibleName('Delete every row')
    await expect(truncate).toHaveAccessibleDescription(/^Fast\./)
    await expect(remove).toHaveAccessibleDescription(
      /^A DELETE: slower on big tables, all or nothing\./,
    )
    await expect(truncate).toBeChecked()
    await truncate.focus()
    await page.keyboard.press('ArrowDown')
    await expect(remove).toBeChecked()
    await expect(remove).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(truncate).toBeChecked()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('opens a menu with no room below its ⋯ above it, clear of the ⋯', async ({ page }) => {
    const database = `flip_${run}`
    await query(page, `CREATE DATABASE ${database}`)
    for (let i = 1; i <= 20; i++) {
      await query(page, `CREATE TABLE ${database}.t${String(i).padStart(2, '0')} (id INT)`)
    }
    try {
      await page.setViewportSize({ width: 900, height: 420 })
      await openMariaDb(page, 'Shop')
      await page.getByLabel('Schema').selectOption(database)
      const last = row(page, 't20')
      await last.scrollIntoViewIfNeeded()
      await last.hover()
      const more = last.getByRole('button', { name: 'More' })
      await more.click()
      const menu = page.getByRole('menu', { name: 't20' })
      await expect(menu).toBeVisible()
      const button = (await more.boundingBox())!
      const box = (await menu.boundingBox())!
      expect(box.y).toBeLessThan(button.y)
      expect(box.y + box.height).toBeLessThanOrEqual(button.y + 0.5)
      // Nothing covers the ⋯: a second click reaches it.
      await more.click({ timeout: 5_000 })
      await expect(menu).toBeVisible()
    } finally {
      await query(page, `DROP DATABASE IF EXISTS ${database}`)
    }
  })

  test('hands the focus to the next row once a table is dropped, else the one before, else the database’s ⋯', async ({
    page,
  }) => {
    const database = `focus_${run}`
    await query(page, `CREATE DATABASE ${database}`)
    for (const name of ['a', 'b', 'c'])
      await query(page, `CREATE TABLE ${database}.${name} (id INT)`)
    try {
      await openMariaDb(page, 'Shop')
      await page.getByLabel('Schema').selectOption(database)
      const item = (name: string) =>
        row(page, name).getByRole('button', { name: new RegExp(`^${name}`) })
      for (const [name, next] of [
        ['b', item('c')],
        ['c', item('a')],
        ['a', page.getByRole('button', { name: 'More for the database' })],
      ] as const) {
        const dialog = await dropOnProduction(page, name)
        await dialog.getByRole('button', { name: 'Close' }).click()
        await expect(dialog).toHaveCount(0)
        await expect(next).toBeFocused()
      }
    } finally {
      await query(page, `DROP DATABASE IF EXISTS ${database}`)
    }
  })

  test('closes the Export menu alone on Escape, the name typed kept', async ({ page }) => {
    await openMariaDb(page, 'Shop')
    await (await menuOf(page, 'customers')).getByRole('menuitem', { name: 'Drop table…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Drop table' })
    await dialog.getByRole('button', { name: 'Review' }).click()
    await dialog.getByLabel('Name, to confirm').fill('custom')
    await dialog.getByRole('button', { name: 'Export' }).click()
    const formats = page.getByRole('menu', { name: 'Export as' })
    await expect(formats).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(formats).toHaveCount(0)
    await expect(dialog).toBeVisible()
    await expect(dialog.getByLabel('Name, to confirm')).toHaveValue('custom')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })

  test('closes the tab of a table the sidebar no longer lists after a lost answer, and says why', async ({
    page,
  }) => {
    const table = `lost_${run}`
    const kept = `kept_${run}`
    await query(page, `CREATE TABLE shop.${table} (id INT)`)
    await query(page, `CREATE TABLE shop.${kept} (id INT)`)
    // The run reaches the server, which drops the table; its answer never reaches the page.
    await page.route('**/api/drop', async (route) => {
      if (!JSON.parse(route.request().postData() ?? '{}').plan) return route.continue()
      await route.fetch()
      await route.abort('connectionreset')
    })
    try {
      await openMariaDb(page, 'Shop')
      await page.getByRole('button', { name: new RegExp(`^${kept}`) }).click()
      await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
      const dialog = await dropOnProduction(page, table)
      await expect(dialog.getByRole('list', { name: 'Statement run' })).toContainText(
        'In doubt: whether it ran isn’t known',
      )
      await expect(dialog.getByRole('status')).toHaveText(
        'The answer was lost: the statement may have run, or may be running still. The sidebar was read again, and no longer lists the table: its tab closed.',
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(page.getByRole('tab', { name: new RegExp(table) })).toHaveCount(0)
      await expect(page.getByRole('tab', { name: new RegExp(kept) })).toBeVisible()
    } finally {
      await query(page, `DROP TABLE IF EXISTS shop.${table}`)
      await query(page, `DROP TABLE IF EXISTS shop.${kept}`)
    }
  })

  test('shows no row in the panel of a tab that has closed, by its ✕ or by a drop', async ({
    page,
  }) => {
    const table = `panel_${run}`
    await query(page, `CREATE TABLE shop.${table} (id INT PRIMARY KEY, v VARCHAR(10))`)
    await query(page, `INSERT INTO shop.${table} VALUES (1, 'alpha'), (2, 'beta')`)
    try {
      await openMariaDb(page, 'Shop')
      await page.getByRole('button', { name: 'Row panel' }).click()
      const panel = page.getByRole('complementary', { name: 'Row' })
      const choose = async () => {
        await page.getByRole('button', { name: new RegExp(`^${table}`) }).click()
        await grid(page, `shop.${table}`).getByRole('gridcell', { name: 'beta' }).click()
        await expect(panel).toContainText('beta')
      }
      await choose()
      await page.getByRole('button', { name: `Close ${table}` }).click()
      await expect(panel).toContainText('Select a row to see its fields.')
      await choose()
      const dialog = await dropOnProduction(page, table)
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(page.getByRole('tab', { name: new RegExp(table) })).toHaveCount(0)
      await expect(panel).toContainText('Select a row to see its fields.')
    } finally {
      await query(page, `DROP TABLE IF EXISTS shop.${table}`)
    }
  })

  test('reads what goes again, and shows its Review anew, where it changed since the Review', async ({
    page,
  }) => {
    const table = `changed_${run}`
    await query(page, `CREATE TABLE trim.${table} (id INT PRIMARY KEY)`)
    let facts = 0
    page.on('request', (request) => {
      if (/\/api\/drop-options\?.*facts=1/.test(request.url())) facts += 1
    })
    // The first plan is changed on its way, as one built from what the server had then would be.
    let changed = false
    await page.route('**/api/drop', async (route) => {
      if (changed || !JSON.parse(route.request().postData() ?? '{}').dryRun) {
        return route.continue()
      }
      changed = true
      const response = await route.fetch()
      const plan = (await response.json()) as { plan: string }
      const other = plan.plan.startsWith('0') ? '1' : '0'
      await route.fulfill({ response, json: { ...plan, plan: `${other}${plan.plan.slice(1)}` } })
    })
    try {
      await openMariaDb(page, 'Trim (delete only)')
      await (await menuOf(page, table)).getByRole('menuitem', { name: 'Empty table…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Empty table' })
      await dialog.getByRole('button', { name: 'Review' }).click()
      await dialog.getByLabel('Name, to confirm').fill(table)
      await dialog.getByRole('button', { name: 'Empty', exact: true }).click()
      await expect(dialog.getByRole('status').filter({ hasText: 'changed' })).toHaveText(
        'What goes has changed since the Review, so it was read again: this is what the server would run now.',
      )
      expect(facts).toBe(2)
      await expect(dialog.getByLabel('Name, to confirm')).toHaveValue('')
      await dialog.getByLabel('Name, to confirm').fill(table)
      await dialog.getByRole('button', { name: 'Empty', exact: true }).click()
      await expect(dialog.getByRole('heading', { name: 'Done' })).toBeVisible()
    } finally {
      await query(page, `DROP TABLE IF EXISTS trim.${table}`)
    }
  })
})
