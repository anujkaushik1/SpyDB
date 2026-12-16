// The ER diagram's boxes and lines, from what Go read (postgres.Diagram):
// each table's box with the rows the detail level shows and its size, each
// foreign key's line from the row of its column to the row it points at.
// Pure: DiagramTab.tsx draws it, the tests check it.
import type { Diagram, DiagramColumn, DiagramLink, DiagramTable } from '../../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { Bend, Point } from './layout'

export type Level = 'all' | 'keys' | 'names' // every column; the key columns; the names alone
export const LEVELS: { id: Level; label: string; title: string }[] = [
  { id: 'all', label: 'Columns', title: 'Every column, with its type' },
  { id: 'keys', label: 'Keys', title: 'Only the key columns: primary, foreign and unique' },
  { id: 'names', label: 'Names', title: 'Only the table names' },
]

export const HEADER = 44 // a box's title bar
export const ROW = 24 // one column's line
export const MORE = 24 // the "+ 12 more" line
export const PAD = 12 // inside a box, left and right
export const ICON = 30 // a row's key badge (PK, FK, UQ) and the gap after it
export const MIN_WIDTH = 200
export const MAX_WIDTH = 380

// Measures text: (text, font) → width in px. A canvas in the window; a stub in the tests.
export type Measure = (text: string, font: 'title' | 'name' | 'type' | 'small') => number

export type Box = {
  id: string // schema.name
  table: DiagramTable
  rows: DiagramColumn[] // shown
  hidden: number // columns not shown (the level leaves them out)
  more: boolean // a "+ 12 more columns" line under the rows (not with names only)
  width: number
  height: number
  rowOf: Map<string, number> // column name → its row, for shown columns
}

export type Line = {
  id: string
  link: DiagramLink
  from: string // the child box (the one with the key)
  to: string // the parent box
  fromRow: number // -1: the column isn't shown, the line starts at the title
  toRow: number
}

export const tableId = (schema: string, name: string) => `${schema}.${name}`

const isKey = (c: DiagramColumn) => c.primaryKey || c.foreign || c.unique

export function buildBoxes(d: Diagram, level: Level, measure: Measure): Box[] {
  const multiSchema = (d.schemas ?? []).length > 1
  return (d.tables ?? []).map((t) => {
    const columns = t.columns ?? []
    const rows = level === 'all' ? columns : level === 'keys' ? columns.filter(isKey) : []
    const hidden = columns.length - rows.length
    const title = measure(t.name, 'title') + (t.outside || multiSchema ? measure(t.schema, 'small') + 10 : 0)
    const badge = t.estimatedRows != null && t.estimatedRows > 0 ? measure(`~${compact(t.estimatedRows)}`, 'small') + 22 : 0
    let width = title + badge + PAD * 2 + 26 // the kind's mark
    for (const c of rows) width = Math.max(width, PAD * 2 + ICON + measure(c.name, 'name') + 20 + measure(c.type, 'type'))
    width = Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)))
    const more = hidden > 0 && level !== 'names'
    const height = level === 'names' ? HEADER : HEADER + rows.length * ROW + (more ? MORE : 0) + (rows.length > 0 || more ? 6 : 0)
    return { id: tableId(t.schema, t.name), table: t, rows, hidden, more, width, height, rowOf: new Map(rows.map((c, i) => [c.name, i])) }
  })
}

export function buildLines(d: Diagram, boxes: Box[]): Line[] {
  const byId = new Map(boxes.map((b) => [b.id, b]))
  const lines: Line[] = []
  for (const link of d.links ?? []) {
    const from = byId.get(tableId(link.fromSchema, link.fromTable))
    const to = byId.get(tableId(link.toSchema, link.toTable))
    if (!from || !to) continue
    lines.push({
      id: `${from.id}|${link.name}`, link, from: from.id, to: to.id,
      fromRow: from.rowOf.get(link.fromColumns?.[0] ?? '') ?? -1,
      toRow: to.rowOf.get(link.toColumns?.[0] ?? '') ?? -1,
    })
  }
  return lines
}

// The y of a row's middle in a box at y (the title's middle for -1).
export const rowY = (box: Box, at: Point, row: number) => at.y + (row < 0 ? HEADER / 2 : HEADER + row * ROW + ROW / 2)

export type Route = {
  d: string // the SVG path
  start: Point; startDir: 1 | -1 // at the child: which way the line leaves (+1 right, −1 left)
  end: Point; endDir: 1 | -1 // at the parent: which way it arrives from
  mid: Point // for a label
}

// A line's path: out of the side of the child's box facing the parent, into
// the side of the parent's facing it, as a curve that leaves and arrives
// level. Boxes one above the other (overlapping across): out of both right
// sides, round. A table pointing at itself: a loop on its right.
export function route(from: Box, fromAt: Point, fromRow: number, to: Box, toAt: Point, toRow: number): Route {
  const y1 = rowY(from, fromAt, fromRow)
  const y2 = rowY(to, toAt, toRow)
  if (from.id === to.id) {
    const x = fromAt.x + from.width
    const reach = 46
    const d = `M ${x} ${y1} C ${x + reach} ${y1}, ${x + reach} ${y2}, ${x} ${y2}`
    return { d, start: { x, y: y1 }, startDir: 1, end: { x, y: y2 }, endDir: 1, mid: { x: x + reach * 0.75, y: (y1 + y2) / 2 } }
  }
  const fromRight = fromAt.x + from.width, toRight = toAt.x + to.width
  let x1: number, x2: number, dir1: 1 | -1, dir2: 1 | -1
  if (fromRight + 24 <= toAt.x) { x1 = fromRight; dir1 = 1; x2 = toAt.x; dir2 = -1 }
  else if (toRight + 24 <= fromAt.x) { x1 = fromAt.x; dir1 = -1; x2 = toRight; dir2 = 1 }
  else { x1 = fromRight; dir1 = 1; x2 = toRight; dir2 = 1 } // one above the other
  let c1: number, c2: number
  if (dir1 === dir2) { // round the right of both
    const out = Math.max(x1, x2) + Math.max(60, Math.abs(y2 - y1) * 0.22)
    c1 = out; c2 = out
  } else {
    const pull = Math.max(40, Math.min(Math.abs(x2 - x1) * 0.5, 220))
    c1 = x1 + dir1 * pull; c2 = x2 + dir2 * pull
  }
  const d = `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`
  // The curve's middle (t = ½ of a cubic Bézier).
  const mid = { x: (x1 + 3 * c1 + 3 * c2 + x2) / 8, y: (y1 + y2) / 2 }
  return { d, start: { x: x1, y: y1 }, startDir: dir1, end: { x: x2, y: y2 }, endDir: dir2, mid }
}

// A line that jumps over columns, through the lanes the layout kept free
// (bends, left to right): out of the right side of the left box, level
// through each lane, into the left side of the right box, curving between.
// null when the boxes are no longer where the lanes were made for (moved),
// so the caller draws the plain route.
export function routeThrough(from: Box, fromAt: Point, fromRow: number, to: Box, toAt: Point, toRow: number, bends: Bend[]): Route | null {
  if (bends.length === 0 || from.id === to.id) return null
  const fromLeft = fromAt.x < toAt.x
  const [l, lAt, lRow, r, rAt, rRow] = fromLeft ? [from, fromAt, fromRow, to, toAt, toRow] as const : [to, toAt, toRow, from, fromAt, fromRow] as const
  const xL = lAt.x + l.width, yL = rowY(l, lAt, lRow)
  const xR = rAt.x, yR = rowY(r, rAt, rRow)
  if (xL + 16 > bends[0].x0 || bends[bends.length - 1].x1 + 16 > xR) return null
  const curve = (x1: number, y1: number, x2: number, y2: number) => {
    const pull = Math.max(16, (x2 - x1) * 0.5)
    return ` C ${x1 + pull} ${y1}, ${x2 - pull} ${y2}, ${x2} ${y2}`
  }
  let d = `M ${xL} ${yL}`
  let x = xL, y = yL
  for (const b of bends) {
    d += curve(x, y, b.x0, b.y) + ` H ${b.x1}`
    x = b.x1; y = b.y
  }
  d += curve(x, y, xR, yR)
  const m = bends[Math.floor(bends.length / 2)]
  const left = { x: xL, y: yL }, right = { x: xR, y: yR }
  return fromLeft
    ? { d, start: left, startDir: 1, end: right, endDir: -1, mid: { x: (m.x0 + m.x1) / 2, y: m.y } }
    : { d, start: right, startDir: -1, end: left, endDir: 1, mid: { x: (m.x0 + m.x1) / 2, y: m.y } }
}

// The marks at a line's ends (crow's foot notation), as SVG paths drawn
// out from the box at p, the line leaving the box towards dir.
//  child end: "many" (a crow's foot), or "one" (a bar) for a one-to-one key;
//  parent end: "exactly one" (two bars), or "zero or one" (a bar and a ring)
//  when the key's columns may be NULL.
export function childEnd(p: Point, dir: 1 | -1, unique: boolean): string {
  const x = p.x, y = p.y
  if (unique) return `M ${x + dir * 12} ${y - 7} L ${x + dir * 12} ${y + 7}`
  return `M ${x + dir * 14} ${y} L ${x} ${y - 7} M ${x + dir * 14} ${y} L ${x} ${y + 7} M ${x + dir * 14} ${y} L ${x} ${y}`
}
export function parentEnd(p: Point, dir: 1 | -1, optional: boolean): { bars: string; ring: Point | null } {
  const x = p.x, y = p.y
  if (optional) return { bars: `M ${x + dir * 8} ${y - 7} L ${x + dir * 8} ${y + 7}`, ring: { x: x + dir * 19, y } }
  return { bars: `M ${x + dir * 8} ${y - 7} L ${x + dir * 8} ${y + 7} M ${x + dir * 14} ${y - 7} L ${x + dir * 14} ${y + 7}`, ring: null }
}

// Fits text in width px, cut with … when it doesn't.
export function fit(text: string, width: number, measure: (t: string) => number): string {
  if (measure(text) <= width) return text
  let lo = 0, hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (measure(text.slice(0, mid) + '…') <= width) lo = mid
    else hi = mid - 1
  }
  return lo > 0 ? text.slice(0, lo) + '…' : '…'
}

export function compact(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, '')}k`
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, '')}M`
  return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B`
}

// A link in words, for its tooltip: orders.customer_id → customers.id · many to one · ON DELETE CASCADE.
export function linkText(l: DiagramLink): string {
  const cols = (c: string[] | null | undefined) => (c ?? []).join(', ')
  const kind = l.unique ? 'one to one' : 'many to one'
  return `${l.fromTable}.${cols(l.fromColumns)} → ${l.toTable}.${cols(l.toColumns)} · ${kind}${l.nullable ? ' (optional)' : ''}${l.onDelete ? ` · ON DELETE ${l.onDelete}` : ''}`
}

// The groups' colours: each set of linked tables gets one, the lone tables none.
export const GROUP_COLOURS = ['#7aa2f7', '#e2b65f', '#79cfc0', '#c4a7e7', '#f19bd0', '#9ece6a', '#ff9e64', '#7dcfff', '#e78284', '#a6d189']
export function groupsOf(boxes: Box[], lines: Line[]): Map<string, number> {
  const parent = new Map(boxes.map((b) => [b.id, b.id]))
  const find = (x: string): string => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x)!)!); x = parent.get(x)! } return x }
  for (const l of lines) parent.set(find(l.from), find(l.to))
  const size = new Map<string, number>()
  for (const b of boxes) size.set(find(b.id), (size.get(find(b.id)) ?? 0) + 1)
  const roots = [...size.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([r]) => r)
  const index = new Map(roots.map((r, i) => [r, i]))
  const out = new Map<string, number>()
  for (const b of boxes) { const i = index.get(find(b.id)); if (i !== undefined) out.set(b.id, i) }
  return out
}

// The tables a box links to (both ways), for the highlight on hover.
export function neighboursOf(id: string, lines: Line[]): Set<string> {
  const out = new Set([id])
  for (const l of lines) {
    if (l.from === id) out.add(l.to)
    if (l.to === id) out.add(l.from)
  }
  return out
}
