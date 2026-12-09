import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changesText, cloneValues, inserts, newCellText, withNewValue, type NewRow } from '../src/newRows'

const columns = [
  { source: 'id', primaryKey: true, hasDefault: true }, // an identity: left to the database
  { source: 'name', primaryKey: false },
  { source: 'note', primaryKey: false },
  { source: 'name_len', primaryKey: false, generated: true },
  { source: '', primaryKey: false }, // can't be written
  { source: 'field', primaryKey: false }, // a document's field this row hasn't got
]
const shown = ['7', 'Asha', null, '4', 'x', undefined]

test('a clone copies every value but the key, generated columns, and what can’t be written', () => {
  assert.deepEqual(cloneValues(columns, (j) => shown[j]), { name: 'Asha', note: null })
})

test('a clone keeps NULL as NULL (not DEFAULT)', () => {
  const v = cloneValues(columns, (j) => shown[j])
  assert.ok('note' in v)
  assert.equal(v.note, null)
})

test('a key the database doesn’t fill is copied, to be changed (the save refuses a taken key)', () => {
  const two = [{ source: 'a', primaryKey: true }, { source: 'b', primaryKey: true }, { source: 'c', primaryKey: false }]
  assert.deepEqual(cloneValues(two, (j) => ['1', '2', '3'][j]), { a: '1', b: '2', c: '3' })
})

test('a ClickHouse key: no edit source, but new rows write it (insertSource)', () => {
  const ch = [{ source: '', insertSource: 'id', primaryKey: true }, { source: 's', insertSource: 's', primaryKey: false }, { source: '', insertSource: '', primaryKey: false, generated: true }]
  assert.deepEqual(cloneValues(ch, (j) => ['5', 'five', '10'][j]), { id: '5', s: 'five' })
})

test('inserts send only the values given; DEFAULT is left out', () => {
  const rows: NewRow[] = [{ id: 1, values: { name: 'Asha', note: null, gone: undefined } }, { id: 2, values: {} }]
  assert.deepEqual(inserts(rows), [{ values: { name: 'Asha', note: null } }, { values: {} }])
})

test('withNewValue sets, sets NULL, and puts a column back to DEFAULT', () => {
  const row: NewRow = { id: 1, values: { name: 'Asha' } }
  assert.deepEqual(withNewValue(row, 'id', '9').values, { name: 'Asha', id: '9' })
  assert.deepEqual(withNewValue(row, 'name', null).values, { name: null })
  assert.deepEqual(withNewValue(row, 'name', undefined).values, {})
  assert.deepEqual(row.values, { name: 'Asha' }) // not changed in place
})

test('a new cell shows DEFAULT, NULL or its value', () => {
  const row: NewRow = { id: 1, values: { name: 'Asha', note: null } }
  assert.equal(newCellText(row, 'id'), 'DEFAULT')
  assert.equal(newCellText(row, 'note'), 'NULL')
  assert.equal(newCellText(row, 'name'), 'Asha')
})

test('the changes bar names edits and new rows', () => {
  assert.equal(changesText(2, '1 row', 0), '2 unsaved changes in 1 row')
  assert.equal(changesText(0, '0 rows', 1), '1 new row')
  assert.equal(changesText(1, '1 row', 3), '1 unsaved change in 1 row · 3 new rows')
})
