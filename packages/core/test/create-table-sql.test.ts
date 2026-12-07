import { describe, expect, it } from 'vitest'
import { DbAdminError } from '../src/errors.ts'
import { planTable, tableMake, type TableFacts } from '../src/create/mysql-table.ts'
import { columnTypesOf } from '../src/create/mysql-words.ts'

/*
 * The statement the New dialog's Table form becomes, written on the server from its fields: each
 * name in backticks, each type and its size from the tool's own table for the server, a default
 * as its type takes it, and the keys after the columns. And what the tool refuses before anything
 * is sent.
 */

const ROOT = 'GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION'

const MYSQL: TableFacts = {
  product: 'MySQL',
  version: '8.4.3',
  collations: new Map([['utf8mb4_0900_ai_ci', 'utf8mb4']]),
  schemata: ['shop', 'we`ird', 'Blog'],
  tables: [],
  grants: [ROOT],
  partialRevokes: false,
  lowerCaseTableNames: 0,
  activeRoles: false,
  explicitDefaults: true,
  noBackslashEscapes: false,
  sqlMode: 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION',
  requirePrimaryKey: false,
  invisiblePrimaryKey: false,
  databaseCharacterSet: { name: 'utf8mb4', bytes: 4 },
}
const MARIADB: TableFacts = { ...MYSQL, product: 'MariaDB', version: '11.4.4' }

type Column = Record<string, unknown>

/** A column as the form sends one: NOT NULL, no default, unless `more` says otherwise. */
const column = (name: string, type: string, more: Column = {}): Column => ({
  name,
  type,
  nullable: false,
  default: { kind: 'none' },
  ...more,
})

/** The form's first row: `id BIGINT UNSIGNED`, AUTO_INCREMENT, the primary key. */
const ID = column('id', 'BIGINT', { unsigned: true, autoIncrement: true })

const table = (columns: Column[], more: Record<string, unknown> = {}) =>
  tableMake({
    kind: 'table',
    database: 'shop',
    name: 'items',
    columns,
    primaryKey: ['id'],
    ...more,
  })

/** The statement for `columns` on `facts`'s server. */
const statement = (columns: Column[], more: Record<string, unknown> = {}, facts = MYSQL) =>
  planTable(table(columns, more), facts).statements

/** The line `extra` becomes, after the `id` row, in the statement. */
const line = (extra: Column, facts = MYSQL) => {
  const [text] = statement([ID, extra], {}, facts)
  return text!.split('\n')[2]!.trim().replace(/,$/, '')
}

/** What `make` is refused with: a 400, and its message. */
function refusal(make: () => unknown): string {
  try {
    make()
  } catch (error) {
    expect(error).toBeInstanceOf(DbAdminError)
    expect((error as DbAdminError).status).toBe(400)
    expect((error as DbAdminError).code).toBe('bad-request')
    return (error as Error).message
  }
  throw new Error('it was taken')
}

describe('a new table’s statement', () => {
  it('is CREATE TABLE in its database, the first row `id BIGINT UNSIGNED` AUTO_INCREMENT and the primary key', () => {
    for (const facts of [MYSQL, MARIADB]) {
      expect(statement([ID, column('title', 'VARCHAR', { length: 200 })], {}, facts)).toEqual([
        [
          'CREATE TABLE `shop`.`items` (',
          '  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,',
          '  `title` VARCHAR(200) NOT NULL,',
          '  PRIMARY KEY (`id`)',
          ')',
        ].join('\n'),
      ])
    }
  })

  it('is never IF NOT EXISTS, and names no engine, character set, collation or comment', () => {
    const [text] = statement([ID])
    expect(text).not.toMatch(/IF NOT EXISTS|ENGINE|CHARSET|CHARACTER SET|COLLATE|COMMENT/i)
  })

  it('quotes every name as a name: the database’s, the table’s and the columns’', () => {
    const make = tableMake({
      kind: 'table',
      database: 'we`ird',
      name: "it's `x`; DROP TABLE y; --",
      columns: [
        column('a\\b', 'INT'),
        column('"q"', 'INT', { index: 'unique' }),
        column('日本', 'INT', { index: 'index' }),
        column('PRIMARY', 'INT'),
        column('c`d', 'INT'),
      ],
      primaryKey: ['a\\b', 'PRIMARY'],
    })
    expect(planTable(make, MYSQL).statements).toEqual([
      [
        "CREATE TABLE `we``ird`.`it's ``x``; DROP TABLE y; --` (",
        '  `a\\b` INT NOT NULL,',
        '  `"q"` INT NOT NULL,',
        '  `日本` INT NOT NULL,',
        '  `PRIMARY` INT NOT NULL,',
        '  `c``d` INT NOT NULL,',
        '  PRIMARY KEY (`a\\b`, `PRIMARY`),',
        '  UNIQUE (`"q"`),',
        '  INDEX (`日本`)',
        ')',
      ].join('\n'),
    ])
  })

  it('writes each type with its size and no display width, on both servers', () => {
    const cases: [Column, string][] = [
      [column('a', 'TINYINT'), '`a` TINYINT NOT NULL'],
      [column('a', 'SMALLINT', { unsigned: true }), '`a` SMALLINT UNSIGNED NOT NULL'],
      [column('a', 'MEDIUMINT'), '`a` MEDIUMINT NOT NULL'],
      [column('a', 'INT', { nullable: true }), '`a` INT NULL'],
      [column('a', 'BIGINT'), '`a` BIGINT NOT NULL'],
      [column('a', 'DECIMAL'), '`a` DECIMAL NOT NULL'],
      [column('a', 'DECIMAL', { length: 12 }), '`a` DECIMAL(12) NOT NULL'],
      [column('a', 'DECIMAL', { length: 12, scale: 2 }), '`a` DECIMAL(12,2) NOT NULL'],
      [column('a', 'FLOAT'), '`a` FLOAT NOT NULL'],
      [column('a', 'DOUBLE'), '`a` DOUBLE NOT NULL'],
      [column('a', 'DATE'), '`a` DATE NOT NULL'],
      [column('a', 'TIME'), '`a` TIME NOT NULL'],
      [column('a', 'TIME', { length: 0 }), '`a` TIME NOT NULL'],
      [column('a', 'TIME', { length: 3 }), '`a` TIME(3) NOT NULL'],
      [column('a', 'DATETIME', { length: 6 }), '`a` DATETIME(6) NOT NULL'],
      [column('a', 'TIMESTAMP'), '`a` TIMESTAMP NOT NULL'],
      [column('a', 'YEAR'), '`a` YEAR NOT NULL'],
      [column('a', 'CHAR', { length: 2 }), '`a` CHAR(2) NOT NULL'],
      [column('a', 'VARCHAR', { length: 16383 }), '`a` VARCHAR(16383) NOT NULL'],
      [column('a', 'TINYTEXT'), '`a` TINYTEXT NOT NULL'],
      [column('a', 'TEXT'), '`a` TEXT NOT NULL'],
      [column('a', 'MEDIUMTEXT'), '`a` MEDIUMTEXT NOT NULL'],
      [column('a', 'LONGTEXT'), '`a` LONGTEXT NOT NULL'],
      [
        column('a', 'ENUM', { values: ['new', "it's", 'a\\b'] }),
        "`a` ENUM('new','it''s','a\\\\b') NOT NULL",
      ],
      [column('a', 'SET', { values: ['x', 'y'] }), "`a` SET('x','y') NOT NULL"],
      [column('a', 'BINARY', { length: 16 }), '`a` BINARY(16) NOT NULL'],
      [column('a', 'VARBINARY', { length: 300 }), '`a` VARBINARY(300) NOT NULL'],
      [column('a', 'VARBINARY', { length: 65532 }), '`a` VARBINARY(65532) NOT NULL'],
      [column('a', 'TINYBLOB'), '`a` TINYBLOB NOT NULL'],
      [column('a', 'BLOB'), '`a` BLOB NOT NULL'],
      [column('a', 'MEDIUMBLOB'), '`a` MEDIUMBLOB NOT NULL'],
      [column('a', 'LONGBLOB'), '`a` LONGBLOB NOT NULL'],
      [column('a', 'JSON', { nullable: true }), '`a` JSON NULL'],
    ]
    for (const facts of [MYSQL, MARIADB]) {
      for (const [extra, written] of cases) {
        expect(line(extra, facts), `${facts.product} ${String(extra.type)}`).toBe(written)
      }
    }
    for (const type of ['UUID', 'INET4', 'INET6']) {
      expect(line(column('a', type), MARIADB)).toBe(`\`a\` ${type} NOT NULL`)
    }
  })

  it('writes each form of default as its type takes it: numbers bare, text quoted, TEXT, BLOB and JSON as an expression', () => {
    const value = (v: string) => ({ default: { kind: 'value', value: v } })
    const cases: [Column, string][] = [
      [
        column('a', 'INT', { nullable: true, default: { kind: 'null' } }),
        '`a` INT NULL DEFAULT NULL',
      ],
      [column('a', 'INT', value('-42')), '`a` INT NOT NULL DEFAULT -42'],
      [
        column('a', 'BIGINT', { unsigned: true, ...value('18446744073709551615') }),
        '`a` BIGINT UNSIGNED NOT NULL DEFAULT 18446744073709551615',
      ],
      [
        column('a', 'DECIMAL', { length: 8, scale: 2, ...value('123456.78') }),
        '`a` DECIMAL(8,2) NOT NULL DEFAULT 123456.78',
      ],
      [column('a', 'DOUBLE', value('-1.5e10')), '`a` DOUBLE NOT NULL DEFAULT -1.5e10'],
      [column('a', 'FLOAT', value('.5')), '`a` FLOAT NOT NULL DEFAULT .5'],
      [
        column('a', 'VARCHAR', { length: 20, ...value("it's") }),
        "`a` VARCHAR(20) NOT NULL DEFAULT 'it''s'",
      ],
      [column('a', 'CHAR', { length: 3, ...value('') }), "`a` CHAR(3) NOT NULL DEFAULT ''"],
      [column('a', 'DATE', value('2024-02-29')), "`a` DATE NOT NULL DEFAULT '2024-02-29'"],
      [column('a', 'YEAR', value('2024')), "`a` YEAR NOT NULL DEFAULT '2024'"],
      [column('a', 'TEXT', value('hello')), "`a` TEXT NOT NULL DEFAULT ('hello')"],
      [column('a', 'BLOB', value('x')), "`a` BLOB NOT NULL DEFAULT ('x')"],
      [
        column('a', 'JSON', value('{"a": [1, "b"]}')),
        '`a` JSON NOT NULL DEFAULT (\'{"a": [1, "b"]}\')',
      ],
      [
        column('a', 'ENUM', { values: ['new', 'old'], ...value('old') }),
        "`a` ENUM('new','old') NOT NULL DEFAULT 'old'",
      ],
      [
        column('a', 'SET', { values: ['x', 'y'], ...value('y,x') }),
        "`a` SET('x','y') NOT NULL DEFAULT 'y,x'",
      ],
      [
        column('a', 'SET', { values: ['x', 'y'], ...value('') }),
        "`a` SET('x','y') NOT NULL DEFAULT ''",
      ],
      [
        column('a', 'DATETIME', { default: { kind: 'now' } }),
        '`a` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP',
      ],
      [
        column('a', 'DATETIME', { length: 3, default: { kind: 'now' }, onUpdateNow: true }),
        '`a` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)',
      ],
      [
        column('a', 'TIMESTAMP', { nullable: true, length: 6, onUpdateNow: true }),
        '`a` TIMESTAMP(6) NULL ON UPDATE CURRENT_TIMESTAMP(6)',
      ],
      [column('a', 'TIMESTAMP', { default: { kind: 'none' } }), '`a` TIMESTAMP NOT NULL'],
    ]
    for (const facts of [MYSQL, MARIADB]) {
      for (const [extra, written] of cases) expect(line(extra, facts), written).toBe(written)
    }
    expect(line(column('a', 'UUID', value('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11')), MARIADB)).toBe(
      "`a` UUID NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'",
    )
  })

  it('writes a backslash in a string as the session reads it, NO_BACKSLASH_ESCAPES or not, and says when one is there', () => {
    const make = table([
      ID,
      column('a', 'VARCHAR', { length: 20, default: { kind: 'value', value: "a\\'b" } }),
      column('b', 'TEXT', { default: { kind: 'value', value: 'c:\\x' } }),
      column('c', 'ENUM', { values: ['\\', "'"] }),
    ])
    const usual = planTable(make, MYSQL)
    expect(usual.escapes).toBe(true)
    expect(usual.statements[0]!.split('\n').slice(2, 5)).toEqual([
      "  `a` VARCHAR(20) NOT NULL DEFAULT 'a\\\\''b',",
      "  `b` TEXT NOT NULL DEFAULT ('c:\\\\x'),",
      "  `c` ENUM('\\\\','''') NOT NULL,",
    ])
    const literal = planTable(make, MYSQL, true)
    expect(literal.statements[0]!.split('\n').slice(2, 5)).toEqual([
      "  `a` VARCHAR(20) NOT NULL DEFAULT 'a\\''b',",
      "  `b` TEXT NOT NULL DEFAULT ('c:\\x'),",
      "  `c` ENUM('\\','''') NOT NULL,",
    ])
    // The SQL editor's session decides how it is shown.
    expect(planTable(make, { ...MYSQL, noBackslashEscapes: true }).statements).toEqual(
      literal.statements,
    )
    const plain = planTable(
      table([ID, column('a', 'CHAR', { length: 1, default: { kind: 'value', value: "'" } })]),
      MYSQL,
    )
    expect(plain.escapes).toBe(false)
  })

  it('writes the primary key of several columns in its order, and each index after it', () => {
    const [text] = statement(
      [
        column('shop', 'INT'),
        column('n', 'INT', { autoIncrement: true, index: 'index' }),
        column('code', 'CHAR', { length: 8, index: 'unique' }),
      ],
      { primaryKey: ['shop', 'n'] },
    )
    expect(text).toBe(
      [
        'CREATE TABLE `shop`.`items` (',
        '  `shop` INT NOT NULL,',
        '  `n` INT NOT NULL AUTO_INCREMENT,',
        '  `code` CHAR(8) NOT NULL,',
        '  PRIMARY KEY (`shop`, `n`),',
        '  INDEX (`n`),',
        '  UNIQUE (`code`)',
        ')',
      ].join('\n'),
    )
    expect(statement([column('a', 'INT', { nullable: true })], { primaryKey: [] })).toEqual([
      'CREATE TABLE `shop`.`items` (\n  `a` INT NULL\n)',
    ])
  })

  it('names the database as the server lists it, ignoring case where the server does', () => {
    const lower = { ...MYSQL, lowerCaseTableNames: 2 }
    expect(planTable(table([ID], { database: 'BLOG' }), lower).statements[0]).toMatch(
      /^CREATE TABLE `Blog`\.`items`/,
    )
    expect(refusal(() => planTable(table([ID], { database: 'BLOG' }), MYSQL))).toBe(
      'The server lists no database "BLOG" to make a table in.',
    )
  })
})

describe('the types', () => {
  it('are each server’s, by its version: UUID and INET on MariaDB, JSON where it is, no BIT', () => {
    const names = (product: string, version: string) =>
      columnTypesOf(product, version).map((t) => t.name)
    const common = [
      'TINYINT',
      'SMALLINT',
      'MEDIUMINT',
      'INT',
      'BIGINT',
      'DECIMAL',
      'FLOAT',
      'DOUBLE',
      'DATE',
      'TIME',
      'DATETIME',
      'TIMESTAMP',
      'YEAR',
      'CHAR',
      'VARCHAR',
      'TINYTEXT',
      'TEXT',
      'MEDIUMTEXT',
      'LONGTEXT',
      'ENUM',
      'SET',
      'BINARY',
      'VARBINARY',
      'TINYBLOB',
      'BLOB',
      'MEDIUMBLOB',
      'LONGBLOB',
    ]
    expect(names('MySQL', '8.4.3')).toEqual([...common, 'JSON'])
    expect(names('MariaDB', '11.4.4')).toEqual([...common, 'JSON', 'UUID', 'INET4', 'INET6'])
    expect(names('MariaDB', '10.6.18')).toEqual([...common, 'JSON', 'INET6'])
    expect(names('MySQL', '5.7.7')).toEqual(common)
    expect(names('MySQL', '8.4.3')).not.toContain('BIT')
  })

  it('takes a default for TEXT, BLOB and JSON where the server does: MySQL from 8.0.13', () => {
    const value = (product: string, version: string, type: string) =>
      columnTypesOf(product, version).find((t) => t.name === type)?.value
    expect(value('MySQL', '8.0.13', 'TEXT')).toBe('expression')
    expect(value('MySQL', '8.0.12', 'TEXT')).toBe('none')
    expect(value('MySQL', '8.0.12', 'JSON')).toBe('none')
    expect(value('MariaDB', '10.2.1', 'BLOB')).toBe('expression')
    const old = { ...MYSQL, version: '8.0.12' }
    expect(
      refusal(() =>
        statement([ID, column('t', 'TEXT', { default: { kind: 'value', value: 'x' } })], {}, old),
      ),
    ).toBe('Column "t": this server takes no default for TEXT (MySQL does from 8.0.13).')
    expect(
      statement(
        [ID, column('t', 'TEXT', { nullable: true, default: { kind: 'null' } })],
        {},
        old,
      )[0],
    ).toContain('`t` TEXT NULL DEFAULT NULL')
  })

  it('refuses a type the server lacks, once it is asked, and one the tool doesn’t know at once', () => {
    expect(refusal(() => statement([ID, column('u', 'UUID')]))).toBe(
      'Column "u": this server has no type UUID.',
    )
    for (const type of ['BIT', 'BOOLEAN', 'int', 'GEOMETRY', 'VARCHAR(10)', 'INT; DROP TABLE x']) {
      expect(
        refusal(() => table([ID, column('x', type)])),
        type,
      ).toBe(`Column "x": the tool knows no type "${type}".`)
    }
  })
})

describe('a table the tool won’t make', () => {
  it('has no columns, over 100, or two of one name in any case', () => {
    expect(refusal(() => table([], { primaryKey: [] }))).toBe('A table has one column at least.')
    const many = Array.from({ length: 101 }, (_, i) => column(`c${i}`, 'INT'))
    expect(refusal(() => table(many, { primaryKey: [] }))).toBe(
      'A table made here has 100 columns at most.',
    )
    expect(table(many.slice(0, 100), { primaryKey: [] }).columns).toHaveLength(100)
    expect(refusal(() => table([ID, column('Name', 'INT'), column('nAME', 'INT')]))).toBe(
      'Two columns are named "nAME": a name once, whatever its case.',
    )
  })

  it('has a primary key’s column that takes NULL, that isn’t a column, or that is in it twice', () => {
    expect(refusal(() => table([{ ...ID, nullable: true }]))).toBe(
      'Column "id" is in the primary key, which takes no NULL: make it NOT NULL.',
    )
    expect(refusal(() => table([ID], { primaryKey: ['ID'] }))).toBe(
      '"ID" is in the primary key, and is none of its columns.',
    )
    expect(refusal(() => table([ID], { primaryKey: ['id', 'id'] }))).toBe(
      '"id" is in the primary key twice.',
    )
  })

  it('has AUTO_INCREMENT with a default, twice, first in no key, or on a type not of whole numbers', () => {
    expect(refusal(() => table([{ ...ID, default: { kind: 'value', value: '1' } }]))).toBe(
      'Column "id": AUTO_INCREMENT takes no default: it is given the next number.',
    )
    expect(
      refusal(() => table([ID, column('n', 'INT', { autoIncrement: true, index: 'index' })])),
    ).toBe('A table has one AUTO_INCREMENT column at most.')
    expect(refusal(() => table([column('a', 'INT'), ID], { primaryKey: ['a', 'id'] }))).toBe(
      'Column "id" is AUTO_INCREMENT, so it comes first in a key: first in the primary key, or with an index of its own.',
    )
    expect(refusal(() => table([ID], { primaryKey: [] }))).toBe(
      'Column "id" is AUTO_INCREMENT, so it comes first in a key: first in the primary key, or with an index of its own.',
    )
    // With an index of its own it may come second in the primary key, or be in none.
    expect(
      table([column('a', 'INT'), { ...ID, index: 'index' }], { primaryKey: ['a', 'id'] })
        .primaryKey,
    ).toEqual(['a', 'id'])
    expect(table([{ ...ID, index: 'unique' }], { primaryKey: [] }).columns[0]).toMatchObject({
      index: 'unique',
    })
    for (const type of ['DECIMAL', 'FLOAT', 'DOUBLE']) {
      expect(
        refusal(() => table([column('id', type, { autoIncrement: true })])),
        type,
      ).toBe('Column "id": AUTO_INCREMENT is for the whole numbers’ types.')
    }
  })

  it('has AUTO_INCREMENT on a column that takes NULL, which both servers make NOT NULL unsaid', () => {
    expect(
      refusal(() =>
        table([
          column('id', 'INT'),
          column('n', 'INT', { nullable: true, autoIncrement: true, index: 'index' }),
        ]),
      ),
    ).toBe(
      'Column "n": AUTO_INCREMENT takes no NULL, which the server takes away unsaid: make it NOT NULL.',
    )
    expect(
      refusal(() => table([{ ...ID, nullable: true, index: 'unique' }], { primaryKey: [] })),
    ).toBe(
      'Column "id": AUTO_INCREMENT takes no NULL, which the server takes away unsaid: make it NOT NULL.',
    )
  })

  it('has an index on TEXT, BLOB or JSON, on a CHAR or VARCHAR over 768 characters, or a VARBINARY over 3,072 bytes', () => {
    const why = 'MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.'
    for (const type of [
      'TINYTEXT',
      'TEXT',
      'MEDIUMTEXT',
      'LONGTEXT',
      'TINYBLOB',
      'BLOB',
      'MEDIUMBLOB',
      'LONGBLOB',
      'JSON',
    ]) {
      for (const index of ['index', 'unique']) {
        expect(
          refusal(() => table([ID, column('x', type, { index })])),
          type,
        ).toBe(`Column "x": ${type} takes no index here: ${why}`)
      }
    }
    expect(
      refusal(() => table([ID, column('x', 'VARCHAR', { length: 769, index: 'unique' })])),
    ).toBe(`Column "x": a VARCHAR over 768 characters takes no index here: ${why}`)
    expect(
      refusal(() => table([ID, column('x', 'VARBINARY', { length: 3073, index: 'index' })])),
    ).toBe(`Column "x": a VARBINARY over 3072 bytes takes no index here: ${why}`)
    expect(
      table([ID, column('x', 'VARCHAR', { length: 768, index: 'unique' })]).columns[1],
    ).toMatchObject({ index: 'unique' })
    expect(
      table([ID, column('x', 'VARBINARY', { length: 3072, index: 'index' })]).columns[1],
    ).toMatchObject({ index: 'index' })
    // The primary key is an index too.
    expect(refusal(() => table([column('x', 'TEXT')], { primaryKey: ['x'] }))).toBe(
      `Column "x": TEXT takes no index here: ${why}`,
    )
    expect(
      refusal(() =>
        table([column('x', 'CHAR', { length: 255 }), column('y', 'VARCHAR', { length: 1000 })], {
          primaryKey: ['x', 'y'],
        }),
      ),
    ).toBe(`Column "y": a VARCHAR over 768 characters takes no index here: ${why}`)
  })

  it('has a default its type can’t hold: a number that isn’t one, an ENUM or SET value it hasn’t, now outside DATETIME and TIMESTAMP', () => {
    const at = (type: string, value: string, more: Column = {}) =>
      refusal(() => table([ID, column('x', type, { ...more, default: { kind: 'value', value } })]))
    for (const value of [
      '',
      'abc',
      '1.5',
      '1e3',
      '0x10',
      ' 1',
      '+1',
      '2147483648',
      '-2147483649',
    ]) {
      expect(at('INT', value), value).toBe(
        'Column "x": its default isn’t a whole number from -2147483648 to 2147483647.',
      )
    }
    expect(at('TINYINT', '-1', { unsigned: true })).toBe(
      'Column "x": its default isn’t a whole number from 0 to 255.',
    )
    expect(at('BIGINT', '18446744073709551616', { unsigned: true })).toBe(
      'Column "x": its default isn’t a whole number from 0 to 18446744073709551615.',
    )
    for (const value of ['1.234', '1000000', 'x', '1e2', '']) {
      expect(at('DECIMAL', value, { length: 8, scale: 2 }), value).toBe(
        'Column "x": its default isn’t a number DECIMAL(8,2) holds as it is.',
      )
    }
    expect(at('DECIMAL', '1.5')).toBe(
      'Column "x": its default isn’t a number DECIMAL(10,0) holds as it is.',
    )
    for (const value of ['', 'NaN', 'Infinity', '1e400', '1,5', '- 1']) {
      expect(at('DOUBLE', value), value).toBe('Column "x": its default isn’t a number.')
    }
    expect(at('JSON', '{a: 1}')).toBe('Column "x": its default isn’t JSON.')
    expect(at('ENUM', 'NEW', { values: ['new'] })).toBe(
      'Column "x": its default is none of its values.',
    )
    for (const value of ['z', 'x,x', 'x,', ',x', 'x, y']) {
      expect(at('SET', value, { values: ['x', 'y'] }), value).toBe(
        'Column "x": its default isn’t some of its values, each once, separated by commas.',
      )
    }
    expect(at('VARCHAR', 'a\u0000b', { length: 5 })).toBe(
      'Column "x": its default can’t hold control characters.',
    )
    expect(at('VARCHAR', 'a\u001bb', { length: 5 })).toBe(
      'Column "x": its default can’t hold control characters.',
    )
    expect(
      table([ID, column('x', 'TEXT', { default: { kind: 'value', value: 'a\tb\nc' } })]).columns[1]!
        .default,
    ).toEqual({ kind: 'value', value: 'a\tb\nc' })
    for (const type of ['DATE', 'TIME', 'YEAR', 'INT', 'VARCHAR']) {
      const more = type === 'VARCHAR' ? { length: 10 } : {}
      expect(
        refusal(() => table([ID, column('x', type, { ...more, default: { kind: 'now' } })])),
        type,
      ).toBe('Column "x": now is a default for DATETIME and TIMESTAMP alone.')
      expect(
        refusal(() => table([ID, column('x', type, { ...more, onUpdateNow: true })])),
        type,
      ).toBe('Column "x": now, on update, is for DATETIME and TIMESTAMP alone.')
    }
    expect(refusal(() => table([ID, column('x', 'INT', { default: { kind: 'null' } })]))).toBe(
      'Column "x": it takes no NULL, so NULL can’t be its default.',
    )
    expect(
      refusal(() =>
        table([ID, column('x', 'INT', { default: { kind: 'expression', value: 'NOW()' } })]),
      ),
    ).toBe('Column "x": "default" is { kind: none, null, value or now }.')
    expect(
      refusal(() => table([ID, column('x', 'INT', { default: { kind: 'value', value: 1 } })])),
    ).toBe('Column "x": a default’s "value" is text.')
  })

  it('has half a character in a default, or in a value of ENUM or SET: the server would take another', () => {
    const at = (type: string, value: string, more: Column = {}) =>
      refusal(() => table([ID, column('x', type, { ...more, default: { kind: 'value', value } })]))
    for (const [type, more] of [
      ['VARCHAR', { length: 5 }],
      ['TEXT', {}],
      ['JSON', {}],
      ['DATE', {}],
    ] as const) {
      for (const half of ['x\ud800y', 'x\udc00', '\ud800']) {
        expect(at(type, half, more), `${type} ${JSON.stringify(half)}`).toBe(
          'Column "x": its default isn’t text: it holds half a character.',
        )
      }
    }
    // A whole character beyond the BMP is two halves, together: text.
    const whole = { kind: 'value', value: 'x\ud83d\ude00' }
    expect(
      table([ID, column('x', 'VARCHAR', { length: 5, default: whole })]).columns[1]!.default,
    ).toEqual(whole)
    for (const type of ['ENUM', 'SET']) {
      expect(
        refusal(() => table([ID, column('x', type, { values: ['a', 'b\ud800'] })])),
        type,
      ).toBe(`Column "x": a value of ${type} isn’t text: it holds half a character.`)
    }
  })

  it('has a JSON default the server’s JSON refuses: a number beyond a double, an escaped half character, or nested too deep', () => {
    const json = (value: string, facts = MYSQL) =>
      planTable(
        table([ID, column('j', 'JSON', { nullable: true, default: { kind: 'value', value } })]),
        facts,
      )
    for (const value of ['1e400', '-1e400', '[1.8e308]', '{"a": {"b": 1e999}}']) {
      for (const facts of [MYSQL, MARIADB]) {
        expect(
          refusal(() => json(value, facts)),
          value,
        ).toBe(
          'Column "j": its default holds a number beyond a double’s range, which the server’s JSON refuses.',
        )
      }
    }
    for (const value of [
      '"\\ud800"',
      '"\\udc00"',
      '{"\\ud800": 1}',
      '["\\ud800x"]',
      '"\\udc00\\ud800"',
    ]) {
      for (const facts of [MYSQL, MARIADB]) {
        expect(
          refusal(() => json(value, facts)),
          value,
        ).toBe(
          'Column "j": its default holds half a character, escaped, which the server’s JSON refuses.',
        )
      }
    }
    // A long array is walked as a list, not spread into one call: no stack's worth of arguments.
    const long = `[${Array.from({ length: 300_000 }, () => '1').join(',')}]`
    expect(json(long).statements).toHaveLength(1)
    expect(refusal(() => json(`[${'1,'.repeat(300_000)}1e400]`))).toBe(
      'Column "j": its default holds a number beyond a double’s range, which the server’s JSON refuses.',
    )
    const nested = (depth: number) => '['.repeat(depth) + '1' + ']'.repeat(depth)
    const objects = (depth: number) => '{"a":'.repeat(depth) + '1' + '}'.repeat(depth)
    expect(refusal(() => json(nested(101)))).toBe(
      'Column "j": its default is nested 101 deep, and MySQL’s JSON is 100 deep at most.',
    )
    expect(refusal(() => json(objects(101)))).toBe(
      'Column "j": its default is nested 101 deep, and MySQL’s JSON is 100 deep at most.',
    )
    expect(refusal(() => json(nested(32), MARIADB))).toBe(
      'Column "j": its default is nested 32 deep, and MariaDB’s JSON is 31 deep at most.',
    )
    // What the servers take: as deep as they go, the largest double, a pair of surrogates escaped.
    for (const [value, facts] of [
      [nested(100), MYSQL],
      [objects(100), MYSQL],
      [nested(31), MARIADB],
      ['1.7976931348623157e308', MYSQL],
      ['1e-400', MARIADB],
      ['"\\ud83d\\ude00 [{"', MYSQL],
    ] as const) {
      expect(json(value, facts).statements, value.slice(0, 20)).toHaveLength(1)
    }
  })

  it('has a size its type doesn’t take', () => {
    const at = (type: string, more: Column) => refusal(() => table([ID, column('x', type, more)]))
    expect(at('VARCHAR', {})).toBe('Column "x": VARCHAR takes a length from 1 to 65532.')
    expect(at('VARCHAR', { length: 0 })).toBe('Column "x": VARCHAR takes a length from 1 to 65532.')
    // A column alone in its row has its 65,535 bytes, less 2 for its length and 1 for NULL.
    expect(at('VARCHAR', { length: 65533 })).toBe(
      'Column "x": VARCHAR takes a length from 1 to 65532.',
    )
    expect(at('VARBINARY', { length: 65533 })).toBe(
      'Column "x": VARBINARY takes a length from 1 to 65532.',
    )
    expect(at('CHAR', { length: 256 })).toBe('Column "x": CHAR takes a length from 1 to 255.')
    expect(at('BINARY', { length: 256 })).toBe('Column "x": BINARY takes a length from 1 to 255.')
    expect(at('VARCHAR', { length: 1.5 })).toBe('Column "x": its length is a whole number.')
    expect(at('VARCHAR', { length: '10' })).toBe('Column "x": its length is a whole number.')
    expect(at('INT', { length: 11 })).toBe('Column "x": INT takes no length.')
    expect(at('TEXT', { values: ['a'] })).toBe('Column "x": TEXT takes no values.')
    expect(at('VARCHAR', { length: 10, scale: 2 })).toBe(
      'Column "x": VARCHAR takes no digits after the point.',
    )
    expect(at('DATETIME', { length: 7 })).toBe(
      'Column "x": DATETIME takes a second’s digits from 0 to 6.',
    )
    expect(at('DECIMAL', { length: 66 })).toBe('Column "x": DECIMAL takes 1 to 65 digits.')
    expect(at('DECIMAL', { length: 5, scale: 6 })).toBe(
      'Column "x": DECIMAL takes 0 to 30 digits after the point, and no more than its digits.',
    )
    expect(at('DECIMAL', { scale: 2 })).toBe(
      'Column "x": DECIMAL’s digits after the point come with its digits.',
    )
    expect(at('ENUM', {})).toBe('Column "x": ENUM takes 1 to 65535 values.')
    expect(at('SET', { values: Array.from({ length: 65 }, (_, i) => `v${i}`) })).toBe(
      'Column "x": SET takes 1 to 64 values.',
    )
    expect(at('ENUM', { values: ['a', ''] })).toBe('Column "x": a value of ENUM can’t be empty.')
    expect(at('ENUM', { values: ['a '] })).toBe(
      'Column "x": a value of ENUM can’t end with a space, which the server drops.',
    )
    expect(at('ENUM', { values: ['a', 'A'] })).toBe(
      'Column "x": "A" is among its values twice, ignoring case.',
    )
    expect(at('SET', { values: ['a,b'] })).toBe(
      'Column "x": a value of SET can’t hold a comma: commas separate them.',
    )
    expect(at('ENUM', { values: ['a\nb'] })).toBe(
      'Column "x": a value of ENUM can’t hold control characters.',
    )
    expect(at('ENUM', { values: ['x'.repeat(256)] })).toBe(
      'Column "x": a value of ENUM is 255 characters at most.',
    )
    expect(at('ENUM', { values: ['a'], length: 3 })).toBe(
      'Column "x": ENUM takes values, and no length.',
    )
    expect(at('DOUBLE', { unsigned: true })).toBe(
      'Column "x": UNSIGNED is for the whole numbers’ types.',
    )
  })

  it('has a VARCHAR longer than its database’s character set holds in one column', () => {
    const at = (facts: TableFacts, length: number, type = 'VARCHAR') =>
      planTable(table([ID, column('v', type, { length })]), facts)
    const set = (name: string, bytes: number, facts = MYSQL): TableFacts => ({
      ...facts,
      databaseCharacterSet: { name, bytes },
    })
    for (const facts of [MYSQL, MARIADB]) {
      // A column alone in its row has 65,532 of its 65,535 bytes: 2 hold its length, 1 its NULL.
      for (const [name, bytes, most] of [
        ['utf8mb4', 4, 16383],
        ['utf8mb3', 3, 21844],
        ['ucs2', 2, 32766],
        ['latin1', 1, 65532],
      ] as const) {
        expect(at(set(name, bytes, facts), most).statements[0]).toContain(
          `\`v\` VARCHAR(${most}) NOT NULL`,
        )
        if (bytes > 1) {
          expect(refusal(() => at(set(name, bytes, facts), most + 1))).toBe(
            `Column "v": in ${name}, the character set of "shop", a VARCHAR holds ${most} characters at most: ${bytes} bytes each, and a row holds 65535.`,
          )
        }
      }
      // CHAR and the bytes' types are the same in every character set.
      expect(at(set('utf8mb4', 4, facts), 255, 'CHAR').statements).toHaveLength(1)
      expect(at(set('utf8mb4', 4, facts), 65532, 'VARBINARY').statements).toHaveLength(1)
      // Where the database's character set wasn't read, the server's own check stands.
      expect(at({ ...facts, databaseCharacterSet: null }, 65532).statements).toHaveLength(1)
    }
  })

  it('has no primary key on a server that requires one: sql_require_primary_key', () => {
    const requiring = { ...MYSQL, requirePrimaryKey: true }
    expect(
      refusal(() => planTable(table([{ ...ID, index: 'unique' }], { primaryKey: [] }), requiring)),
    ).toBe('This server’s sql_require_primary_key is on: it refuses a table without a primary key.')
    expect(planTable(table([ID]), requiring).statements).toHaveLength(1)
    expect(planTable(table([{ ...ID, index: 'unique' }], { primaryKey: [] }), MYSQL).notes).toEqual(
      [],
    )
  })

  it('has no primary key where the server makes one of its own: sql_generate_invisible_primary_key', () => {
    const generating = { ...MYSQL, invisiblePrimaryKey: true }
    const keyless = (columns: Column[], facts: TableFacts = generating) =>
      planTable(table(columns, { primaryKey: [] }), facts)
    const own = {
      message:
        'This server’s sql_generate_invisible_primary_key is on: it gives a table without a primary key one of its own, first, an invisible `my_row_id` BIGINT UNSIGNED AUTO_INCREMENT.',
    }
    expect(keyless([column('a', 'INT')]).notes).toEqual([own])
    // The server's own key is a primary key: sql_require_primary_key on too, the table is made.
    expect(keyless([column('a', 'INT')], { ...generating, requirePrimaryKey: true }).notes).toEqual(
      [own],
    )
    expect(refusal(() => keyless([column('a', 'INT'), column('My_Row_Id', 'INT')]))).toBe(
      'Column "My_Row_Id": this server’s sql_generate_invisible_primary_key is on, and it refuses a column of that name in a table without a primary key, where it adds its own `my_row_id`.',
    )
    expect(refusal(() => keyless([{ ...ID, index: 'unique' }]))).toBe(
      'Column "id": this server’s sql_generate_invisible_primary_key is on, and it refuses AUTO_INCREMENT in a table without a primary key, where it adds its own AUTO_INCREMENT key.',
    )
    // A table with a primary key of its own: the server adds nothing, and takes both.
    expect(planTable(table([ID, column('my_row_id', 'INT')]), generating).notes).toEqual([])
    // MariaDB has no such setting, and MySQL before 8.0.30 neither: nothing said.
    expect(keyless([column('a', 'INT')], MYSQL).notes).toEqual([])
  })

  it('has a name the tool won’t send, or is in one of the server’s own databases', () => {
    expect(refusal(() => table([ID], { name: '' }))).toBe('A table’s name can’t be empty.')
    expect(refusal(() => table([ID], { name: 'x'.repeat(65) }))).toBe(
      'A table’s name is 64 characters at most.',
    )
    expect(refusal(() => table([ID], { name: 'items ' }))).toBe(
      'A table’s name can’t start or end with a space.',
    )
    expect(refusal(() => table([ID], { name: 'it\u200bems' }))).toMatch(
      /^A table’s name can’t hold control/,
    )
    expect(refusal(() => table([ID], { name: 'items😀' }))).toMatch(
      /^A table’s name can’t hold a character beyond/,
    )
    expect(refusal(() => table([column('', 'INT')], { primaryKey: [] }))).toBe(
      'Column 1’s name can’t be empty.',
    )
    expect(refusal(() => table([column('a ', 'INT')], { primaryKey: [] }))).toBe(
      'Column 1’s name can’t start or end with a space.',
    )
    expect(refusal(() => table([column('x'.repeat(65), 'INT')], { primaryKey: [] }))).toBe(
      'Column 1’s name is 64 characters at most.',
    )
    for (const database of ['mysql', 'SYS', 'information_schema', 'Performance_Schema']) {
      expect(refusal(() => table([ID], { database }))).toBe(
        `"${database}" is one of the server’s own databases: the tool makes no table there.`,
      )
    }
    expect(refusal(() => table([ID], { database: '' }))).toBe('A database’s name can’t be empty.')
  })

  it('isn’t of the shape the form sends', () => {
    const make = (fields: Record<string, unknown>) =>
      refusal(() =>
        tableMake({
          kind: 'table',
          database: 'shop',
          name: 'items',
          columns: [ID],
          primaryKey: ['id'],
          ...fields,
        }),
      )
    expect(make({ database: 1 })).toBe('"make.database" is the database the table goes in.')
    expect(make({ name: null })).toBe('"make.name" is the table’s name.')
    expect(make({ columns: 'id' })).toBe('"make.columns" is the table’s columns, a list.')
    expect(make({ primaryKey: [1] })).toBe('"make.primaryKey" is a list of its columns’ names.')
    expect(make({ columns: [null] })).toBe('Column 1 is { name, type, nullable, default, … }.')
    expect(make({ columns: [{ ...ID, nullable: 'no' }] })).toBe(
      'Column "id": "nullable" is true or false.',
    )
    expect(make({ columns: [{ ...ID, unsigned: 1 }] })).toBe(
      'Column "id": "unsigned" is true or false.',
    )
    expect(make({ columns: [{ ...ID, index: 'fulltext' }] })).toBe(
      'Column "id": "index" is index or unique, or left out.',
    )
  })
})

describe('what the Review says of a table', () => {
  it('says the server is likely to refuse a name the database has, or a database the grants don’t cover', () => {
    const plan = (facts: Partial<TableFacts>) =>
      planTable(table([ID]), { ...MYSQL, ...facts }).notes
    expect(plan({})).toEqual([])
    expect(plan({ tables: ['Items'] })).toEqual([])
    expect(plan({ tables: ['Items'], lowerCaseTableNames: 2 })).toEqual([
      { message: '"shop" has a table or view named "Items" already.', refusal: true },
    ])
    expect(plan({ tables: ['items'] })).toEqual([
      { message: '"shop" has a table or view named "items" already.', refusal: true },
    ])
    expect(plan({ grants: ['GRANT SELECT, INSERT ON `shop`.* TO `clerk`@`%`'] })).toEqual([
      { message: 'By its grants, the login may not create a table in "shop".', refusal: true },
    ])
    expect(plan({ grants: ['GRANT CREATE ON `shop`.* TO `app`@`%`'] })).toEqual([])
    expect(plan({ grants: null })).toEqual([
      { message: 'The login’s grants couldn’t be read: whether the server takes it isn’t known.' },
    ])
  })

  it('says MariaDB makes a DATE a DATETIME, and a BLOB a LONGBLOB, where its sql_mode has ORACLE', () => {
    const oracle = {
      ...MARIADB,
      sqlMode:
        'PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ORACLE,NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS,NO_AUTO_CREATE_USER,SIMULTANEOUS_ASSIGNMENT',
    }
    const notes = (columns: Column[], facts: TableFacts = oracle) =>
      planTable(table([ID, ...columns]), facts).notes
    expect(notes([column('d', 'DATE')])).toEqual([
      {
        message:
          'The server’s sql_mode has ORACLE, under which MariaDB makes a DATE column a DATETIME.',
      },
    ])
    expect(notes([column('b', 'BLOB', { nullable: true })])).toEqual([
      {
        message:
          'The server’s sql_mode has ORACLE, under which MariaDB makes a BLOB column a LONGBLOB.',
      },
    ])
    expect(notes([column('d', 'DATE'), column('b', 'BLOB'), column('e', 'DATE')])).toEqual([
      {
        message:
          'The server’s sql_mode has ORACLE, under which MariaDB makes a DATE column a DATETIME, and a BLOB column a LONGBLOB.',
      },
    ])
    expect(notes([column('t', 'DATETIME'), column('b', 'MEDIUMBLOB')])).toEqual([])
    expect(notes([column('d', 'DATE')], MARIADB)).toEqual([])
  })

  it('says what the server makes otherwise than asked: a name in lower case, MariaDB’s JSON, a TIMESTAMP’s own default', () => {
    expect(
      planTable(table([ID], { name: 'Items' }), { ...MYSQL, lowerCaseTableNames: 1 }).notes,
    ).toEqual([
      { message: 'This server keeps tables’ names in lower case: it lists this one as "items".' },
    ])
    expect(planTable(table([ID, column('j', 'JSON', { nullable: true })]), MARIADB).notes).toEqual([
      { message: 'MariaDB makes a JSON column a LONGTEXT, with a check that it holds JSON.' },
    ])
    expect(planTable(table([ID, column('j', 'JSON', { nullable: true })]), MYSQL).notes).toEqual([])
    const stamped = table([ID, column('at', 'TIMESTAMP')])
    expect(planTable(stamped, MYSQL).notes).toEqual([])
    expect(planTable(stamped, { ...MARIADB, explicitDefaults: false }).notes).toEqual([
      {
        message:
          'explicit_defaults_for_timestamp is off on this server: it gives "at", a TIMESTAMP that takes no NULL, a default of its own (CURRENT_TIMESTAMP, and on update, if it is the table’s first such column).',
      },
    ])
  })
})
