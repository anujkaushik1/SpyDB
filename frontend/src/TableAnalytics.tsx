// A table's Analytics view (the table tab's Rows | Analytics switch): how
// much it is read and written, the queries that use it (most run, heaviest,
// slowest), its size and what is worth a look. Postgres counts since its
// statistics were reset; while this view is on screen it asks again every
// few seconds and draws the rates. ClickHouse keeps a log of every query:
// the view reads the last hours asked for. tableStats.ts works it out.
import { useEffect, useMemo, useRef, useState } from 'react'
import { DBService, type TableAnalytics as PgAnalytics, type TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { Service as ClickHouse, type TableAnalytics as ChAnalytics } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import Banner, { errorMessage } from './Banner'
import { copyText } from './clipboard'
import { ChartIcon, CopyIcon, RefreshIcon, Spinner, TickIcon } from './icons'
import type { IndexSuggestion } from './indexHints'
import LineChart from './LineChart'
import { bytes, cacheHit, compact, ms } from './monitor'
import {
  ago, chHints, fromClickHouse, fromPostgres, pgHints, pgRates, splitByKind, TOP_LISTS, topStatements, windowText,
  type AnStatement, type Hint, type PgSample, type TopBy,
} from './tableStats'

type Props = {
  engine: 'postgres' | 'clickhouse'
  table: TableInfo
  onOpenSql?: (sql: string) => void // the text in a new query tab
}

const PG_EVERY_MS = 5000
const PG_KEEP = 180 // samples: 15 minutes at 5 s
const CH_WINDOWS: [string, number][] = [['Last hour', 1], ['Last 24 hours', 24], ['Last 7 days', 168], ['Last 30 days', 720]]

export default function TableAnalytics({ engine, table, onOpenSql }: Props) {
  const [pg, setPg] = useState<PgAnalytics | null>(null)
  const [ch, setCh] = useState<ChAnalytics | null>(null)
  const [samples, setSamples] = useState<PgSample[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [paused, setPaused] = useState(false)
  const [hours, setHours] = useState(24)
  const [notice, setNotice] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const busy = useRef(false)

  const read = async () => {
    if (busy.current) return
    busy.current = true
    setLoading(true)
    try {
      if (engine === 'postgres') {
        const a = await DBService.TableAnalytics(table.schema, table.name)
        setPg(a)
        setSamples((s) => [...s, a].slice(-PG_KEEP))
      } else {
        setCh(await ClickHouse.TableAnalytics(table.schema, table.name, hours))
      }
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      busy.current = false
      setLoading(false)
    }
  }
  useEffect(() => { setSamples([]); read() }, [engine, table.schema, table.name, hours]) // eslint-disable-line react-hooks/exhaustive-deps
  // Postgres: again every few seconds, only while on screen (a hidden tab's panel has no offsetParent).
  useEffect(() => {
    if (engine !== 'postgres' || paused) return
    const t = setInterval(() => { if (!document.hidden && box.current?.offsetParent) read() }, PG_EVERY_MS)
    return () => clearInterval(t)
  }, [engine, paused, table.schema, table.name]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 3000)
    return () => clearTimeout(t)
  }, [notice])

  const statements = useMemo(() => (engine === 'postgres' ? fromPostgres(pg?.statements) : fromClickHouse(ch?.statements)), [engine, pg, ch])
  const hints = useMemo<Hint[]>(() => (engine === 'postgres' ? (pg ? pgHints(pg) : []) : ch ? chHints(ch) : []), [engine, pg, ch])
  const now = (engine === 'postgres' ? pg?.at : ch?.at) ?? Date.now()
  const loaded = engine === 'postgres' ? pg !== null : ch !== null

  return (
    <div className="ta" ref={box}>
      <header className="ta-head">
        <div className="ta-title">
          <span className="ta-title-icon"><ChartIcon /></span>
          <div>
            <h2>{table.name}</h2>
            <span className="ta-sub">{engine === 'postgres' ? pgWindow(pg) : `ClickHouse’s query log · last ${windowText(hours)}`}</span>
          </div>
        </div>
        <div className="ta-controls">
          {engine === 'clickhouse' && (
            <select className="select ta-window" aria-label="Window" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
              {CH_WINDOWS.map(([label, h]) => <option key={h} value={h}>{label}</option>)}
            </select>
          )}
          {engine === 'postgres' && (<>
            <span className={paused ? 'ta-live paused' : 'ta-live'} title="It asks Postgres again every 5 seconds while this view is on screen">
              <span className="ta-live-dot" />{paused ? 'Paused' : 'Live'}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
          </>)}
          <button type="button" className="sidebar-icon-btn" onClick={read} disabled={loading} aria-label="Read again" title="Read again">
            {loading ? <Spinner /> : <RefreshIcon />}
          </button>
        </div>
      </header>

      {error && <Banner tone="error" title="Couldn’t read this table’s numbers" message={error} />}
      {notice && <p className="ta-notice" role="status">{notice}</p>}
      {!loaded && !error && <p className="ta-empty"><Spinner /> Reading the numbers…</p>}

      {hints.length > 0 && (
        <ul className="ta-hints" aria-label="Worth a look">
          {hints.map((h) => (
            <li key={h.text} className={`ta-hint ${h.tone}`}>
              {h.text}
              {(h.indexes ?? []).map((ix) => <IndexHint key={ix.sql} hint={ix} />)}
            </li>
          ))}
        </ul>
      )}

      {engine === 'postgres' && pg && <PostgresBody a={pg} samples={samples} now={now} />}
      {engine === 'clickhouse' && ch && <ClickHouseBody a={ch} now={now} />}

      {loaded && (
        <Queries statements={statements} note={engine === 'postgres' ? pg?.statementsNote ?? '' : ch?.logNote ?? ''}
                 since={engine === 'postgres' ? sinceText(pg?.statementsSince ?? '') : `in the last ${windowText(hours)}`}
                 matchNote={engine === 'postgres' ? 'Matched by the table’s name in the query text: a query on another schema’s table with the same name, or a column of that name, shows here too.' : ''}
                 onCopy={(q) => copyText(q).then(() => setNotice('Query copied.'), () => {})} onOpenSql={onOpenSql} />
      )}
    </div>
  )
}

// A suggested index: its CREATE INDEX, a button that copies it, and what it
// is read from. The button says Copied for a moment: the one signal.
function IndexHint({ hint }: { hint: IndexSuggestion }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1600)
    return () => clearTimeout(t)
  }, [copied])
  return (
    <div className="ta-index-hint">
      <div className="ta-index-hint-row">
        <code className="ta-index-hint-sql">{hint.sql}</code>
        <button type="button" className={copied ? 'btn btn-secondary btn-sm ta-index-copy done' : 'btn btn-secondary btn-sm ta-index-copy'}
                onClick={() => copyText(hint.sql).then(() => setCopied(true), () => {})}
                aria-label={`Copy ${hint.sql}`}>
          {copied ? <><TickIcon /> Copied</> : <><CopyIcon /> Copy</>}
        </button>
      </div>
      <p className="ta-index-hint-why">{hint.why}</p>
    </div>
  )
}

const sinceText = (iso: string) => (iso ? `since ${new Date(iso).toLocaleString()}` : 'since the statistics were last reset')
function pgWindow(a: PgAnalytics | null): string {
  if (!a) return 'Postgres statistics'
  const kind = a.kind === 'partitioned table' ? ` · ${a.partitions} partitions added up` : ''
  return `Counted by Postgres ${sinceText(a.statsSince)}${kind}`
}

function Tile({ label, value, sub, tone, bar }: { label: string; value: string; sub?: string; tone?: 'bad' | 'warn' | 'ok'; bar?: { parts: { share: number; tone: string; label: string }[] } }) {
  return (
    <div className={tone ? `mon-tile ta-tile ${tone}` : 'mon-tile ta-tile'}>
      <span className="mon-tile-label">{label}</span>
      <span className="mon-tile-value">{value}</span>
      {bar && (
        <span className="ta-bar" aria-hidden="true">
          {bar.parts.filter((p) => p.share > 0).map((p) => <span key={p.label} style={{ width: `${Math.max(2, p.share * 100)}%`, background: `var(${p.tone})` }} title={p.label} />)}
        </span>
      )}
      {sub && <span className="mon-tile-sub">{sub}</span>}
    </div>
  )
}

function PostgresBody({ a, samples, now }: { a: PgAnalytics; samples: PgSample[]; now: number }) {
  const rates = useMemo(() => pgRates(samples, PG_EVERY_MS * 3), [samples])
  const rowsRead = a.seqRows + a.indexRows
  const written = a.inserted + a.updated + a.deleted
  const scans = a.seqScans + a.indexScans
  const hit = cacheHit(a.heapHit + a.indexHit, a.heapRead + a.indexRead)
  const rows = a.liveRows + a.deadRows
  const dead = rows > 0 ? a.deadRows / rows : 0
  // At least 2 minutes wide, so the first readings grow in from the right like a live chart.
  const from = Math.min(samples[0]?.at ?? now, now - 2 * 60_000)
  return (<>
    {a.counted ? (
      <div className="mon-tiles">
        <Tile label="Reads" value={compact(scans)} sub={`${compact(a.indexScans)} through an index · ${compact(a.seqScans)} full reads · ${compact(rowsRead)} rows read`}
              bar={{ parts: [{ share: scans ? a.indexScans / scans : 0, tone: '--ok', label: 'through an index' }, { share: scans ? a.seqScans / scans : 0, tone: '--warn', label: 'full reads' }] }} />
        <Tile label="Rows written" value={compact(written)} sub={`${compact(a.inserted)} inserted · ${compact(a.updated)} updated · ${compact(a.deleted)} deleted`}
              bar={{ parts: [{ share: written ? a.inserted / written : 0, tone: '--ok', label: 'inserted' }, { share: written ? a.updated / written : 0, tone: '--focus', label: 'updated' }, { share: written ? a.deleted / written : 0, tone: '--error', label: 'deleted' }] }} />
        <Tile label="Rows" value={`~${compact(a.liveRows)}`} sub={`${compact(a.deadRows)} dead (${(dead * 100).toFixed(dead < 0.1 ? 1 : 0)}%)`} tone={dead > 0.5 && a.deadRows > 1000 ? 'bad' : dead > 0.2 && a.deadRows > 1000 ? 'warn' : undefined} />
        <Tile label="Size" value={bytes(a.totalBytes)} sub={`${bytes(a.tableBytes)} data · ${bytes(a.indexBytes)} indexes`}
              bar={{ parts: [{ share: a.totalBytes ? a.tableBytes / a.totalBytes : 0, tone: '--focus', label: 'data' }, { share: a.totalBytes ? a.indexBytes / a.totalBytes : 0, tone: '--kind-view', label: 'indexes' }] }} />
        <Tile label="Cache hit" value={hit === null ? '—' : `${hit.toFixed(hit >= 99.95 ? 2 : 1)}%`} sub="blocks found in memory" tone={hit !== null && hit < 90 ? 'bad' : undefined} />
        <Tile label="Upkeep" value={a.lastVacuum ? ago(a.lastVacuum, now) : 'never'} sub={`vacuumed${a.lastAutovacuum ? ' (auto)' : ''} · analyzed ${ago(a.lastAnalyze, now)}${a.lastAutoanalyze ? ' (auto)' : ''}`} />
      </div>
    ) : (
      <div className="mon-tiles">
        <Tile label="Kind" value={a.kind} sub="Postgres keeps no read or write counts for a view: its queries are below." />
      </div>
    )}
    {a.counted && (
      <div className="mon-charts">
        <LineChart title="Rows per second" from={from} to={now} format={compact} area
                   series={[{ name: 'Read', tone: '--focus', points: rates.rowsRead }, { name: 'Written', tone: '--warn', points: rates.rowsWritten }]}
                   note={samples.length < 2 ? 'From the second reading on (every 5 seconds, while this view is open).' : 'Since this view was opened.'} />
        <LineChart title="Reads per second" from={from} to={now} format={compact}
                   series={[{ name: 'Through an index', tone: '--ok', points: rates.indexReads }, { name: 'Full reads', tone: '--warn', points: rates.fullReads }]}
                   note="A full read goes through every row of the table." />
      </div>
    )}
    {(a.indexes ?? []).length > 0 && (
      <section className="mon-panel" aria-label="Indexes">
        <header className="mon-panel-head"><h3>Indexes</h3><span className="ta-sub">how often each is used</span></header>
        <div className="mon-table-box">
          <table className="mon-table ta-indexes">
            <thead><tr><th>Index</th><th>Used</th><th>Entries read</th><th>Size</th>{a.indexes!.some((i) => i.lastScan) && <th>Last used</th>}</tr></thead>
            <tbody>
              {a.indexes!.map((ix) => {
                const top = Math.max(1, ...a.indexes!.map((i) => i.scans))
                return (
                  <tr key={ix.name}>
                    <td className="ta-index-cell" title={ix.definition}>
                      <span className="ta-index-name">{ix.name}</span>
                      {ix.primary && <span className="ta-tag pk">primary key</span>}
                      {!ix.primary && ix.unique && <span className="ta-tag uq">unique</span>}
                      {!ix.valid && <span className="ta-tag bad">invalid</span>}
                      {ix.valid && ix.scans === 0 && !ix.primary && !ix.unique && !ix.constraint && <span className="ta-tag warn">never used</span>}
                      <code className="ta-index-def">{ix.definition.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ (USING \w+ )?/i, '')}</code>
                    </td>
                    <td className="num"><span className="ta-meter"><span style={{ width: `${(ix.scans / top) * 100}%` }} /></span>{compact(ix.scans)}</td>
                    <td className="num">{compact(ix.rowsRead)}</td>
                    <td className="num">{bytes(ix.bytes)}</td>
                    {a.indexes!.some((i) => i.lastScan) && <td className="num">{ago(ix.lastScan, now)}</td>}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
    )}
  </>)
}

function ClickHouseBody({ a, now }: { a: ChAnalytics; now: number }) {
  const kinds = a.kinds ?? []
  const sum = (group: string, f: (k: (typeof kinds)[number]) => number) => kinds.filter((k) => k.group === group).reduce((s, k) => s + f(k), 0)
  const reads = sum('read', (k) => k.queries), writes = sum('write', (k) => k.queries)
  const failed = kinds.reduce((s, k) => s + k.failed, 0)
  const ratio = a.bytes && a.uncompressed ? a.uncompressed / Math.max(1, a.bytes) : null
  const bucket = a.bucketS * 1000
  const from = now - a.hours * 3600_000
  // The timeline as lines: a point for every stretch, 0 where nothing ran.
  const points = useMemo(() => {
    const by = new Map((a.timeline ?? []).map((p) => [p.at, p]))
    const start = Math.floor(from / bucket) * bucket
    const out = { reads: [] as { t: number; v: number }[], writes: [] as { t: number; v: number }[], failed: [] as { t: number; v: number }[] }
    for (let t = start; t <= now; t += bucket) {
      const p = by.get(t)
      out.reads.push({ t, v: p?.reads ?? 0 }); out.writes.push({ t, v: p?.writes ?? 0 }); out.failed.push({ t, v: p?.failed ?? 0 })
    }
    return out
  }, [a.timeline, from, now, bucket])
  const topColumn = Math.max(1, ...(a.columns ?? []).map((c) => c.bytes))
  return (<>
    <div className="mon-tiles">
      <Tile label="Read queries" value={compact(reads)} sub={`${compact(sum('read', (k) => k.rowsRead))} rows · ${bytes(sum('read', (k) => k.bytesRead))} read`} />
      <Tile label="Write queries" value={compact(writes)} sub={`${compact(sum('write', (k) => k.rowsWritten))} rows · ${bytes(sum('write', (k) => k.bytesWritten))} written`} />
      <Tile label="Failed" value={compact(failed)} sub={`of ${compact(kinds.reduce((s, k) => s + k.queries, 0))} queries`} tone={failed > 0 ? 'bad' : undefined} />
      <Tile label="Rows" value={a.rows != null ? compact(a.rows) : '—'} sub={a.lastModified ? `last written ${ago(a.lastModified, now)}` : a.engine} />
      <Tile label="Size on disk" value={bytes(a.bytes)} sub={ratio ? `${bytes(a.uncompressed)} before compression (${ratio.toFixed(1)}×)` : a.engine} />
      <Tile label="Parts" value={compact(a.parts)} sub={`${compact(a.partitions)} partition${a.partitions === 1 ? '' : 's'}`} tone={a.parts >= 1000 ? 'bad' : a.parts >= 300 ? 'warn' : undefined} />
    </div>
    {!a.logNote && (
      <div className="mon-charts">
        <LineChart title="Queries" from={from} to={now} format={compact} area
                   series={[{ name: 'Reads', tone: '--focus', points: points.reads }, { name: 'Writes', tone: '--warn', points: points.writes }, { name: 'Failed', tone: '--error', points: points.failed }]}
                   note={`Per ${a.bucketS >= 3600 ? `${a.bucketS / 3600} hour${a.bucketS === 3600 ? '' : 's'}` : `${a.bucketS / 60} minutes`}.`} />
      </div>
    )}
    {(a.columns ?? []).length > 0 && (
      <section className="mon-panel" aria-label="Columns by size">
        <header className="mon-panel-head"><h3>Columns by size</h3><span className="ta-sub">on disk, compressed</span></header>
        <div className="mon-table-box">
          <table className="mon-table">
            <thead><tr><th>Column</th><th>Size</th><th>Before compression</th><th>Ratio</th></tr></thead>
            <tbody>
              {a.columns!.map((c) => (
                <tr key={c.name}>
                  <td className="ta-index-cell"><span className="ta-index-name">{c.name}</span><code className="ta-index-def">{c.type}</code></td>
                  <td className="num"><span className="ta-meter"><span style={{ width: `${(c.bytes / topColumn) * 100}%` }} /></span>{bytes(c.bytes)}</td>
                  <td className="num">{bytes(c.uncompressed)}</td>
                  <td className="num">{c.bytes ? `${(c.uncompressed / c.bytes).toFixed(1)}×` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    )}
  </>)
}

function Queries({ statements, note, since, matchNote, onCopy, onOpenSql }: {
  statements: AnStatement[]; note: string; since: string; matchNote: string; onCopy: (q: string) => void; onOpenSql?: (sql: string) => void
}) {
  const [by, setBy] = useState<TopBy>('calls')
  const [open, setOpen] = useState<string | null>(null)
  const top = useMemo(() => topStatements(statements, by), [statements, by])
  const split = useMemo(() => splitByKind(statements), [statements])
  const calls = split.read.calls + split.write.calls + split.other.calls
  const help = TOP_LISTS.find((l) => l.id === by)!.help
  return (
    <section className="mon-panel" aria-label="Queries on this table">
      <header className="mon-panel-head">
        <h3>Queries</h3>
        <span className="mon-tabs" role="tablist">
          {TOP_LISTS.map((l) => <button key={l.id} type="button" role="tab" aria-selected={by === l.id} className="mon-tab" onClick={() => setBy(l.id)}>{l.label}</button>)}
        </span>
        <span className="ta-sub ta-since">{since}</span>
      </header>
      {note && <p className="mon-panel-note warn">{note}</p>}
      {!note && calls > 0 && (
        <div className="ta-split" aria-label="Reads and writes">
          <div className="ta-split-bar">
            {(['read', 'write', 'other'] as const).filter((k) => split[k].calls > 0).map((k) => (
              <span key={k} className={`ta-split-${k}`} style={{ width: `${Math.max(1.5, (split[k].calls * 100) / calls)}%` }} />
            ))}
          </div>
          <div className="ta-split-legend">
            <span><i className="ta-split-read" />Reads <b>{compact(split.read.calls)}</b> runs · {ms(split.read.totalMs)}</span>
            <span><i className="ta-split-write" />Writes <b>{compact(split.write.calls)}</b> runs · {ms(split.write.totalMs)}</span>
            {split.other.calls > 0 && <span><i className="ta-split-other" />Other <b>{compact(split.other.calls)}</b> runs</span>}
          </div>
        </div>
      )}
      {!note && <p className="mon-panel-note">{help}{matchNote ? ` ${matchNote}` : ''}</p>}
      {!note && top.length === 0 && <p className="mon-panel-note">No queries on this table {since}.</p>}
      {top.length > 0 && (
        <div className="mon-table-box">
          <table className="mon-table mon-queries ta-queries">
            <thead><tr><th>Query</th><th>Runs</th><th>Total</th><th>Per run</th><th>Worst</th><th>Rows</th></tr></thead>
            <tbody>
              {top.map((q) => {
                const isOpen = open === q.id
                return [
                  <tr key={q.id} className={isOpen ? 'open' : undefined} onClick={() => setOpen(isOpen ? null : q.id)}>
                    <td className="mon-query-cell">
                      <span className={`ta-kind ${q.kind}`}>{q.kind}</span>
                      <code>{q.query.replace(/\s+/g, ' ').slice(0, 180)}</code>
                      <span className="mon-query-meta">
                        {q.user && <span className="mon-user">{q.user}</span>}
                        {q.flags.map((f) => <span key={f.text} className={`mon-flag ${f.tone}`} title={f.why}>{f.text}</span>)}
                      </span>
                    </td>
                    <td className="num">{compact(q.calls)}</td>
                    <td className="num">{ms(q.totalMs)}</td>
                    <td className="num">{ms(q.meanMs)}</td>
                    <td className="num">{ms(q.maxMs)}</td>
                    <td className="num">{compact(q.rows)}</td>
                  </tr>,
                  isOpen && (
                    <tr key={`${q.id}-open`} className="mon-query-open">
                      <td colSpan={6}>
                        <pre>{q.query}</pre>
                        <div className="mon-query-actions">
                          <button type="button" className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); onCopy(q.query) }}>Copy</button>
                          {onOpenSql && <button type="button" className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); onOpenSql(q.query) }}>Open in a query tab</button>}
                        </div>
                      </td>
                    </tr>
                  ),
                ]
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
