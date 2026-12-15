import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectionKey, connectionLabel, duckdbTarget, durationText, dynamoTarget, firstLine, partiqlRunRows, previewLines, rowsText, sqlRunRows } from '../src/history'

test('a connection key: engine, user, host, port and database; never a password', () => {
  const pg = { engine: 'postgres' as const, host: 'db.example.com', port: 5432, user: 'app', database: 'shop' }
  assert.equal(connectionKey(pg), 'postgres|app@db.example.com:5432/shop')
  assert.equal(connectionKey({ ...pg, password: 'secret' } as typeof pg), 'postgres|app@db.example.com:5432/shop', 'a password, if there, is not in it')
  assert.notEqual(connectionKey(pg), connectionKey({ ...pg, engine: 'clickhouse' }), 'ClickHouse on the same host and port is another connection')
  assert.notEqual(connectionKey(pg), connectionKey({ ...pg, database: 'other' }))
  assert.equal(connectionLabel(pg), 'app@db.example.com:5432/shop')
  const dy = dynamoTarget('demo', 'ap-south-1', '111122223333')
  assert.equal(connectionKey(dy), 'dynamo|demo@ap-south-1:0/111122223333')
  assert.equal(connectionLabel(dy), 'demo · ap-south-1')
})

test('the Files workspace (DuckDB): a database file is its path; every workspace in memory is one', () => {
  const file = duckdbTarget('/Users/me/data/shop.duckdb', 'shop.duckdb')
  assert.equal(connectionLabel(file), 'shop.duckdb')
  assert.equal(connectionKey(file), 'duckdb|@/Users/me/data/shop.duckdb:0/shop.duckdb')
  assert.notEqual(connectionKey(file), connectionKey(duckdbTarget('/Users/me/other/shop.duckdb', 'shop.duckdb')), 'the same name in another folder is another database')
  assert.equal(connectionKey(duckdbTarget('C:\\Data\\shop.duckdb', 'shop.duckdb')), 'duckdb|@C:\\Data\\shop.duckdb:0/shop.duckdb', 'a Windows path as it is')
  const memory = duckdbTarget('', 'In memory')
  assert.equal(connectionLabel(memory), 'Files in memory')
  assert.equal(connectionKey(memory), connectionKey(duckdbTarget('', 'anything')), 'one history for every workspace in memory')
  assert.notEqual(connectionKey(memory), connectionKey(file))
})

test('the rows of a SQL run', () => {
  const sel = (rowCount: number) => ({ columns: [{}], rowCount, command: `SELECT ${rowCount}` })
  const cmd = (command: string) => ({ columns: null, rowCount: 0, command })
  assert.deepEqual(sqlRunRows([sel(12)]), { rows: 12, affected: false })
  assert.deepEqual(sqlRunRows([sel(0)]), { rows: 0, affected: false }, 'a SELECT with no rows: 0 rows')
  assert.deepEqual(sqlRunRows([sel(2), sel(3)]), { rows: 5, affected: false }, 'several SELECTs: their rows added')
  assert.deepEqual(sqlRunRows([cmd('UPDATE 3')]), { rows: 3, affected: true })
  assert.deepEqual(sqlRunRows([cmd('INSERT 0 5'), cmd('DELETE 2')]), { rows: 7, affected: true }, "Postgres's INSERT 0 5, and a DELETE")
  assert.deepEqual(sqlRunRows([cmd('INSERT 4')]), { rows: 4, affected: true }, "ClickHouse's INSERT 4")
  assert.deepEqual(sqlRunRows([cmd('UPDATE 0')]), { rows: 0, affected: true })
  assert.deepEqual(sqlRunRows([cmd('CREATE TABLE')]), { rows: -1, affected: false }, 'nothing to count')
  assert.deepEqual(sqlRunRows([cmd('UPDATE 3'), sel(1)]), { rows: 1, affected: false }, 'rows returned win over rows changed')
  assert.deepEqual(sqlRunRows(null), { rows: -1, affected: false })
})

test('the rows of a PartiQL run', () => {
  assert.deepEqual(partiqlRunRows([{ select: true, items: 50 }]), { rows: 50, affected: false })
  assert.deepEqual(partiqlRunRows([{ select: false, items: 0 }, { select: false, items: 0 }]), { rows: 2, affected: true }, 'two writes: two items')
  assert.deepEqual(partiqlRunRows([{ select: false, items: 0 }, { select: true, items: 3 }]), { rows: 3, affected: false })
  assert.deepEqual(partiqlRunRows([]), { rows: -1, affected: false })
})

test('the words of a list item', () => {
  assert.equal(firstLine('\n  relation "x" does not exist\nLINE 1: SELECT'), 'relation "x" does not exist')
  assert.equal(firstLine(''), '')
  assert.deepEqual(previewLines('\n-- totals\n\nSELECT sum(n)   \nFROM t\nWHERE x'), ['-- totals', 'SELECT sum(n)'])
  assert.deepEqual(previewLines('SELECT 1', 3), ['SELECT 1'])
  assert.equal(durationText(840), '840 ms')
  assert.equal(durationText(1530), '1.5 s')
  assert.equal(durationText(75000), '1 min 15 s')
  assert.equal(rowsText(1, false), '1 row')
  assert.equal(rowsText(1200, false), '1,200 rows')
  assert.equal(rowsText(3, true), '3 rows changed')
  assert.equal(rowsText(-1, false), '')
})
