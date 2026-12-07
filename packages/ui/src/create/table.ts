import type {
  CreateColumn,
  CreateColumnType,
  CreateDefault,
  CreateListedDatabase,
  CreateLists,
  CreateTable,
} from '@otwdesign/db-core'

/*
 * The Table form's fields, and what it sends of them: names and choices, never SQL. The server
 * writes the statement, and refuses what it won't send with why; these only keep the fields
 * that a column's type takes.
 */

/** One column, as the form keeps it while it is edited. */
export interface ColumnFields {
  /** Tells the rows apart while they are edited. */
  key: number
  name: string
  type: string
  /** As typed: a length; DECIMAL's digits, and those after the point (`10,2`); a second's digits. */
  length: string
  /** ENUM's or SET's values, a line each. */
  values: string
  unsigned: boolean
  nullable: boolean
  default: CreateDefault['kind']
  /** The default typed, with `value`. */
  value: string
  autoIncrement: boolean
  onUpdateNow: boolean
  primary: boolean
  index: 'none' | 'index' | 'unique'
}

export interface TableFields {
  /** '' while none is chosen. */
  database: string
  name: string
  columns: ColumnFields[]
}

/** What each type's size starts at once it is chosen. */
const FIRST_LENGTH: ReadonlyMap<string, string> = new Map([
  ['CHAR', '1'],
  ['VARCHAR', '255'],
  ['BINARY', '16'],
  ['VARBINARY', '255'],
  ['DECIMAL', '10,2'],
])
const WHOLE = /^\d+$/
const PRECISION = /^(\d+)(?:\s*,\s*(\d+))?$/
/** The longest CHAR or VARCHAR an index takes whole: 3,072 bytes, of utf8mb4's 4 a character. */
const INDEX_CHARS = 768
/** The longest BINARY or VARBINARY an index takes whole, in bytes. */
const INDEX_BYTES = 3_072

/** A database's character set, as the lists say it: its name, and the most bytes a character takes. */
export type CharacterSet = NonNullable<CreateListedDatabase['characterSet']>

/** A column with nothing chosen but its type: VARCHAR(255), taking no NULL. */
export function newColumn(columns: readonly ColumnFields[]): ColumnFields {
  return {
    key: Math.max(0, ...columns.map((column) => column.key)) + 1,
    name: '',
    type: 'VARCHAR',
    length: '255',
    values: '',
    unsigned: false,
    nullable: false,
    default: 'none',
    value: '',
    autoIncrement: false,
    onUpdateNow: false,
    primary: false,
    index: 'none',
  }
}

/** A Table form in `database`, its one column `id BIGINT UNSIGNED`, the primary key, AUTO_INCREMENT. */
export function emptyTable(database: string): TableFields {
  const id: ColumnFields = {
    ...newColumn([]),
    name: 'id',
    type: 'BIGINT',
    length: '',
    unsigned: true,
    autoIncrement: true,
    primary: true,
  }
  return { database, name: '', columns: [id] }
}

/** The database a table is made in first: the sidebar's, where the login may create one there. */
export function tableDatabase(lists: CreateLists, sidebar: string | null): string {
  const listed = lists.databases.find((database) => database.name === sidebar)
  return listed?.privileges.includes('CREATE') ? listed.name : ''
}

export function typeOf(lists: CreateLists, name: string): CreateColumnType | undefined {
  return lists.types.find((type) => type.name === name)
}

/**
 * The column with another type: what that one doesn't take is let go of (a sign, AUTO_INCREMENT,
 * now, an index or a place in the primary key, a length), and its size starts anew. ENUM's values
 * stay for a SET.
 */
export function retyped(column: ColumnFields, type: CreateColumnType): ColumnFields {
  const whole = type.value === 'whole'
  return indexable(
    {
      ...column,
      type: type.name,
      length: FIRST_LENGTH.get(type.name) ?? '',
      unsigned: whole && column.unsigned,
      autoIncrement: whole && column.autoIncrement,
      onUpdateNow: Boolean(type.now) && column.onUpdateNow,
      default: column.default === 'now' && !type.now ? 'none' : column.default,
    },
    type,
  )
}

/**
 * The column with `more` changed, and what follows from it: the primary key takes no NULL, nor
 * does AUTO_INCREMENT; NULL is no default where NULL isn't taken, and AUTO_INCREMENT has no
 * default. Taking NULL takes the column out of the primary key. A length an index doesn't take
 * whole takes it out of the primary key and its index.
 */
export function columnChanged(
  column: ColumnFields,
  more: Partial<ColumnFields>,
  type?: CreateColumnType,
): ColumnFields {
  const next = { ...column, ...more }
  if (more.primary) next.nullable = false
  if (more.nullable) next.primary = false
  if (more.autoIncrement) next.nullable = false
  if (!next.nullable && next.default === 'null') next.default = 'none'
  if (next.autoIncrement && more.autoIncrement) next.default = 'none'
  return type ? indexable(next, type) : next
}

/** The column out of the primary key, and with no index of its own, where its type takes none. */
function indexable(column: ColumnFields, type: CreateColumnType): ColumnFields {
  return indexProblem(column, type) === null ? column : { ...column, primary: false, index: 'none' }
}

/**
 * Why the column takes no index here, nor a place in the primary key, which is one: its type
 * (TEXT, BLOB, JSON), or a length an index doesn't take whole. Null where it takes one. The
 * server refuses the same, and says so at the Review.
 */
export function indexProblem(column: ColumnFields, type: CreateColumnType): string | null {
  const why =
    'nor a place in the primary key: MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.'
  if (type.unindexed) return `${type.name} takes no index here, ${why}`
  const length = column.length.trim()
  if (type.size !== 'length' || !WHOLE.test(length)) return null
  const [most, unit] =
    type.group === 'binary' ? [INDEX_BYTES, 'bytes'] : [INDEX_CHARS, 'characters']
  return Number(length) > most
    ? `A ${type.name} over ${most} ${unit} takes no index here, ${why}`
    : null
}

/** Why the column takes no NULL, where something else of it says so: AUTO_INCREMENT. */
export function nullProblem(column: ColumnFields): string | null {
  return column.autoIncrement
    ? 'AUTO_INCREMENT takes no NULL: the server would make it NOT NULL unsaid.'
    : null
}

/**
 * The columns with the one of `key` moved a place up (-1) or down (1), the others kept in their
 * order: the primary key's order is theirs. At either end, as they are.
 */
export function moveColumn(
  columns: readonly ColumnFields[],
  key: number,
  by: -1 | 1,
): ColumnFields[] {
  const at = columns.findIndex((column) => column.key === key)
  const to = at + by
  const moved = [...columns]
  if (at === -1 || to < 0 || to >= columns.length) return moved
  ;[moved[at], moved[to]] = [moved[to]!, moved[at]!]
  return moved
}

/** The character set of the database chosen, where the lists say it. */
export function characterSetOf(lists: CreateLists, database: string): CharacterSet | undefined {
  return lists.databases.find((listed) => listed.name === database)?.characterSet
}

/**
 * What a column's size holds the Review back with: null where it is one its type takes. A
 * VARCHAR holds as many characters as its database's character set fits in a column's bytes.
 */
export function lengthProblem(
  column: ColumnFields,
  type: CreateColumnType,
  set?: CharacterSet,
): string | null {
  const length = column.length.trim()
  switch (type.size) {
    case 'length': {
      if (!length) return `${type.name} takes a length.`
      if (!WHOLE.test(length)) return 'A length is a whole number.'
      const most = type.most ?? Infinity
      const characters = set && type.name === 'VARCHAR' ? Math.floor(most / set.bytes) : most
      const n = Number(length)
      if (n > characters && characters < most) {
        return `In ${set!.name}, this database’s character set, a VARCHAR holds ${characters} characters at most: ${set!.bytes} bytes each.`
      }
      return n < 1 || n > most ? `${type.name} takes a length from 1 to ${most}.` : null
    }
    case 'fraction':
      return !length || WHOLE.test(length) ? null : 'A second’s digits are a whole number.'
    case 'precision':
      return !length || PRECISION.test(length)
        ? null
        : `${type.name} takes its digits, and those after the point: 10,2.`
    case 'values':
      return valuesOf(column).length ? null : `${type.name} takes its values, a line each.`
    case 'none':
      return null
  }
}

/** Whether the Review may be asked for: a database chosen, a name, and each column named and sized. */
export function tableReady(fields: TableFields, lists: CreateLists): boolean {
  const set = characterSetOf(lists, fields.database)
  return (
    Boolean(fields.database && fields.name) &&
    fields.columns.length > 0 &&
    fields.columns.every((column) => {
      const type = typeOf(lists, column.type)
      return Boolean(column.name && type && lengthProblem(column, type, set) === null)
    })
  )
}

/** What the form sends to be made: each column with what its type takes, and nothing else. */
export function tableMakeOf(fields: TableFields, lists: CreateLists): CreateTable {
  return {
    kind: 'table',
    database: fields.database,
    name: fields.name,
    columns: fields.columns.map((column) => columnOf(column, typeOf(lists, column.type))),
    primaryKey: fields.columns.filter((column) => column.primary).map((column) => column.name),
  }
}

function columnOf(column: ColumnFields, type: CreateColumnType | undefined): CreateColumn {
  const whole = type?.value === 'whole'
  return {
    name: column.name,
    type: column.type,
    ...(type ? sizeOf(column, type) : {}),
    ...(whole && column.unsigned ? { unsigned: true } : {}),
    nullable: column.nullable,
    default: defaultOf(column),
    ...(whole && column.autoIncrement ? { autoIncrement: true } : {}),
    ...(type?.now && column.onUpdateNow ? { onUpdateNow: true } : {}),
    ...(column.index !== 'none' ? { index: column.index } : {}),
  }
}

function sizeOf(column: ColumnFields, type: CreateColumnType): Partial<CreateColumn> {
  const length = column.length.trim()
  switch (type.size) {
    case 'length':
    case 'fraction':
      return length ? { length: Number(length) } : {}
    case 'precision': {
      const [, digits, scale] = PRECISION.exec(length) ?? []
      if (digits === undefined) return {}
      return scale === undefined
        ? { length: Number(digits) }
        : { length: Number(digits), scale: Number(scale) }
    }
    case 'values':
      return { values: valuesOf(column) }
    case 'none':
      return {}
  }
}

/** ENUM's or SET's values: a line each, the empty lines left out. */
function valuesOf(column: ColumnFields): string[] {
  return column.values.split(/\r?\n/).filter((value) => value !== '')
}

function defaultOf(column: ColumnFields): CreateDefault {
  return column.default === 'value'
    ? { kind: 'value', value: column.value }
    : { kind: column.default }
}
