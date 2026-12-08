import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  MariaSQL,
  MySQL,
  PostgreSQL,
  SQLite,
  sql,
  type SQLDialect,
  type SQLNamespace,
} from '@codemirror/lang-sql'
import { bracketMatching, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { useEffect, useMemo, useRef } from 'react'
import { GO_KEYS, MAC, RUN_KEYS } from '../keys.ts'
import { statementAt, type Statement } from '../sql.ts'
import { splitScript, type SplitDialect } from '../split.ts'

/** Colors from the theme's tokens, so the editor follows light and dark with the rest. */
const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--accent)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: '#2e9e62' },
  { tag: [tags.number, tags.bool, tags.null], color: '#d9822b' },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: 'var(--text-faint)',
    fontStyle: 'italic',
  },
  { tag: [tags.typeName, tags.standard(tags.name)], color: '#9b51e0' },
  { tag: tags.operator, color: 'var(--text-dim)' },
])

const theme = EditorView.theme({
  '&': { backgroundColor: 'var(--bg)', color: 'var(--text)' },
  '.cm-content': { caretColor: 'var(--text)', padding: '6px 0' },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-chrome)',
    color: 'var(--text-faint)',
    border: 'none',
  },
  '.cm-activeLine': { backgroundColor: 'var(--bg-hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--bg-hover)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-tooltip': { backgroundColor: 'var(--bg)', border: '1px solid var(--border)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--accent)',
    color: 'var(--accent-text)',
  },
})

/** What a SQL editor is given. */
export interface EditorProps {
  value: string
  onChange(value: string): void
  /**
   * Runs statements of the text: the one at the cursor (⌘↵, Run statement), or every one in
   * order, whatever is selected (⇧⌘↵, Go). Never called with none.
   */
  onRun(mode: 'current' | 'all', statements: Statement[]): void
  /** While a run is under way, the number of the statement it is at and of all it runs. */
  running: { at: number; of: number } | null
  /** How the text is cut into statements: by the rules of the server it runs on. */
  split: SplitDialect
  /** Tables (and their columns, where known) for completion. */
  schema: SQLNamespace
  /** Where unqualified names are looked up, such as `public`. */
  defaultSchema: string
  /** The database's kind, for its dialect: keywords, quoting, comments. */
  kind: string
  label: string
}

const DIALECTS: Record<string, SQLDialect> = {
  postgres: PostgreSQL,
  mysql: MySQL,
  mariadb: MariaSQL,
  sqlite: SQLite,
}

/**
 * The SQL editor: CodeMirror 6, in the database's dialect, completion from the schema, and a bar
 * under it that says how many statements it holds, with Run statement and Go.
 */
export function Editor({
  value,
  onChange,
  onRun,
  running,
  split,
  schema,
  defaultSchema,
  kind,
  label,
}: EditorProps) {
  const dialect = DIALECTS[kind] ?? PostgreSQL
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const language = useRef(new Compartment())
  // The latest callbacks and settings, for key bindings made once.
  const latest = useRef({ onChange, onRun, split, running })
  useEffect(() => {
    latest.current = { onChange, onRun, split, running }
  })
  const statements = useMemo(() => splitScript(value, split), [value, split])

  /** Runs what `mode` asks for of the text as it is now, cut by the server's rules. */
  const runFrom = (v: EditorView, mode: 'current' | 'all'): boolean => {
    const { onRun: run, split: rules, running: busy } = latest.current
    if (busy) return true
    const all = splitScript(v.state.doc.toString(), rules)
    const at = statementAt(all, v.state.selection.main.head)
    const targets = mode === 'all' ? all : at ? [at] : []
    if (targets.length) run(mode, targets)
    return true
  }

  useEffect(() => {
    const run = (mode: 'current' | 'all') => (v: EditorView) => runFrom(v, mode)
    const editor = new EditorView({
      parent: host.current!,
      // A shadow root, inside a host's page: the editor's styles go there, not to the document.
      root: host.current!.getRootNode() as Document | ShadowRoot,
      state: EditorState.create({
        doc: value,
        extensions: [
          Prec.highest(
            keymap.of([
              { key: 'Mod-Enter', run: run('current') },
              { key: 'Shift-Mod-Enter', run: run('all') },
            ]),
          ),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          drawSelection(),
          bracketMatching(),
          closeBrackets(),
          autocompletion(),
          highlightSelectionMatches(),
          syntaxHighlighting(highlight),
          language.current.of(sql({ dialect, schema, defaultSchema, upperCaseKeywords: true })),
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...completionKeymap,
            indentWithTab,
          ]),
          placeholder(`SELECT * FROM …   ${RUN_KEYS} runs the statement at the cursor`),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': label }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString())
          }),
          theme,
        ],
      }),
    })
    view.current = editor
    return () => editor.destroy()
    // The editor is made once; value and schema changes reach it below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const editor = view.current
    if (editor && editor.state.doc.toString() !== value) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } })
    }
  }, [value])

  useEffect(() => {
    view.current?.dispatch({
      effects: language.current.reconfigure(
        sql({ dialect, schema, defaultSchema, upperCaseKeywords: true }),
      ),
    })
  }, [schema, defaultSchema, dialect])

  // While a run is under way the buttons say no without being disabled: a disabled button can't
  // hold the focus, which one pressed from the keyboard has, and it would fall to the page.
  const none = !running && statements.length === 0
  const busy = running ? true : undefined
  return (
    <div className="editor-pane">
      <div className="editor" ref={host} />
      <div className="editor-bar" role="toolbar" aria-label="Run">
        <span className="editor-count">{countOf(statements.length)}</span>
        <button
          type="button"
          className="button"
          disabled={none}
          aria-disabled={busy}
          aria-keyshortcuts={MAC ? 'Meta+Enter' : 'Control+Enter'}
          onClick={() => view.current && runFrom(view.current, 'current')}
        >
          Run statement <kbd aria-hidden="true">{RUN_KEYS}</kbd>
        </button>
        <button
          type="button"
          className="button primary"
          disabled={none}
          aria-disabled={busy}
          aria-keyshortcuts={MAC ? 'Shift+Meta+Enter' : 'Shift+Control+Enter'}
          onClick={() => view.current && runFrom(view.current, 'all')}
        >
          {running ? (
            `Running ${running.at} of ${running.of}…`
          ) : (
            <>
              Go <kbd aria-hidden="true">{GO_KEYS}</kbd>
            </>
          )}
        </button>
      </div>
    </div>
  )
}

/** "3 statements", as the bar says it. */
function countOf(statements: number): string {
  if (statements === 0) return 'No statement'
  return `${statements.toLocaleString('en')} statement${statements === 1 ? '' : 's'}`
}
