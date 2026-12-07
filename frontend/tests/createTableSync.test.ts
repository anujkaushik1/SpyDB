import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeForeignKeys, mergeKeyed, mergeParsed, problemText, resolveRefSchema, upToDate, type FormRows } from '../src/createTableSync'
import type { NewColumn, NewForeignKey, NewTable } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'

const col = (name: string, type = 'text', rest: Partial<NewColumn> = {}): NewColumn =>
  ({ name, type, notNull: false, default: '', primary: false, unique: false, identity: '', check: '', ...rest })
const fk = (rest: Partial<NewForeignKey> = {}): NewForeignKey =>
  ({ columns: ['a'], refSchema: 'public', refTable: 'orders', refColumns: ['id'], onDelete: '', onUpdate: '', ...rest })
const counter = (start = 100) => { let n = start; return () => n++ }

test('problemText: the parser speaks when the SQL changed last and does not read', () => {
  assert.equal(problemText('sql', { message: 'Expected a column name.', line: 3, column: 5 }, 'Add at least one column.'), 'Expected a column name. Line 3, column 5.')
  assert.equal(problemText('sql', { message: 'Not connected.', line: 0, column: 0 }, null), 'Not connected.')
})

test('problemText: otherwise the form speaks', () => {
  assert.equal(problemText('sql', null, 'Foreign key 1: pick the table it points at.'), 'Foreign key 1: pick the table it points at.')
  assert.equal(problemText('form', { message: 'stale', line: 1, column: 1 }, 'Add at least one column.'), 'Add at least one column.')
  assert.equal(problemText('form', null, null), null)
})

test('mergeKeyed: rows keep their keys by position; new rows get new keys; extra rows go', () => {
  const rows = [{ key: 1, name: 'id' }, { key: 2, name: 'name' }, { key: 3, name: 'gone' }]
  const merged = mergeKeyed(rows, [{ name: 'id' }, { name: 'title' }], counter())
  assert.deepEqual(merged, [{ key: 1, name: 'id' }, { key: 2, name: 'title' }])
  const grown = mergeKeyed(rows.slice(0, 1), [{ name: 'id' }, { name: 'qty' }, { name: 'note' }], counter())
  assert.deepEqual(grown.map((r) => r.key), [1, 100, 101])
})

test('mergeForeignKeys: the SQL names the columns; the chips stay only for the same table', () => {
  const rows = [{ ...fk(), key: 7, refCols: ['id', 'code'] }, { ...fk({ refTable: 'skus' }), key: 8, refCols: ['code'] }]
  const merged = mergeForeignKeys(rows, [fk({ refColumns: ['code'] }), fk({ refTable: 'parents', refColumns: [] }), fk({ columns: null as unknown as string[], refColumns: null as unknown as string[] })], counter())
  assert.deepEqual(merged.map((f) => f.key), [7, 8, 100])
  assert.deepEqual(merged[0].refCols, ['id', 'code'])
  assert.deepEqual(merged[0].refColumns, ['code'])
  assert.deepEqual(merged[1].refCols, [])
  assert.deepEqual(merged[1].refColumns, [])
  assert.deepEqual(merged[2].columns, [])
  assert.deepEqual(merged[2].refColumns, [])
})

test('mergeForeignKeys: a table already read gives the chips, and its key when the SQL names no columns', () => {
  const lookup = (schema: string, table: string) => (schema === 'public' && table === 'orders' ? { cols: ['id', 'code', 'label'], pk: ['id'] } : undefined)
  const rows = [{ ...fk({ refTable: 'skus' }), key: 1, refCols: ['code'] }]
  const merged = mergeForeignKeys(rows, [fk({ refColumns: [] }), fk({ refColumns: ['code'] }), fk({ refTable: 'nowhere', refColumns: [] })], counter(), lookup)
  assert.deepEqual(merged[0].refColumns, ['id']) // REFERENCES orders: Postgres takes the key, so the form does too
  assert.deepEqual(merged[0].refCols, ['id', 'code', 'label']) // another table than the old row's: the chips of the one read
  assert.deepEqual(merged[1].refColumns, ['code']) // the columns the SQL named stay
  assert.deepEqual(merged[2].refColumns, []) // a table not read: nothing to pick yet
  assert.deepEqual(merged[2].refCols, [])
})

test('upToDate: Create table waits for the form check, and after a SQL edit for the read of that SQL', () => {
  assert.equal(upToDate('form', '{"a":1}', '{"a":1}', 'CREATE …', null), true)
  assert.equal(upToDate('form', '{"a":2}', '{"a":1}', 'CREATE …', null), false) // the form changed: CreateTableSQL not back yet
  assert.equal(upToDate('sql', '{"a":1}', '{"a":1}', 'CREATE … x', 'CREATE …'), false) // typed since the last read
  assert.equal(upToDate('sql', '{"a":1}', '{"a":1}', 'CREATE … x', 'CREATE … x'), true)
  assert.equal(upToDate('sql', '{"a":2}', '{"a":1}', 'CREATE … x', 'CREATE … x'), false) // read, but the form it gave not checked yet
})

test('resolveRefSchema: the form’s schema first, then public, then any; the SQL’s own schema wins', () => {
  const tables = [{ schema: 'shop', name: 'orders' }, { schema: 'public', name: 'orders' }, { schema: 'audit', name: 'log' }]
  assert.equal(resolveRefSchema(fk({ refSchema: '' }), tables, 'shop'), 'shop')
  assert.equal(resolveRefSchema(fk({ refSchema: '' }), tables, 'other'), 'public')
  assert.equal(resolveRefSchema(fk({ refSchema: '', refTable: 'log' }), tables, 'shop'), 'audit')
  assert.equal(resolveRefSchema(fk({ refSchema: '', refTable: 'nowhere' }), tables, 'shop'), '')
  assert.equal(resolveRefSchema(fk({ refSchema: 'sales' }), tables, 'shop'), 'sales')
})

test('mergeParsed: the whole form from a parsed table, keys kept by position, null lists as empty', () => {
  const rows: FormRows = {
    columns: [{ ...col('id', 'bigint'), key: 1 }, { ...col('name'), key: 2 }],
    uniques: [{ key: 3, columns: ['a', 'b'] }],
    checks: [],
    fks: [{ ...fk(), key: 4, refCols: ['id'] }],
  }
  const parsed: NewTable = {
    schema: '', name: 't', comment: '',
    columns: [col('id', 'bigint', { primary: true }), col('name', 'text', { notNull: true }), col('qty', 'integer', { default: '1', check: 'qty > 0' })],
    uniques: [['name', 'qty'], null],
    checks: ['qty < 100'],
    foreignKeys: [fk({ refSchema: '', refColumns: ['id'] })],
  }
  const merged = mergeParsed(rows, parsed, counter(), [{ schema: 'public', name: 'orders' }], 'public')
  assert.deepEqual(merged.columns.map((c) => [c.key, c.name]), [[1, 'id'], [2, 'name'], [100, 'qty']])
  assert.deepEqual(merged.uniques, [{ key: 3, columns: ['name', 'qty'] }, { key: 101, columns: [] }])
  assert.deepEqual(merged.checks, [{ key: 102, text: 'qty < 100' }])
  assert.equal(merged.fks.length, 1)
  assert.equal(merged.fks[0].key, 4)
  assert.equal(merged.fks[0].refSchema, 'public') // resolved, so the same table as before: the chips stay
  assert.deepEqual(merged.fks[0].refCols, ['id'])
  const empty = mergeParsed(rows, { schema: 'public', name: 't', comment: '', columns: null, uniques: null, checks: null, foreignKeys: null }, counter(), [], 'public')
  assert.deepEqual(empty, { columns: [], uniques: [], checks: [], fks: [] })
})
