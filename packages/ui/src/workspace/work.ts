import { stagedCount, type Staged } from '../edits.ts'

/** A table's staged edits, and the steps ⌘Z goes back through. */
interface KeptEdits {
  staged: Staged
  undo: Staged[]
}

/** What a drop took from a database: those of `tables`, or every one there but those of `keep`. */
export interface Closed {
  schema: string
  tables?: readonly string[]
  keep?: readonly string[]
}

/** What an editor runs: every statement (Go), or the one at the cursor (Run statement). */
export type Running = 'go' | 'statement'

/**
 * What would be lost by leaving the workspace, or by switching its view, kept above both views:
 * each table's staged edits, and the SQL editors whose run is running. A table's edits stay here
 * while its tab is open (Tabbed) or while the workspace is (Classic), so that a switch of view
 * finds them again. Keyed by `tableKey`: a Map, since the names come from the database.
 */
export interface Work {
  edits(key: string): KeptEdits | undefined
  keep(key: string, edits: KeptEdits): void
  forget(key: string): void
  /** Forgets the edits of the tables a drop took. */
  forgetClosed(closed: Closed): void
  /** Each table with a change staged, in the order they were first kept. */
  staged(): { schema: string; table: string; changes: number }[]
  /** Changes staged, all tables together. */
  changes(): number
  /** Says what an editor runs now, or null once nothing does. */
  running(editor: string, run: Running | null): void
  /** How many editors run each kind now. */
  runs(): Record<Running, number>
  /** Told after each change of what is kept or running; returns what stops it. */
  subscribe(listener: () => void): () => void
}

/** The key a table's edits are kept under: schema and name, never confused with another's. */
export const tableKey = (schema: string, table: string): string => JSON.stringify([schema, table])

export function createWork(): Work {
  const kept = new Map<string, KeptEdits>()
  const editors = new Map<string, Running>()
  const listeners = new Set<() => void>()
  const told = () => listeners.forEach((listener) => listener())
  const nameOf = (key: string) => JSON.parse(key) as [string, string]
  const work: Work = {
    edits: (key) => kept.get(key),
    keep(key, edits) {
      if (kept.get(key) === edits) return
      kept.set(key, edits)
      told()
    },
    forget(key) {
      if (kept.delete(key)) told()
    },
    forgetClosed({ schema, tables, keep }) {
      for (const key of [...kept.keys()]) {
        const [s, table] = nameOf(key)
        if (s !== schema) continue
        if (tables ? tables.includes(table) : !keep?.includes(table)) work.forget(key)
      }
    },
    staged: () =>
      [...kept].flatMap(([key, { staged }]) => {
        const changes = stagedCount(staged)
        const [schema, table] = nameOf(key)
        return changes ? [{ schema, table, changes }] : []
      }),
    changes: () => [...kept.values()].reduce((sum, { staged }) => sum + stagedCount(staged), 0),
    running(editor, run) {
      const was = editors.get(editor) ?? null
      if (run) editors.set(editor, run)
      else editors.delete(editor)
      if (was !== run) told()
    },
    runs() {
      const counted = { go: 0, statement: 0 }
      for (const run of editors.values()) counted[run]++
      return counted
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return work
}

/**
 * What leaving takes away: staged edits not committed, and runs that stop: Go runs, and Run
 * statement's. Null for nothing.
 */
export interface WhatGoes {
  changes: number
  tables: number
  runs: number
  statements: number
}

/**
 * What a step would lose. Leaving the workspace (another connection, another database) loses its
 * staged edits and stops its runs; a switch of view, or Classic's move to another page, keeps the
 * edits, which are found again there, and stops the runs, whose editors close.
 */
export function whatGoes(work: Work, step: 'switch' | 'page' | 'leave'): WhatGoes | null {
  const staged = step === 'leave' ? work.staged() : []
  const changes = staged.reduce((sum, t) => sum + t.changes, 0)
  const { go: runs, statement: statements } = work.runs()
  return changes || runs || statements ? { changes, tables: staged.length, runs, statements } : null
}
