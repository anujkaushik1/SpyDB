import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CELL_TEXT_MAX, cellClass, cellText, clipText } from '../src/cellValues'

test('cellText shows Postgres booleans as true / false', () => {
  assert.equal(cellText('t', 'bool'), 'true')
  assert.equal(cellText('f', 'bool'), 'false')
  assert.equal(cellText('maybe', 'bool'), 'maybe')
  assert.equal(cellText('t', 'text'), 't')
})

test('cellClass picks the colour class', () => {
  assert.equal(cellClass(null, 'text'), 'cell-null')
  assert.equal(cellClass('t', 'bool'), 'cell-bool-true')
  assert.equal(cellClass('f', 'bool'), 'cell-bool-false')
  assert.equal(cellClass('5', 'number'), 'cell-number')
  assert.equal(cellClass('{}', 'json'), 'cell-json')
})

test('clipText: a long value shows its first 1,000 characters and …; a short one stays as it is', () => {
  assert.equal(CELL_TEXT_MAX, 1000)
  assert.equal(clipText('short'), 'short')
  assert.equal(clipText(''), '')
  const exact = 'x'.repeat(CELL_TEXT_MAX)
  assert.equal(clipText(exact), exact)
  const long = 'a'.repeat(CELL_TEXT_MAX) + 'b'.repeat(2_000_000)
  const clipped = clipText(long)
  assert.equal(clipped.length, CELL_TEXT_MAX + 1)
  assert.equal(clipped, 'a'.repeat(CELL_TEXT_MAX) + '…')
  assert.equal(clipText('abcdef', 3), 'abc…')
})
