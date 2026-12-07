import { describe, expect, it } from 'vitest'
import type { CreateLists } from '@otwdesign/db-core'
import { columnTypesOf } from '../../core/src/create/mysql-words.ts'
import {
  columnChanged,
  emptyTable,
  indexProblem,
  lengthProblem,
  moveColumn,
  newColumn,
  nullProblem,
  retyped,
  tableDatabase,
  tableMakeOf,
  tableReady,
  typeOf,
  type ColumnFields,
  type TableFields,
} from '../src/create/table.ts'

/*
 * What the Table form sends, from what was chosen in it: fields, never SQL. Its first row is
 * `id BIGINT UNSIGNED`, the primary key, AUTO_INCREMENT; a change of type lets go of what the
 * new type doesn't take; and the database chosen first is the sidebar's, where the login may
 * create a table there.
 */

const LISTS: CreateLists = {
  product: 'MySQL',
  version: '8.4.3',
  characterSet: 'utf8mb4',
  collations: [{ name: 'utf8mb4_0900_ai_ci', characterSet: 'utf8mb4' }],
  databases: [
    {
      name: 'shop',
      privileges: ['SELECT', 'CREATE'],
      grantable: [],
      characterSet: { name: 'utf8mb4', bytes: 4 },
    },
    { name: 'stats', privileges: ['SELECT'], grantable: [] },
    {
      name: 'legacy',
      privileges: ['CREATE'],
      grantable: [],
      characterSet: { name: 'latin1', bytes: 1 },
    },
  ],
  privileges: [],
  unlisted: { privileges: [], grantable: [] },
  login: { user: 'admin', host: '172.17.0.1' },
  skipNameResolve: false,
  most: { user: 32, host: 255 },
  types: columnTypesOf('MySQL', '8.4.3'),
}

const type = (name: string) => typeOf(LISTS, name)!

/** A column as the form keeps it, as a new row starts unless `more` says otherwise. */
const column = (more: Partial<ColumnFields>): ColumnFields => ({ ...newColumn([]), ...more })

const fields = (columns: ColumnFields[], more: Partial<TableFields> = {}): TableFields => ({
  database: 'shop',
  name: 'items',
  columns,
  ...more,
})

describe('a new Table form', () => {
  it('starts with `id BIGINT UNSIGNED`, the primary key, AUTO_INCREMENT, taking no NULL', () => {
    const table = emptyTable('shop')
    expect(table).toMatchObject({ database: 'shop', name: '' })
    expect(tableMakeOf(fields(table.columns), LISTS)).toEqual({
      kind: 'table',
      database: 'shop',
      name: 'items',
      columns: [
        {
          name: 'id',
          type: 'BIGINT',
          unsigned: true,
          nullable: false,
          default: { kind: 'none' },
          autoIncrement: true,
        },
      ],
      primaryKey: ['id'],
    })
  })

  it('is in the sidebar’s database where the login may create a table there, else in none', () => {
    expect(tableDatabase(LISTS, 'shop')).toBe('shop')
    expect(tableDatabase(LISTS, 'stats')).toBe('')
    expect(tableDatabase(LISTS, 'gone')).toBe('')
    expect(tableDatabase(LISTS, null)).toBe('')
  })

  it('adds a row of its own, keyed apart: VARCHAR(255), taking no NULL', () => {
    const first = emptyTable('shop').columns
    const added = newColumn(first)
    expect(added).toMatchObject({ name: '', type: 'VARCHAR', length: '255', nullable: false })
    expect(added.key).not.toBe(first[0]!.key)
  })
})

describe('what the Table form sends', () => {
  it('is each column’s size as its type takes it: a length, DECIMAL’s digits, a second’s, ENUM’s values', () => {
    const sent = tableMakeOf(
      fields([
        column({ name: 'a', type: 'VARCHAR', length: '80' }),
        column({ name: 'b', type: 'DECIMAL', length: '10,2' }),
        column({ name: 'c', type: 'DECIMAL', length: '12' }),
        column({ name: 'd', type: 'DECIMAL', length: '' }),
        column({ name: 'e', type: 'DATETIME', length: '3' }),
        column({ name: 'f', type: 'DATETIME', length: '' }),
        column({ name: 'g', type: 'ENUM', length: '', values: 'new\nold\n' }),
        column({ name: 'h', type: 'INT', length: '11' }),
      ]),
      LISTS,
    )
    expect(
      sent.columns.map(({ name, length, scale, values }) => ({ name, length, scale, values })),
    ).toEqual([
      { name: 'a', length: 80, scale: undefined, values: undefined },
      { name: 'b', length: 10, scale: 2, values: undefined },
      { name: 'c', length: 12, scale: undefined, values: undefined },
      { name: 'd', length: undefined, scale: undefined, values: undefined },
      { name: 'e', length: 3, scale: undefined, values: undefined },
      { name: 'f', length: undefined, scale: undefined, values: undefined },
      { name: 'g', length: undefined, scale: undefined, values: ['new', 'old'] },
      // A length left from another type isn't sent with one that takes none.
      { name: 'h', length: undefined, scale: undefined, values: undefined },
    ])
    expect(sent.columns[7]).not.toHaveProperty('length')
    expect(sent.columns[0]).not.toHaveProperty('values')
  })

  it('is each default as chosen: none, NULL, a value as typed, or now', () => {
    const sent = tableMakeOf(
      fields([
        column({ name: 'a', nullable: true, default: 'null' }),
        column({ name: 'b', default: 'value', value: " it's " }),
        column({ name: 'c', type: 'TIMESTAMP', length: '', default: 'now', onUpdateNow: true }),
        column({ name: 'd', default: 'none', value: 'left over' }),
      ]),
      LISTS,
    )
    expect(sent.columns.map((c) => [c.name, c.default, c.onUpdateNow])).toEqual([
      ['a', { kind: 'null' }, undefined],
      ['b', { kind: 'value', value: " it's " }, undefined],
      ['c', { kind: 'now' }, true],
      ['d', { kind: 'none' }, undefined],
    ])
  })

  it('is the primary key in the columns’ order, and each column’s index of its own', () => {
    const sent = tableMakeOf(
      fields([
        column({ name: 'shop', type: 'INT', length: '', primary: true }),
        column({
          name: 'n',
          type: 'INT',
          length: '',
          primary: true,
          autoIncrement: true,
          index: 'index',
        }),
        column({ name: 'code', index: 'unique' }),
      ]),
      LISTS,
    )
    expect(sent.primaryKey).toEqual(['shop', 'n'])
    expect(sent.columns.map((c) => c.index)).toEqual([undefined, 'index', 'unique'])
  })
})

describe('a column’s fields as they change', () => {
  it('let go of what the new type doesn’t take, and start its size anew', () => {
    const id = emptyTable('shop').columns[0]!
    const text = retyped({ ...id, index: 'unique', default: 'value', value: '7' }, type('TEXT'))
    expect(text).toMatchObject({
      type: 'TEXT',
      length: '',
      unsigned: false,
      autoIncrement: false,
      index: 'none',
      default: 'value',
      value: '7',
    })
    expect(retyped(text, type('VARCHAR'))).toMatchObject({ length: '255' })
    expect(retyped(text, type('CHAR'))).toMatchObject({ length: '1' })
    expect(retyped(text, type('DECIMAL'))).toMatchObject({ length: '10,2' })
    expect(retyped(text, type('BINARY'))).toMatchObject({ length: '16' })
    const stamp = retyped(column({ default: 'now', onUpdateNow: true }), type('DATETIME'))
    expect(stamp).toMatchObject({ default: 'now', onUpdateNow: true, length: '' })
    expect(retyped(stamp, type('DATE'))).toMatchObject({ default: 'none', onUpdateNow: false })
    // An ENUM's values stay for a SET.
    const choice = retyped(column({ values: 'a\nb' }), type('ENUM'))
    expect(retyped(choice, type('SET'))).toMatchObject({ values: 'a\nb' })
  })

  it('take no NULL in the primary key, nor NULL as a default where NULL isn’t taken, nor a default with AUTO_INCREMENT', () => {
    const id = emptyTable('shop').columns[0]!
    const nullable = columnChanged(column({ nullable: true, default: 'null' }), { primary: true })
    expect(nullable).toMatchObject({ primary: true, nullable: false, default: 'none' })
    expect(
      columnChanged(column({ nullable: true, default: 'null' }), { nullable: false }),
    ).toMatchObject({
      default: 'none',
    })
    expect(
      columnChanged(
        { ...id, autoIncrement: false, default: 'value', value: '1' },
        { autoIncrement: true },
      ),
    ).toMatchObject({
      autoIncrement: true,
      default: 'none',
    })
    expect(columnChanged(id, { nullable: true })).toMatchObject({ nullable: true, primary: false })
  })

  it('take no NULL with AUTO_INCREMENT, which the server would take away unsaid, and say so', () => {
    const counted = column({ type: 'INT', length: '', nullable: true, default: 'null' })
    const changed = columnChanged(counted, { autoIncrement: true }, type('INT'))
    expect(changed).toMatchObject({ autoIncrement: true, nullable: false, default: 'none' })
    expect(nullProblem(changed)).toBe(
      'AUTO_INCREMENT takes no NULL: the server would make it NOT NULL unsaid.',
    )
    expect(nullProblem(columnChanged(changed, { autoIncrement: false }, type('INT')))).toBeNull()
    expect(nullProblem(column({ nullable: true }))).toBeNull()
  })

  it('leave the primary key and the index, as Index does, where the type or its length takes none, and say why', () => {
    const why = 'MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.'
    const id = emptyTable('shop').columns[0]!
    for (const name of ['TEXT', 'BLOB', 'JSON', 'LONGTEXT']) {
      const retypedId = retyped({ ...id, index: 'unique' }, type(name))
      expect(retypedId, name).toMatchObject({ primary: false, index: 'none' })
      expect(indexProblem(retypedId, type(name)), name).toBe(
        `${name} takes no index here, nor a place in the primary key: ${why}`,
      )
    }
    const code = column({ name: 'code', type: 'VARCHAR', length: '80', primary: true })
    expect(indexProblem(code, type('VARCHAR'))).toBeNull()
    const long = columnChanged(code, { length: '769' }, type('VARCHAR'))
    expect(long).toMatchObject({ primary: false, index: 'none' })
    expect(indexProblem(long, type('VARCHAR'))).toBe(
      `A VARCHAR over 768 characters takes no index here, nor a place in the primary key: ${why}`,
    )
    expect(indexProblem(column({ type: 'VARBINARY', length: '3073' }), type('VARBINARY'))).toBe(
      `A VARBINARY over 3072 bytes takes no index here, nor a place in the primary key: ${why}`,
    )
    expect(
      indexProblem(column({ type: 'VARBINARY', length: '3072' }), type('VARBINARY')),
    ).toBeNull()
    // A length that isn't one yet holds nothing back here: its own problem says so.
    expect(indexProblem(column({ type: 'VARCHAR', length: 'x' }), type('VARCHAR'))).toBeNull()
    // Back to a type an index takes, the key is ticked again by hand.
    expect(retyped(long, type('INT'))).toMatchObject({ primary: false })
  })
})

describe('moving a column', () => {
  it('moves it one place up or down, the others kept in order, and none past either end', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((name, i) => column({ key: i + 1, name }))
    const names = (columns: ColumnFields[]) => columns.map((each) => each.name)
    expect(names(moveColumn([a!, b!, c!], 3, -1))).toEqual(['a', 'c', 'b'])
    expect(names(moveColumn([a!, b!, c!], 1, 1))).toEqual(['b', 'a', 'c'])
    expect(names(moveColumn([a!, b!, c!], 1, -1))).toEqual(['a', 'b', 'c'])
    expect(names(moveColumn([a!, b!, c!], 3, 1))).toEqual(['a', 'b', 'c'])
    expect(names(moveColumn([a!, b!, c!], 9, 1))).toEqual(['a', 'b', 'c'])
  })

  it('moves its place in the primary key with it: the key is in the columns’ order', () => {
    const shop = column({ key: 1, name: 'shop', type: 'INT', length: '', primary: true })
    const n = column({ key: 2, name: 'n', type: 'INT', length: '', primary: true })
    expect(tableMakeOf(fields([shop, n]), LISTS).primaryKey).toEqual(['shop', 'n'])
    expect(tableMakeOf(fields(moveColumn([shop, n], 2, -1)), LISTS).primaryKey).toEqual([
      'n',
      'shop',
    ])
  })
})

describe('what holds the Table form’s Review back', () => {
  it('is a length that isn’t one, where the type takes one', () => {
    expect(lengthProblem(column({ type: 'VARCHAR', length: '' }), type('VARCHAR'))).toBe(
      'VARCHAR takes a length.',
    )
    expect(lengthProblem(column({ type: 'VARCHAR', length: '1e3' }), type('VARCHAR'))).toBe(
      'A length is a whole number.',
    )
    expect(lengthProblem(column({ type: 'VARCHAR', length: '80' }), type('VARCHAR'))).toBeNull()
    expect(lengthProblem(column({ type: 'DECIMAL', length: '10,x' }), type('DECIMAL'))).toBe(
      'DECIMAL takes its digits, and those after the point: 10,2.',
    )
    expect(lengthProblem(column({ type: 'DECIMAL', length: '' }), type('DECIMAL'))).toBeNull()
    expect(lengthProblem(column({ type: 'DATETIME', length: '3' }), type('DATETIME'))).toBeNull()
    expect(lengthProblem(column({ type: 'ENUM', values: '' }), type('ENUM'))).toBe(
      'ENUM takes its values, a line each.',
    )
    expect(lengthProblem(column({ type: 'INT', length: 'x' }), type('INT'))).toBeNull()
  })

  it('is a length longer than the type takes, a VARCHAR’s in its database’s character set', () => {
    const utf8mb4 = { name: 'utf8mb4', bytes: 4 }
    const at = (name: string, length: string, set?: { name: string; bytes: number }) =>
      lengthProblem(column({ type: name, length }), type(name), set)
    expect(at('VARCHAR', '16384', utf8mb4)).toBe(
      'In utf8mb4, this database’s character set, a VARCHAR holds 16383 characters at most: 4 bytes each.',
    )
    expect(at('VARCHAR', '16383', utf8mb4)).toBeNull()
    expect(at('VARCHAR', '21845', { name: 'utf8mb3', bytes: 3 })).toBe(
      'In utf8mb3, this database’s character set, a VARCHAR holds 21844 characters at most: 3 bytes each.',
    )
    expect(at('VARCHAR', '65532', { name: 'latin1', bytes: 1 })).toBeNull()
    expect(at('VARCHAR', '65533', { name: 'latin1', bytes: 1 })).toBe(
      'VARCHAR takes a length from 1 to 65532.',
    )
    expect(at('VARCHAR', '65533')).toBe('VARCHAR takes a length from 1 to 65532.')
    expect(at('VARCHAR', '0', utf8mb4)).toBe('VARCHAR takes a length from 1 to 65532.')
    expect(at('CHAR', '256', utf8mb4)).toBe('CHAR takes a length from 1 to 255.')
    expect(at('CHAR', '255', utf8mb4)).toBeNull()
    expect(at('BINARY', '256')).toBe('BINARY takes a length from 1 to 255.')
    expect(at('VARBINARY', '65533', utf8mb4)).toBe('VARBINARY takes a length from 1 to 65532.')
    expect(at('VARBINARY', '65532', utf8mb4)).toBeNull()
  })

  it('is a VARCHAR longer than the chosen database’s character set holds', () => {
    const long = (database: string) =>
      fields([...emptyTable(database).columns, column({ name: 'v', length: '20000' })], {
        database,
      })
    expect(tableReady(long('shop'), LISTS)).toBe(false)
    expect(tableReady(long('legacy'), LISTS)).toBe(true)
  })

  it('is a database not chosen, a name not given, or a column with none', () => {
    const ready = fields(emptyTable('shop').columns)
    expect(tableReady(ready, LISTS)).toBe(true)
    expect(tableReady({ ...ready, database: '' }, LISTS)).toBe(false)
    expect(tableReady({ ...ready, name: '' }, LISTS)).toBe(false)
    expect(tableReady({ ...ready, columns: [] }, LISTS)).toBe(false)
    expect(tableReady({ ...ready, columns: [...ready.columns, column({ name: '' })] }, LISTS)).toBe(
      false,
    )
    expect(
      tableReady(
        { ...ready, columns: [...ready.columns, column({ name: 'b', length: '' })] },
        LISTS,
      ),
    ).toBe(false)
  })
})
