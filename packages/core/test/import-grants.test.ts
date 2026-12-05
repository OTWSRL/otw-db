import { describe, expect, it } from 'vitest'
import { grantCovers, parseGrant, privilegesIn } from '../src/import/grants.ts'

describe('a line of SHOW GRANTS', () => {
  it('is read when it is about everything, or about a whole database', () => {
    expect(parseGrant('GRANT SELECT, INSERT, LOCK TABLES ON *.* TO `ana`@`%`')).toEqual({
      revoke: false,
      privileges: ['SELECT', 'INSERT', 'LOCK TABLES'],
      database: null,
    })
    expect(parseGrant('GRANT ALL PRIVILEGES ON `shop`.* TO `ana`@`%` WITH GRANT OPTION')).toEqual({
      revoke: false,
      privileges: ['ALL PRIVILEGES'],
      database: 'shop',
    })
    // MySQL writes dynamic privileges with no space after the comma.
    expect(parseGrant('GRANT BACKUP_ADMIN,XA_RECOVER_ADMIN ON *.* TO `root`@`%`')).toMatchObject({
      privileges: ['BACKUP_ADMIN', 'XA_RECOVER_ADMIN'],
    })
  })

  it('is read with the name as it is: a quote written twice, and double quotes under ANSI_QUOTES', () => {
    expect(parseGrant('GRANT CREATE ON `my``shop`.* TO `ana`@`%`')?.database).toBe('my`shop')
    expect(parseGrant('GRANT CREATE ON "my""shop".* TO "ana"@"%"')?.database).toBe('my"shop')
    expect(parseGrant('GRANT CREATE ON `a ON *.* TO b`.* TO `ana`@`%`')?.database).toBe(
      'a ON *.* TO b',
    )
  })

  it('is what a partial revoke takes back for one database', () => {
    expect(parseGrant('REVOKE INSERT, DROP ON `shop`.* FROM `ana`@`%`')).toEqual({
      revoke: true,
      privileges: ['INSERT', 'DROP'],
      database: 'shop',
    })
  })

  it('is not counted when it is about a table, a column, a routine, a role or a proxy', () => {
    for (const line of [
      'GRANT SELECT ON `shop`.`orders` TO `ana`@`%`',
      'GRANT SELECT (`id`), INSERT ON `shop`.`orders` TO `ana`@`%`',
      'GRANT EXECUTE ON PROCEDURE `shop`.`tidy` TO `ana`@`%`',
      'GRANT `writer`@`%` TO `ana`@`%`',
      'GRANT PROXY ON ``@`` TO `root`@`%` WITH GRANT OPTION',
      'SET DEFAULT ROLE `writer` FOR `ana`@`%`',
      // Not a GRANT, whatever follows its first word.
      'DENIED CREATE ON *.* TO `ana`@`%`',
      '',
    ]) {
      expect(parseGrant(line), line).toBeNull()
    }
  })

  it('is not taken for a grant on everything because a column’s name says so', () => {
    // The first " ON " is inside the column's name: read as text, this line grants CREATE on *.*.
    const line = 'GRANT SELECT (`x`), CREATE (`y ON *.* TO `) ON `shop`.`t` TO `ana`@`%`'
    expect(parseGrant(line)).toBeNull()
    expect(parseGrant('GRANT CREATE (`a`) ON *.* TO `ana`@`%`')).toBeNull()
    expect(privilegesIn([line], 'shop')).toEqual([])
  })

  it('is not read past a name that never ends', () => {
    expect(parseGrant('GRANT CREATE ON `shop.* TO `ana')).toBeNull()
    expect(parseGrant('GRANT CREATE ON `shop')).toBeNull()
    expect(parseGrant('GRANT CREATE ON `shop`.*')).toBeNull()
  })
})

describe('the database a grant names', () => {
  it('is a pattern: _ is any one character, % any run, and a backslash makes either itself', () => {
    expect(grantCovers('shop', 'shop')).toBe(true)
    expect(grantCovers('shop', 'shop2')).toBe(false)
    expect(grantCovers('shop', 'Shop')).toBe(false)
    expect(grantCovers('shop_1', 'shopx1')).toBe(true)
    expect(grantCovers('shop\\_1', 'shopx1')).toBe(false)
    expect(grantCovers('shop\\_1', 'shop_1')).toBe(true)
    expect(grantCovers('shop%', 'shop')).toBe(true)
    expect(grantCovers('shop%', 'shop_staging')).toBe(true)
    expect(grantCovers('%shop', 'my_shop')).toBe(true)
    expect(grantCovers('%shop', 'my_shops')).toBe(false)
    expect(grantCovers('a%b%c', 'a-b-b-c')).toBe(true)
    expect(grantCovers('a%b%c', 'a-b-b')).toBe(false)
    expect(grantCovers('100\\%', '100%')).toBe(true)
    expect(grantCovers('100\\%', '1000')).toBe(false)
    expect(grantCovers('%', '')).toBe(true)
    expect(grantCovers('_', '')).toBe(false)
  })

  it('is matched in a time that grows with the names, not without end', () => {
    const started = performance.now()
    expect(grantCovers(`${'%a'.repeat(32)}%b`, 'a'.repeat(64))).toBe(false)
    expect(performance.now() - started).toBeLessThan(100)
  })
})

describe('what a login may do in a database', () => {
  const root = [
    'GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, INDEX, ALTER, LOCK TABLES, TRIGGER ON *.* TO `root`@`%` WITH GRANT OPTION',
    'GRANT BACKUP_ADMIN,XA_RECOVER_ADMIN ON *.* TO `root`@`%` WITH GRANT OPTION',
    'GRANT PROXY ON ``@`` TO `root`@`%` WITH GRANT OPTION',
  ]

  it('is what it was granted on everything and on that database, sorted', () => {
    expect(privilegesIn(root, 'shop')).toEqual([
      'ALTER',
      'BACKUP_ADMIN',
      'CREATE',
      'DELETE',
      'DROP',
      'INDEX',
      'INSERT',
      'LOCK TABLES',
      'SELECT',
      'TRIGGER',
      'UPDATE',
      'XA_RECOVER_ADMIN',
    ])
    const site = [
      "GRANT USAGE ON *.* TO `site`@`%` IDENTIFIED BY PASSWORD '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19'",
      'GRANT SELECT, INSERT, UPDATE, DELETE ON `shop`.* TO `site`@`%`',
      'GRANT ALL PRIVILEGES ON `shop\\_test`.* TO `site`@`%`',
    ]
    expect(privilegesIn(site, 'shop')).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE'])
    expect(privilegesIn(site, 'shop_test')).toEqual(['ALL PRIVILEGES'])
    expect(privilegesIn(site, 'shopxtest')).toEqual([])
    expect(privilegesIn(site, 'other')).toEqual([])
  })

  it('is less what was taken back for that database alone', () => {
    const grants = [...root, 'REVOKE DROP, ALTER ON `shop`.* FROM `root`@`%`']
    expect(privilegesIn(grants, 'shop')).not.toContain('DROP')
    expect(privilegesIn(grants, 'shop')).not.toContain('ALTER')
    expect(privilegesIn(grants, 'shop')).toContain('CREATE')
    expect(privilegesIn(grants, 'other')).toContain('DROP')
  })

  it('never passes on anything of a line but the names of privileges', () => {
    const hash = '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19'
    const said = privilegesIn(
      [`GRANT ALL PRIVILEGES ON *.* TO \`root\`@\`%\` IDENTIFIED BY PASSWORD '${hash}'`],
      'shop',
    )
    expect(said).toEqual(['ALL PRIVILEGES'])
  })

  it('takes a database named like something every object has for a name', () => {
    expect(privilegesIn(['GRANT CREATE ON `constructor`.* TO `a`@`%`'], 'constructor')).toEqual([
      'CREATE',
    ])
    expect(privilegesIn(['GRANT CREATE ON `shop`.* TO `a`@`%`'], '__proto__')).toEqual([])
  })
})
