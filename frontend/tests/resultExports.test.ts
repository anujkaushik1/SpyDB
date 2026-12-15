import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keepResultExport, resultExport, setResultMode, type ResultExport } from '../src/resultExports'

const ex = (label: string): ResultExport => ({ label, fileName: label, run: async () => 0 })

test('a table tab: its rows, or in SQL mode only the query result', () => {
  const rows = ex('rows'), result = ex('result')
  keepResultExport('t1', 'table', rows)
  setResultMode('t1', 'table')
  assert.equal(resultExport('t1'), rows)
  setResultMode('t1', 'sql')
  assert.equal(resultExport('t1'), null) // no query run yet: not the table under it
  const clear = keepResultExport('t1', 'sql', result)
  assert.equal(resultExport('t1'), result)
  clear()
  assert.equal(resultExport('t1'), null)
})

test('a query tab: its result; a cleared old result leaves the new one', () => {
  const first = ex('first'), second = ex('second')
  const clearFirst = keepResultExport('q1', 'sql', first)
  keepResultExport('q1', 'sql', second) // a new run renders before the old one unmounts
  clearFirst()
  assert.equal(resultExport('q1'), second)
  assert.equal(resultExport('nope'), null)
})
