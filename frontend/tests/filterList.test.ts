import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LIST_OPERATORS, linesAsList } from '../src/filterList'

test('the list operators are in and not in', () => {
  assert.deepEqual([...LIST_OPERATORS], ['in', 'not_in'])
})

test('linesAsList: text without line breaks or tabs is untouched', () => {
  assert.equal(linesAsList('1, 2, 3'), '1, 2, 3')
  assert.equal(linesAsList('one'), 'one')
  assert.equal(linesAsList(''), '')
  assert.equal(linesAsList('"a, b", c'), '"a, b", c')
})

test('linesAsList: a column of lines becomes a comma list', () => {
  assert.equal(linesAsList('2\n4\n6\n'), '2, 4, 6')
  assert.equal(linesAsList('2\r\n4\r\n6'), '2, 4, 6')
  assert.equal(linesAsList(' a \n\n b \n'), 'a, b')
})

test('linesAsList: a row of cells (tabs) becomes a comma list too', () => {
  assert.equal(linesAsList('a\tb\tc'), 'a, b, c')
  assert.equal(linesAsList('a\tb\nc\td'), 'a, b, c, d')
})

test('linesAsList: a value with a comma or a leading quote is quoted for the split', () => {
  assert.equal(linesAsList('Smith, John\nDoe'), '"Smith, John", Doe')
  assert.equal(linesAsList('{1,2}\n{3}'), '"{1,2}", {3}')
  assert.equal(linesAsList('say "hi", ok\nx'), '"say ""hi"", ok", x')
  assert.equal(linesAsList('"quoted"\n\'single\'\nO\'Brien'), '"""quoted""", "\'single\'", O\'Brien')
})
