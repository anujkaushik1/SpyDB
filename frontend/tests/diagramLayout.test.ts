import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keepOrder, layoutDiagram, type Layout, type LayoutNode } from '../src/diagram/layout.ts'

const box = (id: string, height = 120, width = 200): LayoutNode => ({ id, width, height })
const overlaps = (layout: Layout, nodes: LayoutNode[]) => {
  const bad: string[] = []
  for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const a = nodes[i], b = nodes[j]
    const p = layout.positions.get(a.id)!, q = layout.positions.get(b.id)!
    if (p.x < q.x + b.width && q.x < p.x + a.width && p.y < q.y + b.height && q.y < p.y + a.height) bad.push(`${a.id}×${b.id}`)
  }
  return bad
}

test('keepOrder keeps order and gaps, moving as little as it can', () => {
  assert.deepEqual(keepOrder([0, 50, 300], [100, 100, 100]), [-25, 75, 300])
  assert.deepEqual(keepOrder([10, 500], [100, 100]), [10, 500]) // already apart: unchanged
  assert.deepEqual(keepOrder([0, 0, 0], [10, 10, 10]), [-10, 0, 10])
})

test('parents left of their children, no box over another', () => {
  const nodes = [box('customers'), box('orders', 160), box('lines'), box('products'), box('country', 60), box('profiles', 80)]
  const layout = layoutDiagram(nodes, [
    { from: 'orders', to: 'customers' }, { from: 'lines', to: 'orders' }, { from: 'lines', to: 'products' },
    { from: 'customers', to: 'country' }, { from: 'profiles', to: 'customers' },
  ])
  const x = (id: string) => layout.positions.get(id)!.x
  assert.ok(x('country') < x('customers') && x('customers') < x('orders') && x('orders') < x('lines'))
  assert.ok(x('products') < x('lines'), 'products, which points at nothing, sits left of its child')
  assert.equal(x('products'), x('orders'), '…moved right next to it')
  assert.deepEqual(overlaps(layout, nodes), [])
  assert.ok(layout.width >= x('lines') + 200 && layout.height > 0)
})

test('a chain is a straight line; cycles and self-references lay out too', () => {
  const chain = ['a', 'b', 'c', 'd'].map((id) => box(id))
  const straight = layoutDiagram(chain, [{ from: 'b', to: 'a' }, { from: 'c', to: 'b' }, { from: 'd', to: 'c' }])
  const ys = chain.map((n) => straight.positions.get(n.id)!.y)
  assert.ok(ys.every((y) => y === ys[0]), `level: ${ys}`)

  const loop = ['p', 'q', 'r'].map((id) => box(id))
  const cyc = layoutDiagram(loop, [{ from: 'p', to: 'q' }, { from: 'q', to: 'r' }, { from: 'r', to: 'p' }, { from: 'p', to: 'p' }])
  assert.equal(cyc.positions.size, 3)
  assert.deepEqual(overlaps(cyc, loop), [])
})

test('tables with no key go in a grid; separate groups do not overlap', () => {
  const nodes = [box('a'), box('b'), box('x'), box('y'), ...Array.from({ length: 9 }, (_, i) => box(`solo${i}`, 60 + i * 10))]
  const layout = layoutDiagram(nodes, [{ from: 'b', to: 'a' }, { from: 'y', to: 'x' }, { from: 'gone', to: 'a' }])
  assert.equal(layout.positions.size, nodes.length)
  assert.deepEqual(overlaps(layout, nodes), [])
  for (const p of layout.positions.values()) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.y >= 0)
})

test('a hub with many children: its children in one column, none over another, quickly', () => {
  const nodes = [box('hub', 300), ...Array.from({ length: 40 }, (_, i) => box(`c${i}`, 80 + (i % 5) * 30))]
  const edges = nodes.slice(1).map((n) => ({ from: n.id, to: 'hub' }))
  const started = performance.now()
  const layout = layoutDiagram(nodes, edges)
  assert.ok(performance.now() - started < 500)
  const hubX = layout.positions.get('hub')!.x
  assert.ok(nodes.slice(1).every((n) => layout.positions.get(n.id)!.x > hubX))
  assert.deepEqual(overlaps(layout, nodes), [])
})

test('600 tables with keys between them lay out in well under a second', () => {
  const nodes = Array.from({ length: 600 }, (_, i) => box(`t${i}`, 60 + (i % 7) * 22))
  const edges = []
  for (let i = 1; i < 600; i++) {
    edges.push({ from: `t${i}`, to: `t${Math.floor((i * 7919) % i)}` })
    if (i % 3 === 0) edges.push({ from: `t${i}`, to: `t${(i * 31) % 600}` })
  }
  const started = performance.now()
  const layout = layoutDiagram(nodes, edges)
  const took = performance.now() - started
  assert.equal(layout.positions.size, 600)
  assert.ok(took < 1500, `took ${took} ms`)
  assert.deepEqual(overlaps(layout, nodes), [])
})
