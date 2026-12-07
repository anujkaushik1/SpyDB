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
