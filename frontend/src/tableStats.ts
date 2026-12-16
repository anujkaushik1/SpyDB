// A table's analytics, worked out from what Go read (TableAnalytics.tsx
// draws it): the statements of either engine in one shape, the top lists,
// reads against writes, rates from samples, and the things worth a look in
// plain words. Pure: no React, the tests check it.
import type { TableAnalytics as PgAnalytics, TableStatement as PgStatement } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { TableAnalytics as ChAnalytics, TableStatement as ChStatement } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import { bytes, cacheHit, compact, flags, ms, rate, type Flag, type Point } from './monitor'
import { suggestIndexes, type IndexSuggestion } from './indexHints'

export type Kind = 'read' | 'write' | 'other'

// A statement that used the table, from either engine.
export type AnStatement = {
  id: string
  query: string
  user: string
  kind: Kind
  calls: number
  totalMs: number
  meanMs: number
  maxMs: number
  rows: number // rows returned or changed (Postgres), read and written (ClickHouse)
  failed: number
  flags: Flag[]
}

const kindOf = (k: string): Kind => (k === 'read' || k === 'write' ? k : 'other')

export function fromPostgres(list: readonly PgStatement[] | null | undefined): AnStatement[] {
  return (list ?? []).map((s) => ({
    id: s.id, query: s.query, user: s.user, kind: kindOf(s.kind), calls: s.calls, totalMs: s.totalMs, meanMs: s.meanMs, maxMs: s.maxMs,
    rows: s.rows, failed: 0, flags: flags(s),
  }))
}

export function fromClickHouse(list: readonly ChStatement[] | null | undefined): AnStatement[] {
  return (list ?? []).map((s) => {
    const f: Flag[] = []
    if (s.meanMs >= 1000) f.push({ tone: 'bad', text: `slow: ${ms(s.meanMs)} per run` })
    else if (s.meanMs >= 200) f.push({ tone: 'warn', text: `${ms(s.meanMs)} per run` })
    if (s.failed > 0) f.push({ tone: 'bad', text: `${compact(s.failed)} failed` })
    if (s.maxMemory >= 1 << 30) f.push({ tone: 'warn', text: `up to ${bytes(s.maxMemory)} of memory` })
    if (s.calls > 0 && s.rowsRead / s.calls >= 10_000_000) f.push({ tone: 'warn', text: `${compact(s.rowsRead / s.calls)} rows read per run` })
    return {
      id: s.id, query: s.query, user: s.user, kind: kindOf(s.kind), calls: s.calls, totalMs: s.totalMs, meanMs: s.meanMs, maxMs: s.maxMs,
      rows: s.rowsRead + s.rowsWritten, failed: s.failed, flags: f,
    }
  })
}

// The three lists: run most often, the most time in all, the most time per run.
export type TopBy = 'calls' | 'total' | 'slow'
export const TOP_LISTS: { id: TopBy; label: string; help: string }[] = [
  { id: 'calls', label: 'Most run', help: 'The queries run most often on this table.' },
  { id: 'total', label: 'Heaviest', help: 'The queries that took the most time in all: their runs added up. Make these faster first.' },
  { id: 'slow', label: 'Slowest', help: 'The queries that take the longest per run.' },
]
export function topStatements(list: readonly AnStatement[], by: TopBy, n = 10): AnStatement[] {
  const key = by === 'calls' ? (s: AnStatement) => s.calls : by === 'total' ? (s: AnStatement) => s.totalMs : (s: AnStatement) => s.meanMs
  return [...list].sort((a, b) => key(b) - key(a) || b.totalMs - a.totalMs || a.id.localeCompare(b.id)).slice(0, n)
}

// Reads against writes: the runs and time of each kind.
export type Split = Record<Kind, { statements: number; calls: number; totalMs: number }>
export function splitByKind(list: readonly AnStatement[]): Split {
  const out: Split = { read: { statements: 0, calls: 0, totalMs: 0 }, write: { statements: 0, calls: 0, totalMs: 0 }, other: { statements: 0, calls: 0, totalMs: 0 } }
  for (const s of list) {
    out[s.kind].statements++
    out[s.kind].calls += s.calls
    out[s.kind].totalMs += s.totalMs
  }
  return out
}

// ----- Postgres: rates between samples -----
export type PgSample = Pick<PgAnalytics, 'at' | 'seqScans' | 'seqRows' | 'indexScans' | 'indexRows' | 'inserted' | 'updated' | 'deleted'>
// A gap longer than this between two samples (the tab was hidden) breaks the line.
export function pgRates(samples: readonly PgSample[], gapMs: number): { rowsRead: Point[]; rowsWritten: Point[]; fullReads: Point[]; indexReads: Point[] } {
  const out = { rowsRead: [] as Point[], rowsWritten: [] as Point[], fullReads: [] as Point[], indexReads: [] as Point[] }
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i]
    const dt = b.at - a.at
    const t = b.at
    const r = (x: number, y: number) => (dt > gapMs ? null : rate(x, y, dt))
    out.rowsRead.push({ t, v: r(a.seqRows + a.indexRows, b.seqRows + b.indexRows) })
    out.rowsWritten.push({ t, v: r(a.inserted + a.updated + a.deleted, b.inserted + b.updated + b.deleted) })
    out.fullReads.push({ t, v: r(a.seqScans, b.seqScans) })
    out.indexReads.push({ t, v: r(a.indexScans, b.indexScans) })
  }
  return out
}

// ----- What is worth a look -----
// A hint may carry the indexes that would help (indexHints.ts), each with its CREATE INDEX to copy.
export type Hint = { tone: 'bad' | 'warn' | 'info'; text: string; indexes?: IndexSuggestion[] }

export function pgHints(a: PgAnalytics): Hint[] {
  const out: Hint[] = []
  if (!a.counted) return out
  const rows = a.liveRows + a.deadRows
  if (a.deadRows > 1000 && rows > 0 && a.deadRows / rows > 0.2) {
    out.push({ tone: a.deadRows / rows > 0.5 ? 'bad' : 'warn', text: `${Math.round((a.deadRows * 100) / rows)}% of the rows are dead (left by updates and deletes). VACUUM gives their space back; autovacuum may be behind on this table.` })
  }
  const scans = a.seqScans + a.indexScans
  if (a.liveRows >= 10_000 && scans >= 50 && a.seqScans / scans > 0.5 && a.seqRows / Math.max(1, a.seqScans) >= 5000) {
    const indexes = suggestIndexes(a)
    const help = indexes.length > 0 ? (indexes.length === 1 ? 'This index may help:' : 'These indexes may help:')
      : a.statementsNote ? 'An index on the columns these queries filter by may help (with pg_stat_statements, SpyDB can name them).'
      : 'An index on the columns these queries filter by may help.'
    out.push({ tone: 'warn', text: `${Math.round((a.seqScans * 100) / scans)}% of the reads read the whole table (${compact(a.seqRows / Math.max(1, a.seqScans))} rows each). ${help}`, indexes })
  }
  for (const ix of a.indexes ?? []) {
    if (!ix.valid) out.push({ tone: 'bad', text: `Index ${ix.name} is invalid (a CREATE INDEX CONCURRENTLY that failed): it slows every write and is never used. Drop it and make it again.` })
    else if (ix.scans === 0 && !ix.primary && !ix.unique && !ix.constraint) {
      out.push({ tone: 'info', text: `Index ${ix.name} has not been used${a.statsSince ? ' since the statistics were reset' : ''}. It takes ${bytes(ix.bytes)} and time on every write. On a replica it may be used there.` })
    }
  }
  const hit = cacheHit(a.heapHit + a.indexHit, a.heapRead + a.indexRead)
  if (hit !== null && hit < 90 && a.heapRead + a.indexRead > 10_000) {
    out.push({ tone: hit < 70 ? 'bad' : 'warn', text: `Only ${Math.round(hit)}% of this table’s reads find their blocks in memory: the rest go to disk.` })
  }
  if (a.liveRows >= 1000 && a.modifiedRows > a.liveRows * 0.2) {
    out.push({ tone: 'info', text: `${compact(a.modifiedRows)} rows changed since the last ANALYZE: the planner’s numbers for this table are out of date. ANALYZE ${a.schema}.${a.name} brings them up to date.` })
  }
  return out
}

export function chHints(a: ChAnalytics): Hint[] {
  const out: Hint[] = []
  if (a.parts >= 300) out.push({ tone: a.parts >= 1000 ? 'bad' : 'warn', text: `${compact(a.parts)} active parts: merges are behind, or inserts come in too many small batches. Insert in larger batches (or use async inserts).` })
  if (a.pendingMutations > 0) out.push({ tone: 'warn', text: `${a.pendingMutations} mutation${a.pendingMutations === 1 ? '' : 's'} (ALTER … UPDATE / DELETE) still running on this table.` })
  const failed = (a.kinds ?? []).reduce((sum, k) => sum + k.failed, 0)
  const all = (a.kinds ?? []).reduce((sum, k) => sum + k.queries, 0)
  if (failed > 0) out.push({ tone: failed / Math.max(1, all) > 0.05 ? 'bad' : 'warn', text: `${compact(failed)} of ${compact(all)} queries on this table failed in the last ${windowText(a.hours)}.` })
  return out
}

export const windowText = (hours: number) => (hours % 24 === 0 && hours >= 48 ? `${hours / 24} days` : hours === 1 ? 'hour' : `${hours} hours`)

// "3 hours ago", "2 days ago": how long since an RFC 3339 time.
export function ago(iso: string, now: number): string {
  if (!iso) return 'never'
  const s = Math.max(0, (now - Date.parse(iso)) / 1000)
  if (s < 90) return 'just now'
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`
  if (s < 129600) return `${Math.round(s / 3600)} hours ago`
  return `${Math.round(s / 86400)} days ago`
}
