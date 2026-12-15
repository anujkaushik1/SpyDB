// What each tab shows that can be saved to a file: a query's result (the SQL
// editor) or a table's rows (the table tab, filtered or not). The Files
// sidebar's Save button reads it for the active tab. No React or Wails
// imports, so the unit tests can load it.

export type ResultFormat = 'csv' | 'xlsx'
export type ResultExport = {
  label: string // "Query result (93,399 rows)", "Filtered rows of clients"
  fileName: string // suggested file name, without extension
  run: (path: string, format: ResultFormat) => Promise<number> // writes the file, returns the rows written
}
type Entry = { sql?: ResultExport; table?: ResultExport; mode?: 'sql' | 'table' }

const byTab = new Map<string, Entry>()
const entry = (tabId: string) => byTab.get(tabId) ?? (byTab.set(tabId, {}), byTab.get(tabId)!)

// Sets (or, with null, clears) one source of a tab. The returned function
// clears it again, only if it is still the one set.
export function keepResultExport(tabId: string, source: 'sql' | 'table', e: ResultExport | null) {
  entry(tabId)[source] = e ?? undefined
  return () => {
    const cur = byTab.get(tabId)
    if (cur && cur[source] === e) cur[source] = undefined
  }
}

// A table tab says which it shows: its rows, or its SQL editor's result.
export function setResultMode(tabId: string, mode: 'sql' | 'table') {
  entry(tabId).mode = mode
}

// What the tab shows now: in SQL mode only the query's result, never the table under it.
export function resultExport(tabId: string): ResultExport | null {
  const e = byTab.get(tabId)
  if (!e) return null
  if (e.mode === 'table') return e.table ?? null
  if (e.mode === 'sql') return e.sql ?? null
  return e.sql ?? e.table ?? null
}

export function forgetResultExports(tabId: string) {
  byTab.delete(tabId)
}
