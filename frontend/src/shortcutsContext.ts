import { createContext, useContext, type MutableRefObject } from 'react'
import { isMac } from './platform'
import { DEFAULTS, label, type ActionId, type Bindings } from './shortcuts'

// The keyboard shortcuts in use (App loads them from Go's ShortcutService),
// for every part that has a key: the app's actions, the SQL editor, the grid.
// recording: the Keyboard shortcuts panel is waiting for keys (no action
// runs then, not even from the macOS menu).
export type ShortcutsState = { bindings: Bindings; mac: boolean; recording: MutableRefObject<boolean> }

export const ShortcutsContext = createContext<ShortcutsState>({ bindings: DEFAULTS, mac: isMac, recording: { current: false } })

export function useShortcuts() {
  const state = useContext(ShortcutsContext)
  // An action's key as the screen shows it ("⌘P", "Ctrl+P"), or "" when it has none.
  const keyOf = (id: ActionId) => (state.bindings[id] ? label(state.bindings[id], state.mac) : '')
  return { ...state, keyOf }
}
