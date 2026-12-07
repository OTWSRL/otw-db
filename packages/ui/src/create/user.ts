import type { CreateDone, CreateListedDatabase, CreateLists, CreateUser } from '@otwdesign/db-core'

/*
 * The User form's fields, and what it sends of them: names and choices, never SQL. The server
 * writes every statement; these only say what was chosen.
 */

/** Where the new login signs in from: where the tool comes from, localhost, anywhere, or typed. */
export type HostChoice = 'here' | 'localhost' | 'any' | 'other'
/** A row's privileges: one of the usual sets, or ticks. */
export type Preset = 'read' | 'write' | 'all' | 'custom'

/** One database a new user is granted on, and how much. */
export interface GrantRow {
  /** Tells the rows apart while they are edited. */
  key: number
  database: string
  preset: Preset
  /** The privileges ticked, with `custom`. */
  ticks: string[]
}

export interface UserFields {
  name: string
  host: HostChoice
  /** The host typed, with `other`. */
  otherHost: string
  /** A password made here, or one typed. */
  password: 'generated' | 'typed'
  generated: string
  typed: string
  /** None, a new database of the user's name with every privilege, or rows of existing ones. */
  databases: 'none' | 'new' | 'existing'
  rows: GrantRow[]
}

/** The usual sets of privileges: Read, Read and write rows, Everything. */
export const PRESETS: readonly { preset: Exclude<Preset, 'custom'>; label: string }[] = [
  { preset: 'read', label: 'Read' },
  { preset: 'write', label: 'Read and write rows' },
  { preset: 'all', label: 'Everything' },
]
const ROWS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE']

/** A User form with nothing chosen, its password `generated`. */
export function emptyUser(generated: string): UserFields {
  return {
    name: '',
    host: 'here',
    otherHost: '',
    password: 'generated',
    generated,
    typed: '',
    databases: 'none',
    rows: [],
  }
}

/** The hosts offered, in order, the first chosen; localhost once where the tool comes from it. */
export function hostChoices(lists: CreateLists): { choice: HostChoice; label: string }[] {
  const here = lists.login.host
  return [
    { choice: 'here', label: `This machine (${here})` },
    ...(here === 'localhost'
      ? []
      : [
          {
            choice: 'localhost' as const,
            label: lists.skipNameResolve ? 'localhost (socket only)' : 'localhost',
          },
        ]),
    { choice: 'any', label: 'Any host (%)' },
    { choice: 'other', label: 'Other' },
  ]
}

/** The host the form's choice stands for. */
export function hostOf(fields: UserFields, lists: CreateLists): string {
  switch (fields.host) {
    case 'here':
      return lists.login.host
    case 'localhost':
      return 'localhost'
    case 'any':
      return '%'
    case 'other':
      return fields.otherHost.trim()
  }
}

/** The privileges a set stands for on this server, in its table's order. */
function presetPrivileges(preset: Exclude<Preset, 'custom'>, lists: CreateLists): string[] {
  const every = lists.privileges.map((p) => p.name)
  if (preset === 'all') return every
  return every.filter((name) => (preset === 'read' ? name === 'SELECT' : ROWS.includes(name)))
}

/** A row's privileges, in the table's order. */
export function rowPrivileges(row: GrantRow, lists: CreateLists): string[] {
  if (row.preset !== 'custom') return presetPrivileges(row.preset, lists)
  return lists.privileges.map((p) => p.name).filter((name) => row.ticks.includes(name))
}

/** Whether the login may pass every privilege of a set on there, by its grants: else greyed. */
export function presetAllowed(
  preset: Exclude<Preset, 'custom'>,
  database: Pick<CreateListedDatabase, 'grantable'>,
  lists: CreateLists,
): boolean {
  return presetPrivileges(preset, lists).every((name) => database.grantable.includes(name))
}

/** A row for the first database no row has, granted Read where that may be passed on. */
export function newRow(lists: CreateLists, rows: GrantRow[]): GrantRow {
  const database = lists.databases.find((d) => !rows.some((row) => row.database === d.name))!
  const key = Math.max(0, ...rows.map((row) => row.key)) + 1
  return fitted({ key, database: database.name, preset: 'read', ticks: [] }, database, lists)
}

/**
 * The row as it may stay on its database, which it has just been given: a set the login can't
 * pass on there, or ticks it can't, are let go of. Where that leaves nothing chosen, it starts
 * again from Read, as a new row does, where Read may be passed on there; else it has nothing
 * ticked, which `rowProblem` says.
 */
export function fitted(
  row: GrantRow,
  database: CreateListedDatabase,
  lists: CreateLists,
): GrantRow {
  const kept =
    row.preset === 'custom'
      ? { ...row, ticks: row.ticks.filter((name) => database.grantable.includes(name)) }
      : presetAllowed(row.preset, database, lists)
        ? row
        : { ...row, preset: 'custom' as const, ticks: [] }
  if (kept.preset !== 'custom' || kept.ticks.length) return kept
  return presetAllowed('read', database, lists) ? { ...kept, preset: 'read' } : kept
}

/**
 * Why a row holds the Review back, said beside it: nothing is ticked, or there is nothing the
 * login may pass on in its database to tick. Null where it grants something.
 */
export function rowProblem(row: GrantRow, lists: CreateLists): string | null {
  if (rowPrivileges(row, lists).length) return null
  const database = lists.databases.find((d) => d.name === row.database)
  return database?.grantable.length
    ? 'Nothing is ticked: tick what it may do here, or remove this database.'
    : 'By its grants, the login may pass on nothing here: choose another database, or remove this one.'
}

/**
 * Why a new database of the user's name, with every privilege, isn't offered: by its grants the
 * login may create no database, or may pass on every privilege in no database it makes, whatever
 * its name. Null where it is offered; the Review says where the name itself falls short.
 */
export function newDatabaseRefused(lists: CreateLists, mayCreate: boolean): string | null {
  if (!mayCreate) return 'By its grants, the login may not create a database.'
  if (!presetAllowed('all', lists.unlisted, lists)) {
    return 'By its grants, the login may not pass on every privilege in a database it makes.'
  }
  return null
}

/**
 * Which databases the login may create, where its grants allow some names alone (its CREATE is
 * on those names exactly): the Database form and a user's database of its own name say so. Null
 * where any name may do.
 */
export function creatableNote(lists: Pick<CreateLists, 'creatable'>): string | null {
  const names = lists.creatable
  if (!names?.length) return null
  return names.length === 1
    ? `By its grants, the login may create a database of this name alone: ${names[0]}.`
    : `By its grants, the login may create databases of these names alone: ${names.join(', ')}.`
}

/** What the form sends to be made: the password goes apart, with the run alone. */
export function makeOf(fields: UserFields, lists: CreateLists): CreateUser {
  return {
    kind: 'user',
    name: fields.name,
    host: hostOf(fields, lists),
    database: fields.databases === 'new',
    grants:
      fields.databases === 'existing'
        ? fields.rows.map((row) => ({
            database: row.database,
            privileges: rowPrivileges(row, lists),
          }))
        : [],
  }
}

/** The password the run sends: the generated one, or the one typed. */
export function passwordOf(fields: UserFields): string {
  return fields.password === 'generated' ? fields.generated : fields.typed
}

/**
 * The User form for a database just made: named after it where a user's name may be so long,
 * granted the most there that the login may pass on, Everything first.
 */
export function userFor(database: string, lists: CreateLists, generated: string): UserFields {
  const listed = lists.databases.find((d) => d.name === database)
  const preset =
    (listed && [...PRESETS].reverse().find(({ preset }) => presetAllowed(preset, listed, lists)))
      ?.preset ?? 'custom'
  return {
    ...emptyUser(generated),
    name: database.length <= lists.most.user ? database : '',
    databases: 'existing',
    rows: [{ key: 1, database, preset, ticks: [] }],
  }
}

/**
 * What a SQL editor may be handed after a user's run: the statements that didn't run, refused
 * or not sent, and only once its CREATE USER ran. Never a CREATE USER, so that no password
 * reaches the editor's history, its saved tabs or the query log; nor the session's setting, as
 * each of the editor's statements runs on a connection of its own; nor one in doubt, which may
 * have run. Null where there are none.
 */
export function notRunStatements(done: CreateDone): string | null {
  const [first, ...rest] = done.outcomes
  if (first?.state !== 'ran' || !first.statement.startsWith('CREATE USER ')) return null
  const left = rest.filter(
    ({ statement, state }) =>
      (state === 'refused' || state === 'not-run') && !/^(?:CREATE USER|SET)\s/i.test(statement),
  )
  return left.length ? left.map(({ statement }) => `${statement};`).join('\n') : null
}
