/*
 * Browse's ticks name rows by who they are, not where they stand among those shown: a stored row
 * by its primary key, a staged new row by the id it was staged with. A new row removed before a
 * ticked one leaves the tick on its row, and "With selected" acts on the rows ticked, wherever
 * they stand by then. A tick lasts while its page shows: another page, order, filter or a read
 * again of the rows clears them all.
 */

/**
 * The key of each row shown: the stored rows by their key (`ids`, null for a row with none), then
 * the new rows staged. A stored row's key and a new row's never meet.
 */
export function rowKeys(
  ids: readonly ({ id: string } | null | undefined)[],
  inserts: readonly { id: number }[],
): (string | null)[] {
  return [
    ...ids.map((id) => (id ? `stored ${id.id}` : null)),
    ...inserts.map((insert) => `new ${insert.id}`),
  ]
}

/** The rows of `keys` ticked, in the order they're shown. */
export function tickedRows(
  keys: readonly (string | null)[],
  ticked: ReadonlySet<string>,
): number[] {
  return keys.flatMap((key, row) => (key !== null && ticked.has(key) ? [row] : []))
}
