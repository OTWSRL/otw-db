import type { Change, Column } from '@otwdesign/db-core'

type Values = Readonly<Record<string, string | null>>
type Key = Readonly<Record<string, string>>

/**
 * The edits a table tab holds until ⌘S. Existing rows are named by their primary key, not their
 * place on the page, so edits stay with their rows across pages, sorting and refreshes.
 */
export interface Staged {
  /**
   * By row id (see `rowId`): the row's key, its new values, and what each of those cells held
   * when the person first edited it. The server compares that with what the cell holds when the
   * edit is saved, and saves nothing if someone changed it meanwhile.
   */
  updates: Readonly<Record<string, { key: Key; values: Values; original: Values }>>
  /** By row id: the key of each row to delete. */
  deletes: Readonly<Record<string, Key>>
  /** New rows, in the order added; a column left out takes its default. */
  inserts: readonly { id: number; values: Values }[]
  /** Numbers the next new row. */
  next: number
}

export const NOTHING_STAGED: Staged = { updates: {}, deletes: {}, inserts: [], next: 1 }

export type StagedAction =
  | {
      type: 'edit'
      id: string
      key: Key
      column: string
      value: string | null
      original: string | null
    }
  | { type: 'edit-new'; id: number; column: string; value: string | null }
  /** A new row; with `values`, those cells are filled (a copy of a row), the rest take defaults. */
  | { type: 'add'; values?: Values }
  | { type: 'delete'; id: string; key: Key }
  | { type: 'undelete'; id: string }
  | { type: 'remove-new'; id: number }

/**
 * A row's id and key from its primary key's values, or null when it can't be named (no primary
 * key, or a NULL in it), and so can't be edited.
 */
export function rowId(
  primaryKey: readonly string[],
  columns: readonly string[],
  values: readonly (string | null)[],
): { id: string; key: Key } | null {
  if (!primaryKey.length) return null
  const key: Record<string, string> = {}
  for (const column of primaryKey) {
    const value = values[columns.indexOf(column)]
    if (value === undefined || value === null) return null
    cell(key, column, value)
  }
  return { id: JSON.stringify(primaryKey.map((c) => key[c])), key }
}

/** Sets a cell by its column's name, whatever the name: `row.__proto__ = …` would set no cell. */
function cell<V extends string | null>(row: Record<string, V>, column: string, value: V): void {
  Object.defineProperty(row, column, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

export function stagedReducer(state: Staged, action: StagedAction): Staged {
  switch (action.type) {
    case 'edit': {
      const current = state.updates[action.id]
      const values: Record<string, string | null> = { ...current?.values }
      const original: Record<string, string | null> = { ...current?.original }
      // What the person saw when they first edited the cell. The page may have been read again
      // since, under the staged edit, where they can't see what it brought. A column may be
      // named as something every object has (constructor, __proto__): only the cells put here
      // count, and they're put so that such a name is a cell like any other.
      const first = Object.hasOwn(original, action.column)
        ? original[action.column]!
        : action.original
      // Typed back to what it was: not a change any more.
      if (action.value === first) {
        delete values[action.column]
        delete original[action.column]
      } else {
        cell(values, action.column, action.value)
        cell(original, action.column, first)
      }
      const updates = { ...state.updates }
      if (Object.keys(values).length) updates[action.id] = { key: action.key, values, original }
      else delete updates[action.id]
      return { ...state, updates }
    }
    case 'edit-new':
      return {
        ...state,
        inserts: state.inserts.map((row) =>
          row.id === action.id
            ? { ...row, values: { ...row.values, [action.column]: action.value } }
            : row,
        ),
      }
    case 'add':
      return {
        ...state,
        inserts: [...state.inserts, { id: state.next, values: { ...action.values } }],
        next: state.next + 1,
      }
    case 'delete':
      return { ...state, deletes: { ...state.deletes, [action.id]: action.key } }
    case 'undelete': {
      const deletes = { ...state.deletes }
      delete deletes[action.id]
      return { ...state, deletes }
    }
    case 'remove-new':
      return { ...state, inserts: state.inserts.filter((row) => row.id !== action.id) }
  }
}

/** How many changes ⌘S would make. */
export function stagedCount(state: Staged): number {
  const updates = Object.keys(state.updates).filter((id) => !(id in state.deletes)).length
  return updates + Object.keys(state.deletes).length + state.inserts.length
}

/**
 * The changes for the API: deletes first (so a new row may reuse a deleted one's unique value),
 * then updates of rows that stay, then inserts.
 */
export function toChanges(state: Staged): Change[] {
  const deletes = Object.values(state.deletes).map((key): Change => ({ type: 'delete', key }))
  const updates = Object.entries(state.updates)
    .filter(([id]) => !(id in state.deletes))
    .map(([, { key, values, original }]): Change => ({ type: 'update', key, values, original }))
  const inserts = state.inserts.map(({ values }): Change => ({ type: 'insert', values }))
  return [...deletes, ...updates, ...inserts]
}

/**
 * The values a copy of a row starts with: every cell of `row` but those the database fills
 * itself, so that the copy is a new row and not the same one twice: the columns it computes (an
 * identity, an auto-increment or a serial's sequence, a generated column), and each column of
 * the primary key with a default of any kind (a uuid's, a sequence's, a constant). A key with no
 * default is copied as it is: the person changes it (`keptKeys`). Built with Object.fromEntries,
 * so a column named `__proto__` is a cell like any other.
 */
export function copiedValues(
  columns: readonly Column[],
  names: readonly string[],
  row: readonly (string | null)[],
  primaryKey: readonly string[],
): Record<string, string | null> {
  const key = new Set(primaryKey)
  const left = new Set(
    columns
      .filter((c) => isComputed(c) || (key.has(c.name) && c.default !== null))
      .map((c) => c.name),
  )
  return Object.fromEntries(
    names.flatMap((name, i) => (left.has(name) ? [] : [[name, row[i] ?? null] as const])),
  )
}

/** The columns of the primary key a copy keeps as they are: those the database doesn't fill. */
export function keptKeys(columns: readonly Column[], primaryKey: readonly string[]): string[] {
  return primaryKey.filter((name) => {
    const column = columns.find((c) => c.name === name)
    return column !== undefined && !isComputed(column) && column.default === null
  })
}

/** A column of the primary key a copy leaves to its default, and that default's SQL. */
export interface KeyDefault {
  name: string
  default: string
}

/**
 * The columns of the primary key a copy leaves to a default that every copy takes alike (a
 * number, a string, any constant), which the copy is told: the row's own value is not the one the
 * new row gets. Not those whose default makes each row's value anew (a uuid's, a random number,
 * the time), nor those the database computes.
 */
export function keyDefaults(
  columns: readonly Column[],
  primaryKey: readonly string[],
): KeyDefault[] {
  return primaryKey.flatMap((name) => {
    const column = columns.find((c) => c.name === name)
    if (!column || isComputed(column) || column.default === null) return []
    return makesAnew(column.default) ? [] : [{ name, default: column.default }]
  })
}

/** What a default calls to give each row a value of its own: a uuid, a random number, the time. */
const ANEW =
  /^(?:gen_random_uuid|uuid_generate_v[1-7]|uuidv[47]|uuid|uuid_short|sys_guid|newid|random|rand|now|clock_timestamp|statement_timestamp|transaction_timestamp|current_timestamp|localtimestamp|current_time|localtime|current_date|curdate|curtime|sysdate|utc_timestamp)\s*(?:\(\s*\d*\s*\))?$/i

/**
 * Whether a default gives each row a value of its own, as the drivers spell it: PostgreSQL with
 * its casts, MySQL 8 without the parentheses an expression's default is written in. Anything
 * else counts as one value for every row, which is said rather than not.
 */
function makesAnew(sql: string): boolean {
  let text = sql.trim()
  for (;;) {
    const bare = text
      .replace(/^\((.*)\)$/s, '$1')
      .replace(/::[\w\s".]+(?:\[\])?$/u, '')
      .trim()
    if (bare === text) return ANEW.test(text)
    text = bare
  }
}

/** A column whose value the database makes: generated, an identity, or a sequence's next. */
function isComputed(column: Column): boolean {
  return column.generated !== null || /^nextval\(/i.test(column.default ?? '')
}
