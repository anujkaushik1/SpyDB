import { useEffect, useState } from 'react'
import type { Offer } from '../../bindings/github.com/anujkaushik1/SpyDB/share'
import { copyText } from '../clipboard'
import { CopyIcon, TickIcon, XIcon } from '../icons'
import Avatar from './Avatar'
import { ENGINE_LABEL, firstName, personDetail, preview, since, type Sent } from './nearby'
import { ENGINE_LOGO } from './SendDialog'
import { useNearby } from './useNearby'

// The bottom-right corner: queries sent to you, each with Decline and Open
// in new tab; and the answers to the ones you sent.
export default function NearbyCorner({ onOpen }: { onOpen: (offer: Offer) => void }) {
  const nb = useNearby()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (nb.offers.length === 0) return
    const timer = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(timer)
  }, [nb.offers.length])
  if (nb.offers.length === 0 && nb.toasts.length === 0) return null
  return (
    <div className="nb-corner" aria-live="polite">
      {nb.toasts.map((s) => <AnswerToast key={s.offerId} s={s} onClose={() => nb.dismissToast(s.offerId)} />)}
      {nb.offers.map((o) => (
        <OfferCard key={o.id} offer={o} now={now}
                   onDecline={() => nb.respond(o, false)}
                   onOpen={() => { nb.respond(o, true); onOpen(o) }} />
      ))}
    </div>
  )
}

function OfferCard({ offer, now, onDecline, onOpen }: { offer: Offer; now: number; onDecline: () => void; onOpen: () => void }) {
  const [copied, setCopied] = useState(false)
  const Logo = ENGINE_LOGO[offer.engine]
  const left = Math.max(0, Math.min(1, (offer.expiresAt - now) / (offer.expiresAt - offer.sentAt)))
  const copy = async () => {
    try { await copyText(offer.sql); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* the card stays as it is */ }
  }
  return (
    <article className="nb-card" role="alertdialog" aria-label={`Query from ${offer.from.name}`}>
      <header className="nb-card-head">
        <Avatar id={offer.from.id} name={offer.from.name} />
        <div className="nb-card-who">
          <p className="nb-card-title"><b>{offer.from.name}</b> sent you a query</p>
          <p className="nb-card-sub">{personDetail(offer.from)} · {since(offer.sentAt, now)}</p>
        </div>
      </header>
      {offer.note && <p className="nb-card-note">{offer.note}</p>}
      <div className="nb-code-box small">
        <span className="nb-engine">{Logo && <span className={`nb-engine-logo conn-icon-${offer.engine === 'duckdb' ? 'files' : offer.engine}`}><Logo /></span>}{ENGINE_LABEL[offer.engine] ?? offer.engine}{offer.database ? ` · ${offer.database}` : ''}</span>
        <button type="button" className="nb-copy" onClick={copy} aria-label="Copy the query" title="Copy the query">{copied ? <TickIcon /> : <CopyIcon />}</button>
        <pre className="nb-code">{preview(offer.sql, 5, 90)}</pre>
      </div>
      <footer className="nb-card-foot">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onDecline}>Decline</button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onOpen}>Open in new tab</button>
      </footer>
      <span className="nb-card-time" style={{ transform: `scaleX(${left})` }} aria-hidden="true" title="It goes after 10 minutes" />
    </article>
  )
}

function AnswerToast({ s, onClose }: { s: Sent; onClose: () => void }) {
  const words = s.status === 'accepted' ? 'opened your query' : s.status === 'rejected' ? 'declined your query' : s.status === 'expired' ? 'didn’t answer in 10 minutes' : 'got your query'
  return (
    <div className={`nb-toast ${s.status}`} role="status">
      <Avatar id={s.to.id} name={s.to.name} size="sm" />
      <p className="nb-toast-text"><b>{firstName(s.to.name)}</b> {words}</p>
      {s.status === 'accepted' && <span className="nb-toast-mark" aria-hidden="true"><TickIcon /></span>}
      <button type="button" className="icon-btn nb-toast-close" aria-label="Dismiss" onClick={onClose}><XIcon /></button>
    </div>
  )
}
