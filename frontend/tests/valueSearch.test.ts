import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  aboutRows, countLabel, dynamoFilter, foundText, fromDynamo, fromSql, hitPlace, inOrder, keyOf, problemLine, progressText, rowsWord, runPool, skipLine, sqlFilter,
  type SqlTableSearch,
} from '../src/valueSearch'

const sql = (over: Partial<SqlTableSearch>): SqlTableSearch => ({
  schema: 'public', table: 'people', qualifiedName: 'public.people', estimatedRows: 10,
  found: [], searched: [], unindexed: [], invalid: [], notReached: [], skipped: '', timedOut: '', error: '', timeLimitMs: 5000, ...over,
})

test('counts: the cap reads 1,000+', () => {
  assert.equal(countLabel(1001, true), '1,000+')
  assert.equal(countLabel(1000, false), '1,000')
  assert.equal(countLabel(3, false), '3')
  assert.equal(rowsWord(1, false, 'postgres'), '1 row')
  assert.equal(rowsWord(2, false, 'clickhouse'), '2 rows')
  assert.equal(rowsWord(1001, true, 'postgres'), '1,000+ rows')
  assert.equal(rowsWord(1, false, 'dynamo'), '1 item')
})

test('about rows: short, or unknown', () => {
  assert.equal(aboutRows(2_900_000), '~2.9M rows')
  assert.equal(aboutRows(180_000), '~180k rows')
  assert.equal(aboutRows(950), '~950 rows')
  assert.equal(aboutRows(null), 'size unknown')
})

test('a big table: skipped columns, with its size', () => {
  const o = fromSql(sql({ estimatedRows: 2_900_000, unindexed: ['pan', 'alt'] }))
  assert.equal(skipLine(o), '~2.9M rows, no index on pan, alt')
  assert.equal(skipLine(fromSql(sql({ estimatedRows: null, unindexed: ['a', 'b', 'c', 'd', 'e'] }))), 'size unknown, no index on a, b, c and 2 more')
  assert.equal(skipLine(fromSql(sql({ skipped: 'a view: searching it runs its query' }))), 'a view: searching it runs its query')
  assert.equal(skipLine(fromSql(sql({}))), '')
})

test('problems: a time-out, an error, with the columns not reached', () => {
  assert.equal(problemLine(fromSql(sql({ timedOut: 'pan', notReached: ['alt'] }))), 'took longer than 5 s on pan (alt not searched)')
  assert.equal(problemLine(fromSql(sql({ timedOut: 'pan', timeLimitMs: 300 }))), 'took longer than 0.3 s on pan')
  assert.equal(problemLine(fromSql(sql({ error: 'pan: permission denied' }))), 'pan: permission denied')
  assert.equal(problemLine(fromSql(sql({}))), '')
})

test('Go nulls become empty lists', () => {
  const o = fromSql(sql({ found: null, searched: null, unindexed: null, invalid: null, notReached: null }))
  assert.deepEqual([o.found, o.searched, o.unindexed, o.invalid, o.notReached], [[], 0, [], [], []])
})

test('DynamoDB: keys and indexes as hits; no key that fits is never searchable', () => {
  const o = fromDynamo({ table: 'users', found: [{ index: 'byPan', key: 'pan', type: 'S', count: 2, capped: false }], searched: [{}, {}], skipped: '', timedOut: '', error: '' })
  assert.deepEqual(o.found, [{ column: 'pan', type: 'S', index: 'byPan', count: 2, capped: false }])
  assert.equal(o.searched, 2)
  assert.equal(hitPlace(o.found[0]), 'byPan → pan')
  assert.deepEqual(dynamoFilter(o.found[0], ' ABCDE1234F '), { field: 'pan', operator: 'eq', value: 'ABCDE1234F', type: 'S' })
  const none = fromDynamo({ table: 'numbers', found: null, searched: null, skipped: 'no key of it holds this kind of value', timedOut: '', error: '' })
  assert.equal(none.never, true)
})

test('a click filters on the column: = the value, or contains it', () => {
  const hit = { column: 'pan', type: 'text', index: '', count: 2, capped: false }
  assert.deepEqual(sqlFilter(hit, ' ABCDE1234F ', false), { column: 'pan', operator: 'eq', value: 'ABCDE1234F' })
  assert.deepEqual(sqlFilter(hit, 'CDE12', true), { column: 'pan', operator: 'contains', value: 'CDE12' })
  assert.equal(hitPlace(hit), 'pan')
})

test('progress', () => {
  assert.equal(progressText(12, 264, true), '12 of 264 tables')
  assert.equal(progressText(264, 264, false), '264 tables')
  assert.equal(progressText(1, 1, false), '1 table')
  assert.equal(progressText(0, null, true), 'Listing the tables…')
  // After Stop: how far it got.
  assert.equal(progressText(12, 264, false, true), '12 of 264 tables')
  assert.equal(progressText(264, 264, false, true), '264 tables')
  assert.equal(foundText(2, false, false), 'found in 2 tables')
  assert.equal(foundText(1, false, true), 'found in 1 table')
  assert.equal(foundText(0, false, false), 'not found')
  assert.equal(foundText(0, false, true), 'not found so far')
  assert.equal(foundText(3, true, false), '')
})

test('results keep the order the tables were listed in', () => {
  const a = fromSql(sql({ table: 'a' })), b = fromSql(sql({ table: 'b' })), c = fromSql(sql({ table: 'c' }))
  assert.deepEqual(inOrder([c, a, b], [keyOf(a), keyOf(b), keyOf(c)]).map((o) => o.table), ['a', 'b', 'c'])
})

test('runPool: at most the limit at once, every item once, and none started after a stop', async () => {
  let running = 0, most = 0
  const seen: number[] = []
  await runPool([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
    running++
    most = Math.max(most, running)
    await new Promise((r) => setTimeout(r, 5))
    seen.push(n)
    running--
  }, () => false)
  assert.equal(most, 3)
  assert.deepEqual([...seen].sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8])

  let stop = false
  const started: number[] = []
  await runPool([1, 2, 3, 4, 5, 6], 2, async (n) => {
    started.push(n)
    if (n === 2) stop = true
    await new Promise((r) => setTimeout(r, 5))
  }, () => stop)
  assert.deepEqual(started, [1, 2])
})
