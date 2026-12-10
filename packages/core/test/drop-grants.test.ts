import { describe, expect, it } from 'vitest'
import { parseTableGrant, tableGrantsReader, type GrantReading } from '../src/import/grants.ts'
import {
  analyzeSafe,
  dropMayReader,
  holdsGlobally,
  REFRESHED_MOST,
  staleNotes,
} from '../src/drop/mysql-drop.ts'

/*
 * What the Drop menu and dialog read of a login's SHOW GRANTS: whether it may DROP or DELETE on a
 * table, a view or a database, from its rows on everything, on the database and on that table. A
 * help, not a guard: the server decides.
 */

const PATTERNS: GrantReading = { literal: false, ignoreCase: false, activeRoles: false }
const LITERAL: GrantReading = { literal: true, ignoreCase: false, activeRoles: false }
const ANY_CASE: GrantReading = { literal: false, ignoreCase: true, activeRoles: false }

const USAGE = 'GRANT USAGE ON *.* TO `ana`@`%`'

describe('a line of SHOW GRANTS about one table', () => {
  it('is read with its table’s privileges, its columns’ left out', () => {
    // As both servers write a table's row and its columns' together.
    expect(
      parseTableGrant('GRANT SELECT (`id`), DELETE, DROP ON `pb`.`child` TO `pu`@`%`'),
    ).toEqual({ privileges: ['DELETE', 'DROP'], database: 'pb', table: 'child' })
    expect(
      parseTableGrant('GRANT ALL PRIVILEGES ON `a_b`.`T``x` TO `pv`@`%` WITH GRANT OPTION'),
    ).toEqual({ privileges: ['ALL PRIVILEGES'], database: 'a_b', table: 'T`x' })
  })

  it('reads a column whose name holds what a list’s end or ON looks like', () => {
    expect(
      parseTableGrant(
        'GRANT SELECT (`a ON b`, `c), DROP`, `d``e`), INSERT ON `shop`.`orders` TO `ana`@`%`',
      ),
    ).toEqual({ privileges: ['INSERT'], database: 'shop', table: 'orders' })
  })

  it('is no line about one table when it is about everything, a database, a routine or a role', () => {
    for (const line of [
      USAGE,
      'GRANT DROP ON `shop`.* TO `ana`@`%`',
      'GRANT EXECUTE ON PROCEDURE `shop`.`p` TO `ana`@`%`',
      'GRANT `maker` TO `ana`@`%`',
      'REVOKE DROP ON `shop`.* FROM `ana`@`%`',
      'GRANT SELECT (`id`) ON `shop`.`orders`',
      'GRANT DROP ON `shop`.`orders',
    ]) {
      expect(parseTableGrant(line), line).toBeNull()
    }
    // Only columns: no privilege on the table as a whole.
    expect(parseTableGrant('GRANT SELECT (`id`) ON `shop`.`orders` TO `ana`@`%`')).toEqual({
      privileges: [],
      database: 'shop',
      table: 'orders',
    })
  })

  it('is read per table, the database’s name as it is, without patterns', () => {
    const read = tableGrantsReader(
      ['GRANT DROP ON `a_b`.`orders` TO `ana`@`%`', 'GRANT DELETE ON `a_b`.`orders` TO `r`'],
      PATTERNS,
    )
    expect([...read('a_b', 'orders')].sort()).toEqual(['DELETE', 'DROP'])
    // `_` is no wildcard in a table's row.
    expect([...read('axb', 'orders')]).toEqual([])
    expect([...read('a_b', 'Orders')]).toEqual([])
    expect([
      ...tableGrantsReader(['GRANT DROP ON `a_b`.`orders` TO `ana`@`%`'], ANY_CASE)(
        'A_B',
        'ORDERS',
      ),
    ]).toEqual(['DROP'])
  })
})

describe('what a login may drop or empty, by its grants', () => {
  const may = (grants: string[], reading = PATTERNS) => dropMayReader(grants, reading)

  it('drops anything with DROP on everything, and deletes rows with DELETE on everything', () => {
    const read = may([USAGE, 'GRANT DROP, DELETE ON *.* TO `ana`@`%`'])
    expect(read('shop')).toEqual({ drop: true, delete: true, analyze: false })
    expect(read('shop', 'orders')).toEqual({ drop: true, delete: true, analyze: false })
  })

  it('drops a database and its tables with DROP on it, or on a pattern it fits', () => {
    const read = may([USAGE, 'GRANT SELECT, DROP ON `shop\\_%`.* TO `ana`@`%`'])
    expect(read('shop_eu')).toEqual({ drop: true, delete: false, analyze: false })
    expect(read('shop_eu', 'orders')).toEqual({ drop: true, delete: false, analyze: false })
    expect(read('blog')).toEqual({ drop: false, delete: false, analyze: false })
  })

  it('drops one table, never its database, with DROP on that table alone', () => {
    const read = may([
      USAGE,
      'GRANT SELECT ON `shop`.* TO `ana`@`%`',
      'GRANT SELECT (`id`), DROP ON `shop`.`logs` TO `ana`@`%`',
    ])
    expect(read('shop', 'logs')).toEqual({ drop: true, delete: false, analyze: false })
    expect(read('shop', 'orders')).toEqual({ drop: false, delete: false, analyze: false })
    expect(read('shop')).toEqual({ drop: false, delete: false, analyze: false })
  })

  it('empties with DELETE alone, as a site’s login that may change rows may', () => {
    const read = may([
      USAGE,
      'GRANT SELECT, INSERT, UPDATE, DELETE ON `cms`.* TO `cms_dbadmin`@`%`',
    ])
    // SELECT and INSERT: it may refresh MySQL's count of a table's rows, by ANALYZE TABLE.
    expect(read('cms', 'posts')).toEqual({ drop: false, delete: true, analyze: true })
    expect(read('cms')).toEqual({ drop: false, delete: true, analyze: true })
  })

  it('may ANALYZE a table with SELECT and INSERT on it, by its database’s rows or its own', () => {
    const read = may([
      USAGE,
      'GRANT SELECT ON `shop`.* TO `ana`@`%`',
      'GRANT INSERT ON `shop`.`orders` TO `ana`@`%`',
    ])
    expect(read('shop', 'orders').analyze).toBe(true)
    expect(read('shop', 'logs').analyze).toBe(false)
    expect(may([USAGE, 'GRANT ALL PRIVILEGES ON *.* TO `ana`@`%`'])('shop', 'logs').analyze).toBe(
      true,
    )
  })

  it('takes back what a partial revoke takes from a grant on everything', () => {
    const read = may(
      [USAGE, 'GRANT DROP ON *.* TO `ana`@`%`', 'REVOKE DROP ON `mysql_like`.* FROM `ana`@`%`'],
      LITERAL,
    )
    expect(read('mysql_like')).toEqual({ drop: false, delete: false, analyze: false })
    expect(read('shop')).toEqual({ drop: true, delete: false, analyze: false })
  })

  it('holds SYSTEM_USER only by its name on everything, not as ALL PRIVILEGES', () => {
    expect(
      holdsGlobally(
        [USAGE, 'GRANT BACKUP_ADMIN,SYSTEM_USER,XA_RECOVER_ADMIN ON *.* TO `root`@`%`'],
        'SYSTEM_USER',
      ),
    ).toBe(true)
    for (const grants of [
      [USAGE, 'GRANT ALL PRIVILEGES ON *.* TO `ana`@`%`'],
      [USAGE, 'GRANT SYSTEM_USER ON `shop`.* TO `ana`@`%`'],
      [USAGE, 'GRANT DROP ON *.* TO `ana`@`%`'],
    ]) {
      expect(holdsGlobally(grants, 'SYSTEM_USER'), grants[1]).toBe(false)
    }
  })

  it('may nothing with no rows but USAGE', () => {
    expect(may([USAGE])('shop', 'orders')).toEqual({ drop: false, delete: false, analyze: false })
  })
})

describe('MySQL’s count of a table’s rows, after an Empty', () => {
  it('is refreshed by ANALYZE TABLE on MySQL 8.0.24 and later alone, where it holds no read back', () => {
    // Before 8.0.24, ANALYZE TABLE flushes the table: every new statement on it waits for those
    // already running ("Waiting for table flush").
    for (const version of ['8.0.24', '8.0.40', '8.4.3', '9.1.0', '10.0.0']) {
      expect(analyzeSafe({ product: 'MySQL', version }), version).toBe(true)
    }
    for (const version of ['8.0.23', '8.0.11', '8.0', '5.7.44', '']) {
      expect(analyzeSafe({ product: 'MySQL', version }), version).toBe(false)
    }
    // MariaDB keeps no count of its own to refresh.
    expect(analyzeSafe({ product: 'MariaDB', version: '11.4.2' })).toBe(false)
  })

  it('says which counts may be old, and why: the emptied table’s, and those its cascade reached', () => {
    const root = { database: 'shop', table: 'orders' }
    const at = (table: string) => ({ database: 'shop', table })
    const estimate =
      'is MySQL’s cached estimate, and may show the old number for a while, a day by default'
    expect(
      staleNotes(root, [
        { table: root, why: 'version' },
        { table: at('lines'), why: 'version' },
      ]),
    ).toEqual([
      {
        message: `The sidebar’s count of its rows, and of those of \`shop\`.\`lines\`, where its cascade deleted rows too, ${estimate}: before MySQL 8.0.24, ANALYZE TABLE, which would refresh it, makes every new read of a table wait for the reads already running, so the tool doesn’t send it.`,
      },
    ])
    expect(staleNotes(root, [{ table: root, why: 'grants' }])).toEqual([
      {
        message:
          'The sidebar’s count of its rows is MySQL’s cached estimate, and may show the old number for a while, a day by default: this login may not refresh it, as ANALYZE TABLE needs SELECT and INSERT on the table.',
      },
    ])
    // Past a few, the rest are counted; each reason is a note of its own.
    const many = Array.from({ length: 5 }, (_, i) => at(`c${i + 1}`))
    expect(
      staleNotes(root, [
        { table: at('lines'), why: 'grants' },
        { table: at('notes'), why: 'grants' },
        ...many.map((table) => ({ table, why: 'bound' as const })),
      ]),
    ).toEqual([
      {
        message: `The sidebar’s count of the rows of \`shop\`.\`lines\` and \`shop\`.\`notes\`, where its cascade deleted rows, ${estimate}: this login may not refresh it, as ANALYZE TABLE needs SELECT and INSERT on each table.`,
      },
      {
        message: `The sidebar’s count of the rows of \`shop\`.\`c1\`, \`shop\`.\`c2\`, \`shop\`.\`c3\` and 2 more tables, where its cascade deleted rows, ${estimate}: the tool refreshes it for ${REFRESHED_MOST} tables of a cascade, and no more.`,
      },
    ])
    expect(
      staleNotes(root, [
        { table: at('lines'), why: { failed: 'ERROR 1205 (HY000): Lock wait timeout exceeded' } },
        { table: at('notes'), why: 'stopped' },
      ]),
    ).toEqual([
      {
        message:
          'MySQL’s cached count of the rows of `shop`.`lines`, where its cascade deleted rows, couldn’t be refreshed (ERROR 1205 (HY000): Lock wait timeout exceeded), so the sidebar may show the old number for a while: a day, by default.',
      },
      {
        message: `The sidebar’s count of the rows of \`shop\`.\`notes\`, where its cascade deleted rows, ${estimate}: once an ANALYZE TABLE failed, the tool sent no more.`,
      },
    ])
    expect(staleNotes(root, [])).toEqual([])
  })
})
