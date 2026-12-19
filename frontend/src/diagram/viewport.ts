// screen = diagram × k + (x, y)
export type View = { x: number; y: number; k: number }
export const MIN_ZOOM = 0.08
const MAX_ZOOM = 2.5

export function zoomAround(view: View, factor: number, x: number, y: number): View {
  const k = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.k * factor))
  if (k === view.k) return view
  const scale = k / view.k
  return { k, x: x - (x - view.x) * scale, y: y - (y - view.y) * scale }
}

// Move the already painted SVG from its last full draw to the live view.
export function previewTransform(from: View, to: View) {
  const scale = to.k / from.k
  return `translate3d(${to.x - from.x * scale}px, ${to.y - from.y * scale}px, 0) scale(${scale})`
}

type Gesture = MouseEvent & { scale: number }

// Chromium sends trackpad pinches as Ctrl+wheel. WebKit also has native
// gesture events whose scale is cumulative from the start of the pinch.
export function listenForGestures(el: HTMLElement, move: (change: (view: View) => View) => void, finish: () => void) {
  let scale: number | null = null
  let rect: DOMRect | null = null
  const zoom = (event: MouseEvent, factor: number) => {
    const r = rect ??= el.getBoundingClientRect()
    const x = Number.isFinite(event.clientX) ? event.clientX - r.left : r.width / 2
    const y = Number.isFinite(event.clientY) ? event.clientY - r.top : r.height / 2
    move((view) => zoomAround(view, factor, x, y))
  }
  const wheel = (event: WheelEvent) => {
    event.preventDefault()
    if (scale !== null) return // WebKit can send both for one pinch
    if (event.ctrlKey || event.metaKey) {
      rect = null
      zoom(event, Math.exp(-event.deltaY * (event.metaKey ? 0.0025 : 0.01)))
    } else {
      move((view) => ({ ...view, x: view.x - event.deltaX, y: view.y - event.deltaY }))
    }
  }
  const start = (event: Event) => {
    event.preventDefault()
    rect = null
    scale = 1
  }
  const change = (event: Event) => {
    event.preventDefault()
    const e = event as Gesture
    if (scale === null || !Number.isFinite(e.scale) || e.scale <= 0) return
    zoom(e, e.scale / scale)
    scale = e.scale
  }
  const end = (event: Event) => {
    if (scale === null) return
    event.preventDefault()
    scale = null
    rect = null
    finish()
  }
  el.addEventListener('wheel', wheel, { passive: false })
  el.addEventListener('gesturestart', start, { passive: false })
  el.addEventListener('gesturechange', change, { passive: false })
  el.addEventListener('gestureend', end, { passive: false })
  window.addEventListener('blur', end)
  return () => {
    el.removeEventListener('wheel', wheel)
    el.removeEventListener('gesturestart', start)
    el.removeEventListener('gesturechange', change)
    el.removeEventListener('gestureend', end)
    window.removeEventListener('blur', end)
  }
}
