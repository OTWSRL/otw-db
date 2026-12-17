import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Api, Connection } from '../src/api.ts'
import { NOTHING_STAGED, stagedReducer } from '../src/edits.ts'
import { WorkspaceContext, type Workspace } from '../src/workspace/context.ts'
import { TableTab } from '../src/workspace/TableTab.tsx'
import { createWork, tableKey } from '../src/workspace/work.ts'

/*
 * A table's tab finds its staged edits where the workspace keeps them, above both views: a tab
 * opened for a table whose edits were staged in Classic view shows them, and a tab of a table
 * with none shows none. Rendered once on the server: what the first render holds, before any
 * request is answered.
 */

const connection: Connection = {
  name: 'shop',
  label: 'Shop',
  kind: 'mysql',
  access: 'write',
} as Connection

/** An API that answers nothing: the first render is all that is looked at. */
const api = new Proxy({}, { get: () => () => new Promise(() => {}) }) as unknown as Api

function rendered(workspace: Partial<Workspace>, table: string) {
  const value: Workspace = {
    api,
    connection,
    scope: 'shop',
    log: () => {},
    showRow: () => {},
    refreshKey: 0,
    filterKey: 0,
    work: createWork(),
    ...workspace,
  }
  return renderToString(
    createElement(
      WorkspaceContext.Provider,
      { value },
      createElement(TableTab, {
        id: `table:shop.${table}`,
        schema: 'shop',
        table,
        summary: undefined,
        active: true,
        view: 'data',
        onView: () => {},
      }),
    ),
  )
}

describe('a table’s tab', () => {
  it('shows the edits kept for its table, staged in either view', () => {
    const work = createWork()
    let staged = NOTHING_STAGED
    staged = stagedReducer(staged, { type: 'add' })
    staged = stagedReducer(staged, { type: 'add' })
    work.keep(tableKey('shop', 'orders'), { staged, undo: [NOTHING_STAGED] })
    const html = rendered({ work }, 'orders')
    expect(html).toContain('2 changes')
    expect(html).toContain('Commit')
    expect(rendered({ work }, 'items')).not.toContain('changes')
  })
})
