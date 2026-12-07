import type { CreateLists } from '@otwdesign/db-core'

/** The collations of one character set, as the Database form groups them. */
export interface CollationGroup {
  characterSet: string
  names: string[]
}

/**
 * The collations the Database form offers, by character set, in the order the server listed
 * them: the server's own set first, its own collation at its head. The other sets are offered
 * when `every` asks for them, and the set of the one `chosen` always is, so that what was chosen
 * stays shown.
 */
export function collationChoices(
  lists: Pick<CreateLists, 'characterSet' | 'collations'>,
  every: boolean,
  chosen: string,
): CollationGroup[] {
  const chosenSet = lists.collations.find((c) => c.name === chosen)?.characterSet
  const groups = new Map<string, string[]>()
  for (const { name, characterSet } of lists.collations) {
    const offered = every || characterSet === lists.characterSet || characterSet === chosenSet
    if (!offered) continue
    const names = groups.get(characterSet)
    if (names) names.push(name)
    else groups.set(characterSet, [name])
  }
  return [...groups].map(([characterSet, names]) => ({ characterSet, names }))
}
