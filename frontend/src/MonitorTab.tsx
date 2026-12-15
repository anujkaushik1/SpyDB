import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { DBService, type MonitorSample, type Session, type TableStat } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import Banner, { errorMessage } from './Banner'
import { copyText } from './clipboard'
import ConfirmDialog from './ConfirmDialog'
import LineChart from './LineChart'
import {
  bytes, cacheHit, compact, duration, flags, gaugeSeries, hitRatioSeries, lastValue, ms, rateSeries, sortQueries, topQueries, within,
  type QueryRow, type QuerySort, type SampleLike,
} from './monitor'

type Props = {
  shown: boolean // the tab is on screen: it samples only then (it asks the server nothing in the background)
  onOpenSql: (sql: string) => void // a query's text in a new query tab
}

const INTERVALS = [2, 5, 10, 30] // seconds
const WINDOWS: [string, number][] = [['5 min', 5 * 60_000], ['15 min', 15 * 60_000], ['1 hour', 60 * 60_000]]
const KEEP_MS = 60 * 60_000 // samples older than an hour go
const TABLES_EVERY_MS = 30_000 // the tables and the database's size: every 30 s
const QUERY_VIEWS: [QuerySort, string][] = [['slow', 'Slowest'], ['now', 'Busiest now'], ['total', 'Most time overall'], ['calls', 'Run most often']]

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
  const [sort, setSort] = useState<QuerySort>('slow')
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
    written: rateSeries(win, 'rowsInserted', gap).map((p, i) => {
      const u = rateSeries(win, 'rowsUpdated', gap)[i]?.v, d = rateSeries(win, 'rowsDeleted', gap)[i]?.v
      return { t: p.t, v: p.v === null || u == null || d == null ? null : p.v + u + d }
    }),
    hit: hitRatioSeries(win, gap), blocksRead: rateSeries(win, 'blocksRead', gap), blocksHit: rateSeries(win, 'blocksHit', gap),
    tempBytes: rateSeries(win, 'tempBytes', gap), deadlocks: rateSeries(win, 'deadlocks', gap),
    active: gaugeSeries(win, 'active'), idleInTx: gaugeSeries(win, 'idleInTx'), waiting: gaugeSeries(win, 'waitingOnLock'), idle: gaugeSeries(win, 'idle'),
    longest: gaugeSeries(win, 'longestQueryS'),
  }), [samples, windowMs, interval])
  // The top queries: numbers from the window, text from the newest sample.
  const texts = useMemo(() => new Map((latest?.statements ?? []).map((st) => [st.id, st.query])), [latest])
  const queries = useMemo(() => sortQueries(topQueries(win), sort).slice(0, 50), [samples, windowMs, sort])
  // The window as words ("4 min" while it fills, then "15 min").
  const windowLabel = duration(Math.max(1, (now - (win[0]?.at ?? now)) / 1000)).replace(/ \d+s$/, '')
  const since = latest?.statementsSince ? new Date(latest.statementsSince).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : ''
  const maxWindow = Math.max(0, ...queries.map((q) => q.windowShare ?? 0))
  const bar = (pct: number, of: number) => <span className="mon-bar" aria-hidden="true"><span style={{ width: `${of > 0 ? (pct * 100) / of : 0}%` }} /></span>
  const viewHelp = {
    slow: 'The slowest queries: how long one run takes on average.',
    now: `What keeps the database busy now: each query’s share of the database’s query time in the last ${windowLabel}.`,
    total: `Where the database’s time has gone${since ? ` since ${since}` : ''}: each query’s share of all query time (Postgres counts from its last restart or reset).`,
    calls: `The queries run most often${since ? ` since ${since}` : ''}.`,
  }[sort]
  const columns: [string, (q: QueryRow) => ReactNode][] = {
    slow: [['Average', (q: QueryRow) => <span className={q.meanMs >= 1000 ? 'bad' : undefined}>{ms(q.meanMs)}</span>], ['Worst', (q: QueryRow) => ms(q.maxMs)], ['Runs', (q: QueryRow) => compact(q.calls)]],
    now: [[`Share, last ${windowLabel}`, (q: QueryRow) => <>{bar(q.windowShare ?? 0, maxWindow)}{(q.windowShare ?? 0).toFixed(1)}%</>], [`Runs, last ${windowLabel}`, (q: QueryRow) => compact(q.windowCalls ?? 0)], ['Average', (q: QueryRow) => ms(q.meanMs)]],
    total: [['Share of all time', (q: QueryRow) => <>{bar(q.share, queries[0]?.share ?? 0)}{q.share.toFixed(1)}%</>], ['Time in all', (q: QueryRow) => duration(q.totalMs / 1000)], ['Runs', (q: QueryRow) => compact(q.calls)]],
    calls: [['Runs', (q: QueryRow) => compact(q.calls)], ['Average', (q: QueryRow) => ms(q.meanMs)], ['Share of all time', (q: QueryRow) => `${q.share.toFixed(1)}%`]],
  }[sort] as [string, (q: QueryRow) => ReactNode][]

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

      {(win.length > 1 && ((lastValue(series.deadlocks) ?? 0) > 0 || series.deadlocks.some((p) => (p.v ?? 0) > 0))) && (
        <p className="mon-warning bad">Deadlocks happened in this window: Postgres ended one of the transactions in each. Its log says which.</p>
      )}
      {(win.length > 1 && series.tempBytes.some((p) => (p.v ?? 0) > 0)) && (
        <p className="mon-warning">Some queries wrote temporary files (a sort or hash too big for work_mem). The queries below with “spills to disk” are the ones.</p>
      )}
      <div className="mon-charts">
        <LineChart title="Transactions per second" from={from} to={now} format={compact} area
                   series={[{ name: 'Committed', tone: '--ok', points: series.commits }, { name: 'Rolled back', tone: '--error', points: series.rollbacks }]} />
        <LineChart title="Rows per second" from={from} to={now} format={compact}
                   series={[{ name: 'Read', tone: '--focus', points: series.fetched }, { name: 'Written', tone: '--warn', points: series.written }]}
                   note="Written: inserted, updated and deleted." />
        <LineChart title="Sessions" from={from} to={now} format={(v) => String(Math.round(v))}
                   series={[{ name: 'Running a query', tone: '--focus', points: series.active }, { name: 'Waiting on a lock', tone: '--error', points: series.waiting },
                     { name: 'Idle in a transaction', tone: '--warn', points: series.idleInTx }]}
                   note="Idle in a transaction: it holds its locks while it does nothing." />
        <LineChart title="Longest running query" from={from} to={now} format={(v) => duration(v)} area
                   series={[{ name: 'Running for', tone: '--kind-view', points: series.longest }]} />
      </div>

      <section className="mon-panel" aria-label="Top queries">
        <header className="mon-panel-head">
          <h3>Queries</h3>
          <span className="mon-tabs" role="tablist">
            {QUERY_VIEWS.map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={sort === k} className="mon-tab" onClick={() => setSort(k)}>{label}</button>
            ))}
          </span>
        </header>
        <p className="mon-panel-note">{viewHelp}</p>
        {latest?.statementsNote && <p className="mon-panel-note warn">{latest.statementsNote}</p>}
        {queries.length > 0 && (
          <div className="mon-table-box">
            <table className="mon-table mon-queries">
              <thead><tr><th>Query</th>{columns.map(([h]) => <th key={h}>{h}</th>)}</tr></thead>
              <tbody>
                {queries.map((q) => {
                  const text = texts.get(q.id) ?? ''
                  const open = openQuery === q.id
                  const fl = flags(q)
                  return [
                    <tr key={q.id} className={open ? 'open' : undefined} onClick={() => setOpenQuery(open ? null : q.id)}>
                      <td className="mon-query-cell">
                        <code>{text.replace(/\s+/g, ' ').slice(0, 180)}</code>
                        <span className="mon-query-meta">
                          {q.user && <span className="mon-user">{q.user}</span>}
                          {fl.map((f) => <span key={f.text} className={`mon-flag ${f.tone}`} title={f.why}>{f.text}</span>)}
                        </span>
                      </td>
                      {columns.map(([h, cell]) => <td key={h} className="num">{cell(q)}</td>)}
                    </tr>,
                    open && (
                      <tr key={`${q.id}-open`} className="mon-query-open">
                        <td colSpan={columns.length + 1}>
                          <pre>{text}</pre>
                          <p className="mon-query-facts">
                            Runs {compact(q.calls)} times, {ms(q.meanMs)} on average, {ms(q.maxMs)} at worst; {compact(q.calls > 0 ? q.rows / q.calls : 0)} rows per run.
                            {cacheHit(q.blocksHit, q.blocksRead) !== null && ` ${Math.round(cacheHit(q.blocksHit, q.blocksRead) ?? 0)}% of what it reads is in memory.`}
                            {` ${q.share.toFixed(1)}% of all query time${since ? ` since ${since}` : ''}.`}
                            {q.windowCalls ? ` In the last ${windowLabel}: ${compact(q.windowCalls)} runs, ${(q.windowShare ?? 0).toFixed(0)}% of the time.` : ''}
                          </p>
                          <div className="mon-query-actions">
                            <span>$1, $2…: Postgres keeps one row for a query whatever its values.</span>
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
        {latest && !latest.statementsNote && queries.length === 0 && (
          <p className="mon-panel-note">{sort === 'now' ? `No query ran in the last ${windowLabel}${win.length < 3 ? ' (it measures from when you opened the Monitor)' : ''}.` : 'No queries recorded yet.'}</p>
        )}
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
