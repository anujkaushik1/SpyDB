// The Monitor tab's numbers: rates between samples, the series the graphs
// draw, and what each top query cost in the window. No React or Wails
// imports, so the unit tests can load it.

// The parts of a sample (Go's postgres.MonitorSample) this file uses.
export type SampleLike = {
  at: number
  commits: number; rollbacks: number
  blocksRead: number; blocksHit: number
  rowsReturned: number; rowsFetched: number; rowsInserted: number; rowsUpdated: number; rowsDeleted: number
  tempFiles: number; tempBytes: number; deadlocks: number
  connections: number; maxConnections: number; active: number; idle: number; idleInTx: number; waitingOnLock: number
  longestQueryS: number; longestTxS: number
  statements: StatementLike[] | null
}
export type StatementLike = { id: string; query: string; user: string; calls: number; totalMs: number; meanMs: number; maxMs: number; rows: number; blocksHit: number; blocksRead: number; tempBlocks: number }

export type Point = { t: number; v: number | null } // null: a gap (no sample, or a counter that was reset)
export type Series = { name: string; tone: string; points: Point[] }

// A counter's rate per second between two samples; null when the counter
// went back (the statistics were reset) or no time passed.
export function rate(prev: number, next: number, ms: number): number | null {
  if (ms <= 0 || next < prev) return null
  return ((next - prev) * 1000) / ms
}

type Counter = 'commits' | 'rollbacks' | 'blocksRead' | 'blocksHit' | 'rowsReturned' | 'rowsFetched' | 'rowsInserted' | 'rowsUpdated' | 'rowsDeleted' | 'tempFiles' | 'tempBytes' | 'deadlocks'
type Gauge = 'connections' | 'active' | 'idle' | 'idleInTx' | 'waitingOnLock' | 'longestQueryS'

// rateSeries: a counter's rate at each sample (from the one before). Samples
// further apart than gapMs (the tab was hidden, a sample failed) leave a gap.
export function rateSeries(samples: SampleLike[], key: Counter, gapMs: number): Point[] {
  const out: Point[] = []
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i]
    const ms = b.at - a.at
    out.push({ t: b.at, v: ms > gapMs ? null : rate(a[key], b[key], ms) })
  }
  return out
}

// gaugeSeries: a value as each sample saw it.
export function gaugeSeries(samples: SampleLike[], key: Gauge): Point[] {
  return samples.map((s) => ({ t: s.at, v: s[key] }))
}

// hitRatioSeries: the share of block reads found in Postgres's cache, %, in
// each interval (null when nothing was read).
export function hitRatioSeries(samples: SampleLike[], gapMs: number): Point[] {
  const out: Point[] = []
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i]
    const hit = b.blocksHit - a.blocksHit, read = b.blocksRead - a.blocksRead
    const ok = b.at - a.at <= gapMs && hit >= 0 && read >= 0 && hit + read > 0
    out.push({ t: b.at, v: ok ? (hit * 100) / (hit + read) : null })
  }
  return out
}

// lastValue is a series' newest number (not a gap), or null.
export function lastValue(points: Point[]): number | null {
  for (let i = points.length - 1; i >= 0; i--) if (points[i].v !== null) return points[i].v
  return null
}

// within keeps the samples of the last windowMs (and the one just before,
// so the first rate in the window has a start).
export function within<T extends { at: number }>(samples: T[], windowMs: number, now: number): T[] {
  const from = now - windowMs
  const i = samples.findIndex((s) => s.at >= from)
  if (i < 0) return samples.slice(-1)
  return samples.slice(Math.max(0, i - 1))
}

// ----- Top queries -----

export type QueryRow = StatementLike & {
  share: number // % of all the statements' time since Postgres started counting
  windowMs: number | null // time spent in the window (from the oldest sample in it that has the statement)
  windowCalls: number | null
  windowShare: number | null // % of all the statements' time in the window: what loads the server now
}

// topQueries: the newest sample's statements with their share of all time,
// and what each one cost since the window's first sample that has it.
export function topQueries(window: SampleLike[]): QueryRow[] {
  const last = window[window.length - 1]
  if (!last?.statements) return []
  const total = last.statements.reduce((sum, s) => sum + s.totalMs, 0)
  const first = new Map<string, { at: number; s: StatementLike }>()
  for (const sample of window.slice(0, -1)) {
    for (const st of sample.statements ?? []) if (!first.has(st.id)) first.set(st.id, { at: sample.at, s: st })
  }
  const rows = last.statements.map((st) => {
    const then = first.get(st.id)
    const okThen = then && st.totalMs >= then.s.totalMs && st.calls >= then.s.calls
    return {
      ...st,
      share: total > 0 ? (st.totalMs * 100) / total : 0,
      windowMs: okThen ? st.totalMs - then.s.totalMs : null,
      windowCalls: okThen ? st.calls - then.s.calls : null,
      windowShare: null as number | null,
    }
  })
  const windowTotal = rows.reduce((sum, r) => sum + (r.windowMs ?? 0), 0)
  for (const r of rows) r.windowShare = r.windowMs !== null && windowTotal > 0 ? (r.windowMs * 100) / windowTotal : null
  return rows
}

// The four views of the top queries.
export type QuerySort = 'slow' | 'now' | 'total' | 'calls'
export function sortQueries(rows: QueryRow[], by: QuerySort): QueryRow[] {
  const key: Record<QuerySort, (r: QueryRow) => number> = {
    slow: (r) => r.meanMs, now: (r) => r.windowMs ?? -1, total: (r) => r.totalMs, calls: (r) => r.calls,
  }
  const sorted = [...rows].sort((a, b) => key[by](b) - key[by](a) || b.totalMs - a.totalMs)
  // Busiest now: only what ran in the window.
  return by === 'now' ? sorted.filter((r) => (r.windowCalls ?? 0) > 0) : sorted
}

// flags are what needs a look in a query, in plain words (none: it's fine).
export type Flag = { tone: 'bad' | 'warn'; text: string; why?: string }
export function flags(q: StatementLike): Flag[] {
  const out: Flag[] = []
  if (q.meanMs >= 1000) out.push({ tone: 'bad', text: `slow: ${ms(q.meanMs)} per run` })
  else if (q.meanMs >= 200) out.push({ tone: 'warn', text: `${ms(q.meanMs)} per run` })
  const hit = cacheHit(q.blocksHit, q.blocksRead)
  if (hit !== null && hit < 90 && q.blocksRead > 1000) out.push({ tone: hit < 70 ? 'bad' : 'warn', text: `${Math.round(100 - hit)}% read from disk` })
  if (q.tempBlocks > 0) out.push({ tone: 'warn', text: 'spills to disk', why: 'Its sort or hash doesn’t fit in work_mem, so Postgres writes temporary files.' })
  if (q.calls > 0 && q.rows / q.calls >= 10_000) out.push({ tone: 'warn', text: `${compact(q.rows / q.calls)} rows per run` })
  return out
}

// cacheHit is a statement's (or anything's) share of blocks found in cache, %.
export const cacheHit = (hit: number, read: number) => (hit + read > 0 ? (hit * 100) / (hit + read) : null)

// ----- Numbers as text -----

export function duration(seconds: number | null | undefined): string {
  if (seconds == null) return '—'
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`
  const m = Math.floor(seconds / 60)
  if (m < 60) return `${m}m ${Math.floor(seconds % 60)}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export function ms(v: number | null | undefined): string {
  if (v == null) return '—'
  if (v < 1) return `${v.toFixed(2)} ms`
  if (v < 1000) return `${v.toFixed(v < 10 ? 1 : 0)} ms`
  return duration(v / 1000)
}

const UNITS = ['B', 'kB', 'MB', 'GB', 'TB']
export function bytes(v: number | null | undefined): string {
  if (v == null) return '—'
  let n = v, u = 0
  while (n >= 1024 && u < UNITS.length - 1) { n /= 1024; u++ }
  return `${n.toFixed(n < 10 && u > 0 ? 1 : 0)} ${UNITS[u]}`
}

// compact: 950 → "950", 12_300 → "12.3k", 4_500_000 → "4.5M".
export function compact(v: number | null | undefined): string {
  if (v == null) return '—'
  const a = Math.abs(v)
  if (a < 1000) return a < 10 && v % 1 !== 0 ? v.toFixed(1) : String(Math.round(v))
  for (const [div, s] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']] as const) {
    if (a >= div) return `${(v / div).toFixed(a / div < 10 ? 1 : 0)}${s}`
  }
  return String(v)
}

// niceMax is a round top for a graph's scale: 7 → 10, 230 → 250, 0 → 1.
export function niceMax(v: number): number {
  if (!(v > 0)) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p
  return 10 * p
}
