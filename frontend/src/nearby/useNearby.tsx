import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Events } from '@wailsio/runtime'
import { Service as Share, type Me, type Offer, type Peer } from '../../bindings/github.com/anujkaushik1/SpyDB/share'

// Go's share.Answer, sent only as an event (so not in the bindings).
type Answer = { offerId: string; from: Peer; status: string }
import { errorMessage } from '../Banner'
import { preview, type Sent } from './nearby'

// What the Send dialog sends: the editor's text, its selection, and where
// it came from.
export type Compose = { sql: string; selection: string; engine: string; database: string }

export type NearbyState = {
  me: Me | null
  peers: Peer[]
  offers: Offer[] // waiting for your answer, oldest first
  sent: Sent[] // what you sent, newest first, with their answers
  toasts: Sent[] // answers to show in the corner
  compose: Compose | null // the Send dialog, when open
  panelOpen: boolean
  openCompose: (c: Compose) => void
  closeCompose: () => void
  setPanelOpen: (open: boolean) => void
  setReceiving: (on: boolean) => Promise<void>
  send: (to: Peer[], c: Compose & { note: string; whole: boolean }) => Promise<Sent[]>
  respond: (offer: Offer, accept: boolean) => Promise<void>
  addByAddress: (address: string) => Promise<Peer>
  dismissToast: (offerId: string) => void
  showInDialog: (offerIds: string[]) => void // the open dialog shows these answers: no toast for them
}

const NearbyContext = createContext<NearbyState | null>(null)
export const NearbyProvider = NearbyContext.Provider
export function useNearby(): NearbyState {
  const s = useContext(NearbyContext)
  if (!s) throw new Error('useNearby outside NearbyProvider')
  return s
}

const TOAST_MS = 7000

// The state of Nearby for the whole window: Go's share service read at
// start, then kept up to date from its events.
export function useNearbyState(): NearbyState {
  const [me, setMe] = useState<Me | null>(null)
  const [peers, setPeers] = useState<Peer[]>([])
  const [offers, setOffers] = useState<Offer[]>([])
  const [sent, setSent] = useState<Sent[]>([])
  const [toasts, setToasts] = useState<string[]>([])
  const [compose, setCompose] = useState<Compose | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  // Share.Send waits for every delivery. Someone can accept before
  // another computer times out and before we have this batch's offer IDs.
  const pending = useRef(new Set<Map<string, Sent['status']>>())
  const inDialog = useRef(new Set<string>())

  useEffect(() => {
    // An old Go side has no share service: Nearby stays empty.
    Share.Me().then(setMe).catch(() => {})
    Share.Peers().then((p) => setPeers(p ?? [])).catch(() => {})
    Share.Incoming().then((o) => setOffers(o ?? [])).catch(() => {})
    const offs = [
      Events.On('spydb:share-me', (e) => setMe(e.data as Me)),
      Events.On('spydb:share-peers', (e) => setPeers((e.data as Peer[] | null) ?? [])),
      Events.On('spydb:share-offer', (e) => {
        const o = e.data as Offer
        setOffers((list) => (list.some((x) => x.id === o.id) ? list : [...list, o]))
      }),
      Events.On('spydb:share-offer-gone', (e) => setOffers((list) => list.filter((x) => x.id !== (e.data as string)))),
      Events.On('spydb:share-answer', (e) => {
        const a = e.data as Answer
        for (const batch of pending.current) batch.set(a.offerId, a.status as Sent['status'])
        setSent((list) => list.map((s) => (s.offerId === a.offerId ? { ...s, status: a.status as Sent['status'] } : s)))
        // An answer the open dialog shows stays there; any other goes in the corner.
        if (!inDialog.current.has(a.offerId)) setToasts((t) => (t.includes(a.offerId) ? t : [...t, a.offerId]))
      }),
    ]
    return () => offs.forEach((off) => off())
  }, [])

  // Answers leave the corner by themselves.
  useEffect(() => {
    if (toasts.length === 0) return
    const timer = setTimeout(() => setToasts((t) => t.slice(1)), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toasts])

  const setReceiving = useCallback(async (on: boolean) => { setMe(await Share.SetReceiving(on)) }, [])

  const send = useCallback(async (to: Peer[], c: Compose & { note: string; whole: boolean }) => {
    const sql = c.whole || !c.selection.trim() ? c.sql : c.selection
    const at = Date.now()
    const draft = { engine: c.engine, database: c.database, sql, note: c.note }
    const early = new Map<string, Sent['status']>()
    pending.current.add(early)
    let deliveries
    try {
      deliveries = (await Share.Send(to.map((p) => p.id), draft)) ?? []
    } catch (err) {
      const failed = to.map((p): Sent => ({ offerId: `failed-${p.id}-${at}`, to: p, status: 'failed', error: errorMessage(err), at, preview: preview(sql, 2) }))
      setSent((list) => [...failed, ...list])
      return failed
    } finally {
      pending.current.delete(early)
    }
    const made = deliveries.map((d): Sent => ({
      offerId: d.offerId, to: to.find((p) => p.id === d.to)!, status: early.get(d.offerId) ?? (d.status === 'waiting' ? 'waiting' : 'failed'), error: d.error, at, preview: preview(sql, 2),
    }))
    setSent((list) => [...made, ...list].slice(0, 50))
    return made
  }, [])

  const respond = useCallback(async (offer: Offer, accept: boolean) => {
    setOffers((list) => list.filter((x) => x.id !== offer.id))
    await Share.Respond(offer.id, accept).catch(() => {}) // gone meanwhile: the card goes all the same
  }, [])

  const addByAddress = useCallback((address: string) => Share.AddByAddress(address), [])
  const dismissToast = useCallback((id: string) => setToasts((t) => t.filter((x) => x !== id)), [])
  const openCompose = useCallback((c: Compose) => { setCompose(c); setPanelOpen(false) }, [])
  const closeCompose = useCallback(() => { setCompose(null); inDialog.current = new Set() }, [])
  const showInDialog = useCallback((ids: string[]) => { inDialog.current = new Set(ids) }, [])

  const toastList = useMemo(() => toasts.map((id) => sent.find((s) => s.offerId === id)).filter((s): s is Sent => !!s), [toasts, sent])

  return { me, peers, offers, sent, toasts: toastList, compose, panelOpen, openCompose, closeCompose, setPanelOpen, setReceiving, send, respond, addByAddress, dismissToast, showInDialog }
}
