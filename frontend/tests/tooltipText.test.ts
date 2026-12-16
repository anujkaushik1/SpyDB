import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitTip } from '../src/tooltipText.ts'

test('a short name, then what it does', () => {
  assert.deepEqual(splitTip('ER diagram: the tables and the keys between them (right-click a schema for another)'),
    { label: 'ER diagram', more: 'The tables and the keys between them (right-click a schema for another)', keys: '' })
})

test('keys at the end become a key chip', () => {
  assert.deepEqual(splitTip('Fit to window (F)'), { label: 'Fit to window', more: '', keys: 'F' })
  assert.deepEqual(splitTip('Find a value in every table (⌘⇧F)'), { label: 'Find a value in every table', more: '', keys: '⌘⇧F' })
  assert.deepEqual(splitTip('Zoom out (−)'), { label: 'Zoom out', more: '', keys: '−' })
  assert.deepEqual(splitTip('New query (Ctrl+T)'), { label: 'New query', more: '', keys: 'Ctrl+T' })
  assert.deepEqual(splitTip('Exit full view: show the sidebar and the tabs (Esc)'), { label: 'Exit full view', more: 'Show the sidebar and the tabs', keys: 'Esc' })
})

test('words in brackets stay words', () => {
  assert.equal(splitTip('Refresh (the list)').keys, '')
  assert.equal(splitTip('Refresh').label, 'Refresh')
})

test('a long text before the colon is not cut', () => {
  const t = 'This is a rather long sentence with a colon: after it'
  assert.deepEqual(splitTip(t), { label: t, more: '', keys: '' })
})
