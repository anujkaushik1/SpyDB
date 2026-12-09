import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanHidden, columnsLabel, filterColumns, onlyColumn, shownCount, toggleColumn } from '../src/columnsView'

const cols = ['id', 'pan', 'user_id', 'created_at', 'updated_at'].map((name) => ({ name }))

test('cleanHidden drops names that are no longer columns, and doubles', () => {
  assert.deepEqual(cleanHidden(['pan', 'gone', 'pan'], cols), ['pan'])
  assert.deepEqual(cleanHidden([], cols), [])
})

test('cleanHidden never hides every column', () => {
  assert.deepEqual(cleanHidden(cols.map((c) => c.name), cols), [])
  assert.deepEqual(cleanHidden(['a'], [{ name: 'a' }]), [])
  assert.deepEqual(cleanHidden(['x'], []), [])
})

test('toggleColumn hides and shows again', () => {
  assert.deepEqual(toggleColumn([], cols, 'pan'), ['pan'])
  assert.deepEqual(toggleColumn(['pan'], cols, 'pan'), [])
  assert.deepEqual(toggleColumn(['pan'], cols, 'id'), ['pan', 'id'])
  assert.deepEqual(toggleColumn([], cols, 'nope'), []) // not a column: nothing
})

test('toggleColumn keeps the last column shown', () => {
  const allButPan = ['id', 'user_id', 'created_at', 'updated_at']
  assert.deepEqual(toggleColumn(allButPan, cols, 'pan'), allButPan)
  assert.equal(shownCount(toggleColumn(allButPan, cols, 'pan'), cols), 1)
  assert.deepEqual(toggleColumn(allButPan, cols, 'id'), ['user_id', 'created_at', 'updated_at']) // showing one is fine
})

test('onlyColumn hides every other column', () => {
  assert.deepEqual(onlyColumn(cols, 'pan'), ['id', 'user_id', 'created_at', 'updated_at'])
  assert.equal(shownCount(onlyColumn(cols, 'pan'), cols), 1)
  assert.deepEqual(onlyColumn(cols, 'nope'), [])
})

test('filterColumns matches part of a name, case not minded', () => {
  assert.deepEqual(filterColumns(cols, 'AT').map((c) => c.name), ['created_at', 'updated_at'])
  assert.deepEqual(filterColumns(cols, '  ').map((c) => c.name), cols.map((c) => c.name))
  assert.deepEqual(filterColumns(cols, 'zzz'), [])
})

test('the button says how many columns show when some are hidden', () => {
  assert.equal(columnsLabel([], cols), 'Columns')
  assert.equal(columnsLabel(['pan', 'id'], cols), 'Columns 3/5')
  assert.equal(columnsLabel(['gone'], cols), 'Columns')
})
