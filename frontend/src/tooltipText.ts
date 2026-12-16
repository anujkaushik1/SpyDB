// A hover label's words (Tooltips.tsx), from a button's title: a short name
// first, then what it does, then its keys. No React, so the tests load it.
//   "ER diagram: the tables and the keys between them"  → ER diagram / the tables and…
//   "Fit to window (F)"                                 → Fit to window, keys F
//   "Find a value in every table (⌘⇧F)"                 → keys ⌘⇧F
export type Tip = { label: string; more: string; keys: string }

// Keys look like "F", "Esc", "⌘P", "Ctrl+Shift+F", "−", "+", "/".
const KEYS = /\s*\(((?:[⌘⇧⌥⌃]|Ctrl|Shift|Alt|Cmd|Esc|Enter|Tab|Space|[A-Z0-9]|[+\-−/=,.↵])(?:[+\s]?(?:[⌘⇧⌥⌃]|Ctrl|Shift|Alt|Cmd|Esc|Enter|Tab|Space|[A-Z0-9]|[+\-−/=,.↵]))*)\)\s*$/

export function splitTip(text: string): Tip {
  let rest = text.trim()
  let keys = ''
  const k = KEYS.exec(rest)
  if (k) { keys = k[1]; rest = rest.slice(0, k.index).trim() }
  // "Name: what it does", when the name is short.
  const colon = rest.indexOf(': ')
  if (colon > 0 && colon <= 28) {
    const label = rest.slice(0, colon)
    const more = rest.slice(colon + 2).trim()
    return { label, more: more ? more[0].toUpperCase() + more.slice(1) : '', keys }
  }
  return { label: rest, more: '', keys }
}
