import { useEffect, useMemo, useRef, useState } from 'react'
import { DBService, type MonitorSample, type Session, type TableStat } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import Banner, { errorMessage } from './Banner'
import { copyText } from './clipboard'
import ConfirmDialog from './ConfirmDialog'
import LineChart from './LineChart'
import {
  bytes, cacheHit, compact, duration, gaugeSeries, hitRatioSeries, lastValue, ms, rateSeries, sortQueries, topQueries, within,
  type QuerySort, type SampleLike,
} from './monitor'

type Props = {
  shown: boolean // the tab is on screen: it samples only then (it asks the server nothing in the background)
  onOpenSql: (sql: string) => void // a query's text in a new query tab
}

const INTERVALS = [2, 5, 10, 30] // seconds
const WINDOWS: [string, number][] = [['5 min', 5 * 60_000], ['15 min', 15 * 60_000], ['1 hour', 60 * 60_000]]
const KEEP_MS = 60 * 60_000 // samples older than an hour go
const TABLES_EVERY_MS = 30_000 // the tables and the database's size: every 30 s

// The Monitor of a Postgres server: what it does now and over the last
// minutes, from its statistics views, sampled every few seconds while this
// tab is on screen. Figures on top, graphs, the queries that take the time
// (pg_stat_statements), the sessions (cancel a statement, end a session),
// and the tables read most.
export default function MonitorTab({ shown, onOpenSql }: Props) {
  const [samples, setSamples] = useState<MonitorSample[]>([])
  const [latest, setLatest] = useState<MonitorSample | null>(null) // with its sessions, statements' text and tables
  const [tables, setTables] = useState<{ at: number; list: TableStat[]; size: number | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [interval, setIntervalS] = useState(5)
  const [windowMs, setWindowMs] = useState(15 * 60_000)
  const [paused, setPaused] = useState(false)
  const [sort, setSort] = useState<QuerySort>('now')
  const [openQuery, setOpenQuery] = useState<string | null>(null)
  const [sessionFilter, setSessionFilter] = useState<'busy' | 'all'>('busy')
  const [tableView, setTableView] = useState<'reads' | 'dead' | 'size'>('reads')
  const [ending, setEnding] = useState<{ session: Session; terminate: boolean } | null>(null)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const lastTables = useRef(0)
  const busy = useRef(false)

  const sample = async () => {
    if (busy.current) return // the last one is still running: skip, rather than pile up calls on a slow server
    busy.current = true
    try {
      const withTables = Date.now() - lastTables.current >= TABLES_EVERY_MS
      const s = await DBService.MonitorSample({ statements: true, tables: withTables })
      if (withTables) { lastTables.current = Date.now(); setTables({ at: s.at, list: s.tables ?? [], size: s.sizeBytes ?? null }) }
      setLatest(s)
      // History keeps the numbers only: no sessions, tables or query text (an hour of samples stays small).
      const slim: MonitorSample = { ...s, sessions: [], tables: [], statements: (s.statements ?? []).map((st) => ({ ...st, query: '' })) }
      setSamples((cur) => [...cur.filter((x) => x.at >= s.at - KEEP_MS), slim])
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      busy.current = false
    }
  }
  useEffect(() => {
    if (!shown || paused) return
    sample()
    const timer = window.setInterval(sample, interval * 1000)
    return () => window.clearInterval(timer)
  }, [shown, paused, interval])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 4000)
    return () => clearTimeout(timer)
  }, [notice])

  const now = latest?.at ?? Date.now()
  const win = within(samples, windowMs, now) as unknown as SampleLike[]
  const gap = interval * 2500
  // Until the window is full, the graphs start at the first sample (a minute at least), not at an empty left part.
  const from = Math.max(now - windowMs, Math.min(samples[0]?.at ?? now, now - 60_000))
  const series = useMemo(() => ({
    commits: rateSeries(win, 'commits', gap), rollbacks: rateSeries(win, 'rollbacks', gap),
    fetched: rateSeries(win, 'rowsFetched', gap), returned: rateSeries(win, 'rowsReturned', gap),
    inserted: rateSeries(win, 'rowsInserted', gap), updated: rateSeries(win, 'rowsUpdated', gap), deleted: rateSeries(win, 'rowsDeleted', gap),
    hit: hitRatioSeries(win, gap), blocksRead: rateSeries(win, 'blocksRead', gap), blocksHit: rateSeries(win, 'blocksHit', gap),
    tempBytes: rateSeries(win, 'tempBytes', gap), deadlocks: rateSeries(win, 'deadlocks', gap),
    active: gaugeSeries(win, 'active'), idleInTx: gaugeSeries(win, 'idleInTx'), waiting: gaugeSeries(win, 'waitingOnLock'), idle: gaugeSeries(win, 'idle'),
    longest: gaugeSeries(win, 'longestQueryS'),
  }), [samples, windowMs, interval])
  // The top queries: numbers from the window, text from the newest sample.
  const texts = useMemo(() => new Map((latest?.statements ?? []).map((st) => [st.id, st.query])), [latest])
  const queries = useMemo(() => sortQueries(topQueries(win), sort).slice(0, 50), [samples, windowMs, sort])
  const maxNow = Math.max(0, ...queries.map((q) => q.perSecMs ?? 0))

  const tps = (lastValue(series.commits) ?? 0) + (lastValue(series.rollbacks) ?? 0)
  const hit = lastValue(series.hit)
  const sessions = (latest?.sessions ?? []).filter((s) => sessionFilter === 'all' || s.state !== 'idle')
  const blockers = new Set(sessions.flatMap((s) => s.blockedBy ?? []))
  const tableRows = [...(tables?.list ?? [])].sort((a, b) =>
    tableView === 'reads' ? b.seqRows - a.seqRows : tableView === 'dead' ? b.deadRows - a.deadRows : b.sizeBytes - a.sizeBytes).slice(0, 15)

  const endSession = async () => {
    if (!ending) return
    const { session, terminate } = ending
    setEnding(null)
    try {
      await DBService.EndSession(session.pid, session.backendStart, terminate)
      setNotice({ text: terminate ? `Session ${session.pid} ended.` : `Statement of session ${session.pid} cancelled.`, error: false })
      sample()
    } catch (err) {
      setNotice({ text: errorMessage(err), error: true })
    }
  }

  return (
    <div className="mon">
      <header className="mon-head">
        <div className="mon-head-title">
          <h2>Monitor{latest ? ` · ${latest.database}` : ''}</h2>
          {latest && <span className="mon-sub">PostgreSQL {latest.version.split(' ')[0]} · up {duration(latest.uptimeS)}{latest.replica ? ' · standby (read-only)' : ''}</span>}
        </div>
        <div className="mon-controls">
          <label className="mon-select">Window
            <select value={windowMs} onChange={(e) => setWindowMs(Number(e.target.value))}>
              {WINDOWS.map(([label, v]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </label>
          <label className="mon-select">Every
            <select value={interval} onChange={(e) => setIntervalS(Number(e.target.value))}>
              {INTERVALS.map((v) => <option key={v} value={v}>{v} s</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
          <span className={paused ? 'mon-live paused' : 'mon-live'} title="Samples only while this tab is on screen">
            {paused ? 'Paused' : latest ? `Updated ${new Date(latest.at).toLocaleTimeString()}` : 'Reading…'}
          </span>
        </div>
      </header>
      {error && <div className="mon-banner"><Banner tone="error" title="Couldn’t read the statistics" message={error} /></div>}
      {notice && <p className={notice.error ? 'mon-notice error' : 'mon-notice'} role="status">{notice.text}</p>}

      <div className="mon-tiles">
        <Tile label="Connections" value={latest ? `${latest.connections} / ${latest.maxConnections}` : '—'} bar={latest ? latest.connections / Math.max(1, latest.maxConnections) : null}
              sub={latest ? `${latest.active} active · ${latest.idleInTx} idle in transaction` : undefined} tone={latest && latest.connections / Math.max(1, latest.maxConnections) > 0.8 ? 'bad' : undefined} />
        <Tile label="Transactions / s" value={win.length > 1 ? compact(tps) : '—'} sub={win.length > 1 ? `${compact(lastValue(series.rollbacks) ?? 0)} rollbacks / s` : 'from the second sample on'} />
        <Tile label="Cache hit" value={hit === null ? '—' : `${hit.toFixed(hit >= 99.95 ? 2 : 1)}%`} sub="blocks found in memory" tone={hit !== null && hit < 95 ? 'bad' : undefined} />
        <Tile label="Longest query" value={latest ? duration(latest.longestQueryS) : '—'} sub={latest ? `oldest transaction ${duration(latest.longestTxS)}` : undefined}
              tone={latest && latest.longestQueryS > 60 ? 'bad' : undefined} />
        <Tile label="Waiting on locks" value={latest ? String(latest.waitingOnLock) : '—'} sub="sessions blocked by another" tone={latest && latest.waitingOnLock > 0 ? 'bad' : undefined} />
        <Tile label="Database size" value={tables?.size != null ? bytes(tables.size) : '…'} sub="tables, indexes and TOAST" />
      </div>

      <div className="mon-charts">
        <LineChart title="Transactions / s" from={from} to={now} format={compact} area
                   series={[{ name: 'Commits', tone: '--ok', points: series.commits }, { name: 'Rollbacks', tone: '--error', points: series.rollbacks }]} />
        <LineChart title="Rows / s" from={from} to={now} format={compact}
                   series={[{ name: 'Read', tone: '--focus', points: series.fetched }, { name: 'Inserted', tone: '--ok', points: series.inserted },
                     { name: 'Updated', tone: '--warn', points: series.updated }, { name: 'Deleted', tone: '--error', points: series.deleted }]}
                   note="Read: rows fetched by index reads and returned to clients." />
        <LineChart title="Sessions" from={from} to={now} format={(v) => String(Math.round(v))}
                   series={[{ name: 'Active', tone: '--focus', points: series.active }, { name: 'Idle in transaction', tone: '--warn', points: series.idleInTx },
                     { name: 'Waiting on locks', tone: '--error', points: series.waiting }, { name: 'Idle', tone: '--text-subtle', points: series.idle }]} />
        <LineChart title="Cache hit %" from={from} to={now} max={100} format={(v) => `${v.toFixed(v >= 99.5 ? 1 : 0)}%`} area
                   series={[{ name: 'Hit', tone: '--ok', points: series.hit }]} note="Below 95% for long: the working set doesn’t fit in shared_buffers." />
        <LineChart title="Blocks / s" from={from} to={now} format={compact}
                   series={[{ name: 'From memory', tone: '--ok', points: series.blocksHit }, { name: 'From disk', tone: '--warn', points: series.blocksRead }]} />
        <LineChart title="Longest running query" from={from} to={now} format={(v) => duration(v)} area
                   series={[{ name: 'Longest', tone: '--kind-view', points: series.longest }]} />
        <LineChart title="Temp files written / s" from={from} to={now} format={(v) => bytes(v)} floor={1024} area
                   series={[{ name: 'Temp', tone: '--kind-matview', points: series.tempBytes }]} note="Sorts and hashes too big for work_mem spill to disk." />
        <LineChart title="Deadlocks / s" from={from} to={now} format={(v) => v.toFixed(v < 1 && v > 0 ? 2 : 0)}
                   series={[{ name: 'Deadlocks', tone: '--error', points: series.deadlocks }]} />
      </div>

      <section className="mon-panel" aria-label="Top queries">
        <header className="mon-panel-head">
          <h3>Queries that take the time</h3>
          <span className="mon-tabs" role="tablist">
            {([['now', 'Now'], ['total', 'Total time'], ['mean', 'Slowest (mean)'], ['calls', 'Most calls'], ['reads', 'Disk reads']] as [QuerySort, string][]).map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={sort === k} className="mon-tab" onClick={() => setSort(k)}>{label}</button>
            ))}
          </span>
        </header>
        {latest?.statementsNote && <p className="mon-panel-note">{latest.statementsNote}</p>}
        {queries.length > 0 && (
          <div className="mon-table-box">
            <table className="mon-table mon-queries">
              <thead><tr><th>Query</th><th>Now</th><th>Total</th><th>Calls</th><th>Mean</th><th>Max</th><th>Rows</th><th>Cache hit</th><th>Share</th></tr></thead>
              <tbody>
                {queries.map((q) => {
                  const text = texts.get(q.id) ?? ''
                  const open = openQuery === q.id
                  const h = cacheHit(q.blocksHit, q.blocksRead)
                  return [
                    <tr key={q.id} className={open ? 'open' : undefined} onClick={() => setOpenQuery(open ? null : q.id)}>
                      <td className="mon-query-cell"><code>{text.replace(/\s+/g, ' ').slice(0, 160)}</code>{q.user && <span className="mon-user">{q.user}</span>}</td>
                      <td className="num"><span className="mon-bar" aria-hidden="true"><span style={{ width: `${maxNow > 0 ? ((q.perSecMs ?? 0) * 100) / maxNow : 0}%` }} /></span>{q.perSecMs == null ? '—' : `${ms(q.perSecMs)}/s`}</td>
                      <td className="num">{ms(q.totalMs)}</td>
                      <td className="num">{compact(q.calls)}</td>
                      <td className={q.meanMs > 1000 ? 'num bad' : 'num'}>{ms(q.meanMs)}</td>
                      <td className="num">{ms(q.maxMs)}</td>
                      <td className="num">{compact(q.rows)}</td>
                      <td className={h !== null && h < 90 ? 'num bad' : 'num'}>{h === null ? '—' : `${h.toFixed(1)}%`}</td>
                      <td className="num">{q.share.toFixed(1)}%</td>
                    </tr>,
                    open && (
                      <tr key={`${q.id}-open`} className="mon-query-open">
                        <td colSpan={9}>
                          <pre>{text}</pre>
                          <div className="mon-query-actions">
                            <span>{compact(q.windowCalls ?? 0)} calls and {ms(q.windowMs)} in the window · {compact(q.tempBlocks)} temp blocks · {compact(q.blocksRead)} blocks from disk</span>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); copyText(text).then(() => setNotice({ text: 'Query copied.', error: false }), () => {}) }}>Copy</button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); onOpenSql(text) }}>Open in a query tab</button>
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
        {latest && !latest.statementsNote && queries.length === 0 && <p className="mon-panel-note">No statements recorded yet.</p>}
      </section>

      <section className="mon-panel" aria-label="Sessions">
        <header className="mon-panel-head">
          <h3>Sessions now <span className="sidebar-count">{sessions.length}</span></h3>
          <span className="mon-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={sessionFilter === 'busy'} className="mon-tab" onClick={() => setSessionFilter('busy')}>Not idle</button>
            <button type="button" role="tab" aria-selected={sessionFilter === 'all'} className="mon-tab" onClick={() => setSessionFilter('all')}>All</button>
          </span>
        </header>
        {sessions.length === 0 ? <p className="mon-panel-note">{latest ? 'No session is doing anything now.' : 'Reading…'}</p> : (
          <div className="mon-table-box">
            <table className="mon-table mon-sessions">
              <thead><tr><th>PID</th><th>User · app</th><th>Database</th><th>State</th><th>Waits for</th><th>Running</th><th>Transaction</th><th>Query</th><th /></tr></thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={`${s.pid}-${s.backendStart}`} className={s.blockedBy?.length ? 'blocked' : blockers.has(s.pid) ? 'blocker' : undefined}>
                    <td className="num">{s.pid}</td>
                    <td>{s.user}{s.application ? <span className="mon-user">{s.application}</span> : null}{s.client ? <span className="mon-user">{s.client}</span> : null}</td>
                    <td>{s.database}</td>
                    <td><span className={`mon-state ${s.state === 'active' ? 'active' : s.state.startsWith('idle in transaction') ? 'warn' : ''}`}>{s.state || '—'}</span></td>
                    <td>{s.blockedBy?.length ? <span className="bad">locked by {s.blockedBy.join(', ')}</span> : blockers.has(s.pid) ? <span className="bad">blocks others</span> : s.wait ? `${s.waitType}: ${s.wait}` : ''}</td>
                    <td className={(s.queryS ?? 0) > 60 && s.state === 'active' ? 'num bad' : 'num'}>{s.state === 'active' ? duration(s.queryS) : ''}</td>
                    <td className={(s.txS ?? 0) > 300 ? 'num bad' : 'num'}>{s.txS == null ? '' : duration(s.txS)}</td>
                    <td className="mon-query-cell" title={s.query}><code>{s.query.replace(/\s+/g, ' ').slice(0, 140)}</code></td>
                    <td className="mon-row-actions">
                      {s.state === 'active' && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEnding({ session: s, terminate: false })}>Cancel query</button>}
                      <button type="button" className="btn btn-danger btn-sm" onClick={() => setEnding({ session: s, terminate: true })}>End session</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="mon-panel" aria-label="Tables">
        <header className="mon-panel-head">
          <h3>Tables</h3>
          <span className="mon-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tableView === 'reads'} className="mon-tab" onClick={() => setTableView('reads')}>Most full reads</button>
            <button type="button" role="tab" aria-selected={tableView === 'dead'} className="mon-tab" onClick={() => setTableView('dead')}>Most dead rows</button>
            <button type="button" role="tab" aria-selected={tableView === 'size'} className="mon-tab" onClick={() => setTableView('size')}>Largest</button>
          </span>
          {tables && <span className="mon-sub">every 30 s · since the statistics were reset</span>}
        </header>
        {!tables ? <p className="mon-panel-note">Reading…</p> : (
          <div className="mon-table-box">
            <table className="mon-table">
              <thead><tr><th>Table</th><th>Size</th><th>Rows</th><th>Full reads</th><th>Rows read by them</th><th>Index reads</th><th>Dead rows</th><th>Vacuumed</th><th>Analyzed</th></tr></thead>
              <tbody>
                {tableRows.map((t) => {
                  const idxShare = t.seqScans + t.indexScans > 0 ? t.indexScans / (t.seqScans + t.indexScans) : 1
                  const deadShare = t.liveRows + t.deadRows > 0 ? t.deadRows / (t.liveRows + t.deadRows) : 0
                  return (
                    <tr key={`${t.schema}.${t.name}`}>
                      <td><code>{t.schema}.{t.name}</code></td>
                      <td className="num">{bytes(t.sizeBytes)}</td>
                      <td className="num">{compact(t.liveRows)}</td>
                      <td className={idxShare < 0.5 && t.seqRows > 1_000_000 ? 'num bad' : 'num'}>{compact(t.seqScans)}</td>
                      <td className="num">{compact(t.seqRows)}</td>
                      <td className="num">{compact(t.indexScans)}</td>
                      <td className={deadShare > 0.2 && t.deadRows > 10_000 ? 'num bad' : 'num'}>{compact(t.deadRows)}{t.liveRows + t.deadRows > 0 ? ` (${(deadShare * 100).toFixed(0)}%)` : ''}</td>
                      <td className="num">{t.vacuumedS == null ? 'never' : `${duration(t.vacuumedS)} ago`}</td>
                      <td className="num">{t.analyzedS == null ? 'never' : `${duration(t.analyzedS)} ago`}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {ending && (
        <ConfirmDialog
          title={ending.terminate ? `End session ${ending.session.pid}?` : `Cancel the query of session ${ending.session.pid}?`}
          message={<>
            {ending.terminate
              ? <>Postgres closes this connection ({ending.session.user}{ending.session.application ? `, ${ending.session.application}` : ''}). Its open transaction, if any, is rolled back.</>
              : <>Postgres stops this statement; the session stays connected. If it runs in a transaction, the transaction fails.</>}
            <pre className="mon-confirm-query">{ending.session.query.slice(0, 600)}</pre>
            Only this session: if it ended meanwhile and another took its number, nothing is done.
          </>}
          confirmLabel={ending.terminate ? 'End session' : 'Cancel query'}
          onConfirm={endSession}
          onCancel={() => setEnding(null)}
        />
      )}
    </div>
  )
}

function Tile({ label, value, sub, bar, tone }: { label: string; value: string; sub?: string; bar?: number | null; tone?: 'bad' }) {
  return (
    <div className={tone ? `mon-tile ${tone}` : 'mon-tile'}>
      <span className="mon-tile-label">{label}</span>
      <span className="mon-tile-value">{value}</span>
      {bar != null && <span className="mon-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, bar * 100)}%` }} /></span>}
      {sub && <span className="mon-tile-sub">{sub}</span>}
    </div>
  )
}
