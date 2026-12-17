import { createElement, type ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CreateDone, CreatePlan } from '@otwdesign/db-core'
import type { Connection } from '../src/api.ts'
import { shown, shownLines } from '../src/clean.ts'
import { Outcomes } from '../src/create/Done.tsx'
import { Review } from '../src/create/Review.tsx'
import { NamesContext, type NamesShown } from '../src/workspace/context.ts'

/*
 * New's Review and what it ran show the server's text (its statements, its notes, its errors)
 * through the names the view shows: cleaned in Classic view, as Classic shows every name, and as
 * it is in Tabbed view, as it always was.
 */

/** A character that turns the line around, and one of no width. */
const TURN = String.fromCodePoint(0x202e)
const HIDE = String.fromCodePoint(0x200b)

/** Classic view's names: on one line or many, nothing in them that hides or turns them. */
const CLEANED: NamesShown = {
  name: (text) => shown(text, 1_000),
  lines: (text) => shownLines(text, 20_000),
}

const connection = { name: 'server', label: 'Server', kind: 'mysql', access: 'write' } as Connection

const plan: CreatePlan = {
  statements: [`CREATE TABLE \`depot\`.\`t${TURN}xt\` (id INT)`],
  notes: [{ message: `A note on z${HIDE}ero`, refusal: false }],
} as unknown as CreatePlan

const done: CreateDone = {
  outcomes: [
    {
      statement: `CREATE TABLE \`depot\`.\`t${TURN}xt\` (id INT)`,
      state: 'refused',
      error: { errno: 1050, code: 'ER_TABLE_EXISTS_ERROR', message: `Table 't${TURN}xt' exists` },
    },
  ],
  notes: [{ message: `Read again: z${HIDE}ero` }],
} as unknown as CreateDone

const inClassic = (node: ReactNode) =>
  renderToString(createElement(NamesContext.Provider, { value: CLEANED }, node))

describe('New’s Review and what it ran', () => {
  it('show the server’s text cleaned in Classic view', () => {
    for (const html of [
      inClassic(createElement(Review, { plan, production: false, connection })),
      inClassic(createElement(Outcomes, { done })),
    ]) {
      expect(html).not.toMatch(/\p{Cf}/u)
      expect(html).toContain('t\ufffdxt')
    }
  })

  it('show it as it is in Tabbed view, as before', () => {
    const review = renderToString(createElement(Review, { plan, production: false, connection }))
    expect(review).toContain(`t${TURN}xt`)
    expect(review).toContain(`z${HIDE}ero`)
    const outcomes = renderToString(createElement(Outcomes, { done }))
    expect(outcomes).toContain(`\`depot\`.\`t${TURN}xt\``)
    expect(outcomes).toContain(`Table &#x27;t${TURN}xt&#x27; exists`)
    expect(outcomes).toContain(`z${HIDE}ero`)
  })
})
