import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { addressOf, readAddress, storageScope, type Address } from './address.ts'
import { createApi, type ApiError, type Connection } from './api.ts'
import { ConnectionList } from './ConnectionList.tsx'
import { chooseView, chosenView, type View } from './view.ts'
import { Workspace, type HistoryHold } from './workspace/Workspace.tsx'
import type { UiConfig } from '@otwdesign/db-core'

export function App({ config }: { config: UiConfig }) {
  const [signedOut, setSignedOut] = useState(false)
  const api = useMemo(() => createApi(config, () => setSignedOut(true)), [config])
  const [connections, setConnections] = useState<Connection[] | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [open, setOpen] = useState(() => readAddress(location.hash))
  // The person's own choice, else the host's default: read once, and kept as they switch.
  const [view, setView] = useState<View>(() => chosenView(config.view))
  const history = useHistory(setOpen, connections)

  useEffect(() => {
    api.connections().then(setConnections, (e: unknown) => setError(e as ApiError))
  }, [api])

  const go = (address: Address) => {
    location.hash = addressOf(address)
    history.shown(address)
  }

  /** The address changed in place: a switch of view is no step the browser's Back goes back over. */
  const replace = (address: Address) => {
    // The state the host's own router keeps there (a Next.js admin's) stays as it is.
    window.history.replaceState(window.history.state, '', `#${addressOf(address)}`)
    history.shown(address)
  }

  if (signedOut) {
    return (
      <div className="signed-out">
        <h1>Sign in to continue</h1>
        {config.signInUrl ? (
          <a href={config.signInUrl}>Sign in</a>
        ) : (
          <p>Open the link this server gave you, or sign in to the app it's part of.</p>
        )}
      </div>
    )
  }
  if (error) {
    return (
      <div className="signed-out">
        <h1>Can't reach the server</h1>
        <p>{error.message}</p>
      </div>
    )
  }
  if (!connections) return <div className="signed-out">Loading…</div>

  const connection = connections.find((c) => c.name === open.connection && c.capabilities)
  if (connection) {
    // Another database only where the connection opens others; else its own.
    const database = connection.capabilities?.databases ? open.database : null
    const at = { connection: connection.name, database }
    return (
      <Workspace
        key={storageScope(connection.name, database)}
        api={api}
        connection={connection}
        database={database}
        onDatabase={(name) => go({ connection: connection.name, database: name })}
        onSwitch={() => go({ connection: '', database: null })}
        view={view}
        onView={(next, place) => {
          chooseView(next)
          setView(next)
          replace(place ? { ...at, place } : at)
        }}
        place={open.place ?? null}
        onPlace={(place, inPlace) => (inPlace ? replace : go)(place ? { ...at, place } : at)}
        onHold={history.hold}
      />
    )
  }
  return (
    <ConnectionList
      connections={connections}
      onOpen={(c) => go({ connection: c.name, database: null })}
    />
  )
}

/** The Navigation API, where the browser has it: what names each step of the history. */
const navigation = () => (window as { navigation?: Navigation }).navigation

/**
 * The address the browser moves (Back, Forward, an address typed) followed into the app. Where the
 * workspace holds such a move (Classic view, when the step would lose work), it is asked first;
 * if the person stays, the browser goes back to the step it was at, which the history keeps as it
 * was: a traverse, no step added or rewritten. That needs the Navigation API, which names each
 * step; without it every move goes as it would. A move the host's router made of its own part of
 * the address (the path) goes too: the host's page is leaving, or another.
 */
function useHistory(setOpen: (address: Address) => void, connections: Connection[] | null) {
  /** The address the app shows, and the step of the history it was shown at. */
  const shownAt = useRef<{ address: Address; step: string | undefined } | null>(null)
  /** What the workspace does before a move. */
  const held = useRef<HistoryHold | null>(null)
  /**
   * The move asked about, while its question is open: the last one. The answer to an earlier
   * question, which a later move took the place of, does nothing.
   */
  const asking = useRef<{ to: Address } | null>(null)
  /** The step being gone back to after the person stayed: its own move asks nothing. */
  const returning = useRef<string | null>(null)

  /** The app shows `address` now, at the step the browser is at. */
  const shown = useCallback(
    (address: Address) => {
      shownAt.current = { address, step: navigation()?.currentEntry?.key }
      setOpen(address)
    },
    [setOpen],
  )

  useEffect(() => {
    shownAt.current ??= {
      address: readAddress(location.hash),
      step: navigation()?.currentEntry?.key,
    }
    /** The address as the app would open it: the database null where the connection opens none. */
    const opened = (address: Address): Address => {
      const connection = connections?.find((c) => c.name === address.connection && c.capabilities)
      if (!connection) return { connection: '', database: null }
      const database = connection.capabilities?.databases ? address.database : null
      return { ...address, database }
    }
    const follow = (event: HashChangeEvent) => {
      const to = readAddress(location.hash)
      const nav = navigation()
      const step = nav?.currentEntry?.key
      if (returning.current !== null) {
        if (step === returning.current) returning.current = null
        return
      }
      const from = shownAt.current
      const hold = held.current
      const ours = pathOf(event.oldURL) === pathOf(event.newURL)
      // A move while the question of one before is open (Back again, Forward, an address typed)
      // is asked about anew, from the page shown to where the browser is now: what it would lose
      // may be more. Back on the page shown, that asks nothing, and the question goes.
      const again = asking.current !== null
      const same = from !== null && addressOf(to) === addressOf(from.address)
      if (!hold || !nav || !from?.step || !ours || (same && !again)) {
        asking.current = null
        return shown(to)
      }
      const back = { nav, step: from.step, address: from.address }
      const move = { to }
      asking.current = move
      hold(
        opened(to),
        () => {
          if (asking.current !== move) return
          asking.current = null
          shown(to)
        },
        () => {
          if (asking.current !== move) return
          asking.current = null
          returning.current = back.step
          /** The address names what the app shows again, at the step the browser is at. */
          const named = () => {
            returning.current = null
            window.history.replaceState(window.history.state, '', `#${addressOf(back.address)}`)
          }
          // The step the person stayed on: the move's own step stays where it is, ahead of it.
          back.nav.traverseTo(back.step).finished?.then(
            // Back there. Where the move replaced that step (location.replace()), the browser is
            // at it already: the traverse moves nothing and tells nothing, and the address still
            // names where the move went.
            () => {
              if (returning.current === back.step) named()
            },
            // Gone from the history meanwhile.
            named,
          )
        },
      )
    }
    window.addEventListener('hashchange', follow)
    return () => window.removeEventListener('hashchange', follow)
  }, [connections, shown])

  const hold = useCallback((next: HistoryHold | null) => {
    held.current = next
  }, [])

  return useMemo(() => ({ shown, hold }), [shown, hold])
}

/** A URL but its hash: the part of the address a host's router owns. */
function pathOf(url: string): string {
  const at = new URL(url)
  return at.origin + at.pathname + at.search
}
