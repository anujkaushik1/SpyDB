import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dangerTitle, findDangers, typedMatches } from '../src/dangerous.ts'

const kinds = (sql: string) => findDangers(sql).map((d) => `${d.kind} ${d.object} ${d.written}`)

test('UPDATE and DELETE with no WHERE are dangerous; with one they are not', () => {
  assert.deepEqual(kinds('UPDATE orders SET status = 1'), ['update table orders'])
  assert.deepEqual(kinds('update public."Orders" o set status = 1;'), ['update table public."Orders"'])
  assert.deepEqual(kinds('DELETE FROM ONLY shop.orders'), ['delete table shop.orders'])
  assert.deepEqual(kinds('UPDATE orders SET status = 1 WHERE id = 4'), [])
  assert.deepEqual(kinds('DELETE FROM orders WHERE id IN (SELECT id FROM old)'), [])
  assert.deepEqual(kinds('delete from orders using old where orders.id = old.id'), [])
})

test('a WHERE inside a subquery is not the statement’s own WHERE', () => {
  assert.deepEqual(kinds('UPDATE orders SET total = (SELECT sum(x) FROM items WHERE items.o = 1)'), ['update table orders'])
  assert.deepEqual(kinds('DELETE FROM orders RETURNING (SELECT 1 WHERE true)'), ['delete table orders'])
})

test('WHERE true, WHERE 1 and WHERE 1 = 1 keep every row', () => {
  assert.deepEqual(kinds('DELETE FROM orders WHERE true'), ['delete table orders'])
  assert.deepEqual(kinds('DELETE FROM orders WHERE 1 = 1;'), ['delete table orders'])
  assert.deepEqual(kinds('ALTER TABLE logs.events ON CLUSTER main DELETE WHERE 1'), ['delete table logs.events'])
  assert.deepEqual(kinds('ALTER TABLE events UPDATE x = 1 WHERE 1'), ['update table events'])
  assert.deepEqual(kinds('ALTER TABLE events DELETE WHERE day < today()'), [])
  assert.deepEqual(kinds('ALTER TABLE events DELETE WHERE 1 SETTINGS mutations_sync = 2'), ['delete table events'])
  assert.deepEqual(kinds('DELETE FROM orders WHERE true RETURNING id'), ['delete table orders'])
})

test('words in strings and comments do not count', () => {
  assert.deepEqual(kinds("UPDATE orders SET note = 'WHERE' -- WHERE id = 1"), ['update table orders'])
  assert.deepEqual(kinds("SELECT 'DROP TABLE orders'"), [])
  assert.deepEqual(kinds('/* DELETE FROM orders */ SELECT 1'), [])
  assert.deepEqual(kinds('UPDATE orders SET note = $$x WHERE y$$'), ['update table orders'])
})

test('TRUNCATE and DROP, with lists of names', () => {
  assert.deepEqual(kinds('TRUNCATE orders, public.items RESTART IDENTITY'), ['truncate table orders', 'truncate table public.items'])
  assert.deepEqual(kinds('truncate table if exists db.t'), ['truncate table db.t'])
  assert.deepEqual(kinds('DROP TABLE IF EXISTS a, b CASCADE'), ['drop table a', 'drop table b'])
  assert.deepEqual(kinds('DROP SCHEMA shop CASCADE'), ['drop schema shop'])
  assert.deepEqual(kinds('drop materialized view mv'), ['drop materialized view mv'])
  assert.deepEqual(kinds('DROP INDEX CONCURRENTLY idx_a'), ['drop index idx_a'])
  assert.deepEqual(kinds('ALTER TABLE t DROP COLUMN c'), [])
})

test('WITH, EXPLAIN and many statements', () => {
  assert.deepEqual(kinds('WITH x AS (SELECT 1 WHERE true) DELETE FROM orders'), ['delete table orders'])
  assert.deepEqual(kinds('WITH x AS (SELECT 1) SELECT * FROM x'), [])
  assert.deepEqual(kinds('EXPLAIN DELETE FROM orders'), [])
  assert.deepEqual(kinds('EXPLAIN (ANALYZE, BUFFERS) DELETE FROM orders'), ['delete table orders'])
  assert.deepEqual(kinds('EXPLAIN ANALYZE UPDATE orders SET a = 1'), ['update table orders'])
  assert.deepEqual(kinds('SELECT 1; DELETE FROM a; UPDATE b SET c = 1 WHERE d = 2; DROP TABLE e'), ['delete table a', 'drop table e'])
})

test('the name to type matches with or without the schema, in any case', () => {
  const [d] = findDangers('DELETE FROM public."Orders"')
  assert.equal(d.name, 'Orders')
  assert.equal(d.schema, 'public')
  assert.ok(typedMatches('orders', d))
  assert.ok(typedMatches(' public.orders ', d))
  assert.ok(!typedMatches('order', d))
  assert.ok(!typedMatches('', d))
})

test('the title puts the count first', () => {
  const update = findDangers('UPDATE orders SET a = 1')
  assert.equal(dangerTitle(update, null), 'This changes every row of orders')
  assert.equal(dangerTitle(update, [{ found: true, rows: 240000, exact: true }]), `This changes all ${(240000).toLocaleString()} rows`)
  assert.equal(dangerTitle(update, [{ found: true, rows: 240000, exact: false }]), `This changes all ~${(240000).toLocaleString()} rows`)
  assert.equal(dangerTitle(update, [{ found: false, rows: -1, exact: false }]), 'This changes every row of orders')
  assert.equal(dangerTitle(findDangers('DROP TABLE t'), [{ found: true, rows: 12, exact: true }]), 'This drops a table with 12 rows')
  assert.equal(dangerTitle(findDangers('DROP SCHEMA shop'), [undefined]), 'This drops the schema shop and everything in it')
  assert.equal(dangerTitle(findDangers('DELETE FROM a; DELETE FROM b'), [{ found: true, rows: 2, exact: true }, { found: true, rows: 3, exact: true }]),
    'This deletes 5 rows in 2 tables')
})
