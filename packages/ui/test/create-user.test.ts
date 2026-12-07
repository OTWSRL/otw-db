import { describe, expect, it } from 'vitest'
import type { CreateDone, CreateLists } from '@otwdesign/db-core'
import {
  creatableNote,
  emptyUser,
  fitted,
  hostChoices,
  makeOf,
  newDatabaseRefused,
  newRow,
  notRunStatements,
  presetAllowed,
  rowPrivileges,
  rowProblem,
  userFor,
  type GrantRow,
  type UserFields,
} from '../src/create/user.ts'

/*
 * What the User form sends, from what was chosen in it: the browser sends fields, never SQL.
 * And which statements the SQL editor may be handed after a run: those that didn't run, only
 * once the login was made, and never the one with the password.
 */

const PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'ALTER',
  'INDEX',
  'DROP',
  'CREATE TEMPORARY TABLES',
  'SHOW VIEW',
  'CREATE ROUTINE',
  'ALTER ROUTINE',
  'EXECUTE',
  'CREATE VIEW',
  'EVENT',
  'TRIGGER',
  'LOCK TABLES',
  'REFERENCES',
]

const LISTS: CreateLists = {
  product: 'MySQL',
  version: '8.4.3',
  characterSet: 'utf8mb4',
  collations: [{ name: 'utf8mb4_0900_ai_ci', characterSet: 'utf8mb4' }],
  databases: [
    { name: 'shop', privileges: PRIVILEGES, grantable: PRIVILEGES },
    { name: 'blog', privileges: ['SELECT', 'INSERT'], grantable: ['SELECT'] },
  ],
  privileges: PRIVILEGES.map((name, i) => ({
    name,
    group: i < 4 ? 'data' : i < 16 ? 'structure' : 'administration',
  })),
  unlisted: { privileges: PRIVILEGES, grantable: PRIVILEGES },
  login: { user: 'admin', host: '172.17.0.1' },
  skipNameResolve: true,
  most: { user: 32, host: 255 },
  types: [],
}

/**
 * As a login with CREATE USER on everything, SELECT and INSERT on shop with the grant option, and
 * everything on depot without it, reads: it may make users, and no database, and pass on SELECT
 * and INSERT in shop alone.
 */
const LIMITED: CreateLists = {
  ...LISTS,
  databases: [
    { name: 'depot', privileges: PRIVILEGES, grantable: [] },
    { name: 'shop', privileges: ['SELECT', 'INSERT'], grantable: ['SELECT', 'INSERT'] },
  ],
  unlisted: { privileges: [], grantable: [] },
}

const fields = (more: Partial<UserFields> = {}): UserFields => ({
  ...emptyUser('Generated-pw-0000000000~'),
  name: 'app',
  ...more,
})

describe('what the User form sends', () => {
  it('is the name, the host the tool comes from, and nothing granted, by default', () => {
    expect(makeOf(fields(), LISTS)).toEqual({
      kind: 'user',
      name: 'app',
      host: '172.17.0.1',
      database: false,
      grants: [],
    })
  })

  it('is the host chosen: localhost, any, or one typed', () => {
    expect(makeOf(fields({ host: 'localhost' }), LISTS).host).toBe('localhost')
    expect(makeOf(fields({ host: 'any' }), LISTS).host).toBe('%')
    expect(makeOf(fields({ host: 'other', otherHost: '10.0.0.%' }), LISTS).host).toBe('10.0.0.%')
  })

  it('is a database of its name, or rows of databases with their privileges, as chosen', () => {
    expect(makeOf(fields({ databases: 'new' }), LISTS)).toMatchObject({
      database: true,
      grants: [],
    })
    const rows = [
      { key: 1, database: 'shop', preset: 'write' as const, ticks: [] },
      { key: 2, database: 'blog', preset: 'read' as const, ticks: [] },
    ]
    expect(makeOf(fields({ databases: 'existing', rows }), LISTS)).toMatchObject({
      database: false,
      grants: [
        { database: 'shop', privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
        { database: 'blog', privileges: ['SELECT'] },
      ],
    })
    // Rows set aside under another choice are not sent.
    expect(makeOf(fields({ databases: 'new', rows }), LISTS).grants).toEqual([])
    expect(makeOf(fields({ databases: 'none', rows }), LISTS)).toMatchObject({
      database: false,
      grants: [],
    })
  })

  it('takes Everything as every privilege, and ticks in the table’s order', () => {
    expect(rowPrivileges({ key: 1, database: 'shop', preset: 'all', ticks: [] }, LISTS)).toEqual(
      PRIVILEGES,
    )
    expect(
      rowPrivileges(
        { key: 1, database: 'shop', preset: 'custom', ticks: ['REFERENCES', 'SELECT', 'DROP'] },
        LISTS,
      ),
    ).toEqual(['SELECT', 'DROP', 'REFERENCES'])
  })

  it('greys what the login can’t pass on: a choice is offered only where all of it can be', () => {
    const blog = LISTS.databases[1]!
    expect(presetAllowed('read', blog, LISTS)).toBe(true)
    expect(presetAllowed('write', blog, LISTS)).toBe(false)
    expect(presetAllowed('all', blog, LISTS)).toBe(false)
    expect(presetAllowed('all', LISTS.databases[0]!, LISTS)).toBe(true)
  })
})

describe('a new database of the user’s name, with every privilege', () => {
  it('is offered where the login may create a database and pass on everything in a new one', () => {
    expect(newDatabaseRefused(LISTS, true)).toBe(null)
  })

  it('is greyed, and says why, where the login may create no database, or pass on everything in none', () => {
    expect(newDatabaseRefused(LIMITED, false)).toBe(
      'By its grants, the login may not create a database.',
    )
    expect(newDatabaseRefused(LIMITED, true)).toBe(
      'By its grants, the login may not pass on every privilege in a database it makes.',
    )
    const some = { privileges: PRIVILEGES, grantable: ['SELECT'] }
    expect(newDatabaseRefused({ ...LISTS, unlisted: some }, true)).toBe(
      'By its grants, the login may not pass on every privilege in a database it makes.',
    )
  })
})

describe('databases the login may create by their names alone', () => {
  it('are named, where its grants allow those alone', () => {
    expect(creatableNote(LISTS)).toBeNull()
    expect(creatableNote({ ...LISTS, creatable: ['shop_eu'] })).toBe(
      'By its grants, the login may create a database of this name alone: shop_eu.',
    )
    expect(creatableNote({ ...LISTS, creatable: ['shop_eu', 'blog'] })).toBe(
      'By its grants, the login may create databases of these names alone: shop_eu, blog.',
    )
  })
})

describe('a grant row', () => {
  const depot = LIMITED.databases[0]!
  const shop = LIMITED.databases[1]!

  it('starts on Read, or with nothing ticked where Read can’t be passed on there', () => {
    expect(newRow(LISTS, [])).toEqual({ key: 1, database: 'shop', preset: 'read', ticks: [] })
    expect(newRow(LIMITED, [])).toEqual({ key: 1, database: 'depot', preset: 'custom', ticks: [] })
  })

  it('goes back to Read when it moves to a database where Read can be passed on, from nothing ticked', () => {
    const row = newRow(LIMITED, [])
    expect(fitted({ ...row, database: 'shop' }, shop, LIMITED)).toEqual({
      key: 1,
      database: 'shop',
      preset: 'read',
      ticks: [],
    })
    // And from a set that can't be passed on there.
    const all: GrantRow = { key: 2, database: 'shop', preset: 'all', ticks: [] }
    expect(fitted(all, shop, LIMITED)).toEqual({ ...all, preset: 'read' })
  })

  it('keeps what it can of its ticks, and a set it may pass on there', () => {
    const ticked: GrantRow = {
      key: 3,
      database: 'shop',
      preset: 'custom',
      ticks: ['INSERT', 'DROP'],
    }
    expect(fitted(ticked, shop, LIMITED)).toEqual({ ...ticked, ticks: ['INSERT'] })
    const write: GrantRow = { key: 4, database: 'shop', preset: 'write', ticks: [] }
    expect(fitted(write, LISTS.databases[0]!, LISTS)).toEqual(write)
    // Nothing it can pass on there: nothing ticked, and nothing to fall back on.
    expect(fitted({ ...ticked, database: 'depot' }, depot, LIMITED)).toEqual({
      ...ticked,
      database: 'depot',
      ticks: [],
    })
  })

  it('says why it holds Review back: nothing ticked, or nothing the login may pass on there', () => {
    expect(rowProblem({ key: 1, database: 'shop', preset: 'read', ticks: [] }, LIMITED)).toBe(null)
    expect(
      rowProblem({ key: 1, database: 'shop', preset: 'custom', ticks: ['SELECT'] }, LIMITED),
    ).toBe(null)
    expect(rowProblem({ key: 1, database: 'shop', preset: 'custom', ticks: [] }, LIMITED)).toBe(
      'Nothing is ticked: tick what it may do here, or remove this database.',
    )
    expect(rowProblem({ key: 1, database: 'depot', preset: 'custom', ticks: [] }, LIMITED)).toBe(
      'By its grants, the login may pass on nothing here: choose another database, or remove this one.',
    )
  })
})

describe('the hosts the User form offers', () => {
  it('are where the tool comes from, first, localhost, any host, and another', () => {
    expect(hostChoices(LISTS)).toEqual([
      { choice: 'here', label: 'This machine (172.17.0.1)' },
      { choice: 'localhost', label: 'localhost (socket only)' },
      { choice: 'any', label: 'Any host (%)' },
      { choice: 'other', label: 'Other' },
    ])
    expect(hostChoices({ ...LISTS, skipNameResolve: false })[1]).toEqual({
      choice: 'localhost',
      label: 'localhost',
    })
    // The tool on the server's own machine: localhost once.
    expect(
      hostChoices({ ...LISTS, login: { user: 'admin', host: 'localhost' } }).map((c) => c.label),
    ).toEqual(['This machine (localhost)', 'Any host (%)', 'Other'])
  })
})

describe('a new user for a database just made', () => {
  it('is named after it, granted everything there where the login may pass it on', () => {
    const made = { ...LISTS, databases: [...LISTS.databases] }
    expect(userFor('shop', made, 'Generated-pw-0000000000~')).toMatchObject({
      name: 'shop',
      databases: 'existing',
      rows: [{ database: 'shop', preset: 'all', ticks: [] }],
    })
    // Else the most it may pass on; a name too long for a user's is left to be typed.
    expect(userFor('blog', made, 'x')).toMatchObject({
      rows: [{ database: 'blog', preset: 'read' }],
    })
    expect(userFor('x'.repeat(33), made, 'x').name).toBe('')
  })
})

describe('the statements a SQL editor may be handed after a user’s run', () => {
  const done = (...states: CreateDone['outcomes'][number]['state'][]): CreateDone => ({
    outcomes: [
      'CREATE USER `app`@`%` IDENTIFIED BY <password>',
      'CREATE DATABASE `app`',
      "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_CREATE_USER')",
      'GRANT ALL PRIVILEGES ON `app`.* TO `app`@`%`',
      'GRANT SELECT ON `shop`.* TO `app`@`%`',
    ].map((statement, i) => ({ statement, state: states[i]! })),
  })

  it('are those that didn’t run, once CREATE USER ran: never it, nor the session’s setting', () => {
    expect(notRunStatements(done('ran', 'refused', 'not-run', 'not-run', 'not-run'))).toBe(
      'CREATE DATABASE `app`;\nGRANT ALL PRIVILEGES ON `app`.* TO `app`@`%`;\nGRANT SELECT ON `shop`.* TO `app`@`%`;',
    )
    expect(notRunStatements(done('ran', 'ran', 'ran', 'ran', 'refused'))).toBe(
      'GRANT SELECT ON `shop`.* TO `app`@`%`;',
    )
  })

  it('are none where CREATE USER was refused, is in doubt, or everything ran', () => {
    expect(notRunStatements(done('refused', 'not-run', 'not-run', 'not-run', 'not-run'))).toBe(null)
    expect(notRunStatements(done('in-doubt', 'not-run', 'not-run', 'not-run', 'not-run'))).toBe(
      null,
    )
    expect(notRunStatements(done('ran', 'ran', 'ran', 'ran', 'ran'))).toBe(null)
  })

  it('leave out one in doubt, which may have run', () => {
    expect(notRunStatements(done('ran', 'in-doubt', 'not-run', 'not-run', 'not-run'))).toBe(
      'GRANT ALL PRIVILEGES ON `app`.* TO `app`@`%`;\nGRANT SELECT ON `shop`.* TO `app`@`%`;',
    )
  })

  it('are none of a database’s run', () => {
    const database: CreateDone = {
      outcomes: [{ statement: 'CREATE DATABASE `x`', state: 'refused' }],
    }
    expect(notRunStatements(database)).toBe(null)
  })
})
