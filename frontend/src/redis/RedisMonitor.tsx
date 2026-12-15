import { useEffect, useMemo, useRef, useState } from 'react'
import { Service as Redis, type ClientInfo, type MonitorSample } from '../../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import Banner, { errorMessage } from '../Banner'
import ConfirmDialog from '../ConfirmDialog'
import LineChart from '../LineChart'
import { bytes, compact, duration, rate, type Point } from '../monitor'
import { busiestCommands } from './redisKeys'

const KEEP_MS = 60 * 60_000

// The Redis Monitor, in the Postgres Monitor's plain style: figures, four
// graphs, the commands that take the time, the slow log and the clients.
// It samples INFO only while its tab is on screen.
export default function RedisMonitor({ shown }: { shown: boolean }) {
  const [samples, setSamples] = useState<MonitorSample[]>([])
  const [error, setError] = useState<string | null>(null)
  const [interval, setIntervalS] = useState(5)
  const [paused, setPaused] = useState(false)
  const [ending, setEnding] = useState<ClientInfo | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const busy = useRef(false)
  const sample = async () => {
    if (busy.current) return
    busy.current = true
    try {
      const s = await Redis.MonitorSample()
      setSamples((cur) => [...cur.filter((x) => x.at >= s.at - KEEP_MS).map((x) => ({ ...x, slowLog: [], clientList: [] })), s])
      setError(null)
    } catch (err) { setError(errorMessage(err)) } finally { busy.current = false }
  }
  useEffect(() => {
    if (!shown || paused) return
    sample()
    const t = window.setInterval(sample, interval * 1000)
    return () => window.clearInterval(t)
  }, [shown, paused, interval])
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 4000); return () => clearTimeout(t) }, [notice])

  const last = samples[samples.length - 1]
  const now = last?.at ?? Date.now()
  const from = Math.max(now - 15 * 60_000, Math.min(samples[0]?.at ?? now, now - 60_000))
  const gap = interval * 2500
  const series = useMemo(() => {
    const rateOf = (key: keyof MonitorSample): Point[] => samples.slice(1).map((b, i) => {
      const a = samples[i]
      return { t: b.at, v: b.at - a.at > gap ? null : rate(a[key] as number, b[key] as number, b.at - a.at) }
    })
    const hits = samples.slice(1).map((b, i) => {
      const a = samples[i], h = b.hits - a.hits, m = b.misses - a.misses
      return { t: b.at, v: h + m > 0 && h >= 0 && m >= 0 ? (h * 100) / (h + m) : null }
    })
    return {
      ops: rateOf('commands'), hits, netIn: rateOf('netIn'), netOut: rateOf('netOut'),
      memory: samples.map((s) => ({ t: s.at, v: s.usedMemory })), clients: samples.map((s) => ({ t: s.at, v: s.clients })),
      evicted: rateOf('evicted'),
    }
  }, [samples])
  // Commands that take the time, over the window (first sample → newest),
  // without the Monitor's own reads (one set per sample in between).
  const busiest = useMemo(() => samples.length < 2 ? [] : busiestCommands(samples[0].commandStats ?? [], last.commandStats ?? [], samples.length - 1), [samples])
  // The graph's newest rate (between the last two samples); Redis's own
  // instantaneous_ops_per_sec until there are two.
  const opsNow = [...series.ops].reverse().find((p) => p.v !== null)?.v ?? null
  const hit = [...series.hits].reverse().find((p) => p.v !== null)?.v ?? null
  const evictedNow = series.evicted.some((p) => (p.v ?? 0) > 0)

  return (
    <div className="mon">
      <header className="mon-head">
        <div className="mon-head-title">
          <h2>Redis Monitor</h2>
          {last && <span className="mon-sub">Redis {last.version} · {last.role} · up {duration(last.uptimeS)}</span>}
        </div>
        <div className="mon-controls">
          <label className="mon-select">Every
            <select value={interval} onChange={(e) => setIntervalS(Number(e.target.value))}>{[2, 5, 10, 30].map((v) => <option key={v} value={v}>{v} s</option>)}</select>
          </label>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
          <span className={paused ? 'mon-live paused' : 'mon-live'}>{paused ? 'Paused' : last ? `Updated ${new Date(last.at).toLocaleTimeString()}` : 'Reading…'}</span>
        </div>
      </header>
      {error && <div className="mon-banner"><Banner tone="error" title="Couldn’t read INFO" message={error} /></div>}
      {notice && <p className="mon-notice" role="status">{notice}</p>}
      {last && (
        <div className="mon-tiles">
          <Tile label="Memory" value={last.maxMemory > 0 ? `${bytes(last.usedMemory)} / ${bytes(last.maxMemory)}` : bytes(last.usedMemory)}
                sub={last.maxMemory > 0 ? `at the limit: ${last.policy}` : 'no limit set (maxmemory)'} bar={last.maxMemory > 0 ? last.usedMemory / last.maxMemory : null}
                bad={last.maxMemory > 0 && last.usedMemory / last.maxMemory > 0.9} />
          <Tile label="Commands / s" value={compact(opsNow ?? last.opsPerSec)} sub={`${compact(last.commands)} since start`} />
          <Tile label="Hit rate" value={hit === null ? '—' : `${hit.toFixed(1)}%`} sub="reads that found their key" bad={hit !== null && hit < 80} />
          <Tile label="Clients" value={String(last.clients)} sub={last.blocked ? `${last.blocked} waiting (blocked)` : 'connected now'} />
          <Tile label="Keys" value={compact(last.keys)} sub={`${compact(last.expires)} with an expiry`} />
          <Tile label="Evicted" value={compact(last.evicted)} sub="keys pushed out at the memory limit" bad={evictedNow} />
        </div>
      )}
      {evictedNow && <p className="mon-warning bad">Keys are being evicted now: Redis is at its memory limit and drops keys ({last?.policy}).</p>}
      <div className="mon-charts">
        <LineChart title="Commands per second" from={from} to={now} format={compact} area series={[{ name: 'Commands', tone: '--focus', points: series.ops }]} />
        <LineChart title="Hit rate %" from={from} to={now} max={100} format={(v) => `${v.toFixed(0)}%`} area series={[{ name: 'Hits', tone: '--ok', points: series.hits }]}
                   note="Of the reads, how many found their key. Low: the cache misses a lot." />
        <LineChart title="Memory used" from={from} to={now} format={(v) => bytes(v)} area series={[{ name: 'Used', tone: '--kind-view', points: series.memory }]} />
        <LineChart title="Network per second" from={from} to={now} format={(v) => bytes(v)} floor={1024}
                   series={[{ name: 'In', tone: '--focus', points: series.netIn }, { name: 'Out', tone: '--warn', points: series.netOut }]} />
      </div>
      <section className="mon-panel" aria-label="Busiest commands">
        <header className="mon-panel-head"><h3>Commands that take the time</h3></header>
        <p className="mon-panel-note">Each command’s share of Redis’s time since you opened the Monitor (without the Monitor’s own INFO, SLOWLOG and CLIENT reads).</p>
        {busiest.length === 0 ? <p className="mon-panel-note">{samples.length < 2 ? 'From the second sample on.' : 'No command ran in this window.'}</p> : (
          <div className="mon-table-box"><table className="mon-table">
            <thead><tr><th>Command</th><th>Share of time</th><th>Calls</th><th>Average</th></tr></thead>
            <tbody>{busiest.map((r) => (
              <tr key={r.name}><td><code>{r.name}</code></td><td className="num">{r.share.toFixed(1)}%</td><td className="num">{compact(r.calls)}</td>
                <td className={r.avg > 10_000 ? 'num bad' : 'num'}>{r.avg >= 1000 ? `${(r.avg / 1000).toFixed(1)} ms` : `${r.avg.toFixed(0)} µs`}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <section className="mon-panel" aria-label="Slow log">
        <header className="mon-panel-head"><h3>Slow log</h3></header>
        <p className="mon-panel-note">Commands slower than the server’s slowlog-log-slower-than, newest first.</p>
        {last?.slowLogNote && <p className="mon-panel-note warn">{last.slowLogNote}</p>}
        {last && (last.slowLog ?? []).length > 0 && (
          <div className="mon-table-box"><table className="mon-table">
            <thead><tr><th>Command</th><th>Took</th><th>When</th><th>Client</th></tr></thead>
            <tbody>{(last.slowLog ?? []).map((e) => (
              <tr key={e.id}><td className="mon-query-cell"><code>{e.command.slice(0, 200)}</code></td>
                <td className={e.micros > 100_000 ? 'num bad' : 'num'}>{e.micros >= 1000 ? `${(e.micros / 1000).toFixed(1)} ms` : `${e.micros} µs`}</td>
                <td className="num">{new Date(e.at * 1000).toLocaleTimeString()}</td><td>{e.client}{e.name ? ` (${e.name})` : ''}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <section className="mon-panel" aria-label="Clients">
        <header className="mon-panel-head"><h3>Clients <span className="sidebar-count">{last?.clientList?.length ?? 0}</span></h3></header>
        {last?.clientsNote && <p className="mon-panel-note warn">{last.clientsNote}</p>}
        {last && (last.clientList ?? []).length > 0 && (
          <div className="mon-table-box"><table className="mon-table mon-sessions">
            <thead><tr><th>Address</th><th>Name</th><th>DB</th><th>Last command</th><th>Idle</th><th>Connected</th><th /></tr></thead>
            <tbody>{(last.clientList ?? []).map((c) => (
              <tr key={c.id}><td>{c.addr}</td><td>{c.name}{c.self ? <span className="mon-user">SpyDB</span> : null}</td><td className="num">{c.db}</td><td><code>{c.command}</code></td>
                <td className="num">{duration(c.idleS)}</td><td className="num">{duration(c.ageS)}</td>
                <td className="mon-row-actions">{!c.self && <button type="button" className="btn btn-danger btn-sm" onClick={() => setEnding(c)}>End</button>}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      {ending && (
        <ConfirmDialog title={`End client ${ending.addr}?`} message={`Redis closes this connection (${ending.name || 'no name'}, last command ${ending.command}). The program on the other side may connect again.`}
                       confirmLabel="End client" onCancel={() => setEnding(null)}
                       onConfirm={async () => { const c = ending; setEnding(null); try { await Redis.EndClient(c.id, c.addr); setNotice(`Client ${c.addr} ended.`); sample() } catch (err) { setNotice(errorMessage(err)) } }} />
      )}
    </div>
  )
}

function Tile({ label, value, sub, bar, bad }: { label: string; value: string; sub?: string; bar?: number | null; bad?: boolean }) {
  return (
    <div className={bad ? 'mon-tile bad' : 'mon-tile'}>
      <span className="mon-tile-label">{label}</span>
      <span className="mon-tile-value">{value}</span>
      {bar != null && <span className="mon-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, bar * 100)}%` }} /></span>}
      {sub && <span className="mon-tile-sub">{sub}</span>}
    </div>
  )
}
