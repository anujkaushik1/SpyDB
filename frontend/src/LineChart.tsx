import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { niceMax, type Series } from './monitor'

type Props = {
  title: string
  series: Series[]
  from: number // the window's start and end, ms
  to: number
  format: (v: number) => string // a value as the axis and the tooltip say it
  max?: number // a fixed top (100 for %); else a round number above the highest value
  floor?: number // the lowest top the scale takes (1024 for bytes, so an idle graph doesn't read "1 B, 1 B")
  area?: boolean // fill under each line
  note?: string // under the title: what the numbers are
}

const HEIGHT = 150
const PAD = { top: 10, right: 12, bottom: 22, left: 52 }

// A graph of one or more series over the Monitor's window: lines (with a
// light fill), a scale on the left, times below, and on hover a line with
// each series' value at that moment. Gaps (null) break the line. Colours
// come from the theme (each series' tone is a CSS variable).
export default function LineChart({ title, series, from, to, format, max, floor, area, note }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(480)
  const [hover, setHover] = useState<number | null>(null) // a time, ms
  useEffect(() => {
    const el = box.current
    if (!el) return
    const watch = new ResizeObserver(() => setWidth(Math.max(200, el.clientWidth)))
    watch.observe(el)
    setWidth(Math.max(200, el.clientWidth))
    return () => watch.disconnect()
  }, [])

  const values = series.flatMap((s) => s.points.map((p) => p.v)).filter((v): v is number => v !== null)
  const top = max ?? Math.max(floor ?? 0, niceMax(Math.max(0, ...values)))
  const span = Math.max(1, to - from)
  const w = width - PAD.left - PAD.right
  const h = HEIGHT - PAD.top - PAD.bottom
  const x = (t: number) => PAD.left + ((t - from) / span) * w
  const y = (v: number) => PAD.top + h - (Math.min(v, top) / top) * h
  const ticks = [0, 0.5, 1].map((f) => f * top)
  const times = [0, 0.25, 0.5, 0.75, 1].map((f) => from + f * span)
  const clock = (t: number) => new Date(t).toLocaleTimeString([], span > 2 * 3600_000 ? { hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit', second: '2-digit' })

  // Each series as path pieces between gaps.
  const paths = series.map((s) => {
    const pieces: string[][] = [[]]
    for (const p of s.points) {
      if (p.t < from - span * 0.05) continue
      if (p.v === null) { if (pieces[pieces.length - 1].length) pieces.push([]); continue }
      pieces[pieces.length - 1].push(`${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`)
    }
    return pieces.filter((pc) => pc.length > 0)
  })

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const t = from + ((e.clientX - r.left - PAD.left) / w) * span
    setHover(t >= from && t <= to ? t : null)
  }
  // At the hover time: each series' nearest point.
  const at = hover === null ? null : series.map((s) => {
    let best: { t: number; v: number | null } | null = null
    for (const p of s.points) if (!best || Math.abs(p.t - hover) < Math.abs(best.t - hover)) best = p
    return best
  })
  const hoverT = at?.find((p) => p)?.t ?? null

  return (
    <section className="mon-chart" ref={box} aria-label={title}>
      <header className="mon-chart-head">
        <span className="mon-chart-title">{title}</span>
        <span className="mon-legend">
          {series.map((s, i) => {
            const v = at?.[i]?.v ?? [...s.points].reverse().find((p) => p.v !== null)?.v ?? null
            return (
              <span key={s.name} className="mon-legend-item">
                <i style={{ background: `var(${s.tone})` }} />{s.name} <b>{v === null ? '—' : format(v)}</b>
              </span>
            )
          })}
        </span>
      </header>
      {note && <p className="mon-chart-note">{note}</p>}
      <svg width={width} height={HEIGHT} role="img" aria-label={`${title} over time`} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} className="mon-grid" />
            <text x={PAD.left - 6} y={y(v) + 4} className="mon-axis" textAnchor="end">{format(v)}</text>
          </g>
        ))}
        {times.map((t, i) => (
          <text key={t} x={x(t)} y={HEIGHT - 6} className="mon-axis" textAnchor={i === 0 ? 'start' : i === times.length - 1 ? 'end' : 'middle'}>{clock(t)}</text>
        ))}
        {paths.map((pieces, i) => pieces.map((pc, j) => (
          <g key={`${i}-${j}`}>
            {area && pc.length > 1 && (
              <path d={`M${pc[0].split(',')[0]},${y(0)} L${pc.join(' L')} L${pc[pc.length - 1].split(',')[0]},${y(0)} Z`} fill={`var(${series[i].tone})`} className="mon-fill" />
            )}
            <polyline points={pc.join(' ')} fill="none" stroke={`var(${series[i].tone})`} className="mon-line" />
            {pc.length === 1 && <circle cx={pc[0].split(',')[0]} cy={pc[0].split(',')[1]} r={2.5} fill={`var(${series[i].tone})`} />}
          </g>
        )))}
        {hoverT !== null && (
          <g>
            <line x1={x(hoverT)} x2={x(hoverT)} y1={PAD.top} y2={PAD.top + h} className="mon-cross" />
            {at?.map((p, i) => p && p.v !== null && <circle key={i} cx={x(p.t)} cy={y(p.v)} r={3.5} fill={`var(${series[i].tone})`} className="mon-dot" />)}
            <text x={Math.min(Math.max(x(hoverT), PAD.left + 30), width - PAD.right - 30)} y={PAD.top + 10} className="mon-axis mon-cross-time" textAnchor="middle">{clock(hoverT)}</text>
          </g>
        )}
        {values.length === 0 && <text x={PAD.left + w / 2} y={PAD.top + h / 2} className="mon-axis" textAnchor="middle">Waiting for the next sample…</text>}
      </svg>
    </section>
  )
}
