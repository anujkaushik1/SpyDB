// Where each table of an ER diagram goes: a layered layout, written here so
// SpyDB needs no graph library. A foreign key goes from the table that has
// it (the child) to the table it points at (the parent); parents stand to
// the left of their children, so a diagram reads from the tables everything
// points at to the tables that point at them.
//
//  1. Tables linked to each other (a component) are laid out together; the
//     tables with no key at all go in a grid after them.
//  2. Cycles (a table pointing at itself, or round a loop) are broken by
//     turning the edge that closes them round.
//  3. Columns (layers): a table goes one column right of the right-most
//     table it points at; a table nothing points at, and that points at
//     nothing in its column's way, moves right to sit just left of its
//     nearest child. A line that jumps over columns gets a waypoint in
//     each column between, so the next steps keep a lane free for it.
//  4. The order in each column: sweeps that move each table to the average
//     place of its neighbours (the barycentre heuristic), which uncrosses
//     most lines.
//  5. Heights: each table wants to be level with the middle of its
//     neighbours; the tables of a column keep their order and a gap
//     between them, and move as little as they can from where they want to
//     be (isotonic regression, pool-adjacent-violators). A few rounds, each
//     column in turn, settle it.

export type LayoutNode = { id: string; width: number; height: number }
export type LayoutEdge = { from: string; to: string } // child → parent
export type Point = { x: number; y: number }
// A line's way through a column it jumps over: level at y from x0 to x1.
export type Bend = { x0: number; x1: number; y: number }
// bends: by edgeKey(from, to), for the lines that jump over columns (left to right).
export type Layout = { positions: Map<string, Point>; bends: Map<string, Bend[]>; width: number; height: number }
type Placed = { pos: Map<string, Point>; bends: Map<string, Bend[]>; width: number; height: number }
export const edgeKey = (from: string, to: string) => `${from}\u0000${to}`

export const COLUMN_GAP = 110 // between columns: room for the lines and their ends
export const ROW_GAP = 36 // between the tables of a column
const LINE_GAP = 22 // between a line passing through a column and what is next to it
const COMPONENT_GAP = 140
const SWEEPS = 16
const ROUNDS = 10

export function layoutDiagram(nodes: LayoutNode[], edges: LayoutEdge[]): Layout {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const links = edges.filter((e) => e.from !== e.to && byId.has(e.from) && byId.has(e.to))
  const neighbours = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set()]))
  for (const e of links) {
    neighbours.get(e.from)!.add(e.to)
    neighbours.get(e.to)!.add(e.from)
  }

  // 1. Components, the largest first; the tables with no link apart.
  const seen = new Set<string>()
  const components: string[][] = []
  const alone: string[] = []
  for (const n of nodes) {
    if (seen.has(n.id)) continue
    if (neighbours.get(n.id)!.size === 0) { seen.add(n.id); alone.push(n.id); continue }
    const part: string[] = []
    const stack = [n.id]
    seen.add(n.id)
    while (stack.length > 0) {
      const id = stack.pop()!
      part.push(id)
      for (const m of neighbours.get(id)!) if (!seen.has(m)) { seen.add(m); stack.push(m) }
    }
    components.push(part)
  }
  components.sort((a, b) => b.length - a.length)

  const placed: Placed[] = []
  for (const ids of components) placed.push(layoutComponent(ids, links, byId))
  if (alone.length > 0) placed.push(gridOf(alone, byId, placed))

  // Components side by side in rows, about as wide as they are tall in all.
  const area = placed.reduce((sum, p) => sum + (p.width + COMPONENT_GAP) * (p.height + COMPONENT_GAP), 0)
  const rowWidth = Math.max(...placed.map((p) => p.width), Math.sqrt(area) * 1.5)
  const positions = new Map<string, Point>()
  const bends = new Map<string, Bend[]>()
  let x = 0, y = 0, rowHeight = 0, width = 0
  for (const p of placed) {
    if (x > 0 && x + p.width > rowWidth) { x = 0; y += rowHeight + COMPONENT_GAP; rowHeight = 0 }
    for (const [id, at] of p.pos) positions.set(id, { x: at.x + x, y: at.y + y })
    for (const [key, list] of p.bends) bends.set(key, list.map((b) => ({ x0: b.x0 + x, x1: b.x1 + x, y: b.y + y })))
    x += p.width + COMPONENT_GAP
    width = Math.max(width, x - COMPONENT_GAP)
    rowHeight = Math.max(rowHeight, p.height)
  }
  return { positions, bends, width, height: y + rowHeight }
}

function layoutComponent(ids: string[], allEdges: LayoutEdge[], byId: Map<string, LayoutNode>): Placed {
  const inside = new Set(ids)
  // Each edge once (two keys between the same tables are one line for the layout).
  const unique = new Map<string, LayoutEdge>()
  for (const e of allEdges) if (inside.has(e.from) && inside.has(e.to)) unique.set(edgeKey(e.from, e.to), e)

  // 2. Break cycles: a depth-first walk turns round each edge back to a table on its path.
  const parents = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]))
  const children = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]))
  const origin = new Map<string, string>() // the edge kept (child, parent) → the key it was drawn from
  const outOf = new Map<string, string[]>(ids.map((id) => [id, []]))
  for (const e of unique.values()) outOf.get(e.from)!.push(e.to)
  const state = new Map<string, 1 | 2>() // 1: on the path, 2: done
  const order = [...ids].sort((a, b) => outOf.get(a)!.length - outOf.get(b)!.length || a.localeCompare(b))
  const addEdge = (child: string, parent: string, from: string, to: string) => {
    if (child === parent || parents.get(child)!.has(parent) || children.get(child)!.has(parent)) return
    parents.get(child)!.add(parent)
    children.get(parent)!.add(child)
    origin.set(edgeKey(child, parent), edgeKey(from, to))
  }
  for (const start of order) {
    if (state.has(start)) continue
    const stack: { id: string; i: number }[] = [{ id: start, i: 0 }]
    state.set(start, 1)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const next = outOf.get(top.id)!
      if (top.i >= next.length) { state.set(top.id, 2); stack.pop(); continue }
      const to = next[top.i++]
      if (state.get(to) === 1) addEdge(to, top.id, top.id, to) // closes a cycle: turned round
      else {
        addEdge(top.id, to, top.id, to)
        if (!state.has(to)) { state.set(to, 1); stack.push({ id: to, i: 0 }) }
      }
    }
  }

  // 3. Columns: longest path from the tables that point at nothing.
  const layer = new Map<string, number>()
  const layerOf = (id: string): number => {
    const known = layer.get(id)
    if (known !== undefined) return known
    layer.set(id, 0) // no cycles are left; this only guards
    let l = 0
    for (const p of parents.get(id)!) l = Math.max(l, layerOf(p) + 1)
    layer.set(id, l)
    return l
  }
  for (const id of ids) layerOf(id)
  // A parent that points at nothing moves right, next to its nearest child.
  for (let pass = 0; pass < 2; pass++) {
    for (const id of ids) {
      if (parents.get(id)!.size > 0 || children.get(id)!.size === 0) continue
      const nearest = Math.min(...[...children.get(id)!].map((c) => layer.get(c)!))
      if (nearest - 1 > layer.get(id)!) layer.set(id, nearest - 1)
    }
  }

  // A line that jumps over columns gets a waypoint (a "dummy", no size) in
  // each column between, so the order and heights below make room for it:
  // the line then runs between the tables, not behind them.
  const up = new Map<string, string[]>() // the graph with the waypoints: node → its parents
  const down = new Map<string, string[]>()
  const chains = new Map<string, string[]>() // the drawn key → its waypoints, left to right
  for (const id of ids) { up.set(id, []); down.set(id, []) }
  let dummies = 0
  for (const [child, ps] of parents) for (const parent of ps) {
    const from = layer.get(parent)!, to = layer.get(child)!
    let prev = parent
    const chain: string[] = []
    for (let l = from + 1; l < to; l++) {
      const d = `\u0001${dummies++}`
      layer.set(d, l); up.set(d, [prev]); down.set(d, [])
      down.get(prev)!.push(d)
      chain.push(d)
      prev = d
    }
    up.get(child)!.push(prev)
    down.get(prev)!.push(child)
    if (chain.length > 0) chains.set(origin.get(edgeKey(child, parent))!, chain)
  }
  const isDummy = (id: string) => id.charCodeAt(0) === 1
  const heightOf = (id: string) => (isDummy(id) ? 0 : byId.get(id)!.height)
  const all = [...up.keys()]

  const columnCount = Math.max(...ids.map((id) => layer.get(id)!)) + 1
  const columns: string[][] = Array.from({ length: columnCount }, () => [])
  // First order: as a breadth-first walk from the most linked table meets them.
  const linked = (id: string) => [...up.get(id)!, ...down.get(id)!]
  const hub = [...ids].sort((a, b) => linked(b).length - linked(a).length || a.localeCompare(b))[0]
  const visited = new Set([hub])
  const queue = [hub]
  for (let qi = 0; qi < queue.length; qi++) {
    const id = queue[qi]
    columns[layer.get(id)!].push(id)
    const next = linked(id).sort()
    for (const m of next) if (!visited.has(m)) { visited.add(m); queue.push(m) }
  }

  // 4. Order within each column: barycentre sweeps over the neighbours in the columns either side.
  const rank = new Map<string, number>()
  columns.forEach((col) => col.forEach((id, i) => rank.set(id, col.length > 1 ? i / (col.length - 1) : 0.5)))
  let best = columns.map((c) => [...c])
  let bestCrossings = crossings(columns, up)
  for (let sweep = 0; sweep < SWEEPS && bestCrossings > 0; sweep++) {
    const forward = sweep % 2 === 0
    for (let k = 0; k < columnCount; k++) {
      const c = forward ? k : columnCount - 1 - k
      const col = columns[c]
      const centre = new Map<string, number>()
      for (const id of col) {
        // Sweeping right, a table looks at the column before; left, at the one after; both when it has no such neighbour.
        const side = forward ? up.get(id)! : down.get(id)!
        const near = side.length > 0 ? side : linked(id)
        centre.set(id, near.length > 0 ? near.reduce((sum, m) => sum + rank.get(m)!, 0) / near.length : rank.get(id)!)
      }
      col.sort((a, b) => centre.get(a)! - centre.get(b)! || rank.get(a)! - rank.get(b)!)
      col.forEach((id, i) => rank.set(id, col.length > 1 ? i / (col.length - 1) : 0.5))
    }
    const now = crossings(columns, up)
    if (now < bestCrossings) { bestCrossings = now; best = columns.map((col) => [...col]) }
  }
  best.forEach((col, c) => { columns[c] = col })

  // Columns' x: each as wide as its widest table.
  const columnX: number[] = []
  const columnW: number[] = []
  let x = 0
  for (const col of columns) {
    const w = Math.max(0, ...col.filter((id) => !isDummy(id)).map((id) => byId.get(id)!.width))
    columnX.push(x); columnW.push(w)
    x += w + COLUMN_GAP
  }

  // 5. Heights: stacked first, then each pulled level with its neighbours.
  // Two tables keep ROW_GAP apart; a line keeps LINE_GAP from what is next to it.
  const gap = (a: string, b: string) => (isDummy(a) || isDummy(b) ? LINE_GAP : ROW_GAP)
  const sizesOf = (col: string[]) => col.map((id, i) => heightOf(id) + (i + 1 < col.length ? gap(id, col[i + 1]) : 0))
  const y = new Map<string, number>()
  for (const col of columns) {
    const sizes = sizesOf(col)
    let at = 0
    col.forEach((id, i) => { y.set(id, at); at += sizes[i] })
  }
  const middle = (id: string) => y.get(id)! + heightOf(id) / 2
  for (let round = 0; round < ROUNDS; round++) {
    const forward = round % 2 === 0
    for (let k = 0; k < columnCount; k++) {
      const c = forward ? k : columnCount - 1 - k
      const col = columns[c]
      const wanted = col.map((id) => {
        const near = linked(id)
        if (near.length === 0) return y.get(id)!
        const avg = near.reduce((sum, m) => sum + middle(m), 0) / near.length
        return avg - heightOf(id) / 2
      })
      const settled = keepOrder(wanted, sizesOf(col))
      col.forEach((id, i) => y.set(id, settled[i]))
    }
  }

  const top = Math.min(...all.map((id) => y.get(id)!))
  const pos = new Map<string, Point>()
  let width = 0, height = 0
  columns.forEach((col, c) => col.forEach((id) => {
    if (isDummy(id)) { height = Math.max(height, y.get(id)! - top); return }
    const n = byId.get(id)!
    const at = { x: columnX[c], y: Math.round(y.get(id)! - top) }
    pos.set(id, at)
    width = Math.max(width, at.x + n.width)
    height = Math.max(height, at.y + n.height)
  }))
  const bends = new Map<string, Bend[]>()
  for (const [key, chain] of chains) {
    bends.set(key, chain.map((d) => { const l = layer.get(d)!; return { x0: columnX[l], x1: columnX[l] + columnW[l], y: Math.round(y.get(d)! - top) } }))
  }
  return { pos, bends, width, height }
}

// The tables with no key: a grid, row by row, about as wide as the diagram.
function gridOf(ids: string[], byId: Map<string, LayoutNode>, before: { width: number }[]): Placed {
  const widest = Math.max(...ids.map((id) => byId.get(id)!.width))
  const across = Math.max(2, Math.min(ids.length, Math.round(Math.max(Math.sqrt(ids.length * 1.6), ...before.map((b) => b.width / (widest + ROW_GAP * 2))))))
  const pos = new Map<string, Point>()
  let width = 0, height = 0, y = 0
  for (let start = 0; start < ids.length; start += across) {
    const row = ids.slice(start, start + across)
    let x = 0, tallest = 0
    for (const id of row) {
      const n = byId.get(id)!
      pos.set(id, { x, y })
      x += widest + ROW_GAP * 2
      tallest = Math.max(tallest, n.height)
      width = Math.max(width, x - ROW_GAP * 2)
    }
    y += tallest + ROW_GAP * 2
    height = y - ROW_GAP * 2
  }
  return { pos, bends: new Map(), width, height }
}

// keepOrder: the y of each table of a column, as near the ones wanted as
// they can be while each stays below the one before by its height and the
// gap (sizes[i]). With z[i] = y[i] − (the sizes before i) the gaps become
// z non-decreasing, and the nearest such z (least squares) is the isotonic
// regression of the wanted z: pool adjacent violators.
export function keepOrder(wanted: number[], sizes: number[]): number[] {
  const offset: number[] = []
  let sum = 0
  for (const s of sizes) { offset.push(sum); sum += s }
  const blocks: { value: number; count: number }[] = []
  wanted.forEach((w, i) => {
    blocks.push({ value: w - offset[i], count: 1 })
    while (blocks.length > 1 && blocks[blocks.length - 2].value > blocks[blocks.length - 1].value) {
      const b = blocks.pop()!
      const a = blocks.pop()!
      const count = a.count + b.count
      blocks.push({ value: (a.value * a.count + b.value * b.count) / count, count })
    }
  })
  const out: number[] = []
  for (const b of blocks) for (let k = 0; k < b.count; k++) out.push(b.value + offset[out.length])
  return out
}

// How many pairs of lines between neighbouring columns cross: the order's
// score. With the waypoints every edge joins neighbouring columns.
function crossings(columns: string[][], up: Map<string, string[]>): number {
  const at = new Map<string, number>()
  columns.forEach((col) => col.forEach((id, i) => at.set(id, i)))
  let total = 0
  for (let c = 1; c < columns.length; c++) {
    const pairs: [number, number][] = []
    for (const child of columns[c]) for (const p of up.get(child)!) pairs.push([at.get(p)!, at.get(child)!])
    for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
      const [a1, b1] = pairs[i], [a2, b2] = pairs[j]
      if ((a1 - a2) * (b1 - b2) < 0) total++
    }
  }
  return total
}
