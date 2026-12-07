import { describe, expect, it } from 'vitest'
import {
  allows,
  creatableNames,
  createMay,
  grantsReader,
  passesOn,
  privilegesFor,
  unlistedPrivileges,
  type GrantReading,
} from '../src/import/grants.ts'
import { parseGrant, privilegesIn } from '../src/import/grants.ts'

/*
 * What the New dialog reads of a login's SHOW GRANTS: which forms it offers, and whether the
 * Review says the server is likely to refuse. A help, not a guard: the server decides.
 */

/** The default: names in grants are patterns, compared as written. */
const PATTERNS: GrantReading = { literal: false, ignoreCase: false, activeRoles: false }
/** MySQL with partial_revokes on: names in grants are names, `_`, `%` and `\` as they are. */
const LITERAL: GrantReading = { literal: true, ignoreCase: false, activeRoles: false }
/** lower_case_table_names 1 or 2: names compared ignoring case. */
const ANY_CASE: GrantReading = { literal: false, ignoreCase: true, activeRoles: false }
/** MySQL with a role active for the login, whose privileges SHOW GRANTS folds into the login's. */
const MYSQL_ROLES: GrantReading = { literal: false, ignoreCase: false, activeRoles: true }

const USAGE = 'GRANT USAGE ON *.* TO `ana`@`%`'
const creates = (grants: string[], database: string, reading = PATTERNS) =>
  allows(privilegesFor(grants, database, reading), 'CREATE')

describe('what a login may make, by its grants', () => {
  it('makes databases with CREATE on everything, users with CREATE USER, tables with CREATE', () => {
    expect(createMay([USAGE, 'GRANT CREATE ON *.* TO `ana`@`%`'], PATTERNS)).toEqual({
      database: true,
      user: false,
      table: true,
    })
    expect(createMay(['GRANT CREATE USER ON *.* TO `ana`@`%`'], PATTERNS)).toEqual({
      database: false,
      user: true,
      table: false,
    })
    expect(
      createMay(['GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION'], PATTERNS),
    ).toEqual({ database: true, user: true, table: true })
  })

  it('makes users with INSERT on everything: it writes the grant tables', () => {
    expect(createMay(['GRANT SELECT, INSERT ON *.* TO `ana`@`%`'], PATTERNS).user).toBe(true)
    // On one database only, it writes none of the server's own.
    expect(createMay(['GRANT INSERT ON `shop`.* TO `ana`@`%`'], PATTERNS).user).toBe(false)
  })

  it('makes nothing with rows alone, or with nothing', () => {
    const none = { database: false, user: false, table: false }
    expect(createMay([USAGE, 'GRANT SELECT, INSERT ON `shop`.* TO `clerk`@`%`'], PATTERNS)).toEqual(
      none,
    )
    expect(createMay([USAGE], PATTERNS)).toEqual(none)
    expect(createMay([], PATTERNS)).toEqual(none)
  })

  it('makes databases with CREATE on a pattern, as cPanel grants it, and tables with CREATE on one', () => {
    const cpanel = [USAGE, 'GRANT ALL PRIVILEGES ON `user\\_%`.* TO `user`@`localhost`']
    expect(createMay(cpanel, PATTERNS)).toEqual({ database: true, user: false, table: true })
    // On one database by its name that the server lists, it makes no other: only tables there.
    const one = [USAGE, 'GRANT CREATE ON `shop`.* TO `ana`@`%`']
    expect(createMay(one, PATTERNS, ['shop'])).toEqual({
      database: false,
      user: false,
      table: true,
    })
    // With partial_revokes on, `user\_%` is one database's name, backslash and all: the server
    // lists it, and no other may be made.
    expect(createMay(cpanel, LITERAL, ['user\\_%'])).toEqual({
      database: false,
      user: false,
      table: true,
    })
  })

  it('makes a database by its name where CREATE is on that name, and no database has it yet', () => {
    const one = [USAGE, 'GRANT ALL PRIVILEGES ON `shop\\_eu`.* TO `ana`@`%`']
    expect(createMay(one, PATTERNS)).toEqual({ database: true, user: false, table: true })
    expect(createMay(one, PATTERNS, ['shop_eu']).database).toBe(false)
    // Another database's name, or the same with its case changed where case counts, isn't it.
    expect(createMay(one, PATTERNS, ['shop_us', 'Shop_EU']).database).toBe(true)
    expect(createMay(one, ANY_CASE, ['Shop_EU']).database).toBe(false)
    // Of two names, one not made yet is enough.
    const two = [...one, 'GRANT CREATE ON `blog`.* TO `ana`@`%`']
    expect(createMay(two, PATTERNS, ['shop_eu']).database).toBe(true)
    expect(createMay(two, PATTERNS, ['shop_eu', 'blog']).database).toBe(false)
    // SELECT on a name is no CREATE there.
    expect(createMay([USAGE, 'GRANT SELECT ON `shop`.* TO `ana`@`%`'], PATTERNS).database).toBe(
      false,
    )
  })

  it('names the databases the login may create by name alone, as the server reads the names', () => {
    const grants = [
      USAGE,
      'GRANT ALL PRIVILEGES ON `shop\\_eu`.* TO `ana`@`%`',
      'GRANT CREATE, SELECT ON `blog`.* TO `ana`@`%`',
      'GRANT SELECT ON `stats`.* TO `ana`@`%`',
      'GRANT CREATE ON `blog`.* TO `editors`',
      // The server's own: the tool makes none of those.
      'GRANT ALL PRIVILEGES ON `mysql`.* TO `ana`@`%`',
    ]
    expect(creatableNames(grants, PATTERNS)).toEqual(['shop_eu', 'blog'])
    // With partial_revokes on, the backslash is the name's own.
    expect(creatableNames(grants, LITERAL)).toEqual(['shop\\_eu', 'blog'])
    expect(creatableNames([USAGE], PATTERNS)).toEqual([])
    // A pattern, or everything, lets it create others: no list of names says what it may.
    expect(
      creatableNames([...grants, 'GRANT CREATE ON `x\\_%`.* TO `ana`@`%`'], PATTERNS),
    ).toBeNull()
    expect(creatableNames([...grants, 'GRANT CREATE ON *.* TO `ana`@`%`'], PATTERNS)).toBeNull()
    expect(creatableNames(['GRANT CREATE ON `shop_eu`.* TO `ana`@`%`'], PATTERNS)).toBeNull()
  })

  it('counts every line, whatever its grantee: a role active by default is listed as its own', () => {
    // MariaDB lists the active role's grants under the role's name; MySQL folds them in.
    const mariadb = [
      'GRANT `maker` TO `ana`@`%`',
      "GRANT USAGE ON *.* TO `ana`@`%` IDENTIFIED BY PASSWORD '*B27918D2D9402882CEADA0EF687D35FBDC137D72'",
      'GRANT CREATE ON *.* TO `maker`',
      'SET DEFAULT ROLE `maker` FOR `ana`@`%`',
    ]
    expect(createMay(mariadb, PATTERNS).database).toBe(true)
    const mysql = ['GRANT CREATE ON *.* TO `ana`@`%`', 'GRANT `maker`@`%` TO `ana`@`%`']
    expect(createMay(mysql, PATTERNS).database).toBe(true)
  })

  it('reads MariaDB’s line with its password, REQUIRE and limits around WITH GRANT OPTION', () => {
    const line =
      "GRANT CREATE, CREATE USER ON *.* TO `ana`@`%` IDENTIFIED BY PASSWORD '*2B602296A79E0A8784ACC5C88D92E46588CCA3C3' REQUIRE SSL WITH GRANT OPTION MAX_QUERIES_PER_HOUR 100 MAX_USER_CONNECTIONS 5"
    expect(createMay([line], PATTERNS)).toEqual({ database: true, user: true, table: true })
    expect(creates([line], 'anything')).toBe(true)
  })
})

describe('whether the login may create one database', () => {
  it('may where its grants on everything say so, less a partial revoke of that one', () => {
    const grants = ['GRANT CREATE ON *.* TO `ana`@`%`', 'REVOKE CREATE ON `shop`.* FROM `ana`@`%`']
    expect(creates(grants, 'blog', LITERAL)).toBe(true)
    expect(creates(grants, 'shop', LITERAL)).toBe(false)
    // Taken back whole: nothing of it stays.
    const all = [
      'GRANT ALL PRIVILEGES ON *.* TO `ana`@`%`',
      'REVOKE ALL PRIVILEGES ON `shop`.* FROM `ana`@`%`',
    ]
    expect(creates(all, 'shop', LITERAL)).toBe(false)
    expect(creates(all, 'blog', LITERAL)).toBe(true)
  })

  it('may where a pattern fits the name: `user\\_%` takes user_shop and not userXshop', () => {
    const grants = [USAGE, 'GRANT CREATE ON `user\\_%`.* TO `user`@`%`']
    expect(creates(grants, 'user_shop')).toBe(true)
    expect(creates(grants, 'userXshop')).toBe(false)
    expect(creates(grants, 'blog')).toBe(false)
    // Unescaped, `_` is any character.
    expect(creates([USAGE, 'GRANT CREATE ON `user_%`.* TO `user`@`%`'], 'userXshop')).toBe(true)
  })

  it('goes by the lines that name it exactly, where there are any, and not the patterns it fits', () => {
    // As the server does: shop_eu has its own line, without CREATE; shop_us has only the pattern.
    const grants = [
      USAGE,
      'GRANT CREATE, SELECT ON `shop%`.* TO `ana`@`%`',
      'GRANT SELECT ON `shop\\_eu`.* TO `ana`@`%`',
    ]
    expect(creates(grants, 'shop_eu')).toBe(false)
    expect(creates(grants, 'shop_us')).toBe(true)
    expect(privilegesFor(grants, 'shop_eu', PATTERNS).granted).toEqual(new Set(['SELECT']))
  })

  it('reads names as they are with partial_revokes on: `shop\\_eu` grants on that name, backslash and all', () => {
    const grants = [USAGE, 'GRANT CREATE ON `shop\\_eu`.* TO `ana`@`%`']
    expect(creates(grants, 'shop_eu', LITERAL)).toBe(false)
    expect(creates(grants, 'shop\\_eu', LITERAL)).toBe(true)
    expect(creates([USAGE, 'GRANT CREATE ON `shop_%`.* TO `ana`@`%`'], 'shopXeu', LITERAL)).toBe(
      false,
    )
  })

  it('compares names ignoring case where lower_case_table_names says the server does', () => {
    const grants = [USAGE, 'GRANT CREATE ON `Shop\\_%`.* TO `ana`@`%`']
    expect(creates(grants, 'shop_eu')).toBe(false)
    expect(creates(grants, 'shop_eu', ANY_CASE)).toBe(true)
    const exact = [
      USAGE,
      'GRANT CREATE ON `shop%`.* TO `ana`@`%`',
      'GRANT SELECT ON `SHOP`.* TO `ana`@`%`',
    ]
    expect(creates(exact, 'shop', ANY_CASE)).toBe(false)
    expect(creates(exact, 'shop')).toBe(true)
  })

  it('goes by the most specific pattern the name fits, as the server does, not by every one', () => {
    // The server sorts a grantee's lines by how much comes before the first wildcard, and takes
    // the first that fits: `rvp\_x%` before `rvp%`, so rvp_xy has SELECT there, and no CREATE.
    const longer = [
      USAGE,
      'GRANT CREATE ON `rvp%`.* TO `ana`@`%`',
      'GRANT SELECT ON `rvp\\_x%`.* TO `ana`@`%`',
    ]
    expect(creates(longer, 'rvp_xy')).toBe(false)
    expect(privilegesFor(longer, 'rvp_xy', PATTERNS).granted).toEqual(new Set(['SELECT']))
    expect(creates(longer, 'rvp_ab')).toBe(true)
    const escaped = [
      USAGE,
      'GRANT CREATE ON `rvq%`.* TO `ana`@`%`',
      'GRANT SELECT ON `rvq\\_%`.* TO `ana`@`%`',
    ]
    expect(creates(escaped, 'rvq_xy')).toBe(false)
    expect(creates(escaped, 'rvqz')).toBe(true)
    // In the order the lines come, whichever is listed first.
    expect(creates([...longer].reverse(), 'rvp_xy')).toBe(false)
  })

  it('ranks a pattern that starts with a wildcard above a lone `%`, as the server sorts them', () => {
    // MySQL's get_sort: a lone `%` counts 1, any other pattern the bytes before its first
    // wildcard and 2. So `%\_xy` and `_pb\_xy` (2) come before `%` (1), whichever is listed first.
    const leading = [
      USAGE,
      'GRANT CREATE ON `%`.* TO `ana`@`%`',
      'GRANT SELECT ON `%\\_xy`.* TO `ana`@`%`',
    ]
    expect(creates(leading, 'vpa_xy')).toBe(false)
    expect(creates([...leading].reverse(), 'vpa_xy')).toBe(false)
    expect(creates(leading, 'vpa_ab')).toBe(true)
    const one = [
      USAGE,
      'GRANT CREATE ON `%`.* TO `ana`@`%`',
      'GRANT SELECT ON `_pb\\_xy`.* TO `ana`@`%`',
    ]
    expect(creates(one, 'vpb_xy')).toBe(false)
    expect(creates(one, 'vpbxy')).toBe(true)
    // Past the first character, as before: `ab%` (4) before `a%` (3), and both before `%`.
    const longer = [
      'GRANT CREATE ON `%`.* TO `ana`@`%`',
      'GRANT SELECT ON `a%`.* TO `ana`@`%`',
      'GRANT CREATE ON `ab%`.* TO `ana`@`%`',
    ]
    expect(creates(longer, 'abc')).toBe(true)
    expect(creates(longer, 'acb')).toBe(false)
  })

  it('takes every role’s lines as one grantee on MariaDB: a role inside a role is merged first', () => {
    // MariaDB merges a role granted to the active role into it before taking the most specific
    // line: `vpc\_x%`, of the inner role, comes before `vpc%`, of the outer.
    const grants = [
      'GRANT `vpc_r1` TO `ana`@`%`',
      'GRANT USAGE ON *.* TO `ana`@`%`',
      'GRANT `vpc_r2` TO `vpc_r1`',
      'GRANT USAGE ON *.* TO `vpc_r1`',
      'GRANT CREATE ON `vpc%`.* TO `vpc_r1`',
      'GRANT USAGE ON *.* TO `vpc_r2`',
      'GRANT SELECT ON `vpc\\_x%`.* TO `vpc_r2`',
      'SET DEFAULT ROLE `vpc_r1` FOR `ana`@`%`',
    ]
    expect(creates(grants, 'vpc_xy')).toBe(false)
    expect(creates(grants, 'vpc_ab')).toBe(true)
  })

  it('takes the first listed of two patterns as specific as each other', () => {
    const first = ['GRANT SELECT ON `ab_%`.* TO `ana`@`%`', 'GRANT CREATE ON `ab%`.* TO `ana`@`%`']
    // `ab_%` and `ab%` both have two characters before their first wildcard.
    expect(creates(first, 'abcd')).toBe(false)
    expect(creates([...first].reverse(), 'abcd')).toBe(true)
  })

  it('takes each grantee’s line apart and all of them together: MariaDB’s role beside its user', () => {
    // MariaDB lists an active role's lines under the role's name, and adds what the user's own
    // line and the role's give.
    const grants = [
      'GRANT `maker` TO `ana`@`%`',
      'GRANT USAGE ON *.* TO `ana`@`%`',
      'GRANT SELECT ON `rr\\_x`.* TO `ana`@`%`',
      'GRANT USAGE ON *.* TO `maker`',
      'GRANT CREATE ON `rr%`.* TO `maker`',
      'SET DEFAULT ROLE `maker` FOR `ana`@`%`',
    ]
    expect(creates(grants, 'rr_x')).toBe(true)
    expect(privilegesFor(grants, 'rr_x', PATTERNS).granted).toEqual(new Set(['CREATE', 'SELECT']))
  })

  it('takes every pattern the name fits on MySQL with a role active, unless a line is its very name', () => {
    // MySQL then reads the privileges of the login and its roles together: a line whose name is
    // the database's own, wildcards and backslashes none, else every pattern that fits.
    const longer = [
      USAGE,
      'GRANT CREATE ON `rvp%`.* TO `ana`@`%`',
      'GRANT SELECT ON `rvp\\_x%`.* TO `ana`@`%`',
      'GRANT `idle`@`%` TO `ana`@`%`',
    ]
    expect(creates(longer, 'rvp_xy', MYSQL_ROLES)).toBe(true)
    const escaped = [
      USAGE,
      'GRANT CREATE ON `qe%`.* TO `ana`@`%`',
      'GRANT SELECT ON `qe\\_x`.* TO `ana`@`%`',
    ]
    expect(creates(escaped, 'qe_x', MYSQL_ROLES)).toBe(true)
    const named = [
      USAGE,
      'GRANT CREATE ON `qq%`.* TO `ana`@`%`',
      'GRANT SELECT ON `qqbx`.* TO `ana`@`%`',
    ]
    expect(creates(named, 'qqbx', MYSQL_ROLES)).toBe(false)
    expect(creates(named, 'qqby', MYSQL_ROLES)).toBe(true)
  })

  it('takes ALL PRIVILEGES for CREATE, and USAGE for nothing', () => {
    expect(creates(['GRANT ALL PRIVILEGES ON `shop`.* TO `ana`@`%`'], 'shop')).toBe(true)
    expect(creates([USAGE], 'shop')).toBe(false)
  })
})

describe('what the login may pass on in one database', () => {
  const passes = (grants: string[], database: string, privilege: string, reading = PATTERNS) =>
    passesOn(privilegesFor(grants, database, reading), privilege)

  it('passes on what it holds there WITH GRANT OPTION, on everything or on the database', () => {
    const global = ['GRANT SELECT, INSERT ON *.* TO `ana`@`%` WITH GRANT OPTION']
    expect(passes(global, 'shop', 'SELECT')).toBe(true)
    expect(passes(global, 'shop', 'DELETE')).toBe(false)
    const one = [USAGE, 'GRANT ALL PRIVILEGES ON `shop`.* TO `ana`@`%` WITH GRANT OPTION']
    expect(passes(one, 'shop', 'DROP')).toBe(true)
    expect(passes(one, 'blog', 'SELECT')).toBe(false)
  })

  it('passes on nothing without the grant option: ALL PRIVILEGES doesn’t hold it', () => {
    expect(passes(['GRANT ALL PRIVILEGES ON *.* TO `ana`@`%`'], 'shop', 'SELECT')).toBe(false)
    // The grant option on everything, the privilege on the database: both count.
    const apart = [
      'GRANT USAGE ON *.* TO `ana`@`%` WITH GRANT OPTION',
      'GRANT SELECT ON `shop`.* TO `ana`@`%`',
    ]
    expect(passes(apart, 'shop', 'SELECT')).toBe(true)
    expect(passes(apart, 'blog', 'SELECT')).toBe(false)
  })

  it('goes by the line the server takes: the grant option of a less specific pattern doesn’t count', () => {
    const grants = [
      USAGE,
      'GRANT SELECT ON `shop%`.* TO `ana`@`%` WITH GRANT OPTION',
      'GRANT SELECT ON `shop\\_eu`.* TO `ana`@`%`',
    ]
    expect(passes(grants, 'shop_us', 'SELECT')).toBe(true)
    expect(passes(grants, 'shop_eu', 'SELECT')).toBe(false)
  })

  it('reads WITH GRANT OPTION wherever MariaDB writes it, and not inside a quoted string', () => {
    const mariadb =
      "GRANT SELECT ON *.* TO `ana`@`%` IDENTIFIED BY PASSWORD '*2B602296A79E0A8784ACC5C88D92E46588CCA3C3' REQUIRE SSL WITH GRANT OPTION MAX_QUERIES_PER_HOUR 100"
    expect(passes([mariadb], 'shop', 'SELECT')).toBe(true)
    const quoted =
      "GRANT SELECT ON *.* TO `ana`@`%` REQUIRE SUBJECT '/CN= WITH GRANT OPTION ' AND ISSUER 'it''s WITH GRANT OPTION'"
    expect(passes([quoted], 'shop', 'SELECT')).toBe(false)
    const joined = "GRANT SELECT ON *.* TO `ana`@`%` REQUIRE ISSUER 'x' XWITH GRANT OPTION"
    expect(passes([joined], 'shop', 'SELECT')).toBe(false)
    const escaped = "GRANT SELECT ON *.* TO `ana`@`%` REQUIRE SUBJECT 'a\\' WITH GRANT OPTION x'"
    expect(passes([escaped], 'shop', 'SELECT')).toBe(false)
  })

  it('takes a partial revoke of the grant option back', () => {
    const grants = [
      'GRANT SELECT ON *.* TO `ana`@`%` WITH GRANT OPTION',
      'REVOKE GRANT OPTION ON `shop`.* FROM `ana`@`%`',
    ]
    expect(passes(grants, 'shop', 'SELECT', LITERAL)).toBe(false)
    expect(passes(grants, 'blog', 'SELECT', LITERAL)).toBe(true)
  })

  it('leaves what the import reads as it was: no GRANT OPTION among a line’s privileges', () => {
    const line = 'GRANT SELECT ON `shop`.* TO `ana`@`%` WITH GRANT OPTION'
    expect(parseGrant(line)).toEqual({ revoke: false, privileges: ['SELECT'], database: 'shop' })
    expect(privilegesIn([line], 'shop')).toEqual(['SELECT'])
  })
})

describe('reading the grants for every database the dialog lists', () => {
  it('reads each line once: 3,000 databases with a line each take no time, as each one alone does', () => {
    // Read again for each database, these took 8 seconds on the request thread.
    const databases = Array.from({ length: 3_000 }, (_, i) => `site${i}_db`)
    const grants = [
      USAGE,
      'GRANT ALL PRIVILEGES ON `site%`.* TO `ana`@`%` WITH GRANT OPTION',
      ...databases.map((d) => `GRANT SELECT ON \`${d.replaceAll('_', '\\_')}\`.* TO \`ana\`@\`%\``),
    ]
    const started = performance.now()
    const read = grantsReader(grants, PATTERNS)
    const each = databases.map((database) => read(database))
    expect(performance.now() - started).toBeLessThan(1_000)
    // The line that names it decides, as it does read alone.
    expect(each.every((privileges) => !passesOn(privileges, 'SELECT'))).toBe(true)
    expect(each[7]).toEqual(privilegesFor(grants, databases[7]!, PATTERNS))
    expect(read('site_other')).toEqual(privilegesFor(grants, 'site_other', PATTERNS))
    expect(passesOn(read('site_other'), 'DROP')).toBe(true)
  })
})

describe('the most the login may pass on in a database not made yet', () => {
  const LISTED = ['shop', 'depot']
  const passes = (grants: string[], reading = PATTERNS, listed = LISTED) =>
    ['SELECT', 'DROP'].filter((p) => passesOn(unlistedPrivileges(grants, listed, reading), p))

  it('is nothing where only databases the server lists are granted with the grant option', () => {
    const grants = [
      'GRANT CREATE USER ON *.* TO `lim`@`%`',
      'GRANT SELECT, INSERT ON `shop`.* TO `lim`@`%` WITH GRANT OPTION',
      'GRANT ALL PRIVILEGES ON `depot`.* TO `lim`@`%`',
    ]
    expect(passes(grants)).toEqual([])
    expect(allows(unlistedPrivileges(grants, LISTED, PATTERNS), 'SELECT')).toBe(false)
  })

  it('is what everything, a pattern, or a name no database has yet is granted with it', () => {
    const on = (what: string) => [
      `GRANT ALL PRIVILEGES ON ${what} TO \`ana\`@\`%\` WITH GRANT OPTION`,
    ]
    expect(passes(on('*.*'))).toEqual(['SELECT', 'DROP'])
    expect(passes(on('`ana\\_%`.*'))).toEqual(['SELECT', 'DROP'])
    expect(passes(on('`blog`.*'))).toEqual(['SELECT', 'DROP'])
    // `shop` is there already: a new database can't have its name.
    expect(passes(on('`shop`.*'))).toEqual([])
    // Its grant option on one line, its privilege on another: the most, all together.
    expect(
      passes([
        'GRANT SELECT ON *.* TO `ana`@`%`',
        'GRANT DROP ON `x%`.* TO `ana`@`%` WITH GRANT OPTION',
      ]),
    ).toEqual(['SELECT', 'DROP'])
  })

  it('reads names as the server does: `sh_p` a pattern, unless partial_revokes is on; any case where it compares so', () => {
    const grants = ['GRANT ALL PRIVILEGES ON `sh_p`.* TO `ana`@`%` WITH GRANT OPTION']
    expect(passes(grants, PATTERNS, ['sh_p'])).toEqual(['SELECT', 'DROP'])
    expect(passes(grants, LITERAL, ['sh_p'])).toEqual([])
    const named = ['GRANT ALL PRIVILEGES ON `Shop`.* TO `ana`@`%` WITH GRANT OPTION']
    expect(passes(named, PATTERNS)).toEqual(['SELECT', 'DROP'])
    expect(passes(named, ANY_CASE)).toEqual([])
  })
})
