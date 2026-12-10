// ⌘P's order of matches (TablePalette). No React or Wails imports, so the
// unit tests can load it.
import type { TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'

// Best matches first: exact name, then name prefix, then anywhere in the name,
// then anywhere in "schema.name" (so "public.emp" also works). Among equal
// matches, firstSchema's come first (MongoDB: the sidebar's database).
export function rank(tables: TableInfo[], query: string, firstSchema?: string) {
  const own = (t: TableInfo) => (firstSchema !== undefined && t.schema === firstSchema ? 0 : 1)
  if (!query) return firstSchema === undefined ? tables : [...tables].sort((a, b) => own(a) - own(b))
  const scored: { table: TableInfo; score: number }[] = []
  for (const table of tables) {
    const name = table.name.toLowerCase()
    const score = name === query ? 0
      : name.startsWith(query) ? 1
      : name.includes(query) ? 2
      : `${table.schema}.${name}`.toLowerCase().includes(query) ? 3
      : -1
    if (score >= 0) scored.push({ table, score })
  }
  return scored.sort((a, b) => a.score - b.score || own(a.table) - own(b.table) || a.table.name.localeCompare(b.table.name) || a.table.schema.localeCompare(b.table.schema)).map((s) => s.table)
}
