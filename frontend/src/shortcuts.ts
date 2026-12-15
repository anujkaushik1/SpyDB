// Keyboard shortcuts: SpyDB's actions with their keys, which the Keyboard
// shortcuts panel changes (kept on disk by Go's ShortcutService). A key
// combination is written "Mod+Shift+K": Mod is ⌘ on macOS and Ctrl on
// Windows and Linux; Ctrl (macOS only) is the Control key; Alt is ⌥ on
// macOS. No React or Wails imports, so the unit tests can load it.

export type ActionId =
  | 'palette' | 'newQuery' | 'closeTab' | 'refresh' | 'findValue' | 'newWindow' | 'importSql' | 'shortcuts'
  | 'run' | 'runCurrent' | 'explain' | 'saveQuery' | 'findRows'

// Where an action's key works: everywhere (app), in a SQL editor, or in a grid.
export type Scope = 'app' | 'editor' | 'grid'

export type Action = { id: ActionId; label: string; scope: Scope; def: string; note?: string }

export const ACTIONS: Action[] = [
  { id: 'palette', label: 'Go to a table or collection', scope: 'app', def: 'Mod+P' },
  { id: 'newQuery', label: 'New query tab', scope: 'app', def: 'Mod+T' },
  { id: 'closeTab', label: 'Close tab', scope: 'app', def: 'Mod+W' },
  { id: 'refresh', label: 'Reload the rows', scope: 'app', def: 'Mod+R', note: 'F5 works too on Windows' },
  { id: 'findValue', label: 'Find a value in every table', scope: 'app', def: 'Mod+Shift+F' },
  { id: 'newWindow', label: 'New window', scope: 'app', def: 'Mod+Shift+N' },
  { id: 'importSql', label: 'Import a SQL file', scope: 'app', def: 'Mod+O' },
  { id: 'shortcuts', label: 'Keyboard shortcuts', scope: 'app', def: 'Mod+,' }, // the Settings key; ⌘/ comments out a line in the SQL editor
  { id: 'run', label: 'Run (the selection, or everything)', scope: 'editor', def: 'Mod+Enter' },
  { id: 'runCurrent', label: 'Run the statement at the cursor', scope: 'editor', def: 'Mod+Shift+Enter' },
  { id: 'explain', label: 'Visual explain (Postgres)', scope: 'editor', def: 'Mod+E' },
  { id: 'saveQuery', label: 'Save the query', scope: 'editor', def: 'Mod+S' },
  { id: 'findRows', label: 'Find in the rows shown', scope: 'grid', def: 'Mod+F' },
]

export type Bindings = Record<ActionId, string> // "" for none

export const DEFAULTS: Bindings = Object.fromEntries(ACTIONS.map((a) => [a.id, a.def])) as Bindings
const SCOPES: Record<string, string> = { app: 'Everywhere', editor: 'SQL editor', grid: 'Rows' }
export const scopeLabel = (s: Scope) => SCOPES[s]

// Keys the system or text editing own: never given to an action.
export const RESERVED: Record<string, string> = {
  'Mod+C': 'Copy', 'Mod+V': 'Paste', 'Mod+X': 'Cut', 'Mod+A': 'Select all', 'Mod+Z': 'Undo', 'Mod+Shift+Z': 'Redo', 'Mod+Y': 'Redo',
  'Mod+Q': 'Quit', 'Mod+H': 'Hide SpyDB (macOS)', 'Mod+M': 'Minimize (macOS)', 'Mod+Shift+W': 'Close Window (macOS)',
  'Mod+=': 'Zoom in', 'Mod+-': 'Zoom out', 'Mod+0': 'Actual size', 'Mod+/': 'Comment out a line (SQL editor)',
}

// The keys of a key event, as a key name: letters A–Z and digits by where
// they are on the keyboard (event.code), so Shift or ⌥ don't change them.
const CODE_KEYS: Record<string, string> = {
  Slash: '/', Backslash: '\\', Comma: ',', Period: '.', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']',
  Minus: '-', Equal: '=', Backquote: '`', Enter: 'Enter', NumpadEnter: 'Enter', Space: 'Space', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Escape: 'Escape',
}
export type Keys = { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

function keyName(e: Keys): string | null {
  const code = e.code ?? ''
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6)
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
  if (CODE_KEYS[code]) return CODE_KEYS[code]
  // No code (a synthetic event): the key itself.
  if (/^[a-z0-9]$/i.test(e.key)) return e.key.toUpperCase()
  if (e.key === 'Enter' || /^F([1-9]|1[0-9]|2[0-4])$/.test(e.key) || '/\\,.;\'[]-=`'.includes(e.key) && e.key.length === 1) return e.key
  return null
}

// comboOf is a key event as a combination ("Mod+Shift+K"), or null when it
// is only a modifier being pressed.
export function comboOf(e: Keys, mac: boolean): string | null {
  if (['Meta', 'Control', 'Alt', 'Shift', 'OS', 'AltGraph'].includes(e.key)) return null
  const key = keyName(e)
  if (!key) return null
  const mod = mac ? e.metaKey : e.ctrlKey
  const parts = [mod && 'Mod', mac && e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean) as string[]
  return [...parts, key].join('+')
}

// matches: the key event is that combination (exactly: no extra modifier).
export const matches = (e: Keys, combo: string, mac: boolean) => !!combo && comboOf(e, mac) === combo

// usable says why a combination can't be an action's key, or "" when it can:
// it needs ⌘/Ctrl, Ctrl or Alt (a plain letter or Shift+letter is typing),
// except the F keys; and not one the system owns.
export function usable(combo: string): string {
  if (RESERVED[combo]) return `${combo.replace('Mod', '⌘/Ctrl')} is ${RESERVED[combo]}: pick another`
  const parts = combo.split('+')
  const key = parts[parts.length - 1]
  if (/^F\d+$/.test(key)) return ''
  if (key === 'Escape' || key === 'Tab') return 'Esc and Tab are for the screen itself: pick another'
  if (!parts.some((p) => p === 'Mod' || p === 'Ctrl' || p === 'Alt')) return 'Add ⌘ (Ctrl), Control or ⌥ (Alt): a key alone is for typing'
  return ''
}

// label is a combination as the screen shows it: "⇧⌘K" on macOS (Apple's
// order: ⌃ ⌥ ⇧ ⌘), "Ctrl+Shift+K" elsewhere.
export function label(combo: string, mac: boolean): string {
  if (!combo) return '—'
  const parts = combo.split('+')
  const key = parts.pop() ?? ''
  const shown = ({ Enter: mac ? '↵' : 'Enter', Left: '←', Right: '→', Up: '↑', Down: '↓', Space: 'Space', Backspace: mac ? '⌫' : 'Backspace' } as Record<string, string>)[key] ?? key
  if (mac) {
    const sym = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘' } as Record<string, string>
    return ['Ctrl', 'Alt', 'Shift', 'Mod'].filter((m) => parts.includes(m)).map((m) => sym[m]).join('') + shown
  }
  return [...['Mod', 'Alt', 'Shift'].filter((m) => parts.includes(m)).map((m) => (m === 'Mod' ? 'Ctrl' : m)), shown].join('+')
}

// toCodeMirror is a combination as CodeMirror's keymap names it ("Mod-Shift-Enter").
export function toCodeMirror(combo: string): string {
  if (!combo) return ''
  const parts = combo.split('+')
  const key = parts.pop() ?? ''
  const cmKey = ({ Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown', Space: 'Space' } as Record<string, string>)[key] ?? (key.length === 1 ? key.toLowerCase() : key)
  return [...parts, cmKey].join('-')
}

// toAccelerator is a combination as the macOS menu (Wails) takes it.
export function toAccelerator(combo: string): string {
  if (!combo) return ''
  const parts = combo.split('+')
  const key = parts.pop() ?? ''
  const mods = parts.map((m) => ({ Mod: 'CmdOrCtrl', Ctrl: 'Ctrl', Alt: 'OptionOrAlt', Shift: 'Shift' } as Record<string, string>)[m] ?? m)
  const k = ({ PageUp: 'page up', PageDown: 'page down', Backspace: 'backspace', Delete: 'delete' } as Record<string, string>)[key] ?? key.toLowerCase()
  return [...mods, k].join('+')
}

// clashes are the other actions that have this combination where it would
// clash: everywhere-actions clash with all; an editor's with the editor's
// and a grid's with the grid's.
export function clashes(b: Bindings, id: ActionId, combo: string): ActionId[] {
  if (!combo) return []
  const scope = ACTIONS.find((a) => a.id === id)?.scope
  return ACTIONS.filter((a) => a.id !== id && b[a.id] === combo && (a.scope === scope || a.scope === 'app' || scope === 'app')).map((a) => a.id)
}

// merged is the defaults with the saved changes, dropping anything that
// isn't an action or a usable combination (a file edited by hand).
export function merged(saved: Record<string, string | undefined> | null | undefined): Bindings {
  const out = { ...DEFAULTS }
  for (const [id, combo] of Object.entries(saved ?? {})) {
    if (!(id in DEFAULTS) || typeof combo !== 'string') continue
    if (combo === '' || /^((Mod|Ctrl|Alt|Shift)\+)*[^+]+$/.test(combo) && !usable(combo)) out[id as ActionId] = combo
  }
  return out
}

// changes are the bindings that differ from the defaults: what goes on disk.
export function changes(b: Bindings): Record<string, string> {
  return Object.fromEntries(Object.entries(b).filter(([id, combo]) => DEFAULTS[id as ActionId] !== combo))
}
