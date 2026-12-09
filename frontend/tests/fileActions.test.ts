import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NOT_CONNECTED } from '../src/connectionString'
import { fileShortcut, isRepeat, MAX_SQL_FILE, readSqlFile, shortcutLabel, sqlFileTab } from '../src/fileActions'

const keys = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) =>
  fileShortcut({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods })

test('⌘⇧N / Ctrl+Shift+N: a new window; ⌘O / Ctrl+O: import a SQL file', () => {
  assert.equal(keys('N', { metaKey: true, shiftKey: true }), 'new-window')
  assert.equal(keys('n', { ctrlKey: true, shiftKey: true }), 'new-window')
  assert.equal(keys('o', { metaKey: true }), 'import-sql')
  assert.equal(keys('o', { ctrlKey: true }), 'import-sql')
})

test('other keys are left alone, ⌘T / ⌘P / ⌘R too', () => {
  assert.equal(keys('n', { metaKey: true }), null, '⌘N without Shift')
  assert.equal(keys('O', { metaKey: true, shiftKey: true }), null, '⌘⇧O')
  assert.equal(keys('o', { metaKey: true, altKey: true }), null, 'with Alt')
  assert.equal(keys('o'), null, 'no ⌘ or Ctrl')
  assert.equal(keys('N', { shiftKey: true }), null, 'Shift only')
  for (const key of ['t', 'p', 'r', 's', 'Enter']) assert.equal(keys(key, { metaKey: true }), null, key)
})

test('the keys’ labels in the menu', () => {
  assert.equal(shortcutLabel('N', true, true), '⇧⌘N')
  assert.equal(shortcutLabel('O', false, true), '⌘O')
  assert.equal(shortcutLabel('N', true, false), 'Ctrl+Shift+N')
  assert.equal(shortcutLabel('O', false, false), 'Ctrl+O')
})

const file = { name: 'report.sql', text: 'SELECT 1;\n' }

test('a SQL file opens a SQL query tab for Postgres and ClickHouse, named after the file', () => {
  assert.deepEqual(sqlFileTab('postgres', 'pg-ws', 'query-3', file),
    { id: 'query-3', workspace: 'pg-ws', kind: 'query', engine: 'postgres', title: 'report.sql', initialSql: 'SELECT 1;\n' })
  assert.deepEqual(sqlFileTab('clickhouse', 'ch-ws', 'query-4', file),
    { id: 'query-4', workspace: 'ch-ws', kind: 'query', engine: 'clickhouse', title: 'report.sql', initialSql: 'SELECT 1;\n' })
})

test('…a PartiQL tab for DynamoDB', () => {
  assert.deepEqual(sqlFileTab('dynamo', 'dy-ws', 'query-5', file),
    { id: 'query-5', workspace: 'dy-ws', kind: 'dynamo-query', title: 'report.sql', initialStatement: 'SELECT 1;\n' })
})

test('…and with nothing connected on screen, a message instead', () => {
  assert.deepEqual(sqlFileTab(null, null, 'query-6', file), { error: NOT_CONNECTED })
  assert.deepEqual(sqlFileTab('postgres', null, 'query-6', file), { error: NOT_CONNECTED })
  assert.equal(NOT_CONNECTED, 'Connect to a database first.')
})

// A browser File as the page's file input gives it.
const picked = (name: string, bytes: Uint8Array, size = bytes.length) => ({ name, size, arrayBuffer: async () => bytes.slice().buffer })
const utf8 = (text: string) => new TextEncoder().encode(text)

test('the page reads a picked file as Go does: UTF-8 text as it is', async () => {
  assert.deepEqual(await readSqlFile(picked('answer.sql', utf8('-- héllo ✓\nSELECT 41 + 1;'))), { name: 'answer.sql', text: '-- héllo ✓\nSELECT 41 + 1;' })
  assert.deepEqual(await readSqlFile(picked('empty.sql', new Uint8Array())), { name: 'empty.sql', text: '' })
})

test('…a byte order mark at the start is removed, one later stays', async () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("SELECT '﻿'")])
  assert.equal((await readSqlFile(picked('bom.sql', bom))).text, "SELECT '﻿'")
})

test('…text that is not UTF-8 is refused (Latin-1, UTF-16)', async () => {
  await assert.rejects(readSqlFile(picked('latin1.sql', new Uint8Array([...utf8("SELECT 'caf"), 0xe9, 0x27]))),
    { message: 'latin1.sql is not UTF-8 text: save it as UTF-8, then import it again.' })
  await assert.rejects(readSqlFile(picked('utf16.sql', new Uint8Array([0xff, 0xfe, 0x53, 0x00]))), /utf16\.sql is not UTF-8 text/)
})

test('…over 20 MB is refused before it is read; 20 MB exactly opens', async () => {
  let read = false
  const huge = { name: 'huge.sql', size: MAX_SQL_FILE + 1, arrayBuffer: async () => { read = true; return new ArrayBuffer(0) } }
  await assert.rejects(readSqlFile(huge), { message: 'huge.sql is larger than 20 MB: open it in an editor instead.' })
  assert.equal(read, false)
  assert.equal(MAX_SQL_FILE, 20 * 1024 * 1024)
  const limit = new Uint8Array(MAX_SQL_FILE).fill(0x20)
  assert.equal((await readSqlFile(picked('limit.sql', limit))).text.length, MAX_SQL_FILE)
  // A size that says less than the bytes: the bytes count.
  await assert.rejects(readSqlFile(picked('grew.sql', new Uint8Array(MAX_SQL_FILE + 1), 10)), /larger than 20 MB/)
})

test('one press that comes from the key and the macOS menu runs once', () => {
  assert.equal(isRepeat(null, 'import-sql', 1000), false)
  assert.equal(isRepeat({ action: 'import-sql', at: 1000 }, 'import-sql', 1200), true)
  assert.equal(isRepeat({ action: 'import-sql', at: 1000 }, 'import-sql', 1500), false)
  assert.equal(isRepeat({ action: 'import-sql', at: 1000 }, 'new-window', 1100), false)
})
