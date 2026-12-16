import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TableAnalytics as PgAnalytics, TableStatement as PgStatement } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { TableAnalytics as ChAnalytics, TableStatement as ChStatement } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import { ago, chHints, fromClickHouse, fromPostgres, pgHints, pgRates, splitByKind, topStatements, windowText, type PgSample } from '../src/tableStats.ts'

const pgSt = (id: string, kind: string, calls: number, totalMs: number, extra: Partial<PgStatement> = {}): PgStatement =>
  ({ id, query: `q ${id}`, user: 'app', calls, totalMs, meanMs: totalMs / calls, maxMs: totalMs, rows: calls, blocksHit: 0, blocksRead: 0, tempBlocks: 0, kind, ...extra })
const chSt = (id: string, kind: string, extra: Partial<ChStatement> = {}): ChStatement =>
  ({ id, query: `q ${id}`, user: 'default', kind, calls: 2, failed: 0, totalMs: 10, meanMs: 5, maxMs: 6, rowsRead: 100, rowsWritten: 0, maxMemory: 0, last: '', ...extra })

test('the top lists: most run, heaviest, slowest', () => {
  const list = fromPostgres([pgSt('a', 'read', 1000, 500), pgSt('b', 'write', 10, 4000), pgSt('c', 'read', 2, 3000), pgSt('d', 'other', 1, 1)])
  assert.deepEqual(topStatements(list, 'calls').map((s) => s.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(topStatements(list, 'total').map((s) => s.id), ['b', 'c', 'a', 'd'])
  assert.deepEqual(topStatements(list, 'slow').map((s) => s.id), ['c', 'b', 'd', 'a'])
  assert.equal(topStatements(list, 'calls', 2).length, 2)
  // A slow one is flagged, as in the Monitor.
  assert.ok(list.find((s) => s.id === 'c')!.flags.some((f) => f.tone === 'bad'))
})

test('reads against writes: runs and time by kind', () => {
  const split = splitByKind(fromPostgres([pgSt('a', 'read', 100, 50), pgSt('b', 'read', 20, 10), pgSt('c', 'write', 5, 40), pgSt('d', 'weird', 1, 1)]))
  assert.deepEqual(split, { read: { statements: 2, calls: 120, totalMs: 60 }, write: { statements: 1, calls: 5, totalMs: 40 }, other: { statements: 1, calls: 1, totalMs: 1 } })
  assert.deepEqual(splitByKind(fromPostgres(null)).read, { statements: 0, calls: 0, totalMs: 0 })
})

test('ClickHouse statements: rows read and written, failures and memory flagged', () => {
  const [s] = fromClickHouse([chSt('x', 'write', { rowsRead: 5, rowsWritten: 50, failed: 1, maxMemory: 2 * 2 ** 30, meanMs: 1500 })])
  assert.equal(s.rows, 55)
  assert.equal(s.kind, 'write')
  assert.deepEqual(s.flags.map((f) => f.tone), ['bad', 'bad', 'warn'])
})

test('Postgres rates: per second between samples, a gap where the view was hidden', () => {
  const sample = (at: number, read: number, written: number, seq: number, idx: number): PgSample =>
    ({ at, seqScans: seq, seqRows: read, indexScans: idx, indexRows: 0, inserted: written, updated: 0, deleted: 0 })
  const r = pgRates([sample(0, 0, 0, 0, 0), sample(5000, 500, 50, 5, 10), sample(10000, 1500, 50, 5, 20), sample(60000, 2000, 60, 6, 30)], 15000)
  assert.deepEqual(r.rowsRead.map((p) => p.v), [100, 200, null])
  assert.deepEqual(r.rowsWritten.map((p) => p.v), [10, 0, null])
  assert.deepEqual(r.fullReads.map((p) => p.v), [1, 0, null])
  assert.deepEqual(r.indexReads.map((p) => p.v), [2, 2, null])
  assert.deepEqual(pgRates([sample(0, 0, 0, 0, 0)], 15000).rowsRead, [])
})

const pg = (extra: Partial<PgAnalytics>): PgAnalytics => ({
  at: 0, schema: 'public', name: 'orders', kind: 'table', partitions: 0, counted: true, statsSince: '',
  seqScans: 0, seqRows: 0, indexScans: 0, indexRows: 0, lastSeqScan: '', lastIndexScan: '',
  inserted: 0, updated: 0, hotUpdated: 0, deleted: 0, liveRows: 100, deadRows: 0, modifiedRows: 0,
  lastVacuum: '', lastAutovacuum: false, lastAnalyze: '', lastAutoanalyze: false, vacuums: 0, analyzes: 0,
  heapHit: 0, heapRead: 0, indexHit: 0, indexRead: 0, tableBytes: 0, indexBytes: 0, totalBytes: 0,
  indexes: [], statements: [], statementsNote: '', statementsSince: '', ...extra,
})

test('Postgres hints: dead rows, full reads, unused and invalid indexes, cache, stale statistics', () => {
  assert.deepEqual(pgHints(pg({})), [], 'a quiet table: nothing to say')
  assert.deepEqual(pgHints(pg({ counted: false, deadRows: 99999 })), [], 'a view: no counts, no hints')
  const texts = pgHints(pg({
    liveRows: 50_000, deadRows: 60_000, seqScans: 90, indexScans: 10, seqRows: 90 * 50_000, modifiedRows: 20_000, heapRead: 30_000, heapHit: 10_000,
    indexes: [
      { name: 'orders_pkey', definition: '', primary: true, unique: true, scans: 0, rowsRead: 0, bytes: 8192, lastScan: '', valid: true, constraint: true, partitioned: false },
      { name: 'orders_note', definition: '', primary: false, unique: false, scans: 0, rowsRead: 0, bytes: 16384, lastScan: '', valid: true, constraint: false, partitioned: false },
      { name: 'orders_bad', definition: '', primary: false, unique: false, scans: 0, rowsRead: 0, bytes: 0, lastScan: '', valid: false, constraint: false, partitioned: false },
    ],
  })).map((h) => `${h.tone}: ${h.text}`)
  assert.equal(texts.length, 6, texts.join('\n'))
  assert.match(texts[0], /^bad: 55% of the rows are dead/)
  assert.match(texts[1], /^warn: 90% of the reads read the whole table \(50k rows each\)/)
  assert.ok(texts.some((t) => /^info: Index orders_note has not been used/.test(t)))
  assert.ok(!texts.some((t) => t.includes('orders_pkey')), 'a primary key is never "unused"')
  assert.ok(texts.some((t) => /^bad: Index orders_bad is invalid/.test(t)))
  assert.ok(texts.some((t) => /^bad: Only 25% of this table’s reads find their blocks in memory/.test(t)))
  assert.ok(texts.some((t) => /ANALYZE public\.orders/.test(t)))
})

test('ClickHouse hints: too many parts, mutations, failures', () => {
  const ch = (extra: Partial<ChAnalytics>): ChAnalytics => ({
    at: 0, schema: 'db', name: 't', engine: 'MergeTree', hours: 24, rows: 1, bytes: 1, uncompressed: 1, parts: 3, partitions: 1, lastModified: '', pendingMutations: 0,
    columns: [], kinds: [], timeline: [], bucketS: 1800, statements: [], logNote: '', ...extra,
  })
  assert.deepEqual(chHints(ch({})), [])
  const hints = chHints(ch({ parts: 1500, pendingMutations: 2, kinds: [{ kind: 'Select', group: 'read', queries: 10, failed: 3, rowsRead: 0, bytesRead: 0, rowsWritten: 0, bytesWritten: 0, totalMs: 0 }] }))
  assert.deepEqual(hints.map((h) => h.tone), ['bad', 'warn', 'bad'])
  assert.match(hints[2].text, /3 of 10 queries on this table failed in the last 24 hours/)
})

test('words for time', () => {
  assert.equal(windowText(1), 'hour')
  assert.equal(windowText(24), '24 hours')
  assert.equal(windowText(168), '7 days')
  const now = Date.parse('2026-12-16T12:00:00Z')
  assert.equal(ago('', now), 'never')
  assert.equal(ago('2026-12-16T11:59:30Z', now), 'just now')
  assert.equal(ago('2026-12-16T11:30:00Z', now), '30 minutes ago')
  assert.equal(ago('2026-12-16T07:00:00Z', now), '5 hours ago')
  assert.equal(ago('2026-12-13T12:00:00Z', now), '3 days ago')
})
