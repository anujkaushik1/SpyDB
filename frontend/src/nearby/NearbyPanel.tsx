import { useEffect, useRef, useState, type FormEvent } from 'react'
import { errorMessage } from '../Banner'
import { NearbyIcon, PlusIcon, Spinner, XIcon } from '../icons'
import { useDismiss } from '../useDismiss'
import Avatar from './Avatar'
import { personDetail } from './nearby'
import { useNearby } from './useNearby'

// The rail's Nearby button and its panel: who you appear as, the switch
// for receiving queries, and the SpyDBs on this network.
export function NearbyButton() {
  const nb = useNearby()
  const box = useRef<HTMLDivElement>(null)
  useDismiss(nb.panelOpen, box, () => nb.setPanelOpen(false))
  const count = nb.peers.length
  const off = nb.me && !nb.me.receiving
  return (
    <div className="nb-rail" ref={box}>
      <button type="button" className={`rail-btn rail-nearby${nb.panelOpen ? ' active' : ''}${off ? ' off' : ''}`} aria-haspopup="dialog" aria-expanded={nb.panelOpen}
              aria-label={`Nearby: ${count === 1 ? '1 person' : `${count} people`} on this network`} title="Nearby: send queries to SpyDB on this network"
              onClick={() => nb.setPanelOpen(!nb.panelOpen)}>
        <NearbyIcon />
        {count > 0 && <span className="nb-rail-count">{count > 9 ? '9+' : count}</span>}
      </button>
      {nb.panelOpen && <NearbyPanel />}
    </div>
  )
}

function NearbyPanel() {
  const nb = useNearby()
  const me = nb.me
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const toggle = async () => {
    if (!me) return
    setBusy(true)
    setError(null)
    try { await nb.setReceiving(!me.receiving) } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return (
    <div className="nb-panel" role="dialog" aria-label="Nearby">
      <header className="nb-panel-head">
        <div>
          <p className="nb-panel-title">Nearby</p>
          <p className="nb-panel-sub">SpyDB on this network</p>
        </div>
        <button type="button" className="icon-btn nb-close" aria-label="Close" onClick={() => nb.setPanelOpen(false)}><XIcon /></button>
      </header>

      {me && (
        <section className="nb-me" aria-label="You">
          <Avatar id={me.id} name={me.name} size="lg" />
          <div className="nb-me-text">
            <p className="nb-me-name">{me.name} <span className="nb-you">You</span></p>
            <p className="nb-me-detail" title={personDetail(me)}>{personDetail(me)}</p>
            {me.addresses?.[0] && <p className="nb-me-addr" title="Your address on this network: others can add you by it">{me.addresses.slice(0, 2).map((ip) => me.port === 47800 ? ip : `${ip}:${me.port}`).join(' · ')}</p>}
          </div>
          <label className={me.receiving ? 'nb-switch on' : 'nb-switch'} title={me.receiving ? 'Turn off: nobody can send you queries' : 'Turn on: others can send you queries'}>
            <input type="checkbox" checked={me.receiving} disabled={busy} onChange={toggle} aria-label="Receive queries" />
            <span className="nb-switch-track" aria-hidden="true" />
          </label>
        </section>
      )}
      <p className="nb-me-note">
        {me?.receiving
          ? 'Others on this network can send you queries. You see each one first, and nothing runs by itself.'
          : 'Receiving is off: others don’t see you, and nobody can send you queries. You can still send.'}
      </p>
      {error && <p className="nb-problem">{error}</p>}
      {me?.problem && me.problem !== 'Starting…' && <p className="nb-problem">{me.problem}</p>}

      <div className="nb-section-title">
        People <span className="nb-section-count">{nb.peers.length}</span>
      </div>
      {nb.peers.length > 0 ? (
        <ul className="nb-people">
          {nb.peers.map((p) => (
            <li key={p.id} className="nb-person" title={`${p.name} · ${p.address}`}>
              <Avatar id={p.id} name={p.name} live={!p.unreachable} />
              <span className="nb-person-text">
                <span className="nb-person-name">{p.name}</span>
                <span className="nb-person-detail">{p.unreachable ? `Unreachable · ${p.address}` : personDetail(p)}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : <Searching />}
      <AddByAddress />
    </div>
  )
}

// No one found yet: a radar, and after a while, why it may be.
export function Searching({ compact }: { compact?: boolean }) {
  const [long, setLong] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLong(true), 12000)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div className={compact ? 'nb-searching compact' : 'nb-searching'} role="status">
      <div className="nb-radar" aria-hidden="true">
        <span className="nb-radar-ring" /><span className="nb-radar-ring" /><span className="nb-radar-ring" />
        <span className="nb-radar-core"><NearbyIcon /></span>
      </div>
      <p className="nb-searching-title">Looking for SpyDB on this network…</p>
      <p className="nb-searching-text">
        {long
          ? 'Still no one. Make sure they have SpyDB open on the same Wi-Fi. Some office networks block computers from talking to each other: then add them by address.'
          : 'Ask them to open SpyDB on the same Wi-Fi or network.'}
      </p>
    </div>
  )
}

function AddByAddress() {
  const nb = useNearby()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [state, setState] = useState<{ busy: boolean; error: string | null; added: string | null }>({ busy: false, error: null, added: null })
  const add = async (e: FormEvent) => {
    e.preventDefault()
    if (!text.trim()) return
    setState({ busy: true, error: null, added: null })
    try {
      const p = await nb.addByAddress(text)
      setState({ busy: false, error: null, added: p.name })
      setText('')
    } catch (err) {
      setState({ busy: false, error: errorMessage(err), added: null })
    }
  }
  if (!open) {
    return (
      <button type="button" className="nb-add-link" onClick={() => setOpen(true)}>
        <PlusIcon /> Add by address
      </button>
    )
  }
  return (
    <form className="nb-add" onSubmit={add}>
      <div className="nb-add-row">
        <input className="nb-add-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="192.168.1.23" autoFocus
               aria-label="Their IP address" spellCheck={false} autoComplete="off" />
        <button type="submit" className="btn btn-secondary btn-sm" disabled={state.busy || !text.trim()}>{state.busy ? <Spinner /> : 'Add'}</button>
      </div>
      <p className={state.error ? 'nb-add-note error' : 'nb-add-note'}>
        {state.error ?? (state.added ? `Added ${state.added}.` : 'Their address is in their Nearby panel, under their name.')}
      </p>
    </form>
  )
}
