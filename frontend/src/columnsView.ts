// Which columns a table tab draws (its Columns choice): the names hidden.
// Hiding never hides the last column shown, and names that are no longer
// columns (the table changed) drop out.

export type Named = { name: string }

// cleanHidden is hidden without names that are not columns now; when that
// would hide every column, nothing is hidden.
export function cleanHidden(hidden: readonly string[], columns: readonly Named[]): string[] {
  const names = new Set(columns.map((c) => c.name))
  const kept = [...new Set(hidden)].filter((n) => names.has(n))
  return columns.length > 0 && kept.length >= columns.length ? [] : kept
}

// shownCount is how many columns are drawn.
export const shownCount = (hidden: readonly string[], columns: readonly Named[]) => columns.length - cleanHidden(hidden, columns).length

// toggleColumn shows a hidden column, or hides a shown one unless it is the last one shown.
export function toggleColumn(hidden: readonly string[], columns: readonly Named[], name: string): string[] {
  const now = cleanHidden(hidden, columns)
  if (now.includes(name)) return now.filter((n) => n !== name)
  if (!columns.some((c) => c.name === name) || shownCount(now, columns) <= 1) return now
  return [...now, name]
}

// onlyColumn hides every column but `name`.
export const onlyColumn = (columns: readonly Named[], name: string): string[] =>
  columns.some((c) => c.name === name) ? columns.map((c) => c.name).filter((n) => n !== name) : []

// filterColumns is the columns whose name has the typed text, case not minded.
export function filterColumns<T extends Named>(columns: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase()
  return q ? columns.filter((c) => c.name.toLowerCase().includes(q)) : [...columns]
}

// columnsLabel is the Columns button's text: "Columns", or "Columns 3/20" when some are hidden.
export function columnsLabel(hidden: readonly string[], columns: readonly Named[]): string {
  const shown = shownCount(hidden, columns)
  return shown === columns.length ? 'Columns' : `Columns ${shown}/${columns.length}`
}
