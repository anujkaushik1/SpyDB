import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Peer } from '../../bindings/github.com/anujkaushik1/SpyDB/share'
import { ClickHouseLogo, FilesLogo, PostgresLogo, SendIcon, Spinner, TickIcon, XIcon } from '../icons'
import Avatar from './Avatar'
import { ENGINE_LABEL, lineCount, personDetail, preview, sendLabel, statusText, type Sent } from './nearby'
import { Searching } from './NearbyPanel'
import { useNearby } from './useNearby'

export const ENGINE_LOGO: Record<string, () => ReactNode> = { postgres: PostgresLogo, clickhouse: ClickHouseLogo, duckdb: FilesLogo }

const MAX_NOTE = 500

// Send query: what to send (the selection or the whole editor), to whom
// (the SpyDBs on this network), a note. Then each person's answer, live.
export default function SendDialog() {
  const nb = useNearby()
  const c = nb.compose!
  const hasSelection = c.selection.trim() !== '' && c.selection.trim() !== c.sql.trim()
  const [whole, setWhole] = useState(!hasSelection)
  const [picked, setPicked] = useState<Set<string>>(() => new Set(nb.peers.length === 1 ? [nb.peers[0].id] : []))
  const [note, setNote] = useState('')
  const [phase, setPhase] = useState<'compose' | 'sending' | 'sent'>('compose')
  const [batch, setBatch] = useState<string[]>([])
  const sql = whole ? c.sql : c.selection
  const chosen = nb.peers.filter((p) => picked.has(p.id))
  const results = useMemo(() => batch.map((id) => nb.sent.find((s) => s.offerId === id)).filter((s): s is Sent => !!s), [batch, nb.sent])
  const Logo = ENGINE_LOGO[c.engine]

  const toggle = (p: Peer) => setPicked((s) => {
    const next = new Set(s)
    if (next.has(p.id)) next.delete(p.id)
    else next.add(p.id)
    return next
  })
  const send = async () => {
    if (chosen.length === 0 || !sql.trim()) return
    setPhase('sending')
    const made = await nb.send(chosen, { ...c, note, whole })
    setBatch(made.map((s) => s.offerId))
    nb.showInDialog(made.map((s) => s.offerId))
    setPhase('sent')
  }
  const [retrying, setRetrying] = useState(false)
  const retry = async () => {
    const failed = results.filter((s) => s.status === 'failed')
    const targets = nb.peers.filter((p) => failed.some((s) => s.to.id === p.id))
    if (!targets.length || retrying) return
    setRetrying(true)
    const made = await nb.send(targets, { ...c, note, whole })
    const ids = results.map((s) => made.find((m) => m.to.id === s.to.id)?.offerId ?? s.offerId)
    nb.showInDialog(ids)
    setBatch(ids)
    setRetrying(false)
  }
  const close = () => nb.closeCompose()
  // Esc closes it wherever the focus is (the dialog's own keys need it inside).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); nb.closeCompose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [nb.closeCompose]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="palette-backdrop centered nb-backdrop" onMouseDown={close}>
      <div className="nb-send" role="dialog" aria-label="Send query" onMouseDown={(e) => e.stopPropagation()}
           onKeyDown={(e) => {
             if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && phase === 'compose') { e.preventDefault(); send() }
           }}>
        <header className="nb-send-head">
          <span className="nb-send-badge" aria-hidden="true"><SendIcon /></span>
          <div className="nb-send-heading">
            <p className="nb-send-title">{phase === 'sent' ? 'Sent' : 'Send query'}</p>
            <p className="nb-send-sub">{phase === 'sent' ? 'Answers show here. A query waits 10 minutes for one.' : 'It opens in a new tab there. Nothing runs by itself.'}</p>
          </div>
          <button type="button" className="icon-btn nb-close" aria-label="Close" onClick={close}><XIcon /></button>
        </header>

        {phase !== 'sent' ? (<>
          {hasSelection && (
            <div className="nb-seg" role="radiogroup" aria-label="What to send">
              <button type="button" role="radio" aria-checked={!whole} className={!whole ? 'on' : ''} onClick={() => setWhole(false)}>
                Selection <span>{lineCount(c.selection)} {lineCount(c.selection) === 1 ? 'line' : 'lines'}</span>
              </button>
              <button type="button" role="radio" aria-checked={whole} className={whole ? 'on' : ''} onClick={() => setWhole(true)}>
                Whole editor <span>{lineCount(c.sql)} {lineCount(c.sql) === 1 ? 'line' : 'lines'}</span>
              </button>
            </div>
          )}
          <div className="nb-code-box">
            <span className="nb-engine">{Logo && <span className={`nb-engine-logo conn-icon-${c.engine === 'duckdb' ? 'files' : c.engine}`}><Logo /></span>}{ENGINE_LABEL[c.engine] ?? c.engine}{c.database ? ` · ${c.database}` : ''}</span>
            <pre className="nb-code">{preview(sql, 7)}</pre>
          </div>

          <div className="nb-field-label">
            <span>To</span>
            {nb.peers.length > 1 && (
              <button type="button" className="link-btn" onClick={() => setPicked(picked.size === nb.peers.length ? new Set() : new Set(nb.peers.map((p) => p.id)))}>
                {picked.size === nb.peers.length ? 'Clear' : 'Everyone'}
              </button>
            )}
          </div>
          {nb.peers.length > 0 ? (
            <ul className="nb-pick" role="group" aria-label="People nearby">
              {nb.peers.map((p) => {
                const on = picked.has(p.id)
                return (
                  <li key={p.id}>
                    <button type="button" role="checkbox" aria-checked={on} className={on ? 'nb-pick-row on' : 'nb-pick-row'} onClick={() => toggle(p)}>
                      <Avatar id={p.id} name={p.name} live={!p.unreachable} />
                      <span className="nb-person-text">
                        <span className="nb-person-name">{p.name}</span>
                        <span className="nb-person-detail">{p.unreachable ? `Unreachable · ${p.address}` : personDetail(p)}</span>
                      </span>
                      <span className="nb-check" aria-hidden="true">{on && <TickIcon />}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : <Searching compact />}

          <textarea className="nb-note" value={note} onChange={(e) => setNote(e.target.value.slice(0, MAX_NOTE))} rows={2}
                    placeholder="Add a note (optional)" aria-label="Note" />
          <footer className="nb-send-foot">
            <span className="nb-send-hint">{nb.me ? <>You appear as <b>{nb.me.name}</b></> : ''}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={close}>Cancel</button>
            <button type="button" className="btn btn-primary btn-sm nb-send-btn" onClick={send} disabled={chosen.length === 0 || !sql.trim() || phase === 'sending'}>
              {phase === 'sending' ? <><Spinner /> Sending…</> : <><SendIcon /> {sendLabel(chosen)}</>}
            </button>
          </footer>
        </>) : (<>
          <ul className="nb-results" aria-label="Answers">
            {results.map((s) => {
              const st = statusText(s)
              return (
                <li key={s.offerId} className="nb-result">
                  <Avatar id={s.to.id} name={s.to.name} />
                  <span className="nb-person-text">
                    <span className="nb-person-name">{s.to.name}</span>
                    <span className="nb-person-detail">{personDetail(s.to)}</span>
                  </span>
                  <span className={`nb-status ${st.tone}`} title={st.text}>
                    {st.tone === 'wait' && <span className="nb-status-pulse" aria-hidden="true" />}
                    {st.tone === 'ok' && <TickIcon />}
                    <span className="nb-status-text">{st.text}</span>
                  </span>
                </li>
              )
            })}
          </ul>
          <footer className="nb-send-foot">
            <span className="nb-send-hint">{results.some((s) => s.status === 'waiting') ? 'You can close this: answers also show in the corner.' : ''}</span>
            {results.some((s) => s.status === 'failed' && nb.peers.some((p) => p.id === s.to.id)) && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={retrying} onClick={retry}>
                {retrying ? 'Retrying…' : 'Retry failed'}
              </button>
            )}
            <button type="button" className="btn btn-primary btn-sm" onClick={close} autoFocus>Done</button>
          </footer>
        </>)}
      </div>
    </div>
  )
}
