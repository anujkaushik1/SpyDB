import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Diagram, DiagramColumn, DiagramLink, DiagramTable } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { edgeKey, layoutDiagram } from '../src/diagram/layout.ts'
import {
  buildBoxes, buildLines, childEnd, compact, fit, groupsOf, HEADER, linkText, MAX_WIDTH, MIN_WIDTH, neighboursOf, parentEnd, route, routeThrough, ROW, rowY,
  type Measure,
} from '../src/diagram/model.ts'

// 7 px a letter: enough to check widths without a canvas.
const measure: Measure = (text) => text.length * 7
const col = (name: string, extra: Partial<DiagramColumn> = {}): DiagramColumn =>
  ({ name, type: 'bigint', nullable: false, primaryKey: false, unique: false, foreign: false, comment: '', ...extra })
const table = (name: string, columns: DiagramColumn[], extra: Partial<DiagramTable> = {}): DiagramTable =>
  ({ schema: 'shop', name, kind: 'table', qualifiedName: `shop.${name}`, estimatedRows: null, comment: '', outside: false, columns, ...extra })
const link = (name: string, from: string, fromCols: string[], to: string, toCols: string[], extra: Partial<DiagramLink> = {}): DiagramLink =>
  ({ name, fromSchema: 'shop', fromTable: from, fromColumns: fromCols, toSchema: 'shop', toTable: to, toColumns: toCols, nullable: false, unique: false, onDelete: '', ...extra })

const diagram: Diagram = {
  schemas: ['shop'],
  leftOut: 0,
  tables: [
    table('customers', [col('id', { primaryKey: true }), col('email', { type: 'text', unique: true }), col('note', { type: 'text', nullable: true })], { estimatedRows: 1200 }),
    table('orders', [col('id', { primaryKey: true }), col('customer_id', { foreign: true }), col('total', { type: 'numeric(12,2)' })], { estimatedRows: 0 }),
    table('lines', [col('order_id', { primaryKey: true, foreign: true }), col('n', { primaryKey: true, type: 'integer' }), col('qty', { type: 'integer' })]),
    table('settings', [col('key', { type: 'text', primaryKey: true }), col('value', { type: 'text' })]),
    table('a_very_long_table_name_that_goes_on_and_on_and_on_for_ever_and_ever', [col('id')]),
  ],
  links: [
    link('orders_customer_fk', 'orders', ['customer_id'], 'customers', ['id'], { nullable: true, onDelete: 'CASCADE' }),
    link('lines_order_fk', 'lines', ['order_id'], 'orders', ['id']),
    link('lines_customer_fk', 'lines', ['order_id'], 'customers', ['id']),
    link('gone_fk', 'lines', ['order_id'], 'not_drawn', ['id']),
  ],
}

test('boxes: the rows each level shows, a size that fits, and no badge for an unknown or zero count', () => {
  const all = buildBoxes(diagram, 'all', measure)
  const customers = all.find((b) => b.id === 'shop.customers')!
  assert.deepEqual(customers.rows.map((c) => c.name), ['id', 'email', 'note'])
  assert.equal(customers.height, HEADER + 3 * ROW + 6)
  assert.equal(customers.hidden, 0)
  assert.equal(customers.more, false)
  assert.ok(all.every((b) => b.width >= MIN_WIDTH && b.width <= MAX_WIDTH))
  assert.equal(all.find((b) => b.id.includes('very_long'))!.width, MAX_WIDTH, 'a long name is cut, not a huge box')

  const keys = buildBoxes(diagram, 'keys', measure)
  const orders = keys.find((b) => b.id === 'shop.orders')!
  assert.deepEqual(orders.rows.map((c) => c.name), ['id', 'customer_id'])
  assert.equal(orders.hidden, 1)
  assert.equal(orders.more, true, 'a "+ 1 more column" line')
  assert.equal(orders.rowOf.get('customer_id'), 1)

  const names = buildBoxes(diagram, 'names', measure)
  assert.ok(names.every((b) => b.height === HEADER && b.rows.length === 0 && !b.more))

  // The badge: wider title room with a count above 0 only.
  const wide = buildBoxes({ ...diagram, tables: [table('x'.repeat(30), [], { estimatedRows: 5 })] }, 'names', measure)[0]
  const zero = buildBoxes({ ...diagram, tables: [table('x'.repeat(30), [], { estimatedRows: 0 })] }, 'names', measure)[0]
  assert.ok(wide.width > zero.width)
})

test('lines: one per key between drawn tables, from the key column to the column it points at', () => {
  const boxes = buildBoxes(diagram, 'keys', measure)
  const lines = buildLines(diagram, boxes)
  assert.deepEqual(lines.map((l) => l.id), ['shop.orders|orders_customer_fk', 'shop.lines|lines_order_fk', 'shop.lines|lines_customer_fk'], 'the key to a table not drawn has no line')
  assert.deepEqual([lines[0].from, lines[0].to, lines[0].fromRow, lines[0].toRow], ['shop.orders', 'shop.customers', 1, 0])
  // Names only: the lines start and end at the titles.
  const bare = buildLines(diagram, buildBoxes(diagram, 'names', measure))
  assert.ok(bare.every((l) => l.fromRow === -1 && l.toRow === -1))

  assert.deepEqual([...neighboursOf('shop.orders', lines)].sort(), ['shop.customers', 'shop.lines', 'shop.orders'])
  const groups = groupsOf(boxes, lines)
  assert.equal(groups.get('shop.orders'), groups.get('shop.customers'))
  assert.equal(groups.has('shop.settings'), false, 'a table with no key has no group colour')
})

test('routes: out of the facing sides, round the right when one is over the other, a loop for a self-reference', () => {
  const [customers, orders] = buildBoxes(diagram, 'all', measure)
  const left = { x: 0, y: 0 }, right = { x: customers.width + 200, y: 100 }
  const r = route(orders, right, 1, customers, left, 0)
  assert.deepEqual([r.start, r.startDir, r.end, r.endDir], [{ x: right.x, y: rowY(orders, right, 1) }, -1, { x: customers.width, y: rowY(customers, left, 0) }, 1])
  const over = route(orders, { x: 10, y: 300 }, 1, customers, left, 0)
  assert.deepEqual([over.startDir, over.endDir], [1, 1])
  assert.match(over.d, /^M /)
  const self = route(customers, left, 1, customers, left, 0)
  assert.deepEqual([self.start.x, self.end.x], [customers.width, customers.width])
})

test('routeThrough: level through each lane, null when a box no longer leaves room', () => {
  const [customers, orders] = buildBoxes(diagram, 'all', measure)
  const pa = { x: 0, y: 0 }, ch = { x: 800, y: 40 }
  const bends = [{ x0: 320, x1: 520, y: 200 }]
  const r = routeThrough(orders, ch, 1, customers, pa, 0, bends)!
  assert.ok(r)
  assert.ok(r.d.includes(' H 520'), 'a level stretch along the lane')
  assert.deepEqual([r.start.x, r.startDir, r.end.x, r.endDir], [800, -1, customers.width, 1], 'the child (right) end gets the crow’s foot')
  assert.deepEqual(r.mid, { x: 420, y: 200 })
  assert.equal(routeThrough(orders, { x: 500, y: 0 }, 1, customers, pa, 0, bends), null, 'moved into the lane')
  assert.equal(routeThrough(orders, ch, 1, customers, pa, 0, []), null)
})

test('the layout keeps a lane for a line that jumps a column, clear of the boxes there', () => {
  // c → b → a, and c → a over b's column.
  const nodes = [{ id: 'a', width: 200, height: 100 }, { id: 'b', width: 200, height: 300 }, { id: 'c', width: 200, height: 100 }]
  const layout = layoutDiagram(nodes, [{ from: 'c', to: 'b' }, { from: 'b', to: 'a' }, { from: 'c', to: 'a' }])
  const lane = layout.bends.get(edgeKey('c', 'a'))
  assert.ok(lane && lane.length === 1, 'one lane, in b’s column')
  const b = layout.positions.get('b')!
  assert.deepEqual([lane[0].x0, lane[0].x1], [b.x, b.x + 200])
  assert.ok(lane[0].y < b.y || lane[0].y > b.y + 300, `the lane (y ${lane[0].y}) passes above or below b (${b.y}–${b.y + 300})`)
  assert.equal(layout.bends.has(edgeKey('c', 'b')), false, 'neighbouring columns need no lane')
})

test('line ends, fitting text, counts and the tooltip text', () => {
  assert.match(childEnd({ x: 10, y: 10 }, 1, false), /M 24 10 L 10 3/)
  assert.equal(childEnd({ x: 10, y: 10 }, -1, true), 'M -2 3 L -2 17')
  assert.equal(parentEnd({ x: 0, y: 0 }, 1, true).ring?.x, 19)
  assert.equal(parentEnd({ x: 0, y: 0 }, 1, false).ring, null)
  assert.equal(fit('customers', 1000, (s) => s.length * 7), 'customers')
  assert.equal(fit('customers', 35, (s) => s.length * 7), 'cust…')
  assert.equal(fit('customers', 3, (s) => s.length * 7), '…')
  assert.deepEqual([compact(999), compact(1200), compact(45000), compact(2_500_000), compact(3e9)], ['999', '1.2k', '45k', '2.5M', '3B'])
  assert.equal(linkText(diagram.links![0]), 'orders.customer_id → customers.id · many to one (optional) · ON DELETE CASCADE')
  assert.equal(linkText({ ...diagram.links![1], unique: true }), 'lines.order_id → orders.id · one to one')
})
