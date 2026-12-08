/** Whether the keyboard is a Mac's, whose shortcuts take ⌘ where others take Ctrl. */
export const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** The modifier shortcuts are shown with: ⌘ on a Mac, Ctrl+ elsewhere. */
export const MOD = MAC ? '⌘' : 'Ctrl+'

/** The SQL editor's shortcuts as they are shown: Run statement's, and Go's. */
export const RUN_KEYS = MAC ? '⌘↵' : 'Ctrl+Enter'
export const GO_KEYS = MAC ? '⇧⌘↵' : 'Shift+Ctrl+Enter'
