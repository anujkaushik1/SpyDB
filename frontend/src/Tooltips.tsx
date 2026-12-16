import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { splitTip, type Tip } from './tooltipText'

// Hover labels for the whole window: what an icon button does. They read
// each icon button's title (or its aria-label; data-tip-text on anything
// else), so every icon gets a label, styled as the app, after a short
// wait, and at once when moving from one icon to the next. While a label
// shows, the element's title is set aside (data-tip keeps it), so the
// system's own tooltip doesn't show as well.

const WAIT = 450 // ms before the first label
const WARM = 600 // ms after a label goes in which the next shows at once
const GAP = 8

type Shown = { el: HTMLElement; tip: Tip; side: 'below' | 'above' | 'right' }

// The element a label belongs to, and its text.
function target(from: EventTarget | null): { el: HTMLElement; text: string } | null {
  if (!(from instanceof Element)) return null
  const el = from.closest<HTMLElement>('[data-tip-text], button[title], button[aria-label], a[title], a[aria-label], [role="button"][title]')
  if (!el || el.closest('[data-no-tip], .cm-editor, .er-svg')) return null
  // Icons only: a button with no words of its own, or a mark of a few letters ("Pg", a count).
  // Buttons with words (a table in the list, a tab) keep the system's tooltip.
  if (!el.hasAttribute('data-tip-text') && (el.innerText?.trim().length ?? 0) > 3) return null
  const text = el.getAttribute('data-tip-text') || el.getAttribute('title') || el.dataset.tip || el.getAttribute('aria-label') || ''
  return text.trim() ? { el, text: text.trim() } : null
}

function setAside(el: HTMLElement) {
  const title = el.getAttribute('title')
  if (title) { el.dataset.tip = title; el.removeAttribute('title') }
}
function putBack(el: HTMLElement) {
  if (el.dataset.tip && !el.hasAttribute('title') && el.isConnected) el.setAttribute('title', el.dataset.tip)
}

export default function Tooltips() {
  const [shown, setShown] = useState<Shown | null>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const lastHidden = useRef(0)
  const current = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const hide = () => {
      window.clearTimeout(timer.current)
      if (current.current) { putBack(current.current); lastHidden.current = Date.now() }
      current.current = null
      setShown(null)
      setPos(null)
    }
    const show = (el: HTMLElement, text: string) => {
      setAside(el)
      current.current = el
      const side = el.closest('.rail') ? 'right' : 'below'
      setShown({ el, tip: splitTip(text), side })
    }
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return
      const t = target(e.target)
      if (t?.el === current.current) return
      const warm = current.current !== null || Date.now() - lastHidden.current < WARM
      hide()
      if (!t) return
      if (warm) show(t.el, t.text)
      else timer.current = window.setTimeout(() => { if (t.el.isConnected) show(t.el, t.text) }, WAIT)
    }
    const out = (e: PointerEvent) => {
      const to = e.relatedTarget as Node | null
      const t = target(e.target)
      if (t && to && t.el.contains(to)) return
      if (!to) hide()
    }
    // Keyboard focus shows the label too (Tab through the toolbar).
    const focus = (e: FocusEvent) => {
      const el = e.target as HTMLElement
      if (!el.matches?.(':focus-visible')) return
      const t = target(el)
      if (t && t.el === el) { hide(); show(el, t.text) }
    }
    const off = () => hide()
    document.addEventListener('pointerover', over, true)
    document.addEventListener('pointerout', out, true)
    document.addEventListener('pointerdown', off, true)
    document.addEventListener('keydown', off, true)
    document.addEventListener('focusin', focus, true)
    document.addEventListener('focusout', off, true)
    window.addEventListener('wheel', off, { passive: true, capture: true })
    window.addEventListener('blur', off)
    return () => {
      hide()
      document.removeEventListener('pointerover', over, true)
      document.removeEventListener('pointerout', out, true)
      document.removeEventListener('pointerdown', off, true)
      document.removeEventListener('keydown', off, true)
      document.removeEventListener('focusin', focus, true)
      document.removeEventListener('focusout', off, true)
      window.removeEventListener('wheel', off, { capture: true })
      window.removeEventListener('blur', off)
    }
  }, [])

  // Placed after it is drawn (its size is known): below the element, above when there is no room;
  // right of it on the rail. Kept inside the window.
  useLayoutEffect(() => {
    if (!shown || !box.current) return
    const r = shown.el.getBoundingClientRect()
    const b = box.current.getBoundingClientRect()
    const vw = window.innerWidth, vh = window.innerHeight
    let x: number, y: number
    if (shown.side === 'right') {
      x = r.right + GAP
      y = r.top + r.height / 2 - b.height / 2
    } else {
      x = r.left + r.width / 2 - b.width / 2
      y = r.bottom + GAP
      if (y + b.height > vh - 6) y = r.top - GAP - b.height
    }
    x = Math.max(6, Math.min(x, vw - b.width - 6))
    y = Math.max(6, Math.min(y, vh - b.height - 6))
    setPos({ x, y })
  }, [shown])

  if (!shown) return null
  const { tip } = shown
  return createPortal(
    <div ref={box} className={`tip${pos ? ' on' : ''}`} role="tooltip" style={pos ? { left: pos.x, top: pos.y } : { left: -9999, top: -9999 }}>
      <span className="tip-main">
        <span className="tip-label">{tip.label}</span>
        {tip.keys && <kbd className="tip-kbd">{tip.keys}</kbd>}
      </span>
      {tip.more && <span className="tip-more">{tip.more}</span>}
    </div>,
    document.body,
  )
}
