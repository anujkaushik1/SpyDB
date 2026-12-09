import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { describe, edgeLabel, equalityColumns, facts, parseExplain, planText, titleOf } from '../src/explain'

// Real plans from a local Postgres 16 (tests/fixtures): mandates has 1.2M
// rows and an index on user_id; users has 40k rows.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/explain-${name}.json`, import.meta.url), 'utf8')

test('an index lookup: a bitmap index read under a bitmap table read, green, with the times and pages', () => {
  const m = parseExplain(fixture('index'), true)
  assert.equal(m.root.title, 'Bitmap Heap Scan')
  assert.equal(m.root.on, 'mandates')
  assert.equal(m.root.children[0].title, 'Bitmap Index Scan')
  assert.equal(m.root.children[0].on, 'idx_mandates_user_id')
  assert.deepEqual(m.nodes.map((n) => n.tone), ['ok', 'ok'])
  assert.deepEqual(m.verdict, { tone: 'ok', text: 'Index used: idx_mandates_user_id' })
  assert.equal(m.rows, 30)
  assert.equal(m.executionMs, 0.123)
  assert.ok((m.pages ?? 0) > 0)
  // Self times add up to no more than the root's time; each share is a percentage.
  const selfSum = m.nodes.reduce((s, n) => s + (n.self ?? 0), 0)
  assert.ok(Math.abs(selfSum - (m.root.time ?? 0)) < 1e-9)
  for (const n of m.nodes) assert.ok((n.share ?? -1) >= 0 && (n.share ?? 101) <= 100)
})

test('a full read that drops most rows: red, the verdict says so, and an index is suggested on the filtered columns', () => {
  const m = parseExplain(fixture('seq'), true)
  const scan = m.root.children[0]
  assert.equal(scan.title, 'Parallel Seq Scan')
  assert.equal(scan.parallel, true)
  assert.equal(scan.loops, 3)
  assert.equal(scan.read, 1_200_000)
  assert.equal(scan.tone, 'bad')
  assert.equal(scan.flags[0].text, 'Reads 1,200,000 rows to keep 402 (99.966% dropped)')
  assert.deepEqual(m.verdict, { tone: 'bad', text: 'Full table read: mandates' })
  assert.equal(scan.hint?.sql, 'CREATE INDEX CONCURRENTLY ON mandates (status, amount);')
  // Inside a Gather, a step's time is each process's average: the Gather's own time is what is left.
  assert.ok((m.root.self ?? 0) > 0 && (m.root.self ?? 0) < (m.root.time ?? 0))
  assert.deepEqual(edgeLabel(scan, true), { label: '402 rows', sub: '134 × 3 processes' })
})

test('a join with groups, sort and limit: every step in the tree, joins blue, inputs in order', () => {
  const m = parseExplain(fixture('join'), true)
  assert.deepEqual(m.nodes.map((n) => n.title), [
    'Limit', 'Sort', 'Finalize GroupAggregate', 'Gather Merge', 'Sort', 'Partial HashAggregate', 'Hash Join', 'Parallel Seq Scan', 'Hash', 'Seq Scan',
  ])
  const join = m.nodes.find((n) => n.type === 'Hash Join')!
  assert.equal(join.tone, 'join')
  assert.deepEqual(join.children.map((c) => c.role), ['Outer', 'Inner'])
  assert.deepEqual(facts(join, true).find(([k]) => k === 'Hash Cond'), ['Hash Cond', '(m.user_id = u.id)'])
  assert.equal(m.root.depth, 0)
  assert.equal(m.nodes.at(-1)?.depth, 8) // users' Seq Scan, under the Hash
})

test('estimates only (a DELETE, not run): no times, expected rows on the arrows, the plan text has no actual numbers', () => {
  const m = parseExplain(fixture('delete'), false)
  assert.equal(m.root.title, 'Delete')
  assert.equal(m.analyzed, false)
  assert.equal(m.executionMs, undefined)
  assert.equal(m.root.self, undefined)
  assert.match(describe(m.root)[0], /^Postgres would delete rows of mandates/)
  const child = m.root.children[0]
  assert.equal(edgeLabel(child, false).sub, 'expected')
  assert.ok(planText(m).every((l) => !l.text.includes('actual')))
})

test('SubPlans and InitPlans: named on a line of their own in the plan text', () => {
  const m = parseExplain(fixture('subplan'), true)
  const lines = planText(m).map((l) => l.text)
  assert.equal(lines[0].startsWith('Nested Loop'), true)
  assert.ok(lines.some((l) => /^ {2}->  Nested Loop/.test(l)))
  assert.ok(lines.at(-1)?.startsWith('Execution Time: '))
  assert.ok(lines.at(-2)?.startsWith('Planning Time: '))
  // Every step's head line points at it.
  for (const n of m.nodes) assert.ok(planText(m).some((l) => l.node === n.id && l.text.includes(n.title)), n.title)
})

test('plan text: psql\'s shape, details under their step, an index scan "using" its index', () => {
  const m = parseExplain(fixture('index'), true)
  const lines = planText(m).map((l) => l.text)
  assert.match(lines[0], /^Bitmap Heap Scan on mandates {2}\(cost=[\d.]+\.\.[\d.]+ rows=\d+ width=\d+\) \(actual time=[\d.]+\.\.[\d.]+ rows=30 loops=1\)$/)
  assert.match(lines[1], /^ {2}Recheck Cond: \(user_id = 'u42'::text\)$/)
  assert.ok(lines.some((l) => /^ {2}->  Bitmap Index Scan on idx_mandates_user_id {2}\(cost/.test(l)))
  assert.ok(lines.some((l) => /^ {8}Index Cond: \(user_id = 'u42'::text\)$/.test(l)))
  assert.equal(titleOf({ 'Node Type': 'Index Scan', 'Index Name': 'i', 'Relation Name': 't' }), 'Index Scan')
})

test('psql\'s names for joins, aggregates and changes', () => {
  assert.equal(titleOf({ 'Node Type': 'Hash Join', 'Join Type': 'Left' }), 'Hash Left Join')
  assert.equal(titleOf({ 'Node Type': 'Nested Loop', 'Join Type': 'Anti' }), 'Nested Loop Anti Join')
  assert.equal(titleOf({ 'Node Type': 'Merge Join', 'Join Type': 'Full' }), 'Merge Full Join')
  assert.equal(titleOf({ 'Node Type': 'Aggregate', Strategy: 'Hashed', 'Partial Mode': 'Simple' }), 'HashAggregate')
  assert.equal(titleOf({ 'Node Type': 'Aggregate', Strategy: 'Plain', 'Partial Mode': 'Finalize' }), 'Finalize Aggregate')
  assert.equal(titleOf({ 'Node Type': 'ModifyTable', Operation: 'Update' }), 'Update')
  assert.equal(titleOf({ 'Node Type': 'Seq Scan', 'Parallel Aware': true }), 'Parallel Seq Scan')
})

test('the columns a filter compares with =, for the index hint', () => {
  assert.deepEqual(equalityColumns("((user_id)::text = '9aaf028d'::text)"), ['user_id'])
  assert.deepEqual(equalityColumns("((status = 'ACTIVE'::text) AND (amount = '5'::numeric))"), ['status', 'amount'])
  assert.deepEqual(equalityColumns("(id = ANY ('{1,2}'::integer[]))"), ['id'])
  assert.deepEqual(equalityColumns("(\"Odd Name\" = 3)"), ['Odd Name'])
  assert.deepEqual(equalityColumns("((note)::text = 'a = b'::text)"), ['note']) // text in quotes isn't read
  assert.deepEqual(equalityColumns('(amount >= 5)'), [])
  assert.deepEqual(equalityColumns("(lower(email) = 'x'::text)"), [])
})

test('an estimate far off is marked; a close one is not', () => {
  const plan = (est: number, got: number) => JSON.stringify([{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 't', 'Plan Rows': est, 'Actual Rows': got, 'Actual Loops': 1, 'Actual Total Time': 1, 'Total Cost': 10 }, 'Execution Time': 1 }])
  assert.match(parseExplain(plan(10, 5000), true).root.flags[0]?.text ?? '', /^Expected 10 rows, got 5,000/)
  assert.equal(parseExplain(plan(400, 500), true).root.flags.length, 0)
  assert.equal(parseExplain(plan(1, 20), true).root.flags.length, 0) // too few rows to matter
})
