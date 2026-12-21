import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { listenForGestures, type View } from './viewport'

type Change = View | ((view: View) => View)

// A gesture can deliver many events between paints. Accumulate all deltas,
// then move the existing SVG once per frame. Rebuild the vector drawing at
// rest, or when we've used up its overscan or changed scale substantially.
export function useDiagramView(canvas: RefObject<HTMLDivElement>, shown: boolean) {
  const [drawing, setDrawing] = useState<View>({ x: 40, y: 40, k: 1 })
  const [view, setLive] = useState(drawing)
  const latest = useRef(view)
  const painted = useRef(drawing)
  useLayoutEffect(() => { painted.current = drawing }, [drawing])
  const setView = useCallback((change: Change) => {
    const next = typeof change === 'function' ? change(latest.current) : change
    latest.current = next
    setLive(next)
    setDrawing(next)
  }, [])

  useLayoutEffect(() => {
    const el = canvas.current
    if (!shown || !el) {
      setView(latest.current)
      return
    }
    let frame = 0
    let timer = 0
    const finish = () => {
      cancelAnimationFrame(frame)
      frame = 0
      window.clearTimeout(timer)
      setView(latest.current)
    }
    const paint = () => {
      frame = 0
      const next = latest.current
      const base = painted.current
      const ratio = next.k / base.k
      const edge = Math.max(el.clientWidth, el.clientHeight) * 0.8
      if (ratio < 0.65 || ratio > 1.8 ||
          Math.abs(next.x / ratio - base.x) > edge || Math.abs(next.y / ratio - base.y) > edge) {
        setView(next)
      } else {
        setLive(next)
      }
    }
    const remove = listenForGestures(el, (change) => {
      latest.current = change(latest.current)
      if (!frame) frame = requestAnimationFrame(paint)
      window.clearTimeout(timer)
      timer = window.setTimeout(finish, 110)
    }, finish)
    return () => {
      remove()
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [canvas, shown, setView])
  return { view, drawing, setView }
}
