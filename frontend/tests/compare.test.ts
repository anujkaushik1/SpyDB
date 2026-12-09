import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { anyDirty, clampSplit, compareTitle, compareTooltip, NOTHING_DIRTY, pickTable, SIDES, sideLabel, SPLIT_MAX, SPLIT_MIN, SPLIT_START, splitAfterDrag, splitForKey, tableOptions, withSide } from '../src/compare'

const t = (schema: string, name: string, kind = 'table'): TableInfo => ({ schema, name, kind, qualifiedName: schema ? `${schema}.${name}` : name, estimatedRows: null } as TableInfo)
const users = t('public', 'users'), orders = t('public', 'orders'), auditUsers = t('audit', 'users'), view = t('public', 'active_users', 'view')
const tables = [users, orders, auditUsers, view]

test('the two sides, left first', () => {
  assert.deepEqual([...SIDES], ['left', 'right'])
  assert.equal(sideLabel('left'), 'Left')
  assert.equal(sideLabel('right'), 'Right')
})

test('the title and tooltip name both tables, left first', () => {
  assert.equal(compareTitle(users, users), 'users ⇄ users')
  assert.equal(compareTitle(users, orders), 'users ⇄ orders')
  assert.equal(compareTooltip(users, auditUsers), 'Compare public.users (left) with audit.users (right)')
})

test('the picker lists every table by qualified name, grouped by schema, views marked', () => {
  const options = tableOptions(tables, users)
  assert.deepEqual(options.map((o) => o.name), ['public.users', 'public.orders', 'audit.users', 'public.active_users'])
  assert.deepEqual(options.map((o) => o.group), ['public', 'public', 'audit', 'public'])
  assert.equal(options[3].note, 'view')
  assert.equal(options[0].note, undefined)
  // Same name in two schemas: two options, never one.
  assert.equal(options.filter((o) => o.name.endsWith('.users')).length, 2)
})

test('the picker keeps the side’s own table when the list lacks it (not loaded, or dropped)', () => {
  const gone = t('public', 'dropped')
  assert.deepEqual(tableOptions([], gone).map((o) => o.name), ['public.dropped'])
  assert.deepEqual(tableOptions(tables, gone).map((o) => o.name)[0], 'public.dropped')
  assert.equal(tableOptions(tables, gone).length, tables.length + 1)
})

test('DynamoDB tables have no schema: no group', () => {
  const dynamo = [t('', 'orders'), t('', 'events')]
  assert.deepEqual(tableOptions(dynamo, dynamo[0]).map((o) => [o.name, o.group]), [['orders', undefined], ['events', undefined]])
})

test('picking: another table, the same one, an unknown name', () => {
  assert.equal(pickTable(tables, users, 'public.orders'), orders)
  assert.equal(pickTable(tables, users, 'audit.users'), auditUsers)
  assert.equal(pickTable(tables, users, 'public.users'), null)
  assert.equal(pickTable(tables, users, 'public.nope'), null)
  assert.equal(pickTable([], users, 'public.orders'), null)
})

test('withSide changes only the side asked', () => {
  const pair = { left: users, right: users }
  assert.deepEqual(withSide(pair, 'right', orders), { left: users, right: orders })
  assert.deepEqual(withSide(pair, 'left', orders), { left: orders, right: users })
  assert.deepEqual(pair, { left: users, right: users }) // not changed in place
})

test('the split stays between 20% and 80%', () => {
  assert.equal(clampSplit(0.5), 0.5)
  assert.equal(clampSplit(0), SPLIT_MIN)
  assert.equal(clampSplit(1), SPLIT_MAX)
  assert.equal(clampSplit(-3), SPLIT_MIN)
  assert.equal(clampSplit(Number.NaN), SPLIT_START)
  assert.equal(clampSplit(Number.POSITIVE_INFINITY), SPLIT_START)
})

test('dragging the divider moves the split by the share of the width', () => {
  assert.equal(splitAfterDrag(0.5, 100, 1000), 0.6)
  assert.equal(splitAfterDrag(0.5, -100, 1000), 0.4)
  assert.equal(splitAfterDrag(0.5, 5000, 1000), SPLIT_MAX)
  assert.equal(splitAfterDrag(0.5, -5000, 1000), SPLIT_MIN)
  assert.equal(splitAfterDrag(0.5, 100, 0), 0.5) // no width yet: no move
})

test('keys on the divider: ← → by 5%, Home / End to the limits, Enter halves', () => {
  assert.equal(splitForKey(0.5, 'ArrowLeft'), 0.45)
  assert.equal(splitForKey(0.5, 'ArrowRight'), 0.55)
  assert.equal(splitForKey(0.2, 'ArrowLeft'), SPLIT_MIN)
  assert.equal(splitForKey(0.8, 'ArrowRight'), SPLIT_MAX)
  assert.equal(splitForKey(0.35, 'Home'), SPLIT_MIN)
  assert.equal(splitForKey(0.35, 'End'), SPLIT_MAX)
  assert.equal(splitForKey(0.35, 'Enter'), SPLIT_START)
  assert.equal(splitForKey(0.35, 'a'), null)
  // Many steps never drift off the 5% grid.
  let s = 0.5
  for (let i = 0; i < 3; i++) s = splitForKey(s, 'ArrowRight')!
  assert.equal(s, 0.65)
})

test('unsaved edits on either side make the tab unsaved', () => {
  assert.equal(anyDirty(NOTHING_DIRTY), false)
  assert.equal(anyDirty({ left: true, right: false }), true)
  assert.equal(anyDirty({ left: false, right: true }), true)
  assert.equal(anyDirty({ left: true, right: true }), true)
})

import { diffSides, differencesText, matchColumns, type SideView } from '../src/compare'

const side = (columns: string[], keyNames: string[], rows: (string | null)[][]): SideView => ({ columns, keyNames, rows })

test('differences: rows matched by key; changed cells marked on both sides; rows only on one side', () => {
  const left = side(['id', 'name', 'n'], ['id'], [['1', 'a', '10'], ['2', 'b', '20'], ['3', 'c', null]])
  const right = side(['id', 'name', 'n'], ['id'], [['2', 'b', '21'], ['1', 'a', '10'], ['4', 'd', '40']])
  const d = diffSides(left, right)
  assert.deepEqual(d.matchBy, ['id'])
  assert.equal(d.byKey, true)
  assert.deepEqual([d.changed, d.onlyLeft, d.onlyRight, d.same], [1, 1, 1, 1])
  assert.deepEqual([...d.left.rows], [[1, 'changed'], [2, 'only']])
  assert.deepEqual([...d.right.rows], [[0, 'changed'], [2, 'only']])
  assert.deepEqual([...d.left.cells], ['1-2'])
  assert.deepEqual([...d.right.cells], ['0-2'])
})

test('differences: NULL and an empty text differ; a column only one side has is not compared', () => {
  const left = side(['id', 'x', 'extra'], ['id'], [['1', null, 'only left']])
  const right = side(['x', 'id'], ['id'], [['', '1']])
  const d = diffSides(left, right)
  assert.equal(d.changed, 1)
  assert.deepEqual([...d.left.cells], ['0-1'])
  assert.deepEqual([...d.right.cells], ['0-0'])
})

test('differences: tables without a common key match identical rows, repeats one for one', () => {
  const left = side(['a', 'b'], ['ctid', 'md5'], [['1', 'x'], ['1', 'x'], ['2', 'y']])
  const right = side(['a', 'b'], ['ctid', 'md5'], [['1', 'x'], ['3', 'z']])
  const m = matchColumns(left, right)
  assert.deepEqual(m, { names: ['a', 'b'], byKey: false })
  const d = diffSides(left, right)
  assert.deepEqual([d.same, d.onlyLeft, d.onlyRight, d.changed], [1, 2, 1, 0])
})

test('differences: the right’s key when the left’s isn’t on the right', () => {
  const left = side(['code', 'id', 'v'], ['code'], [['A', '1', 'x']])
  const right = side(['id', 'v'], ['id'], [['1', 'y']])
  assert.deepEqual(matchColumns(left, right), { names: ['id'], byKey: true })
  assert.equal(diffSides(left, right).changed, 1)
})

test('differences: no column in common', () => {
  const d = diffSides(side(['a'], ['a'], [['1']]), side(['b'], ['b'], [['1']]))
  assert.deepEqual(d.matchBy, [])
  assert.equal(differencesText(d, { left: 1, right: 1 }), 'The two sides have no column in common to compare by.')
})

test('the summary names the counts and how rows were matched', () => {
  const d = diffSides(side(['id', 'v'], ['id'], [['1', 'a'], ['2', 'b']]), side(['id', 'v'], ['id'], [['1', 'A']]))
  assert.equal(differencesText(d, { left: 2, right: 1 }), '1 differs · 1 only on the left · 0 only on the right · 0 the same (the 2 + 1 rows loaded, matched by id)')
})
