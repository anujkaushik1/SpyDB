import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bytes, compact, duration, gaugeSeries, hitRatioSeries, lastValue, niceMax, rate, rateSeries, sortQueries, topQueries, within, type SampleLike } from '../src/monitor'

const base: SampleLike = {
  at: 0, commits: 0, rollbacks: 0, blocksRead: 0, blocksHit: 0, rowsReturned: 0, rowsFetched: 0, rowsInserted: 0, rowsUpdated: 0, rowsDeleted: 0,
  tempFiles: 0, tempBytes: 0, deadlocks: 0, connections: 3, maxConnections: 100, active: 1, idle: 2, idleInTx: 0, waitingOnLock: 0, longestQueryS: 0, longestTxS: 0, statements: [],
}
const at = (t: number, over: Partial<SampleLike>): SampleLike => ({ ...base, at: t, ...over })

test('a counter’s rate per second between samples; a reset or no time: none', () => {
  assert.equal(rate(100, 150, 5000), 10)
  assert.equal(rate(150, 100, 5000), null) // statistics reset
  assert.equal(rate(1, 2, 0), null)
})

test('rate series: one point per interval, a gap where samples are too far apart', () => {
  const s = [at(0, { commits: 0 }), at(5000, { commits: 50 }), at(10000, { commits: 150 }), at(60000, { commits: 160 }), at(65000, { commits: 170 })]
  assert.deepEqual(rateSeries(s, 'commits', 12500), [{ t: 5000, v: 10 }, { t: 10000, v: 20 }, { t: 60000, v: null }, { t: 65000, v: 2 }])
  assert.deepEqual(gaugeSeries(s, 'active').map((p) => p.v), [1, 1, 1, 1, 1])
  assert.equal(lastValue([{ t: 1, v: 3 }, { t: 2, v: null }]), 3)
})

test('cache hit %: hits over all reads in each interval; nothing read is a gap', () => {
  const s = [at(0, { blocksHit: 0, blocksRead: 0 }), at(5000, { blocksHit: 990, blocksRead: 10 }), at(10000, { blocksHit: 990, blocksRead: 10 })]
  assert.deepEqual(hitRatioSeries(s, 12500), [{ t: 5000, v: 99 }, { t: 10000, v: null }])
})

test('the window keeps one sample before it, so its first rate has a start', () => {
  const s = [at(0, {}), at(5000, {}), at(10000, {}), at(15000, {})]
  assert.deepEqual(within(s, 6000, 15000).map((x) => x.at), [5000, 10000, 15000])
  assert.deepEqual(within(s, 60000, 15000).map((x) => x.at), [0, 5000, 10000, 15000])
})

test('top queries: share of all time, and what each cost in the window (per second: the load now)', () => {
  const q = (id: string, calls: number, totalMs: number) => ({ id, query: id, user: 'app', calls, totalMs, meanMs: totalMs / Math.max(calls, 1), maxMs: 0, rows: calls, blocksHit: 0, blocksRead: 0, tempBlocks: 0 })
  const w = [
    at(0, { statements: [q('slow', 10, 9000), q('fast', 1000, 1000)] }),
    at(10000, { statements: [q('slow', 10, 9000), q('fast', 3000, 3000), q('new', 5, 500)] }),
    at(20000, { statements: [q('slow', 12, 9400), q('fast', 5000, 5000), q('new', 10, 1000)] }),
  ]
  const rows = topQueries(w)
  const by = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(Math.round(by.slow.share), 61) // 9400 of 15400
  assert.deepEqual([by.slow.windowMs, by.slow.windowCalls, by.slow.perSecMs], [400, 2, 20])
  assert.deepEqual([by.fast.windowMs, by.fast.perSecMs], [4000, 200])
  assert.deepEqual([by.new.windowMs, by.new.perSecMs], [500, 50]) // from the first sample that had it
  assert.deepEqual(sortQueries(rows, 'now').map((r) => r.id), ['fast', 'new', 'slow'])
  assert.deepEqual(sortQueries(rows, 'total').map((r) => r.id), ['slow', 'fast', 'new'])
  // Statistics reset between samples: no window numbers, not negative ones.
  const reset = topQueries([at(0, { statements: [q('slow', 10, 9000)] }), at(5000, { statements: [q('slow', 1, 100)] })])
  assert.equal(reset[0].windowMs, null)
})

test('numbers as text', () => {
  assert.deepEqual([duration(0.25), duration(4.25), duration(75), duration(7500), duration(273600)], ['250 ms', '4.3 s', '1m 15s', '2h 5m', '3d 4h'])
  assert.deepEqual([bytes(512), bytes(1536), bytes(5 * 1024 ** 3)], ['512 B', '1.5 kB', '5.0 GB'])
  assert.deepEqual([compact(950), compact(12300), compact(4_500_000), compact(2.5)], ['950', '12k', '4.5M', '2.5'])
  assert.deepEqual([niceMax(7), niceMax(230), niceMax(0), niceMax(1000)], [10, 250, 1, 1000])
})
