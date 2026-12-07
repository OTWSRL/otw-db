import { backtick } from '../drivers/mysql.ts'
import { allows, privilegesFor, readingOf } from '../import/grants.ts'
import { asListed } from './mysql-facts.ts'
import { bad, NAME_CHARS, refuseName, SYSTEM_DATABASES, type DatabaseFacts } from './mysql-sql.ts'
import { COLUMN_BYTES, COLUMN_TYPES, columnTypesOf, WHOLE_BITS } from './mysql-words.ts'
import type {
  CreateColumn,
  CreateColumnType,
  CreateDefault,
  CreateNote,
  CreateTable,
} from './protocol.ts'

/*
 * The statement the Table form becomes, CREATE TABLE, written here from its fields: names in
 * backticks, each type and its size from the tool's own table, a default as its type takes it (a
 * number as it is, text quoted, TEXT's, BLOB's and JSON's as an expression), the keys after the
 * columns. Pure: what the server holds comes in as facts. One statement, which the server makes
 * whole or refuses whole.
 */

/** The most columns a table made here has. */
const MOST_COLUMNS = 100
/** The longest CHAR or VARCHAR an index takes whole: 3,072 bytes, of utf8mb4's 4 a character. */
const INDEX_CHARS = 768
/** The longest BINARY or VARBINARY an index takes whole, in bytes. */
const INDEX_BYTES = 3_072
/** A second's digits, at most. */
const FRACTION_MOST = 6
/** DECIMAL's digits at most, and its digits after the point. */
const PRECISION_MOST = 65
const SCALE_MOST = 30
/** DECIMAL's precision and scale where none is given. */
const DECIMAL_DEFAULT = { precision: 10, scale: 0 }
/** The longest value of an ENUM or a SET, in characters, and how many each takes. */
const VALUE_CHARS = 255
const MOST_VALUES: ReadonlyMap<string, number> = new Map([
  ['ENUM', 65_535],
  ['SET', 64],
])
/** A control character, but tab, line feed and carriage return: no default holds one. */
const CONTROL = /(?![\t\n\r])\p{Cc}/u
/** Half a character beyond the BMP, without its other half: no text a server keeps as it is. */
const HALF = /\p{Cs}/u
/** A row's bytes, all its columns' together, but TEXT's and BLOB's. */
const ROW_BYTES = 65_535
/** How deep each server's JSON nests arrays and objects, at most. */
const JSON_DEPTH: ReadonlyMap<string, number> = new Map([
  ['MySQL', 100],
  ['MariaDB', 31],
])
/** The types MariaDB makes otherwise where its sql_mode has ORACLE, and what it makes of each. */
const ORACLE_TYPES: readonly (readonly [string, string])[] = [
  ['DATE', 'DATETIME'],
  ['BLOB', 'LONGBLOB'],
]
const WHOLE = /^-?\d+$/
const DECIMAL = /^-?(\d+)(?:\.(\d+))?$/
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/

/** What a table's statement and its Review are made from. */
export interface TableFacts extends DatabaseFacts {
  /** `MySQL` or `MariaDB`. */
  product: string
  version: string
  /** The tables and views the database lists by the table's name, ignoring case. */
  tables: readonly string[]
  /**
   * explicit_defaults_for_timestamp. Off, the server gives a TIMESTAMP that takes no NULL, and
   * has no default, one of its own: CURRENT_TIMESTAMP and on update, to the first.
   */
  explicitDefaults: boolean
  /** The SQL editor's session reads `\` as itself in a string: NO_BACKSLASH_ESCAPES. */
  noBackslashEscapes: boolean
  /** The server's sql_mode, as a new session has it: the run's own. */
  sqlMode: string
  /**
   * sql_require_primary_key, as a new session has it (MySQL 8.0.13 and later): the server
   * refuses a table without a primary key.
   */
  requirePrimaryKey: boolean
  /**
   * sql_generate_invisible_primary_key, as a new session has it (MySQL 8.0.30 and later): the
   * server gives a table without a primary key one of its own, `my_row_id`, AUTO_INCREMENT.
   */
  invisiblePrimaryKey: boolean
  /**
   * The database's own character set, which the table's text takes, and the most bytes one of
   * its characters takes; null where the server didn't say.
   */
  databaseCharacterSet: { name: string; bytes: number } | null
}

/**
 * The Table form's fields, checked: refuses (400) what the tool won't send, before the server is
 * asked anything. What depends on the server (its types, its databases) `planTable` checks.
 */
export function tableMake(make: Record<string, unknown>): CreateTable {
  const { database, name, columns, primaryKey = [] } = make
  if (typeof database !== 'string') throw bad('"make.database" is the database the table goes in.')
  if (typeof name !== 'string') throw bad('"make.name" is the table’s name.')
  if (!Array.isArray(columns)) throw bad('"make.columns" is the table’s columns, a list.')
  if (!Array.isArray(primaryKey) || !primaryKey.every((key) => typeof key === 'string')) {
    throw bad('"make.primaryKey" is a list of its columns’ names.')
  }
  refuseName(database, 'A database’s name', NAME_CHARS)
  if (SYSTEM_DATABASES.has(database.toLowerCase())) {
    throw bad(`"${database}" is one of the server’s own databases: the tool makes no table there.`)
  }
  refuseName(name, 'A table’s name', NAME_CHARS)
  if (!columns.length) throw bad('A table has one column at least.')
  if (columns.length > MOST_COLUMNS) {
    throw bad(`A table made here has ${MOST_COLUMNS} columns at most.`)
  }
  const made = columns.map(columnOf)
  refuseRepeats(made)
  const key = keyOf(primaryKey as string[], made)
  refuseAutoIncrement(made, key)
  return { kind: 'table', database, name, columns: made, primaryKey: key }
}

/** One column's fields, checked on their own. */
function columnOf(value: unknown, i: number): CreateColumn {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw bad(`Column ${i + 1} is { name, type, nullable, default, … }.`)
  }
  const fields = value as Record<string, unknown>
  if (typeof fields.name !== 'string') throw bad(`Column ${i + 1}’s "name" is its name.`)
  refuseName(fields.name, `Column ${i + 1}’s name`, NAME_CHARS)
  const at = `Column "${fields.name}"`
  if (typeof fields.type !== 'string') throw bad(`${at}: "type" is one of the form’s types.`)
  const type = COLUMN_TYPES.get(fields.type)
  if (!type) throw bad(`${at}: the tool knows no type "${fields.type}".`)
  const size = sizeOf(at, type, fields)
  const flags = {
    unsigned: flag(at, fields, 'unsigned'),
    autoIncrement: flag(at, fields, 'autoIncrement'),
    onUpdateNow: flag(at, fields, 'onUpdateNow'),
  }
  if (typeof fields.nullable !== 'boolean') throw bad(`${at}: "nullable" is true or false.`)
  if (flags.unsigned && type.value !== 'whole') {
    throw bad(`${at}: UNSIGNED is for the whole numbers’ types.`)
  }
  if (flags.autoIncrement && type.value !== 'whole') {
    throw bad(`${at}: AUTO_INCREMENT is for the whole numbers’ types.`)
  }
  if (flags.onUpdateNow && !type.now) {
    throw bad(`${at}: now, on update, is for DATETIME and TIMESTAMP alone.`)
  }
  const column = { ...size, nullable: fields.nullable, unsigned: flags.unsigned }
  const fallback = defaultOf(at, fields.default, type, column)
  if (flags.autoIncrement && fallback.kind !== 'none') {
    throw bad(`${at}: AUTO_INCREMENT takes no default: it is given the next number.`)
  }
  const { index } = fields
  if (index !== undefined && index !== 'index' && index !== 'unique') {
    throw bad(`${at}: "index" is index or unique, or left out.`)
  }
  if (index) refuseUnindexed(at, type, size.length)
  return {
    name: fields.name,
    type: type.name,
    ...size,
    ...(flags.unsigned ? { unsigned: true } : {}),
    nullable: fields.nullable,
    default: fallback,
    ...(flags.autoIncrement ? { autoIncrement: true } : {}),
    ...(flags.onUpdateNow ? { onUpdateNow: true } : {}),
    ...(index ? { index } : {}),
  }
}

function flag(at: string, fields: Record<string, unknown>, name: string): boolean {
  const value = fields[name] ?? false
  if (typeof value !== 'boolean') throw bad(`${at}: "${name}" is true or false.`)
  return value
}

/** A column's length, scale or values, as its type takes them. */
function sizeOf(
  at: string,
  type: CreateColumnType,
  fields: Record<string, unknown>,
): Pick<CreateColumn, 'length' | 'scale' | 'values'> {
  const { length, scale, values } = fields
  if (length !== undefined && !Number.isSafeInteger(length)) {
    throw bad(`${at}: its length is a whole number.`)
  }
  if (scale !== undefined && !Number.isSafeInteger(scale)) {
    throw bad(`${at}: its digits after the point are a whole number.`)
  }
  if (
    values !== undefined &&
    !(Array.isArray(values) && values.every((v) => typeof v === 'string'))
  ) {
    throw bad(`${at}: its values are a list of text.`)
  }
  const none = (what: string) => {
    if (what !== 'length' && length !== undefined) throw bad(`${at}: ${type.name} takes no length.`)
    if (scale !== undefined) throw bad(`${at}: ${type.name} takes no digits after the point.`)
    if (what !== 'values' && values !== undefined) throw bad(`${at}: ${type.name} takes no values.`)
  }
  switch (type.size) {
    case 'none':
      none('')
      return {}
    case 'length': {
      none('length')
      const most = type.most!
      if (length === undefined || (length as number) < 1 || (length as number) > most) {
        throw bad(`${at}: ${type.name} takes a length from 1 to ${most}.`)
      }
      return { length: length as number }
    }
    case 'fraction':
      none('length')
      if (length === undefined) return {}
      if ((length as number) < 0 || (length as number) > FRACTION_MOST) {
        throw bad(`${at}: ${type.name} takes a second’s digits from 0 to ${FRACTION_MOST}.`)
      }
      return { length: length as number }
    case 'precision':
      return precisionOf(at, length as number | undefined, scale as number | undefined, values)
    case 'values':
      if (length !== undefined || scale !== undefined) {
        throw bad(`${at}: ${type.name} takes values, and no length.`)
      }
      return { values: valuesOf(at, type.name, values as string[] | undefined) }
  }
}

/** DECIMAL's digits, and those after the point: neither, the first, or both. */
function precisionOf(
  at: string,
  precision: number | undefined,
  scale: number | undefined,
  values: unknown,
): Pick<CreateColumn, 'length' | 'scale'> {
  if (values !== undefined) throw bad(`${at}: DECIMAL takes no values.`)
  if (precision === undefined) {
    if (scale !== undefined)
      throw bad(`${at}: DECIMAL’s digits after the point come with its digits.`)
    return {}
  }
  if (precision < 1 || precision > PRECISION_MOST) {
    throw bad(`${at}: DECIMAL takes 1 to ${PRECISION_MOST} digits.`)
  }
  if (scale === undefined) return { length: precision }
  if (scale < 0 || scale > SCALE_MOST || scale > precision) {
    throw bad(
      `${at}: DECIMAL takes 0 to ${SCALE_MOST} digits after the point, and no more than its digits.`,
    )
  }
  return { length: precision, scale }
}

/**
 * ENUM's or SET's values, checked as the server would otherwise change them unsaid: it drops the
 * spaces at a value's end, and takes two that differ only in case as one.
 */
function valuesOf(at: string, type: string, values: string[] | undefined): string[] {
  const most = MOST_VALUES.get(type)!
  if (!values?.length || values.length > most) {
    throw bad(`${at}: ${type} takes 1 to ${most} values.`)
  }
  const seen = new Set<string>()
  for (const value of values) {
    if (!value) throw bad(`${at}: a value of ${type} can’t be empty.`)
    if (HALF.test(value)) {
      throw bad(`${at}: a value of ${type} isn’t text: it holds half a character.`)
    }
    if (/\p{Cc}/u.test(value)) throw bad(`${at}: a value of ${type} can’t hold control characters.`)
    if (value.length > VALUE_CHARS) {
      throw bad(`${at}: a value of ${type} is ${VALUE_CHARS} characters at most.`)
    }
    if (value.endsWith(' ')) {
      throw bad(`${at}: a value of ${type} can’t end with a space, which the server drops.`)
    }
    if (type === 'SET' && value.includes(',')) {
      throw bad(`${at}: a value of SET can’t hold a comma: commas separate them.`)
    }
    const folded = value.toLowerCase()
    if (seen.has(folded)) throw bad(`${at}: "${value}" is among its values twice, ignoring case.`)
    seen.add(folded)
  }
  return [...values]
}

/** A column's default, checked against its type, its values and whether it takes NULL. */
function defaultOf(
  at: string,
  value: unknown,
  type: CreateColumnType,
  column: Pick<CreateColumn, 'length' | 'scale' | 'values' | 'nullable' | 'unsigned'>,
): CreateDefault {
  if (value === undefined) return { kind: 'none' }
  const { kind, value: given } = (value ?? {}) as { kind?: unknown; value?: unknown }
  switch (kind) {
    case 'none':
      return { kind }
    case 'null':
      if (!column.nullable) throw bad(`${at}: it takes no NULL, so NULL can’t be its default.`)
      return { kind }
    case 'now':
      if (!type.now) throw bad(`${at}: now is a default for DATETIME and TIMESTAMP alone.`)
      return { kind }
    case 'value':
      if (typeof given !== 'string') throw bad(`${at}: a default’s "value" is text.`)
      refuseValue(at, given, type, column)
      return { kind, value: given }
    default:
      throw bad(`${at}: "default" is { kind: none, null, value or now }.`)
  }
}

/** Refuses (400) a default its column's type can't hold, by what `CreateColumnType.value` says. */
function refuseValue(
  at: string,
  value: string,
  type: CreateColumnType,
  column: Pick<CreateColumn, 'length' | 'scale' | 'values' | 'unsigned'>,
): void {
  if (HALF.test(value)) throw bad(`${at}: its default isn’t text: it holds half a character.`)
  if (CONTROL.test(value)) throw bad(`${at}: its default can’t hold control characters.`)
  switch (type.value) {
    case 'whole': {
      const [least, most] = wholeRange(type.name, column.unsigned === true)
      if (!WHOLE.test(value) || BigInt(value) < least || BigInt(value) > most) {
        throw bad(`${at}: its default isn’t a whole number from ${least} to ${most}.`)
      }
      return
    }
    case 'decimal': {
      const precision = column.length ?? DECIMAL_DEFAULT.precision
      const scale = column.scale ?? DECIMAL_DEFAULT.scale
      const [, whole = '', fraction = ''] = DECIMAL.exec(value) ?? []
      const digits = whole.replace(/^0+/, '').length
      if (!DECIMAL.test(value) || digits > precision - scale || fraction.length > scale) {
        throw bad(
          `${at}: its default isn’t a number DECIMAL(${precision},${scale}) holds as it is.`,
        )
      }
      return
    }
    case 'number':
      if (!NUMBER.test(value) || !Number.isFinite(Number(value))) {
        throw bad(`${at}: its default isn’t a number.`)
      }
      return
    case 'json': {
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch {
        throw bad(`${at}: its default isn’t JSON.`)
      }
      refuseJson(at, parsed)
      return
    }
    case 'member':
      if (!column.values!.includes(value)) throw bad(`${at}: its default is none of its values.`)
      return
    case 'members': {
      const chosen = value === '' ? [] : value.split(',')
      if (
        !chosen.every(
          (member, i) => column.values!.includes(member) && chosen.indexOf(member) === i,
        )
      ) {
        throw bad(`${at}: its default isn’t some of its values, each once, separated by commas.`)
      }
      return
    }
    case 'none':
      throw bad(`${at}: ${type.name} takes no default value here.`)
    default:
      return
  }
}

/**
 * Refuses (400) JSON that JavaScript reads and the servers' JSON doesn't: a number beyond a
 * double's range, which MySQL refuses (JavaScript reads it as Infinity), and half a character,
 * escaped (`"\ud800"`), which both refuse. The table would be made, and every row that leaves the
 * column out refused. How deep it nests is the plan's to check, by the server's product.
 */
function refuseJson(at: string, parsed: unknown): void {
  // Walked with a list, not by recursion: the text may nest deeper than a stack goes.
  const left: unknown[] = [parsed]
  while (left.length) {
    const value = left.pop()
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw bad(
        `${at}: its default holds a number beyond a double’s range, which the server’s JSON refuses.`,
      )
    }
    if (typeof value === 'string' && HALF.test(value)) {
      throw bad(
        `${at}: its default holds half a character, escaped, which the server’s JSON refuses.`,
      )
    }
    // Pushed one by one: spread into one call, a long array outgrows the arguments a call takes.
    if (Array.isArray(value)) for (const item of value) left.push(item)
    else if (typeof value === 'object' && value !== null) {
      for (const [key, item] of Object.entries(value)) left.push(key, item)
    }
  }
}

/** How deep a JSON text nests its arrays and objects: its brackets, outside its strings. */
function jsonDepth(text: string): number {
  let depth = 0
  let deepest = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '[' || c === '{') deepest = Math.max(deepest, ++depth)
    else if (c === ']' || c === '}') depth--
  }
  return deepest
}

/** The least and the most a whole number's type holds. */
function wholeRange(type: string, unsigned: boolean): [bigint, bigint] {
  const bits = BigInt(WHOLE_BITS.get(type)!)
  return unsigned ? [0n, 2n ** bits - 1n] : [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n]
}

/**
 * Refuses (400) an index the tool won't ask for: on TEXT, BLOB or JSON, or on a CHAR or VARCHAR
 * over 768 characters, a BINARY or VARBINARY over 3,072 bytes. MySQL refuses those without the
 * length of a prefix; MariaDB indexes a prefix, or a hash, unsaid.
 */
function refuseUnindexed(at: string, type: CreateColumnType, length: number | undefined): void {
  const why = 'MySQL refuses it, and MariaDB indexes a part of it or a hash, unsaid.'
  if (type.unindexed) throw bad(`${at}: ${type.name} takes no index here: ${why}`)
  if (type.size !== 'length') return
  const most = type.group === 'binary' ? INDEX_BYTES : INDEX_CHARS
  if (length! > most) {
    throw bad(
      `${at}: a ${type.name} over ${most} ${type.group === 'binary' ? 'bytes' : 'characters'} takes no index here: ${why}`,
    )
  }
}

/** Refuses (400) two columns of one name: the server compares columns' names ignoring case. */
function refuseRepeats(columns: readonly CreateColumn[]): void {
  const seen = new Set<string>()
  for (const { name } of columns) {
    const folded = name.toLowerCase()
    if (seen.has(folded)) {
      throw bad(`Two columns are named "${name}": a name once, whatever its case.`)
    }
    seen.add(folded)
  }
}

/**
 * The primary key's columns, checked: each a column by its name, once, taking no NULL, which
 * MariaDB would otherwise take away unsaid, and of a type an index takes.
 */
function keyOf(names: readonly string[], columns: readonly CreateColumn[]): string[] {
  const byName = new Map(columns.map((column) => [column.name, column]))
  names.forEach((name, i) => {
    const column = byName.get(name)
    if (!column) throw bad(`"${name}" is in the primary key, and is none of its columns.`)
    if (names.indexOf(name) !== i) throw bad(`"${name}" is in the primary key twice.`)
    const at = `Column "${name}"`
    if (column.nullable) {
      throw bad(`${at} is in the primary key, which takes no NULL: make it NOT NULL.`)
    }
    refuseUnindexed(at, COLUMN_TYPES.get(column.type)!, column.length)
  })
  return [...names]
}

/**
 * Refuses (400) AUTO_INCREMENT twice, or on a column that comes first in no key: first in the
 * primary key, or with an index of its own. The server refuses both (1075). And on a column that
 * takes NULL, which both servers make NOT NULL unsaid.
 */
function refuseAutoIncrement(columns: readonly CreateColumn[], key: readonly string[]): void {
  const counted = columns.filter((column) => column.autoIncrement)
  if (counted.length > 1) throw bad('A table has one AUTO_INCREMENT column at most.')
  const [column] = counted
  if (column?.nullable) {
    throw bad(
      `Column "${column.name}": AUTO_INCREMENT takes no NULL, which the server takes away unsaid: make it NOT NULL.`,
    )
  }
  if (column && key[0] !== column.name && !column.index) {
    throw bad(
      `Column "${column.name}" is AUTO_INCREMENT, so it comes first in a key: first in the primary key, or with an index of its own.`,
    )
  }
}

/**
 * The statement that makes the table, and what the Review says of it. Its strings are written as
 * a session reads them with NO_BACKSLASH_ESCAPES or without; `escapes` says whether one holds a
 * backslash, which only the first reads as itself. Never IF NOT EXISTS: a name that is taken is
 * the server's to refuse.
 */
export function planTable(
  make: CreateTable,
  facts: TableFacts,
  noBackslashEscapes = facts.noBackslashEscapes,
): { statements: string[]; notes: CreateNote[]; escapes: boolean } {
  const database = asListed(facts.schemata, make.database, facts.lowerCaseTableNames !== 0)
  if (database === undefined) {
    throw bad(`The server lists no database "${make.database}" to make a table in.`)
  }
  const types = new Map(columnTypesOf(facts.product, facts.version).map((t) => [t.name, t]))
  for (const column of make.columns) {
    const type = types.get(column.type)
    if (!type) throw bad(`Column "${column.name}": this server has no type ${column.type}.`)
    if (column.default.kind === 'value' && type.value === 'none') {
      throw bad(
        `Column "${column.name}": this server takes no default for ${type.name} (MySQL does from 8.0.13).`,
      )
    }
    refuseLonger(column, database, facts.databaseCharacterSet)
    if (column.default.kind === 'value' && type.value === 'json') {
      refuseDeeper(column.name, column.default.value, facts.product)
    }
  }
  if (!make.primaryKey.length && facts.invisiblePrimaryKey) refuseBesideOwnKey(make.columns)
  else if (facts.requirePrimaryKey && !make.primaryKey.length) {
    throw bad(
      'This server’s sql_require_primary_key is on: it refuses a table without a primary key.',
    )
  }
  let escapes = false
  const quote = (text: string) => {
    escapes ||= text.includes('\\')
    const escaped = noBackslashEscapes ? text : text.replaceAll('\\', '\\\\')
    return `'${escaped.replaceAll("'", "''")}'`
  }
  const lines = [
    ...make.columns.map((column) => definition(column, types.get(column.type)!, quote)),
    ...(make.primaryKey.length
      ? [`PRIMARY KEY (${make.primaryKey.map(backtick).join(', ')})`]
      : []),
    ...make.columns.flatMap(({ name, index }) =>
      index ? [`${index === 'unique' ? 'UNIQUE' : 'INDEX'} (${backtick(name)})`] : [],
    ),
  ]
  const statement = `CREATE TABLE ${backtick(database)}.${backtick(make.name)} (\n${lines.map((line) => `  ${line}`).join(',\n')}\n)`
  return { statements: [statement], notes: tableNotes(make, database, facts), escapes }
}

/**
 * Refuses (400) what MySQL refuses in a table it gives a primary key of its own (errors 4108 and
 * 4109): a column of its key's name, and a second AUTO_INCREMENT.
 */
function refuseBesideOwnKey(columns: readonly CreateColumn[]): void {
  const named = columns.find((column) => column.name.toLowerCase() === 'my_row_id')
  if (named) {
    throw bad(
      `Column "${named.name}": this server’s sql_generate_invisible_primary_key is on, and it refuses a column of that name in a table without a primary key, where it adds its own \`my_row_id\`.`,
    )
  }
  const counted = columns.find((column) => column.autoIncrement)
  if (counted) {
    throw bad(
      `Column "${counted.name}": this server’s sql_generate_invisible_primary_key is on, and it refuses AUTO_INCREMENT in a table without a primary key, where it adds its own AUTO_INCREMENT key.`,
    )
  }
}

/**
 * Refuses (400) a VARCHAR longer than one column holds in its database's character set: 65,532
 * bytes, and a character of utf8mb4 takes up to 4. Where the set wasn't read, the server's own
 * check stands: the run's session is strict, so it refuses what it would otherwise make a TEXT.
 */
function refuseLonger(
  column: CreateColumn,
  database: string,
  set: TableFacts['databaseCharacterSet'],
): void {
  if (column.type !== 'VARCHAR' || set === null) return
  const most = Math.floor(COLUMN_BYTES / set.bytes)
  if (column.length! > most) {
    throw bad(
      `Column "${column.name}": in ${set.name}, the character set of "${database}", a VARCHAR holds ${most} characters at most: ${set.bytes} bytes each, and a row holds ${ROW_BYTES}.`,
    )
  }
}

/** Refuses (400) a JSON default nested deeper than the server's JSON goes: every row would be refused. */
function refuseDeeper(name: string, value: string, product: string): void {
  const most = JSON_DEPTH.get(product) ?? JSON_DEPTH.get('MariaDB')!
  const depth = jsonDepth(value)
  if (depth > most) {
    throw bad(
      `Column "${name}": its default is nested ${depth} deep, and ${product}’s JSON is ${most} deep at most.`,
    )
  }
}

/** One column as CREATE TABLE writes it: name, type, sign, NULL, default, on update, AUTO_INCREMENT. */
function definition(
  column: CreateColumn,
  type: CreateColumnType,
  quote: (text: string) => string,
): string {
  const parts = [backtick(column.name), typeText(column, type, quote)]
  if (column.unsigned) parts.push('UNSIGNED')
  parts.push(column.nullable ? 'NULL' : 'NOT NULL')
  const fallback = defaultText(column, type, quote)
  if (fallback !== null) parts.push(`DEFAULT ${fallback}`)
  if (column.onUpdateNow) parts.push(`ON UPDATE ${now(column)}`)
  if (column.autoIncrement) parts.push('AUTO_INCREMENT')
  return parts.join(' ')
}

/** The type with its size: no display width, which MySQL 8 drops, and no size where none is given. */
function typeText(
  column: CreateColumn,
  type: CreateColumnType,
  quote: (text: string) => string,
): string {
  switch (type.size) {
    case 'length':
      return `${type.name}(${column.length})`
    case 'precision':
      if (column.length === undefined) return type.name
      return column.scale === undefined
        ? `${type.name}(${column.length})`
        : `${type.name}(${column.length},${column.scale})`
    case 'fraction':
      return column.length ? `${type.name}(${column.length})` : type.name
    case 'values':
      return `${type.name}(${column.values!.map(quote).join(',')})`
    case 'none':
      return type.name
  }
}

/** The default as written after DEFAULT; null for none. */
function defaultText(
  column: CreateColumn,
  type: CreateColumnType,
  quote: (text: string) => string,
): string | null {
  const fallback = column.default
  switch (fallback.kind) {
    case 'none':
      return null
    case 'null':
      return 'NULL'
    case 'now':
      return now(column)
    case 'value':
      switch (type.value) {
        case 'whole':
        case 'decimal':
        case 'number':
          return fallback.value
        case 'expression':
        case 'json':
          return `(${quote(fallback.value)})`
        default:
          return quote(fallback.value)
      }
  }
}

/** Now, at the column's precision: a DATETIME(3)'s default and on update are CURRENT_TIMESTAMP(3). */
function now(column: CreateColumn): string {
  return column.length ? `CURRENT_TIMESTAMP(${column.length})` : 'CURRENT_TIMESTAMP'
}

/** What the Review says of a table's statement: where the server is likely to refuse it, and why. */
function tableNotes(make: CreateTable, database: string, facts: TableFacts): CreateNote[] {
  const notes: CreateNote[] = []
  const taken = asListed(facts.tables, make.name, facts.lowerCaseTableNames !== 0)
  if (taken !== undefined) {
    notes.push({
      message: `"${database}" has a table or view named "${taken}" already.`,
      refusal: true,
    })
  }
  if (facts.lowerCaseTableNames === 1 && make.name !== make.name.toLowerCase()) {
    notes.push({
      message: `This server keeps tables’ names in lower case: it lists this one as "${make.name.toLowerCase()}".`,
    })
  }
  if (facts.invisiblePrimaryKey && !make.primaryKey.length) {
    notes.push({
      message:
        'This server’s sql_generate_invisible_primary_key is on: it gives a table without a primary key one of its own, first, an invisible `my_row_id` BIGINT UNSIGNED AUTO_INCREMENT.',
    })
  }
  if (facts.grants === null) {
    notes.push({
      message: 'The login’s grants couldn’t be read: whether the server takes it isn’t known.',
    })
  } else if (!allows(privilegesFor(facts.grants, database, readingOf(facts)), 'CREATE')) {
    notes.push({
      message: `By its grants, the login may not create a table in "${database}".`,
      refusal: true,
    })
  }
  const oracle =
    facts.product === 'MariaDB' && facts.sqlMode.split(',').includes('ORACLE')
      ? ORACLE_TYPES.filter(([type]) => make.columns.some((column) => column.type === type))
      : []
  if (oracle.length) {
    notes.push({
      message: `The server’s sql_mode has ORACLE, under which MariaDB makes ${oracle.map(([type, made]) => `a ${type} column a ${made}`).join(', and ')}.`,
    })
  }
  if (facts.product === 'MariaDB' && make.columns.some((column) => column.type === 'JSON')) {
    notes.push({
      message: 'MariaDB makes a JSON column a LONGTEXT, with a check that it holds JSON.',
    })
  }
  const timestamp = make.columns.find(
    (column) => column.type === 'TIMESTAMP' && !column.nullable && column.default.kind === 'none',
  )
  if (!facts.explicitDefaults && timestamp) {
    notes.push({
      message: `explicit_defaults_for_timestamp is off on this server: it gives "${timestamp.name}", a TIMESTAMP that takes no NULL, a default of its own (CURRENT_TIMESTAMP, and on update, if it is the table’s first such column).`,
    })
  }
  return notes
}
