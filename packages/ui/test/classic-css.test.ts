import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/*
 * Classic view's rules are in the app's one stylesheet, which Tabbed view loads too: each is
 * scoped under .classic, the view's own frame, so none of them reaches Tabbed view's elements,
 * however their classes are named. Read from the source, as the build puts it in the stylesheet.
 */

const CSS = readFileSync(new URL('../src/classic/classic.css', import.meta.url), 'utf8')

/** Every rule's selectors, inside @media blocks too; comments left out. */
function selectorsOf(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const found: string[] = []
  for (const [, head] of text.matchAll(/([^{}]+)\{/g)) {
    const selector = head!.trim()
    if (selector.startsWith('@')) continue
    found.push(...topLevel(selector))
  }
  return found
}

/** A selector list's selectors: split at its commas, not those inside :not(…) and the like. */
function topLevel(list: string): string[] {
  const parts: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '(') depth++
    else if (list[i] === ')') depth--
    else if (list[i] === ',' && depth === 0) {
      parts.push(list.slice(from, i).trim())
      from = i + 1
    }
  }
  return [...parts, list.slice(from).trim()]
}

/**
 * The selectors of `css` that could reach outside the frame: those that don't start at it (a
 * list inside `:is()` or `:where()` among them), and those that step from it to a sibling (`+`,
 * `~`). What follows a descendant or child step stays inside the frame, and so does what a
 * pseudo-class of the frame's own compound says of the frame itself.
 */
function loose(css: string): string[] {
  return selectorsOf(css).filter((s) => !/^\.classic(?![\w-])/.test(s) || leavesFrame(s))
}

/** Whether `selector` steps from the frame's own compound to a sibling of the frame. */
function leavesFrame(selector: string): boolean {
  // The frame's compound: `.classic` and what is joined to it, up to its first step outside (…).
  let depth = 0
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i]!
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (depth === 0 && /[\s>+~]/.test(c)) {
      const step = selector.slice(i).trimStart()[0]
      return step === '+' || step === '~'
    }
  }
  return false
}

describe('the check of a stylesheet’s scope', () => {
  it('finds what reaches past the frame: loose rules, lists, siblings, and :is()', () => {
    expect(
      loose(`.tab {} .classic, .tab {} .classic + .tab {} .classic ~ div {}
        :is(.classic, .workspace) .x {} :where(.classic) ~ .x {} .classic:is(.a) + .b {}
        .classic.waiting~.tab {}`),
    ).toEqual([
      '.tab',
      '.tab',
      '.classic + .tab',
      '.classic ~ div',
      ':is(.classic, .workspace) .x',
      ':where(.classic) ~ .x',
      '.classic:is(.a) + .b',
      '.classic.waiting~.tab',
    ])
  })

  it('lets through what stays inside the frame', () => {
    expect(
      loose(`.classic .a + .b {} .classic > .a ~ .b {} .classic .a:is(.b, .c) {}
        .classic:not(.x) .y {} .classic:is(.a ~ .b) {} .classic-x {}`),
    ).toEqual(['.classic-x'])
  })
})

describe('Classic view’s stylesheet', () => {
  const selectors = selectorsOf(CSS)

  it('has rules to check', () => {
    expect(selectors.length).toBeGreaterThan(50)
  })

  it('scopes every rule under the view’s own frame, and steps from it to no sibling', () => {
    expect(loose(CSS)).toEqual([])
  })

  it('sets no rule on the page or the app’s root, which Tabbed view shares', () => {
    expect(selectors.filter((s) => /(^|\s)(html|body|:root|:host|\.otw-db)\b/.test(s))).toEqual([])
  })
})
