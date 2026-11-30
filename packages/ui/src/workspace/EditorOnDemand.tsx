import { useEffect, useState } from 'react'
import { onDemand } from '../on-demand.ts'
import type { EditorProps } from './Editor.tsx'

/**
 * The editor's code is CodeMirror, more than half of the app's script. It's a file of its own,
 * fetched when the first SQL editor opens, so opening the app to browse tables never downloads it.
 */
const editor = onDemand(() => import('./Editor.tsx').then((module) => module.Editor))

/** The SQL editor, its code fetched on first use. What's typed is the tab's, so none is lost. */
export function EditorOnDemand(props: EditorProps) {
  const [Editor, setEditor] = useState(() => editor.loaded)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (Editor || failed) return
    let current = true
    editor.load().then(
      (loaded) => current && setEditor(() => loaded),
      () => current && setFailed(true),
    )
    return () => {
      current = false
    }
  }, [Editor, failed])

  if (Editor) return <Editor {...props} />
  if (!failed) return <div className="editor" aria-busy="true" />
  return (
    <div className="editor message" role="alert">
      The editor didn’t load.{' '}
      <button type="button" className="button" onClick={() => setFailed(false)}>
        Try again
      </button>
    </div>
  )
}
