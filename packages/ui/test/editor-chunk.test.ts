import { describe, expect, it } from 'vitest'
import { reached, sources } from './sources.ts'

/*
 * The SQL editor is a file of the built app fetched when the first editor opens: CodeMirror, and
 * what cuts the editor's text into statements by MySQL's rules, the import's splitter. The
 * splitter is the Import SQL dialog's too, so the build puts it in a small file of its own that
 * either fetches with it, and never in the first script. The build is not run here; the imports
 * the source writes are read instead. The browser tests count the scripts.
 */

const EDITOR = 'workspace/Editor.tsx'
const ENTRY = 'main.tsx'

describe('the SQL editor’s code', () => {
  it('cuts statements by MySQL’s rules with the import’s splitter', () => {
    const files = reached(EDITOR)
    expect(files.has('split.ts')).toBe(true)
    expect(files.has('import/lex.ts')).toBe(true)
    // The splitter alone: nothing else of the import's comes with the editor.
    expect([...files].filter((name) => name.startsWith('import/'))).toEqual(['import/lex.ts'])
  })

  it('reaches the first script by no plain import, the splitter included', () => {
    const first = reached(ENTRY)
    for (const name of [EDITOR, 'split.ts', 'import/lex.ts']) {
      expect(first.has(name), name).toBe(false)
    }
  })

  it('is fetched in one place, when the first editor opens', () => {
    const fetchers = [...sources]
      .filter(([, imports]) => imports.onDemand.includes(EDITOR))
      .map(([name]) => name)
    expect(fetchers).toEqual(['workspace/EditorOnDemand.tsx'])
  })
})
