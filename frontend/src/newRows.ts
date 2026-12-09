import type { CellValue, GridValues } from './DataGrid'

// New rows in a table tab (Clone row): kept in the grid until saved, then
// written with the unsaved edits in one transaction (SaveChanges). values
// holds each column's value by its source column; a column NOT in values
// is left out of the INSERT, so Postgres fills it (its DEFAULT, the next
// serial or identity value, or NULL): the grid shows it as DEFAULT.

export type NewRow = { id: number; values: GridValues }

export type NewRowColumn = { source: string; primaryKey: boolean; generated?: boolean }

// cloneValues is what a clone of a row starts with: each column's value as
// shown (unsaved edits included), except the key, which Postgres fills or
// you type (a copy would only clash with the row cloned), generated columns
// (Postgres alone sets them) and columns that can't be written (no source).
export function cloneValues(columns: readonly NewRowColumn[], shown: (col: number) => CellValue): GridValues {
  const values: GridValues = {}
  columns.forEach((c, j) => {
    if (!c.source || c.primaryKey || c.generated) return
    const v = shown(j)
    if (v !== undefined) values[c.source] = v
  })
  return values
}

// inserts is the new rows as the writer sends them: only the values given
// (a column left out takes its default).
export function inserts(rows: readonly NewRow[]): { values: Record<string, string | null> }[] {
  return rows.map((r) => ({
    values: Object.fromEntries(Object.entries(r.values).filter(([, v]) => v !== undefined)) as Record<string, string | null>,
  }))
}

// withNewValue is row's values with source set to value; undefined puts the
// column back to DEFAULT (left out).
export function withNewValue(row: NewRow, source: string, value: CellValue): NewRow {
  const values = { ...row.values }
  if (value === undefined) delete values[source]
  else values[source] = value
  return { ...row, values }
}

// newCellText is what a new row's cell shows: DEFAULT (left out), NULL, or
// the value.
export const newCellText = (row: NewRow, source: string): string => {
  if (!(source in row.values) || row.values[source] === undefined) return 'DEFAULT'
  const v = row.values[source]
  return v === null ? 'NULL' : v
}

// The changes bar's words for the unsaved work: "2 unsaved changes in 1 row
// · 1 new row", or just the new rows.
export function changesText(cells: number, rows: string, added: number): string {
  const edits = cells > 0 ? `${cells} unsaved change${cells === 1 ? '' : 's'} in ${rows}` : ''
  const fresh = added > 0 ? `${added} new row${added === 1 ? '' : 's'}` : ''
  return [edits, fresh].filter(Boolean).join(' · ')
}
