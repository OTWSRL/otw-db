import { useEffect, useState } from 'react'
import type { Place } from '../address.ts'
import { onDemand } from '../on-demand.ts'
import type { WorkspaceModel } from './model.tsx'

/** What Classic view is given: the workspace's model, where it is, and the ways out of it. */
export interface ClassicProps {
  model: WorkspaceModel
  /** Where it is, from the address; null for the server's page. */
  place: Place | null
  /**
   * Goes to another page, as a link does: the browser's Back comes back. With `replace`, the page
   * is gone (a drop took it) and the step takes its place in the history.
   */
  onPlace(place: Place | null, replace?: boolean): void
  /** Opens another database of the server (null: the connection's own), asking first where work would go. */
  onDatabase(database: string | null): void
  /** Back to the connections, asking first where work would go. */
  onSwitch(): void
  /** Switches to Tabbed view. */
  onTabbed(): void
}

/**
 * Classic view is a file of its own, fetched when it first shows: a visit in Tabbed view, the
 * default, downloads none of it.
 */
const classic = onDemand(() => import('../classic/Classic.tsx').then((module) => module.Classic))

/** Classic view, its code fetched on first use; until then, a frame that says so. */
export function ClassicOnDemand(props: ClassicProps) {
  const [Classic, setClassic] = useState(() => classic.loaded)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (Classic || failed) return
    let current = true
    classic.load().then(
      (loaded) => current && setClassic(() => loaded),
      () => current && setFailed(true),
    )
    return () => {
      current = false
    }
  }, [Classic, failed])

  if (Classic) return <Classic {...props} />
  return (
    <div className="classic classic-waiting" aria-busy={!failed}>
      {failed ? (
        <div role="alert">
          Classic view didn’t load.{' '}
          <button type="button" className="button" onClick={() => setFailed(false)}>
            Try again
          </button>{' '}
          <button type="button" className="button" onClick={props.onTabbed}>
            Tabbed view
          </button>
        </div>
      ) : (
        <div>Loading…</div>
      )}
    </div>
  )
}
