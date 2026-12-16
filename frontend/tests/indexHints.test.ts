import { test } from 'node:test'
import assert from 'node:assert/strict'
import { columnsUsed, ident, suggestIndexes, type HintTable } from '../src/indexHints.ts'

const orders = { schema: 'public', name: 'orders', columns: ['id', 'customer_id', 'status', 'placed_at', 'total', 'Note'] }
const used = (q: string) => columnsUsed(q, orders)

test('equality and range columns of the WHERE, as pg_stat_statements writes it', () => {
  assert.deepEqual(used('SELECT * FROM orders WHERE customer_id = $1 AND placed_at > $2'), { eq: ['customer_id'], range: ['placed_at'] })
  assert.deepEqual(used('select id from public.orders where status in ($1, $2) and placed_at between $3 and $4'), { eq: ['status'], range: ['placed_at'] })
  assert.deepEqual(used('SELECT * FROM orders WHERE status IS NULL'), { eq: ['status'], range: [] })
  assert.deepEqual(used('SELECT * FROM orders WHERE "Note" LIKE $1'), { eq: [], range: ['Note'] })
  assert.deepEqual(used('SELECT * FROM orders WHERE total >= $1'), { eq: [], range: ['total'] })
})

test('<> and != are left out; so are other tables’ columns', () => {
  assert.deepEqual(used('SELECT * FROM orders WHERE status <> $1 AND total != $2'), { eq: [], range: [] })
  assert.deepEqual(used('SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.status = $1'), { eq: ['customer_id'], range: [] })
  assert.deepEqual(used('SELECT * FROM customers WHERE status = $1'), { eq: [], range: [] }) // not this table
})

test('an alias, with or without AS, and a join from the other side', () => {
  assert.deepEqual(used('SELECT * FROM orders AS o WHERE o.status = $1 AND o.total < $2'), { eq: ['status'], range: ['total'] })
  assert.deepEqual(used('SELECT * FROM customers c JOIN public.orders x ON x.customer_id = c.id'), { eq: ['customer_id'], range: [] })
  assert.deepEqual(used('SELECT * FROM customers c JOIN orders o ON c.id = o.customer_id'), { eq: ['customer_id'], range: [] })
})

test('UPDATE and DELETE find their rows by WHERE too', () => {
  assert.deepEqual(used('UPDATE orders SET status = $1 WHERE customer_id = $2'), { eq: ['customer_id'], range: [] })
  assert.deepEqual(used('DELETE FROM orders WHERE placed_at < $1'), { eq: [], range: ['placed_at'] })
})

const table = (over: Partial<HintTable>): HintTable => ({
  schema: 'public', name: 'orders', kind: 'table', columns: orders.columns,
  indexes: [{ columns: ['id'], valid: true, partial: false }], foreignKeys: [], statements: [], ...over,
})

test('the index the heaviest queries want: equality columns, then the range one', () => {
  const s = suggestIndexes(table({
    statements: [
      { query: 'SELECT * FROM orders WHERE status = $1 AND customer_id = $2 AND placed_at > $3', calls: 900, totalMs: 5000 },
      { query: 'SELECT * FROM orders WHERE customer_id = $1 AND status = $2 AND placed_at > $3', calls: 100, totalMs: 1000 },
      { query: 'SELECT * FROM orders WHERE total > $1', calls: 5, totalMs: 10 },
    ],
  }))
  assert.equal(s.length, 2)
  assert.deepEqual(s[0].columns, ['status', 'customer_id', 'placed_at'])
  assert.equal(s[0].sql, 'CREATE INDEX CONCURRENTLY ON public.orders (status, customer_id, placed_at);')
  assert.match(s[0].why, /^2 queries \(1,000 runs\) filter by status, customer_id and placed_at/)
  assert.deepEqual(s[1].columns, ['total'])
})

test('no hint where an index already starts with the columns', () => {
  const statements = [{ query: 'SELECT * FROM orders WHERE customer_id = $1 AND status = $2', calls: 10, totalMs: 10 }]
  assert.deepEqual(suggestIndexes(table({ statements, indexes: [{ columns: ['status', 'customer_id', 'total'], valid: true, partial: false }] })), [])
  // An invalid or partial index serves nothing.
  assert.equal(suggestIndexes(table({ statements, indexes: [{ columns: ['status', 'customer_id'], valid: false, partial: false }] })).length, 1)
  assert.equal(suggestIndexes(table({ statements, indexes: [{ columns: ['status', 'customer_id'], valid: true, partial: true }] })).length, 1)
  // The primary key serves WHERE id = $1.
  assert.deepEqual(suggestIndexes(table({ statements: [{ query: 'SELECT * FROM orders WHERE id = $1', calls: 1, totalMs: 1 }] })), [])
  // A unique index whose columns are all compared with = finds the row: no hint for (id, status).
  assert.deepEqual(suggestIndexes(table({ indexes: [{ columns: ['id'], valid: true, partial: false, unique: true }],
    statements: [{ query: 'SELECT * FROM orders WHERE id IN (SELECT order_id FROM lines) AND status = $1', calls: 1, totalMs: 1 }] })), [])
})

test('without queries: a foreign key with no index', () => {
  const s = suggestIndexes(table({
    foreignKeys: [{ columns: ['customer_id'], references: 'public.customers' }, { columns: ['id'], references: 'public.other' }],
  }))
  assert.equal(s.length, 1)
  assert.equal(s[0].source, 'foreign key')
  assert.equal(s[0].sql, 'CREATE INDEX CONCURRENTLY ON public.orders (customer_id);')
  assert.match(s[0].why, /points at public\.customers with no index/)
})

test('names that need quotes, a quoted index column, a partitioned table', () => {
  assert.equal(ident('Note'), '"Note"')
  assert.equal(ident('a"b'), '"a""b"')
  const s = suggestIndexes(table({ schema: 'Shop', name: 'orders', kind: 'partitioned table',
    statements: [{ query: 'SELECT * FROM "Shop".orders WHERE "Note" = $1', calls: 1, totalMs: 1 }] }))
  assert.equal(s[0].sql, 'CREATE INDEX ON "Shop".orders ("Note");')
  assert.deepEqual(suggestIndexes(table({ indexes: [{ columns: ['"Note"'], valid: true, partial: false }],
    statements: [{ query: 'SELECT * FROM orders WHERE "Note" = $1', calls: 1, totalMs: 1 }] })), [])
})
