import type { TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { FieldOption } from './FieldPicker'

// Compare: two tables side by side in one tab, each with its own filters,
// sort, pages, edits and SQL. The left starts as the tab it came from, the
// right as the same table; either side can show another table.

export type Side = 'left' | 'right'
export const SIDES: readonly Side[] = ['left', 'right']
export const sideLabel = (side: Side) => (side === 'left' ? 'Left' : 'Right')

// The tab's name and tooltip: the two tables, left first.
export const compareTitle = (left: TableInfo, right: TableInfo) => `${left.name} ⇄ ${right.name}`
export const compareTooltip = (left: TableInfo, right: TableInfo) => `Compare ${left.qualifiedName} (left) with ${right.qualifiedName} (right)`

// tableOptions is what a side's table picker lists: every table and view by
// its qualified name (two schemas can have the same table name), grouped by
// schema, the side's own table first when the list doesn't have it (not
// loaded yet, or dropped since).
export function tableOptions(tables: readonly TableInfo[], current: TableInfo): FieldOption[] {
  const all = tables.some((t) => t.qualifiedName === current.qualifiedName) ? tables : [current, ...tables]
  return all.map((t) => ({ name: t.qualifiedName, note: t.kind !== 'table' ? t.kind : undefined, group: t.schema || undefined }))
}

// pickTable is the table to show on a side for a choice in its picker, or
// null when there's nothing to do: an unknown name, or the table it shows.
export function pickTable(tables: readonly TableInfo[], current: TableInfo, name: string): TableInfo | null {
  if (name === current.qualifiedName) return null
  return tables.find((t) => t.qualifiedName === name) ?? null
}

// The left side's share of the width: 20% to 80%, half to start with.
export const SPLIT_MIN = 0.2
export const SPLIT_MAX = 0.8
export const SPLIT_START = 0.5
export const clampSplit = (x: number) => (Number.isFinite(x) ? Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, x)) : SPLIT_START)

// splitAfterDrag is the share after the divider moved dx pixels in a
// width-pixel-wide tab, from where it started.
export const splitAfterDrag = (start: number, dx: number, width: number) => clampSplit(width > 0 ? start + dx / width : start)

// splitForKey is the share after a key on the focused divider: ← → move it
// 5%, Home and End to the limits, Enter halves; other keys: null.
export function splitForKey(split: number, key: string): number | null {
  switch (key) {
    case 'ArrowLeft': return clampSplit(Math.round((split - 0.05) * 100) / 100)
    case 'ArrowRight': return clampSplit(Math.round((split + 0.05) * 100) / 100)
    case 'Home': return SPLIT_MIN
    case 'End': return SPLIT_MAX
    case 'Enter': return SPLIT_START
    default: return null
  }
}

// withSide is the compare's two tables after `side` changed to `table`.
export const withSide = (pair: { left: TableInfo; right: TableInfo }, side: Side, table: TableInfo) =>
  side === 'left' ? { left: table, right: pair.right } : { left: pair.left, right: table }

// Unsaved edits on either side make the tab unsaved.
export type Dirty = Record<Side, boolean>
export const NOTHING_DIRTY: Dirty = { left: false, right: false }
export const anyDirty = (d: Dirty) => d.left || d.right

// ----- Differences: which rows of one side have no match on the other, and
// which cells of a matched row differ. Only the rows each side has loaded
// are compared (a row not loaded counts as missing): the summary says so.

export type CellText = string | null | undefined

// What a side shows: its column names, the columns that find a row (its
// key), and its rows' values as loaded.
export type SideView = { columns: string[]; keyNames: string[]; rows: CellText[][] }

export type RowMark = 'only' | 'changed'
// One side's marks: rows by index; changed cells as "row-column" (the
// column's index on that side).
export type SideMarks = { rows: Map<number, RowMark>; cells: Set<string> }

export type Differences = {
  left: SideMarks
  right: SideMarks
  matchBy: string[] // the columns rows are matched by
  byKey: boolean // matched by a key (else by every column both have)
  changed: number // matched rows with a cell that differs
  onlyLeft: number
  onlyRight: number
  same: number
}

// matchColumns is how rows are paired: the left's key if the right has
// those columns, else the right's key if the left has them; with neither,
// every column both sides have (a row then matches an identical row).
export function matchColumns(left: SideView, right: SideView): { names: string[]; byKey: boolean } {
  const usable = (key: string[], other: string[], own: string[]) => key.length > 0 && key.every((k) => own.includes(k) && other.includes(k))
  if (usable(left.keyNames, right.columns, left.columns)) return { names: left.keyNames, byKey: true }
  if (usable(right.keyNames, left.columns, right.columns)) return { names: right.keyNames, byKey: true }
  return { names: left.columns.filter((c) => right.columns.includes(c)), byKey: false }
}

// diffSides compares the rows two sides have loaded.
export function diffSides(left: SideView, right: SideView): Differences {
  const { names, byKey } = matchColumns(left, right)
  const common = left.columns.filter((c) => right.columns.includes(c))
  const lIdx = (name: string) => left.columns.indexOf(name)
  const rIdx = (name: string) => right.columns.indexOf(name)
  const keyOf = (row: CellText[], idx: (n: string) => number) => JSON.stringify(names.map((n) => row[idx(n)] ?? null))
  const marks = (): SideMarks => ({ rows: new Map(), cells: new Set() })
  const out: Differences = { left: marks(), right: marks(), matchBy: names, byKey, changed: 0, onlyLeft: 0, onlyRight: 0, same: 0 }
  if (names.length === 0) {
    left.rows.forEach((_, i) => out.left.rows.set(i, 'only'))
    right.rows.forEach((_, i) => out.right.rows.set(i, 'only'))
    out.onlyLeft = left.rows.length
    out.onlyRight = right.rows.length
    return out
  }
  // The right's rows by key; a key may repeat (rows without a key): each left row takes the next one.
  const rightByKey = new Map<string, number[]>()
  right.rows.forEach((row, i) => {
    const k = keyOf(row, rIdx)
    rightByKey.set(k, [...(rightByKey.get(k) ?? []), i])
  })
  const matched = new Set<number>()
  left.rows.forEach((row, i) => {
    const candidates = rightByKey.get(keyOf(row, lIdx))
    const j = candidates?.find((c) => !matched.has(c))
    if (j === undefined) {
      out.left.rows.set(i, 'only')
      out.onlyLeft++
      return
    }
    matched.add(j)
    const other = right.rows[j]
    const differing = common.filter((name) => (row[lIdx(name)] ?? null) !== (other[rIdx(name)] ?? null))
    if (differing.length === 0) {
      out.same++
      return
    }
    out.changed++
    out.left.rows.set(i, 'changed')
    out.right.rows.set(j, 'changed')
    for (const name of differing) {
      out.left.cells.add(`${i}-${lIdx(name)}`)
      out.right.cells.add(`${j}-${rIdx(name)}`)
    }
  })
  right.rows.forEach((_, j) => {
    if (!matched.has(j)) {
      out.right.rows.set(j, 'only')
      out.onlyRight++
    }
  })
  return out
}

// differencesText is the summary: "2 differ · 1 only on the left · 3 the
// same (the rows loaded on both sides, matched by id)".
export function differencesText(d: Differences, loaded: { left: number; right: number }): string {
  if (d.matchBy.length === 0) return 'The two sides have no column in common to compare by.'
  const parts = [
    `${d.changed} differ${d.changed === 1 ? 's' : ''}`,
    `${d.onlyLeft} only on the left`,
    `${d.onlyRight} only on the right`,
    `${d.same} the same`,
  ]
  const how = d.byKey ? `matched by ${d.matchBy.join(', ')}` : 'matched by every column both have'
  return `${parts.join(' · ')} (the ${loaded.left} + ${loaded.right} rows loaded, ${how})`
}
