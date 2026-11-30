/** Something fetched on its first use and kept: a part of the app most visits never need. */
export interface OnDemand<T> {
  /** What was fetched, once it has been. */
  readonly loaded: T | undefined
  /** Fetches it, once however many ask. A failed fetch is forgotten, so the next call tries again. */
  load(): Promise<T>
}

export function onDemand<T>(fetch: () => Promise<T>): OnDemand<T> {
  let pending: Promise<T> | undefined
  let loaded: T | undefined
  return {
    get loaded() {
      return loaded
    },
    load() {
      pending ??= fetch().then(
        (value) => (loaded = value),
        (error: unknown) => {
          pending = undefined
          throw error
        },
      )
      return pending
    },
  }
}
