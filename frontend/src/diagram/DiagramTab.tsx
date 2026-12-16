// A Postgres schema's ER diagram: its tables as boxes with their columns
// and keys, its foreign keys as lines between the columns, in crow's foot
// notation. Laid out by layout.ts; drawn as one SVG, with every colour
// written in (read from the theme), so Export saves exactly what is shown.
//
// Drag the background (or scroll) to move around; pinch, ⌘/Ctrl + scroll or
// the toolbar to zoom. Drag a table to move it (kept with the tab). Point at
// a table to light up its links; click to keep them lit; double-click to
// open it. Search finds a table, Enter goes to the next one.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FileService } from '../../bindings/github.com/anujkaushik1/SpyDB'
import { DBService, type Diagram } from '../../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { errorMessage } from '../Banner'
import ContextMenu, { type MenuItem } from '../ContextMenu'
import { DiagramIcon, DownloadIcon, ExpandIcon, FitIcon, MinusIcon, PlusIcon, RefreshIcon, SearchIcon, ShrinkIcon, Spinner, WandIcon, XIcon } from '../icons'
import { edgeKey, layoutDiagram, type Bend, type Point } from './layout'
import {
  buildBoxes, buildLines, childEnd, compact, fit, GROUP_COLOURS, groupsOf, HEADER, ICON, LEVELS, linkText, MORE, neighboursOf, PAD,
  parentEnd, route, routeThrough, ROW, type Box, type Level, type Line, type Measure,
} from './model'

export type DiagramState = { schemas: string[]; level: Level; moved: Record<string, Point> }

type Props = {
  schemas: string[] // what to draw (the tab's)
  allSchemas: string[] // what can be picked
  level?: Level
  moved?: Record<string, Point>
  focus?: { table: string; seq: number } // a table to go to (Show in ER diagram)
  shown: boolean
  onStateChange: (state: DiagramState) => void
  onOpenTable: (schema: string, name: string) => void
}

type View = { x: number; y: number; k: number } // screen = diagram × k + (x, y)
const MIN_ZOOM = 0.08, MAX_ZOOM = 2.5
const DETAIL_ZOOM = 0.42 // below this, boxes show their names only (and big)
const TOP_BAR = 56, DOCK = 56, INSPECTOR = 300 // the floating bars' room, the inspector's width
const hasRows = (n: number | null | undefined) => n != null && n > 0 // an estimate of 0 is "never counted" as often as "empty"

// ----- The theme's colours, written into the SVG -----
type Colours = {
  bg: string; surface: string; sunken: string; border: string; borderHover: string; text: string; muted: string; subtle: string
  focus: string; pk: string; fk: string; unique: string; view: string; matview: string; table: string; line: string
  fontUi: string; fontMono: string; dark: boolean
}
function readColours(): Colours {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  const dark = document.documentElement.dataset.theme !== 'light'
  return {
    bg: v('--bg', '#0e0e10'), surface: v('--surface', '#18181b'), sunken: v('--surface-sunken', '#121214'),
    border: v('--border', '#2a2a2f'), borderHover: v('--border-hover', '#3a3a41'),
    text: v('--text', '#ececef'), muted: v('--text-muted', '#a1a1aa'), subtle: v('--text-subtle', '#6b6b74'),
    focus: v('--focus', '#7aa2f7'), pk: v('--fk', '#e2b65f'), fk: v('--focus', '#7aa2f7'), unique: v('--v-json', '#79cfc0'),
    view: v('--kind-view', '#c4a7e7'), matview: v('--kind-matview', '#e5c07b'), table: v('--kind-table', '#8fb8e0'),
    line: v('--text-subtle', '#6b6b74'),
    fontUi: v('--font-ui', 'system-ui, sans-serif'), fontMono: v('--font-mono', 'ui-monospace, monospace'), dark,
  }
}
function useColours(): Colours {
  const [colours, setColours] = useState(readColours)
  useEffect(() => {
    const watch = new MutationObserver(() => setColours(readColours()))
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme', 'data-theme-id'] })
    return () => watch.disconnect()
  }, [])
  return colours
}

const FONTS = { title: (c: Colours) => `600 13px ${c.fontUi}`, name: (c: Colours) => `12.5px ${c.fontUi}`, type: (c: Colours) => `11.5px ${c.fontMono}`, small: (c: Colours) => `11px ${c.fontUi}` }
function useMeasure(c: Colours): Measure {
  return useMemo(() => {
    const ctx = document.createElement('canvas').getContext('2d')
    const cache = new Map<string, number>()
    return (text, font) => {
      const key = `${font}\u0000${text}`
      let w = cache.get(key)
      if (w === undefined) {
        if (ctx) { ctx.font = FONTS[font](c); w = ctx.measureText(text).width } else w = text.length * 7
        cache.set(key, w)
      }
      return w
    }
  }, [c.fontUi, c.fontMono]) // eslint-disable-line react-hooks/exhaustive-deps
}

// ----- The SVG: boxes and lines (also rendered alone for Export) -----
// Base: what changes seldom (the theme, the zoom step, the groups). Each box and line is drawn again
// only when Base or its own state changes, so a pan or a zoom only moves the drawing.
type Base = {
  groups: Map<string, number>; colours: Colours; measure: Measure
  multiSchema: boolean
  zoom: number // a step of the zoom, for the level of detail (1 when exported)
  live: boolean // in the window (hover marks, titles) or exported
  soft: boolean // soft (blurred) shadows: not for a big diagram, where they would slow every frame
  motion: boolean // the lit lines' moving dashes: not for a big diagram either
}
type Look = Base & {
  boxes: Box[]; lines: Line[]; at: (id: string) => Point; bendsOf: (line: Line) => Bend[] | undefined
  hot: Set<string> | null // the tables lit (a pointed or picked table and its neighbours); null: none
  hotLines: Set<string> | null
  matches: Set<string> | null // search matches; null: no search
  picked: string | null
  lineHover: string | null
  visible: { x0: number; y0: number; x1: number; y1: number } | null // only boxes in here (null: all)
}

function groupColour(look: Base, id: string): string | null {
  const g = look.groups.get(id)
  return g === undefined ? null : GROUP_COLOURS[g % GROUP_COLOURS.length]
}

function KeyMark({ x, y, kind, c }: { x: number; y: number; kind: 'pk' | 'fk' | 'unique' | 'notnull' | 'null'; c: Colours }) {
  switch (kind) {
    case 'pk': // a key
      return (<g stroke={c.pk} strokeWidth={1.6} fill="none" strokeLinecap="round">
        <circle cx={x - 2.5} cy={y} r={3} /><path d={`M ${x + 0.5} ${y} H ${x + 6.5} M ${x + 4.5} ${y} V ${y + 2.6} M ${x + 6.5} ${y} V ${y + 2.2}`} />
      </g>)
    case 'fk': // an arrow out
      return <path d={`M ${x - 3.5} ${y + 3.5} L ${x + 3.5} ${y - 3.5} M ${x - 0.5} ${y - 3.5} H ${x + 3.5} V ${y + 0.5}`} stroke={c.fk} strokeWidth={1.6} fill="none" strokeLinecap="round" strokeLinejoin="round" />
    case 'unique': // a diamond
      return <path d={`M ${x} ${y - 3.8} L ${x + 3.8} ${y} L ${x} ${y + 3.8} L ${x - 3.8} ${y} Z`} stroke={c.unique} strokeWidth={1.4} fill="none" />
    case 'notnull':
      return <circle cx={x} cy={y} r={2.2} fill={c.subtle} />
    default:
      return <circle cx={x} cy={y} r={2.2} fill="none" stroke={c.subtle} strokeWidth={1.1} />
  }
}

function KindMark({ x, y, kind, c, colour: own }: { x: number; y: number; kind: string; c: Colours; colour?: string }) {
  const colour = own ?? (kind === 'view' ? c.view : kind === 'materialized view' ? c.matview : c.table)
  if (kind === 'view' || kind === 'materialized view') { // an eye
    return (<g stroke={colour} strokeWidth={1.5} fill="none">
      <path d={`M ${x - 7} ${y} Q ${x} ${y - 7} ${x + 7} ${y} Q ${x} ${y + 7} ${x - 7} ${y} Z`} /><circle cx={x} cy={y} r={2} />
    </g>)
  }
  return (<g stroke={colour} strokeWidth={1.5} fill="none">
    <rect x={x - 6.5} y={y - 5.5} width={13} height={11} rx={2} /><path d={`M ${x - 6.5} ${y - 1.5} H ${x + 6.5} M ${x - 1.5} ${y - 1.5} V ${y + 5.5}`} />
  </g>)
}

// A key column's badge (PK, FK, UQ) or, for any other column, a dot: filled
// when it can't be NULL, hollow when it can. x is the badge's left edge.
function KeyBadge({ x, y, col, c }: { x: number; y: number; col: { primaryKey: boolean; foreign: boolean; unique: boolean; nullable: boolean }; c: Colours }) {
  const [label, colour] = col.primaryKey ? ['PK', c.pk] : col.foreign ? ['FK', c.fk] : col.unique ? ['UQ', c.unique] : ['', '']
  if (!label) {
    return col.nullable
      ? <circle cx={x + 11} cy={y} r={2.6} fill="none" stroke={c.subtle} strokeWidth={1.2} />
      : <circle cx={x + 11} cy={y} r={2.6} fill={c.subtle} />
  }
  return (<g>
    <rect x={x} y={y - 7.5} width={22} height={15} rx={4} fill={colour} fillOpacity={c.dark ? 0.16 : 0.14} stroke={colour} strokeOpacity={0.35} strokeWidth={0.8} />
    <text x={x + 11} y={y + 3.2} textAnchor="middle" fontFamily={c.fontUi} fontSize={8.6} fontWeight={750} letterSpacing={0.4} fill={colour}>{label}</text>
    {col.primaryKey && col.foreign && <circle cx={x + 22} cy={y - 7} r={2.6} fill={c.fk} stroke={c.surface} strokeWidth={1} />}
  </g>)
}

const RADIUS = 12

// A box's own state, worked out by DiagramShapes. hotRows: the lit columns, joined by \0.
type BoxState = { x: number; y: number; dim: boolean; picked: boolean; lit: boolean; matched: boolean; hotRows: string }

const TableBox = memo(function TableBox({ box, look, x, y, dim, picked, lit, matched, hotRows: hotRowsKey }: { box: Box; look: Base } & BoxState) {
  const c = look.colours
  const at = { x, y }
  const t = box.table
  const g = look.groups.get(box.id)
  const accent = groupColour(look, box.id) ?? c.muted
  const isView = t.kind === 'view' || t.kind === 'materialized view'
  const w = box.width, h = box.height
  const small = look.zoom < DETAIL_ZOOM
  const showSchema = t.outside || look.multiSchema
  const hotRows = new Set(hotRowsKey ? hotRowsKey.split('\u0000') : [])
  const rowsLabel = hasRows(t.estimatedRows) ? `~${compact(t.estimatedRows!)}` : null
  const badgeW = rowsLabel ? look.measure(rowsLabel, 'small') + 16 : 0
  const titleX = PAD + 32
  const titleWidth = w - titleX - PAD - (rowsLabel ? badgeW + 8 : 0)
  const schemaWidth = showSchema ? Math.min(look.measure(t.schema, 'small') + 8, titleWidth * 0.4) : 0
  const title = fit(t.name, titleWidth - schemaWidth, (s) => look.measure(s, 'title'))
  const nameWidth = look.measure(t.name, 'title')
  const bigFont = small ? Math.max(8, Math.min(13 / look.zoom, ((w - 24) / Math.max(nameWidth, 1)) * 13, (h - 12) * 0.55)) : 13
  const head = g === undefined ? 'url(#er-head-x)' : `url(#er-head-${g % GROUP_COLOURS.length})`
  const top = `M 0 ${HEADER} V ${RADIUS} A ${RADIUS} ${RADIUS} 0 0 1 ${RADIUS} 0 H ${w - RADIUS} A ${RADIUS} ${RADIUS} 0 0 1 ${w} ${RADIUS} V ${HEADER} Z`
  return (
    <g transform={`translate(${at.x} ${at.y})`} data-table={box.id} className={look.live ? 'er-box' : undefined}>
      {look.live && t.comment && <title>{`${t.schema}.${t.name} — ${t.comment}`}</title>}
      {/* The shadow: soft (a blur) for a diagram of a few hundred tables, a plain offset copy beyond. */}
      {look.soft
        ? <rect width={w} height={h} rx={RADIUS} fill={c.surface} filter="url(#er-shadow)" />
        : <rect x={0} y={3} width={w} height={h} rx={RADIUS} fill="#000" opacity={c.dark ? 0.3 : 0.07} />}
      {(lit || picked || matched) && (
        <rect x={-5} y={-5} width={w + 10} height={h + 10} rx={RADIUS + 5} fill="none"
              stroke={picked || (matched && !lit) ? c.focus : accent} strokeOpacity={picked ? 0.35 : matched && !lit ? 0.3 : 0.28} strokeWidth={picked ? 5 : matched && !lit ? 3.5 : 5} />
      )}
      <rect width={w} height={h} rx={RADIUS} fill={c.surface} stroke={picked ? c.focus : lit ? accent : c.border}
            strokeWidth={picked ? 2 : lit ? 1.5 : 1} strokeDasharray={isView ? '6 4' : undefined} />
      {/* The title bar: the group's colour, a band fading to the right, a strong line along the top. */}
      <path d={top} fill={head} />
      <path d={`M 1.2 ${RADIUS - 2.5} A ${RADIUS - 2} ${RADIUS - 2} 0 0 1 ${RADIUS - 1} 1.4 H ${w - RADIUS + 1} A ${RADIUS - 2} ${RADIUS - 2} 0 0 1 ${w - 1.2} ${RADIUS - 2.5}`}
            stroke={accent} strokeWidth={3} fill="none" strokeLinecap="round" />
      {small ? (
        <text x={w / 2} y={h / 2 + bigFont * 0.36} textAnchor="middle" fontFamily={c.fontUi} fontWeight={650}
              fontSize={bigFont} fill={c.text}>{fit(t.name, (w - 16) * (13 / bigFont), (s) => look.measure(s, 'title'))}</text>
      ) : (<>
        <rect x={PAD} y={HEADER / 2 - 11} width={22} height={22} rx={6} fill={accent} fillOpacity={c.dark ? 0.2 : 0.16} />
        <KindMark x={PAD + 11} y={HEADER / 2} kind={t.kind} c={c} colour={isView ? undefined : accent} />
        <text x={titleX} y={HEADER / 2 + 4.6} fontFamily={c.fontUi} fontSize={13.5} fontWeight={650} fill={c.text}>
          {title}
          {showSchema && <tspan fill={c.subtle} fontWeight={450} fontSize={11} dx={6}>{t.schema}</tspan>}
        </text>
        {rowsLabel && (<g>
          <rect x={w - PAD - badgeW} y={HEADER / 2 - 9} width={badgeW} height={18} rx={9} fill={c.text} fillOpacity={c.dark ? 0.07 : 0.06} />
          <text x={w - PAD - badgeW / 2} y={HEADER / 2 + 3.8} textAnchor="middle" fontFamily={c.fontUi} fontSize={11} fontWeight={550} fill={c.muted}>{rowsLabel}</text>
        </g>)}
      </>)}
      {(box.rows.length > 0 || box.more) && !small && <line x1={0} x2={w} y1={HEADER} y2={HEADER} stroke={c.border} />}
      {!small && box.rows.map((col, i) => {
        const y = HEADER + i * ROW
        const mid = y + ROW / 2
        const hot = hotRows.has(col.name)
        const nameWidth = look.measure(col.name, 'name')
        // The type gets the room the name leaves, and at least 42% of the box when the name is long.
        const typeText = fit(col.type, Math.max(40, w * 0.42, w - PAD * 2 - ICON - nameWidth - 16), (s) => look.measure(s, 'type'))
        const typeWidth = look.measure(typeText, 'type')
        const nameText = fit(col.name, w - PAD * 2 - ICON - typeWidth - 16, (s) => look.measure(s, 'name'))
        return (
          <g key={col.name} className={look.live ? 'er-row' : undefined}>
            {look.live && col.comment && <title>{`${col.name} — ${col.comment}`}</title>}
            {i > 0 && <line x1={PAD} x2={w - PAD} y1={y} y2={y} stroke={c.border} strokeOpacity={0.55} />}
            {look.live && <rect className="er-row-bg" x={3} y={y + 1.5} width={w - 6} height={ROW - 3} rx={6} />}
            {hot && <rect x={3} y={y + 1.5} width={w - 6} height={ROW - 3} rx={6} fill={c.focus} fillOpacity={0.16} />}
            <KeyBadge x={PAD} y={mid} col={col} c={c} />
            <text x={PAD + ICON} y={mid + 4.3} fontFamily={c.fontUi} fontSize={12.5} fontWeight={col.primaryKey ? 600 : 450}
                  fill={hot || col.primaryKey || !col.nullable ? c.text : c.muted}>{nameText}</text>
            <text x={w - PAD} y={mid + 4} textAnchor="end" fontFamily={c.fontMono} fontSize={11.5} fill={hot ? c.muted : c.subtle}>{typeText}</text>
          </g>
        )
      })}
      {box.more && !small && (
        <text x={PAD + ICON} y={HEADER + box.rows.length * ROW + MORE / 2 + 4} fontFamily={c.fontUi} fontSize={11.5} fontStyle="italic" fill={c.subtle}>
          {box.rows.length === 0 ? `${box.hidden} column${box.hidden === 1 ? '' : 's'}, none a key` : `+ ${box.hidden} more column${box.hidden === 1 ? '' : 's'}`}
        </text>
      )}
      {/* Faded by a search: a veil of the canvas's colour over the card, which stays solid (a see-through
          card shows the lines and cards behind it through its text). */}
      {dim && <rect className="er-veil" width={w} height={h} rx={RADIUS} fill={c.bg} opacity={c.dark ? 0.6 : 0.62} pointerEvents="none" />}
    </g>
  )
})

type LineState = { from: Box; to: Box; fromAt: Point; toAt: Point; bends: Bend[] | undefined; hot: boolean; quiet: boolean; dim: boolean }

const LinkPath = memo(function LinkPath({ line, look, from, to, fromAt, toAt, bends, hot, quiet, dim }: { line: Line; look: Base } & LineState) {
  const c = look.colours
  const r = (bends && routeThrough(from, fromAt, line.fromRow, to, toAt, line.toRow, bends))
    ?? route(from, fromAt, line.fromRow, to, toAt, line.toRow)
  // Each group's lines in its colour; lit, the focus colour, with a glow.
  const colour = hot ? c.focus : groupColour(look, line.from) ?? c.line
  const width = hot ? 2.2 : 1.4
  const child = childEnd(r.start, r.startDir, line.link.unique)
  const parent = parentEnd(r.end, r.endDir, line.link.nullable)
  const label = line.link.unique ? '1 : 1' : 'N : 1'
  return (
    <g opacity={hot ? 1 : dim ? 0.16 : quiet ? 0.34 : 0.62} data-line={line.id}>
      {hot && <path d={r.d} fill="none" stroke={colour} strokeWidth={8} strokeOpacity={0.16} strokeLinecap="round" />}
      <path d={r.d} fill="none" stroke={colour} strokeWidth={width} className={look.live && look.motion && hot ? 'er-line-hot' : undefined}
            strokeDasharray={look.live && look.motion && hot ? '6 5' : undefined} />
      <path d={child} stroke={colour} strokeWidth={width} fill="none" strokeLinecap="round" />
      <circle cx={r.start.x + r.startDir * (line.link.unique ? 20 : 21)} cy={r.start.y} r={3.6} fill={c.surface} stroke={colour} strokeWidth={width} />
      <path d={parent.bars} stroke={colour} strokeWidth={width} fill="none" strokeLinecap="round" />
      {parent.ring && <circle cx={parent.ring.x} cy={parent.ring.y} r={3.6} fill={c.surface} stroke={colour} strokeWidth={width} />}
      {look.live && hot && look.zoom >= DETAIL_ZOOM && (<g>
        <rect x={r.mid.x - 19} y={r.mid.y - 10} width={38} height={20} rx={10} fill={c.surface} stroke={colour} strokeWidth={1.2} />
        <text x={r.mid.x} y={r.mid.y + 3.8} textAnchor="middle" fontFamily={c.fontUi} fontSize={10.5} fontWeight={700} fill={colour}>{label}</text>
      </g>)}
      {look.live && <path d={r.d} fill="none" stroke="transparent" strokeWidth={12} className="er-line-hit" />}
    </g>
  )
})

// The gradients of the title bars (one per group colour, and one for the
// lone tables) and the cards' soft shadow: in the drawing itself, so an
// exported SVG has them too.
function ShapeDefs({ c }: { c: Colours }) {
  const band = (id: string, colour: string) => (
    <linearGradient key={id} id={id} x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stopColor={colour} stopOpacity={c.dark ? 0.36 : 0.24} />
      <stop offset="0.65" stopColor={colour} stopOpacity={c.dark ? 0.12 : 0.08} />
      <stop offset="1" stopColor={colour} stopOpacity={c.dark ? 0.05 : 0.03} />
    </linearGradient>
  )
  return (
    <defs>
      {GROUP_COLOURS.map((colour, i) => band(`er-head-${i}`, colour))}
      {band('er-head-x', c.muted)}
      <filter id="er-shadow" x="-20%" y="-20%" width="140%" height="150%">
        <feDropShadow dx="0" dy="6" stdDeviation="9" floodColor="#000" floodOpacity={c.dark ? 0.45 : 0.12} />
      </filter>
    </defs>
  )
}

// base: the Base part of look, the same object while it doesn't change (memo compares it).
function DiagramShapes({ look, base }: { look: Look; base: Base }) {
  const v = look.visible
  const inView = (b: Box) => {
    if (!v) return true
    const p = look.at(b.id)
    return p.x < v.x1 && p.x + b.width > v.x0 && p.y < v.y1 && p.y + b.height > v.y0
  }
  // Lit lines on top of the others, lit boxes on top of theirs.
  const lines = look.hotLines ? [...look.lines.filter((l) => !look.hotLines!.has(l.id)), ...look.lines.filter((l) => look.hotLines!.has(l.id))] : look.lines
  const boxes = look.boxes.filter(inView)
  const byId = new Map(look.boxes.map((b) => [b.id, b]))
  // The columns of the lit lines, by box.
  const hotRows = new Map<string, string>()
  if (look.hotLines) {
    const rows = new Map<string, string[]>()
    const add = (id: string, cols: string[] | null | undefined) => { if (cols?.length) rows.set(id, [...(rows.get(id) ?? []), ...cols]) }
    for (const l of look.lines) if (look.hotLines.has(l.id)) { add(l.from, l.link.fromColumns); add(l.to, l.link.toColumns) }
    for (const [id, cols] of rows) hotRows.set(id, cols.join('\u0000'))
  }
  const ordered = look.hot ? [...boxes.filter((b) => !look.hot!.has(b.id)), ...boxes.filter((b) => look.hot!.has(b.id))] : boxes
  return (<>
    <ShapeDefs c={look.colours} />
    <g>{lines.map((l) => {
      const from = byId.get(l.from), to = byId.get(l.to)
      if (!from || !to) return null
      const hot = !!look.hotLines?.has(l.id) || look.lineHover === l.id
      return <LinkPath key={l.id} line={l} look={base} from={from} to={to} fromAt={look.at(l.from)} toAt={look.at(l.to)} bends={look.bendsOf(l)}
                       hot={hot} quiet={!!look.hotLines && !hot} dim={!!look.matches && !(look.matches.has(l.from) || look.matches.has(l.to))} />
    })}</g>
    <g>{ordered.map((b) => {
      const p = look.at(b.id)
      const picked = look.picked === b.id
      return <TableBox key={b.id} box={b} look={base} x={p.x} y={p.y} picked={picked} lit={!!look.hot?.has(b.id) && !picked}
                       // Only a search fades tables (the ones it doesn't match); a pointed or picked table lights
                       // itself and its neighbours, and the rest stay as they are.
                       dim={!!look.matches && !look.matches.has(b.id)} matched={!!look.matches?.has(b.id)} hotRows={hotRows.get(b.id) ?? ''} />
    })}</g>
  </>)
}

// The whole diagram as an SVG file: every table at full detail, nothing lit.
function diagramSvg(look: Look, bounds: { x: number; y: number; w: number; h: number }, title: string): string {
  const pad = 48
  const W = Math.ceil(bounds.w + pad * 2), H = Math.ceil(bounds.h + pad * 2 + 34)
  const c = look.colours
  const markup = renderToStaticMarkup(
    <svg xmlns="http://www.w3.org/2000/svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <rect width={W} height={H} fill={c.bg} />
      <text x={pad} y={pad - 8} fontFamily={c.fontUi} fontSize={15} fontWeight={600} fill={c.text}>{title}</text>
      <g transform={`translate(${pad - bounds.x} ${pad + 22 - bounds.y})`}>
        {(() => {
          const flat: Look = { ...look, hot: null, hotLines: null, matches: null, picked: null, lineHover: null, zoom: 1, visible: null, live: false, motion: false }
          return <DiagramShapes look={flat} base={flat} />
        })()}
      </g>
    </svg>,
  )
  return `<?xml version="1.0" encoding="UTF-8"?>\n${markup}`
}

// The SVG drawn on a canvas at scale, as PNG bytes (base64). A canvas has a
// size limit: a huge diagram is drawn smaller rather than not at all.
async function svgToPng(svg: string): Promise<{ base64: string; blob: Blob }> {
  const size = /width="(\d+)" height="(\d+)"/.exec(svg)
  const w = Number(size?.[1] ?? 1000), h = Number(size?.[2] ?? 800)
  let scale = 2
  while (scale > 0.25 && (w * scale > 16000 || h * scale > 16000 || w * h * scale * scale > 120e6)) scale /= 1.25
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }))
  try {
    const img = new Image()
    await new Promise<void>((done, fail) => { img.onload = () => done(); img.onerror = () => fail(new Error('The diagram couldn’t be drawn as a picture.')); img.src = url })
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('This window can’t draw pictures.')
    ctx.scale(scale, scale)
    ctx.drawImage(img, 0, 0, w, h)
    const blob = await new Promise<Blob>((done, fail) => canvas.toBlob((b) => (b ? done(b) : fail(new Error('The picture is too large.'))), 'image/png'))
    return { base64: await toBase64(blob), blob }
  } finally {
    URL.revokeObjectURL(url)
  }
}
const toBase64 = (blob: Blob) => new Promise<string>((done, fail) => {
  const r = new FileReader()
  r.onload = () => done(String(r.result).replace(/^data:[^,]*,/, ''))
  r.onerror = () => fail(r.error)
  r.readAsDataURL(blob)
})

// Saves a picture: the Save dialog in the app; a download in the browser build.
async function savePicture(name: string, kind: 'png' | 'svg', base64: string, blob: Blob): Promise<string | null> {
  try {
    const path = await FileService.SaveImage(name, kind, base64)
    return path || null
  } catch (err) {
    if (!/dialogs are for the desktop app/i.test(errorMessage(err))) throw err
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = `${name}.${kind}`
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
    return `${name}.${kind}`
  }
}

export default function DiagramTab({ schemas, allSchemas, level: initialLevel, moved: initialMoved, focus, shown, onStateChange, onOpenTable }: Props) {
  const colours = useColours()
  const measure = useMeasure(colours)
  const [picked, setPicked] = useState<string[]>(schemas)
  const [diagram, setDiagram] = useState<Diagram | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [level, setLevel] = useState<Level>(initialLevel ?? 'all')
  const [moved, setMoved] = useState<Record<string, Point>>(initialMoved ?? {})
  const [view, setView] = useState<View>({ x: 40, y: 40, k: 1 })
  const [hover, setHover] = useState<string | null>(null)
  const [lineHover, setLineHover] = useState<{ id: string; x: number; y: number } | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [matchAt, setMatchAt] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const [legend, setLegend] = useState(false)
  // Full view: the diagram over the whole window (not the sidebar's and the tabs' room), as it opens.
  const [full, setFull] = useState(true)
  const refit = useRef(false) // full view switched: fit again once the canvas has its new size
  const [size, setSize] = useState({ w: 800, h: 600 })
  const canvas = useRef<HTMLDivElement>(null)
  const searchBox = useRef<HTMLInputElement>(null)
  const fitted = useRef(false) // the first load is fitted to the window
  const pendingFocus = useRef<string | null>(focus?.table ?? null)

  // The tab's schemas changed (Show in ER diagram from another schema).
  const schemasKey = schemas.join('\u0000')
  useEffect(() => { setPicked(schemas) }, [schemasKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (focus) { pendingFocus.current = focus.table; if (diagram) goTo(focus.table) } }, [focus?.seq]) // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async (names: string[]) => {
    setLoading(true)
    try {
      const d = await DBService.SchemaDiagram(names)
      setDiagram(d)
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])
  const pickedKey = picked.join('\u0000')
  useEffect(() => { fitted.current = false; load(picked) }, [pickedKey, load]) // eslint-disable-line react-hooks/exhaustive-deps

  // Kept with the tab: its schemas, level and the tables moved.
  const stateChange = useRef(onStateChange)
  stateChange.current = onStateChange
  useEffect(() => { stateChange.current({ schemas: picked, level, moved }) }, [pickedKey, level, moved]) // eslint-disable-line react-hooks/exhaustive-deps

  const boxes = useMemo(() => (diagram ? buildBoxes(diagram, level, measure) : []), [diagram, level, measure])
  const lines = useMemo(() => (diagram ? buildLines(diagram, boxes) : []), [diagram, boxes])
  const groups = useMemo(() => groupsOf(boxes, lines), [boxes, lines])
  const laid = useMemo(() => layoutDiagram(boxes.map((b) => ({ id: b.id, width: b.width, height: b.height })), lines.map((l) => ({ from: l.from, to: l.to }))), [boxes, lines])
  const boxById = useMemo(() => new Map(boxes.map((b) => [b.id, b])), [boxes])
  const at = useCallback((id: string): Point => moved[id] ?? laid.positions.get(id) ?? { x: 0, y: 0 }, [moved, laid])
  // The lanes the layout kept for a line, while neither of its tables is moved.
  const bendsOf = useCallback((l: Line) => (moved[l.from] || moved[l.to] ? undefined : laid.bends.get(edgeKey(l.from, l.to))), [moved, laid])
  const bounds = useMemo(() => {
    if (boxes.length === 0) return { x: 0, y: 0, w: 0, h: 0 }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const b of boxes) { const p = at(b.id); x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + b.width); y1 = Math.max(y1, p.y + b.height) }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }, [boxes, at])

  // The canvas's size, for Fit and the minimap.
  useLayoutEffect(() => {
    const el = canvas.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])

  const fitView = useCallback(() => {
    if (boxes.length === 0 || size.w < 50) return
    // Room for the floating bars: the top one, the zoom dock below.
    const side = 40, top = TOP_BAR + 20, bottom = DOCK + 20
    const k = Math.max(MIN_ZOOM, Math.min(1.1, (size.w - side * 2) / Math.max(bounds.w, 1), (size.h - top - bottom) / Math.max(bounds.h, 1)))
    setView({ k, x: (size.w - bounds.w * k) / 2 - bounds.x * k, y: top + (size.h - top - bottom - bounds.h * k) / 2 - bounds.y * k })
  }, [boxes.length, bounds, size])
  const goTo = useCallback((id: string) => {
    const b = boxById.get(id)
    if (!b) return false
    const p = at(id)
    // In the middle of what the inspector (opened by picking it) leaves free.
    const free = size.w - (size.w > 900 ? INSPECTOR + 24 : 0)
    setView((v) => {
      const k = Math.max(v.k, 0.8)
      return { k, x: free / 2 - (p.x + b.width / 2) * k, y: (size.h + TOP_BAR) / 2 - (p.y + Math.min(b.height, size.h / k * 0.6) / 2) * k }
    })
    setSelected(id)
    return true
  }, [boxById, at, size])
  useEffect(() => {
    if (!refit.current || size.w < 50) return
    refit.current = false
    fitView()
  }, [size]) // eslint-disable-line react-hooks/exhaustive-deps
  const toggleFull = () => { refit.current = true; setFull((f) => !f) }
  // Esc leaves full view, when it has nothing else to clear (a picked table, a search, a menu).
  useEffect(() => {
    if (!full || !shown) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const t = e.target as HTMLElement
      if (t.closest('input, textarea, [role="dialog"], [role="alertdialog"], .row-menu')) return
      e.preventDefault()
      refit.current = true
      setFull(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [full, shown])

  // First drawn (and shown, so the canvas has a size): fit, or go to the table asked for.
  useEffect(() => {
    if (!diagram || !shown || size.w < 50 || fitted.current) return
    fitted.current = true
    const target = pendingFocus.current
    pendingFocus.current = null
    if (!(target && goTo(target))) fitView()
  }, [diagram, shown, size, fitView, goTo])

  // ----- Zoom and pan -----
  const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
    setView((v) => {
      const k = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.k * factor))
      const f = k / v.k
      return { k, x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f }
    })
  }, [])
  useEffect(() => {
    const el = canvas.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * (e.ctrlKey && !e.metaKey ? 0.01 : 0.0025)), e.clientX - r.left, e.clientY - r.top)
      else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAt])

  // Dragging: the background moves the view; a table moves the table.
  const drag = useRef<{ kind: 'pan' | 'box'; id?: string; startX: number; startY: number; from: Point; moved: boolean; pointer: number } | null>(null)
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest('.er-overlay')) return
    const target = (e.target as Element).closest('[data-table]')
    const id = target?.getAttribute('data-table') ?? undefined
    canvas.current?.focus({ preventScroll: true })
    drag.current = id
      ? { kind: 'box', id, startX: e.clientX, startY: e.clientY, from: at(id), moved: false, pointer: e.pointerId }
      : { kind: 'pan', startX: e.clientX, startY: e.clientY, from: { x: view.x, y: view.y }, moved: false, pointer: e.pointerId }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) {
      const id = (e.target as Element).closest('[data-table]')?.getAttribute('data-table') ?? null
      if (id !== hover) setHover(id)
      const line = (e.target as Element).closest('[data-line]')?.getAttribute('data-line') ?? null
      if (line) {
        const r = canvas.current!.getBoundingClientRect()
        setLineHover({ id: line, x: e.clientX - r.left, y: e.clientY - r.top })
      } else if (lineHover) setLineHover(null)
      return
    }
    const dx = e.clientX - d.startX, dy = e.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) < 4) return
    d.moved = true
    if (d.kind === 'pan') setView((v) => ({ ...v, x: d.from.x + dx, y: d.from.y + dy }))
    else if (d.id) {
      const id = d.id
      setMoved((m) => ({ ...m, [id]: { x: Math.round(d.from.x + dx / view.k), y: Math.round(d.from.y + dy / view.k) } }))
    }
  }
  const onPointerUp = () => {
    const d = drag.current
    drag.current = null
    if (!d || d.moved) return
    if (d.kind === 'box' && d.id) setSelected((s) => (s === d.id ? null : d.id!))
    else setSelected(null)
  }
  // The canvas holds the pointer while pressed, so the event's target is the
  // canvas itself: the table is the one under the pointer.
  const tableAt = (e: React.MouseEvent) => document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-table]')?.getAttribute('data-table') ?? null
  const onDoubleClick = (e: React.MouseEvent) => {
    const id = tableAt(e)
    const b = id ? boxById.get(id) : undefined
    if (b && b.table.kind !== '') onOpenTable(b.table.schema, b.table.name)
  }
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    if ((e.target as Element).closest('.er-overlay, .er-minimap')) return
    const id = (e.target as Element).closest('[data-table]')?.getAttribute('data-table')
    const b = id ? boxById.get(id) : undefined
    const items: MenuItem[] = b ? [
      { label: 'Open table', onClick: () => { setMenu(null); onOpenTable(b.table.schema, b.table.name) } },
      { label: 'Light up its links', onClick: () => { setMenu(null); setSelected(b.id) } },
      ...(moved[b.id] ? [{ label: 'Put it back in its place', onClick: () => { setMenu(null); setMoved((m) => { const { [b.id]: _, ...rest } = m; return rest }) } }] : []),
      'separator',
      { label: 'Copy name', onClick: () => { setMenu(null); navigator.clipboard?.writeText(b.table.qualifiedName).catch(() => {}) } },
    ] : [
      { label: 'Fit to window', onClick: () => { setMenu(null); fitView() } },
      { label: 'Arrange again', onClick: () => { setMenu(null); rearrange() }, disabled: Object.keys(moved).length === 0, note: Object.keys(moved).length === 0 ? 'no table moved' : undefined },
      'separator',
      { label: 'Export as PNG…', onClick: () => { setMenu(null); exportAs('png') } },
      { label: 'Export as SVG…', onClick: () => { setMenu(null); exportAs('svg') } },
    ]
    setMenu({ x: e.clientX, y: e.clientY, items })
  }
  const rearrange = () => { setMoved({}); fitted.current = false; setTimeout(() => { fitted.current = true; fitView() }, 0) }
  useEffect(() => { if (Object.keys(moved).length === 0 && fitted.current && diagram) fitView() }, [level]) // eslint-disable-line react-hooks/exhaustive-deps

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return
    const mid = () => [size.w / 2, size.h / 2] as const
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(1.2, ...mid()) }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(1 / 1.2, ...mid()) }
    else if (e.key === 'f' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); fitView() }
    else if (e.key === '/' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); searchBox.current?.focus() }
    else if (e.key === 'Escape') {
      if (selected || search || menu) { e.preventDefault(); setSelected(null); setSearch(''); setMenu(null) } // else full view goes (above)
    }
    else if (e.key.startsWith('Arrow')) {
      e.preventDefault()
      const step = e.shiftKey ? 240 : 60
      setView((v) => ({ ...v, x: v.x + (e.key === 'ArrowLeft' ? step : e.key === 'ArrowRight' ? -step : 0), y: v.y + (e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0) }))
    } else if (e.key === 'Enter' && selected) { const b = boxById.get(selected); if (b) onOpenTable(b.table.schema, b.table.name) }
  }

  // ----- Search -----
  const query = search.trim().toLowerCase()
  const matchList = useMemo(() => (query ? boxes.filter((b) => b.table.name.toLowerCase().includes(query) || (b.table.columns ?? []).some((c) => c.name.toLowerCase() === query)) : []), [boxes, query])
  const matches = useMemo(() => (query ? new Set(matchList.map((b) => b.id)) : null), [matchList, query])
  const nextMatch = (back = false) => {
    if (matchList.length === 0) return
    const i = ((back ? matchAt - 1 : matchAt) + matchList.length) % matchList.length
    goTo(matchList[i].id)
    setMatchAt(back ? i : (i + 1) % matchList.length)
  }
  useEffect(() => setMatchAt(0), [query])

  // ----- What is lit -----
  const focusId = hover ?? selected
  const hot = useMemo(() => (focusId && boxById.has(focusId) ? neighboursOf(focusId, lines) : null), [focusId, lines, boxById])
  const hotLines = useMemo(() => (focusId ? new Set(lines.filter((l) => l.from === focusId || l.to === focusId).map((l) => l.id)) : null), [focusId, lines])

  // The zoom in steps (about 19% apart) for the level of detail: the boxes are drawn again at a step,
  // not at each wheel tick. At full detail the zoom doesn't change the drawing at all.
  const zoomStep = view.k >= DETAIL_ZOOM ? 1 : Math.min(DETAIL_ZOOM * 0.999, 2 ** (Math.round(Math.log2(view.k) * 4) / 4))
  const big = boxes.length > 60
  const base: Base = useMemo(() => ({ groups, colours, measure, multiSchema: picked.length > 1, zoom: zoomStep, live: true, soft: !big, motion: !big }),
    [groups, colours, measure, picked.length, zoomStep, big])
  // The boxes drawn: what is on screen and a screen round it, in screen-sized blocks, so a pan draws
  // more boxes only when it crosses into the next block.
  const tile = Math.max(size.w, size.h, 400) / 2 ** (Math.round(Math.log2(Math.max(view.k, 0.02)) * 4) / 4) // the zoom in steps too
  const snap = (v: number, up: boolean) => (up ? Math.ceil(v / tile) : Math.floor(v / tile)) * tile
  const vx0 = snap(-view.x / view.k - tile, false), vy0 = snap(-view.y / view.k - tile, false)
  const vx1 = snap((size.w - view.x) / view.k + tile, true), vy1 = snap((size.h - view.y) / view.k + tile, true)
  const visible = useMemo(() => ({ x0: vx0, y0: vy0, x1: vx1, y1: vy1 }), [vx0, vy0, vx1, vy1])
  const look: Look = {
    ...base, boxes, lines, at, bendsOf, hot, hotLines, matches, picked: selected, lineHover: lineHover?.id ?? null, visible,
  }

  // ----- Export -----
  const title = `${picked.join(', ')} — ER diagram`
  const exportAs = async (kind: 'png' | 'svg') => {
    if (boxes.length === 0) return
    try {
      setNotice({ text: kind === 'png' ? 'Drawing the picture…' : 'Writing the SVG…', error: false })
      const svg = diagramSvg(look, bounds, title)
      const name = `${picked.join('-')}-er-diagram`
      let saved: string | null
      if (kind === 'svg') {
        const blob = new Blob([svg], { type: 'image/svg+xml' })
        saved = await savePicture(name, 'svg', await toBase64(blob), blob)
      } else {
        const png = await svgToPng(svg)
        saved = await savePicture(name, 'png', png.base64, png.blob)
      }
      setNotice(saved ? { text: `Saved ${saved}`, error: false } : null)
    } catch (err) {
      setNotice({ text: errorMessage(err), error: true })
    }
  }
  useEffect(() => {
    if (!notice || notice.text.endsWith('…')) return
    const t = setTimeout(() => setNotice(null), notice.error ? 8000 : 4000)
    return () => clearTimeout(t)
  }, [notice])

  // ----- The minimap -----
  const MINI_W = 180, MINI_H = 120
  const miniK = bounds.w > 0 ? Math.min((MINI_W - 12) / bounds.w, (MINI_H - 12) / bounds.h) : 1
  const miniOff = { x: (MINI_W - bounds.w * miniK) / 2 - bounds.x * miniK, y: (MINI_H - bounds.h * miniK) / 2 - bounds.y * miniK }
  const miniMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const dx = (e.clientX - r.left - miniOff.x) / miniK, dy = (e.clientY - r.top - miniOff.y) / miniK
    setView((v) => ({ ...v, x: size.w / 2 - dx * v.k, y: size.h / 2 - dy * v.k }))
  }

  const tables = boxes.filter((b) => !b.table.outside).length
  const views = boxes.filter((b) => !b.table.outside && (b.table.kind === 'view' || b.table.kind === 'materialized view')).length
  const lineTip = lineHover ? lines.find((l) => l.id === lineHover.id) : undefined
  const schemaChoices = [...new Set([...allSchemas, ...picked])]
  const toggleSchema = (name: string) => setPicked((p) => (p.includes(name) ? (p.length > 1 ? p.filter((n) => n !== name) : p) : [...p, name]))
  const grid = 24 * view.k

  const inspected = selected ? boxById.get(selected) : undefined
  const keys = lines.length

  return (
    <div className={`er${inspected ? ' inspecting' : ''}${full && shown ? ' er-full' : ''}`}>
      <div ref={canvas} className="er-canvas" tabIndex={0} aria-label="ER diagram" style={{ backgroundColor: colours.bg }}
           onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { drag.current = null }}
           onPointerLeave={() => { if (!drag.current) { setHover(null); setLineHover(null) } }}
           onDoubleClick={onDoubleClick} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
        <svg className="er-svg" width="100%" height="100%">
          <defs>
            <pattern id="er-dots" width={grid} height={grid} patternUnits="userSpaceOnUse" x={view.x % grid} y={view.y % grid}>
              <circle cx={1} cy={1} r={Math.max(0.6, Math.min(1.3, view.k * 1.1))} fill={colours.text} opacity={colours.dark ? 0.1 : 0.16} />
            </pattern>
          </defs>
          {grid > 5 && <rect width="100%" height="100%" fill="url(#er-dots)" />}
          <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`} className={diagram && !big ? 'er-stage' : undefined} key={pickedKey}>
            <DiagramShapes look={look} base={base} />
          </g>
        </svg>

        {loading && !diagram && <div className="er-message"><Spinner /> Reading the schema…</div>}
        {error && <div className="er-message error er-overlay">{error} <button type="button" className="link-btn" onClick={() => load(picked)}>Try again</button></div>}
        {diagram && boxes.length === 0 && !loading && (
          <div className="er-message"><div className="er-empty"><DiagramIcon /><strong>No tables in {picked.join(', ')}</strong><span>Pick another schema above, or make a table first.</span></div></div>
        )}
        {lineTip && <div className="er-tip" style={{ left: lineHover!.x + 14, top: lineHover!.y + 14 }}>{linkText(lineTip.link)}</div>}
      </div>

      {/* ----- Floating bars: over the canvas, outside it (their clicks never start a drag) ----- */}
      <div className="er-topbar">
        <div className="er-island">
          <button type="button" className="er-schema-btn" title="The schemas drawn"
                  onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 6, items: schemaChoices.map((n) => ({ label: `${picked.includes(n) ? '✓ ' : '   '}${n}`, onClick: () => toggleSchema(n) })) }) }}>
            <span className="er-schema-icon"><DiagramIcon /></span>
            <span className="er-schema-name">{picked.join(', ')}</span><span className="er-caret">▾</span>
          </button>
          <span className="er-island-sep" />
          <div className="er-search">
            <SearchIcon />
            <input ref={searchBox} value={search} placeholder="Find a table or column" aria-label="Find a table in the diagram" spellCheck={false}
                   onChange={(e) => setSearch(e.target.value)}
                   onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); nextMatch(e.shiftKey) } else if (e.key === 'Escape') { setSearch(''); canvas.current?.focus() } }} />
            {query && <span className="er-search-count">{matchList.length === 0 ? 'none' : `${matchList.length}`}</span>}
            {query ? <button type="button" className="er-icon-btn er-search-clear" aria-label="Clear" onClick={() => setSearch('')}><XIcon /></button> : <kbd className="er-kbd">/</kbd>}
          </div>
        </div>
        <div className="er-island er-levels" role="radiogroup" aria-label="Detail">
          {LEVELS.map((l) => (
            <button key={l.id} type="button" role="radio" aria-checked={level === l.id} className={level === l.id ? 'active' : ''} title={l.title} onClick={() => setLevel(l.id)}>{l.label}</button>
          ))}
        </div>
        <div className="er-island er-island-end">
          <button type="button" className="er-icon-btn er-full-btn" onClick={toggleFull} aria-pressed={full}
                  aria-label={full ? 'Exit full view' : 'Full view'} title={full ? 'Exit full view: show the sidebar and the tabs (Esc)' : 'Full view: the diagram over the whole window'}>
            {full ? <ShrinkIcon /> : <ExpandIcon />}
          </button>
          <button type="button" className="er-icon-btn" onClick={() => load(picked)} disabled={loading} aria-label="Read the schema again" title="Read the schema again">{loading ? <Spinner /> : <RefreshIcon />}</button>
          <button type="button" className="er-export" disabled={boxes.length === 0}
                  onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.right - 220, y: r.bottom + 6, items: [
                    { label: 'PNG image', note: 'twice the size, sharp', onClick: () => { setMenu(null); exportAs('png') } },
                    { label: 'SVG image', note: 'any size, editable', onClick: () => { setMenu(null); exportAs('svg') } },
                  ] }) }}>
            <DownloadIcon /> Export
          </button>
        </div>
      </div>

      {diagram && diagram.leftOut > 0 && <div className="er-banner">{diagram.leftOut} more table{diagram.leftOut === 1 ? ' is' : 's are'} left out: a diagram draws the first 600.</div>}
      {notice && <div className={notice.error ? 'er-notice error' : 'er-notice'} role="status">{notice.text}</div>}

      <div className="er-dock er-island">
        <button type="button" className="er-icon-btn" onClick={() => zoomAt(1 / 1.25, size.w / 2, size.h / 2)} aria-label="Zoom out" title="Zoom out (−)"><MinusIcon /></button>
        <button type="button" className="er-zoom" onClick={() => setView((v) => { const f = 1 / v.k; return { k: 1, x: size.w / 2 - (size.w / 2 - v.x) * f, y: size.h / 2 - (size.h / 2 - v.y) * f } })} title="Zoom to 100%">{Math.round(view.k * 100)}%</button>
        <button type="button" className="er-icon-btn" onClick={() => zoomAt(1.25, size.w / 2, size.h / 2)} aria-label="Zoom in" title="Zoom in (+)"><PlusIcon /></button>
        <span className="er-island-sep" />
        <button type="button" className="er-icon-btn" onClick={fitView} aria-label="Fit to window" title="Fit to window (F)"><FitIcon /></button>
        <button type="button" className="er-icon-btn" onClick={rearrange} disabled={Object.keys(moved).length === 0} aria-label="Arrange again" title="Arrange again: put the tables you moved back"><WandIcon /></button>
      </div>

      <div className="er-corner">
        {legend && <Legend c={colours} />}
        <div className="er-corner-row">
          <button type="button" className="er-legend-btn er-island" onClick={() => setLegend((l) => !l)} aria-expanded={legend}>{legend ? 'Hide notation' : 'Notation'}</button>
          {diagram && (
            <span className="er-stats er-island">
              <span><b>{tables}</b> table{tables === 1 ? '' : 's'}{views ? <> · <b>{views}</b> view{views === 1 ? '' : 's'}</> : null} · <b>{keys}</b> key{keys === 1 ? '' : 's'}</span>
            </span>
          )}
        </div>
      </div>

      {boxes.length > 1 && (
        <svg className="er-minimap" width={MINI_W} height={MINI_H} onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); miniMove(e) }}
             onPointerMove={(e) => { if (e.buttons === 1) miniMove(e) }} aria-label="Overview: click to go there">
          {boxes.map((b) => { const p = at(b.id); const g = groupColour(look, b.id); return (
            <rect key={b.id} x={miniOff.x + p.x * miniK} y={miniOff.y + p.y * miniK} width={Math.max(1.5, b.width * miniK)} height={Math.max(1.5, b.height * miniK)} rx={1.5}
                  fill={g ?? colours.subtle} opacity={(matches && !matches.has(b.id)) ? 0.15 : b.id === selected ? 1 : 0.6} />
          ) })}
          <rect x={miniOff.x + (-view.x / view.k) * miniK} y={miniOff.y + (-view.y / view.k) * miniK} width={size.w / view.k * miniK} height={size.h / view.k * miniK}
                fill={colours.focus} fillOpacity={0.1} stroke={colours.focus} strokeWidth={1.2} rx={3} />
        </svg>
      )}

      {inspected && (
        <Inspector box={inspected} lines={lines} boxById={boxById} colours={colours} accent={groupColour(look, inspected.id)}
                   onClose={() => setSelected(null)} onGo={goTo} onOpen={() => onOpenTable(inspected.table.schema, inspected.table.name)} />
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={menu.items} />}
    </div>
  )
}

// The table picked: its columns and its links both ways (click one to go
// there), with Open and Copy.
function Inspector({ box, lines, boxById, colours: c, accent, onClose, onGo, onOpen }: {
  box: Box; lines: Line[]; boxById: Map<string, Box>; colours: Colours; accent: string | null
  onClose: () => void; onGo: (id: string) => void; onOpen: () => void
}) {
  const t = box.table
  const cols = t.columns ?? []
  const out = lines.filter((l) => l.from === box.id && l.to !== box.id)
  const into = lines.filter((l) => l.to === box.id && l.from !== box.id)
  const self = lines.filter((l) => l.from === box.id && l.to === box.id)
  const [copied, setCopied] = useState(false)
  useEffect(() => { setCopied(false) }, [box.id])
  const name = (id: string) => { const b = boxById.get(id); return b ? (b.table.outside ? `${b.table.schema}.${b.table.name}` : b.table.name) : id }
  const link = (l: Line, other: string, dir: 'out' | 'in') => (
    <li key={l.id}>
      <button type="button" className="er-insp-link" onClick={() => onGo(other)} title={linkText(l.link)}>
        <span className="er-insp-arrow" aria-hidden="true">{dir === 'out' ? '→' : '←'}</span>
        <span className="er-insp-link-main">
          <span className="er-insp-link-table">{name(other)}</span>
          <span className="er-insp-link-cols">{dir === 'out' ? `${(l.link.fromColumns ?? []).join(', ')} → ${(l.link.toColumns ?? []).join(', ')}` : `${(l.link.fromColumns ?? []).join(', ')} → ${(l.link.toColumns ?? []).join(', ')}`}</span>
        </span>
        <span className="er-insp-card">{l.link.unique ? '1:1' : dir === 'out' ? 'N:1' : '1:N'}</span>
      </button>
    </li>
  )
  return (
    <aside className="er-inspector" aria-label={`${t.name}: details`} style={{ ['--er-accent' as string]: accent ?? c.muted }}>
      <header className="er-insp-head">
        <div className="er-insp-title">
          <span className="er-insp-kind">{t.kind}{t.outside ? ' · another schema' : ''}</span>
          <h3>{t.name}</h3>
          <span className="er-insp-schema">{t.schema}</span>
        </div>
        <button type="button" className="er-icon-btn" aria-label="Close" title="Close (Esc)" onClick={onClose}><XIcon /></button>
      </header>
      <div className="er-insp-facts">
        <span><b>{cols.length}</b> column{cols.length === 1 ? '' : 's'}</span>
        {hasRows(t.estimatedRows) && <span><b>~{compact(t.estimatedRows!)}</b> rows</span>}
        <span><b>{out.length + into.length + self.length}</b> link{out.length + into.length + self.length === 1 ? '' : 's'}</span>
      </div>
      {t.comment && <p className="er-insp-comment">{t.comment}</p>}
      <div className="er-insp-actions">
        <button type="button" className="btn btn-primary btn-sm" onClick={onOpen}>Open table</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { navigator.clipboard?.writeText(t.qualifiedName).then(() => setCopied(true), () => {}) }}>{copied ? 'Copied' : 'Copy name'}</button>
      </div>
      <div className="er-insp-body">
        {out.length > 0 && (<section><h4>Points to</h4><ul>{out.map((l) => link(l, l.to, 'out'))}</ul></section>)}
        {into.length > 0 && (<section><h4>Pointed at by</h4><ul>{into.map((l) => link(l, l.from, 'in'))}</ul></section>)}
        {self.length > 0 && (<section><h4>Points to itself</h4><ul>{self.map((l) => <li key={l.id} className="er-insp-self">{(l.link.fromColumns ?? []).join(', ')} → {(l.link.toColumns ?? []).join(', ')}</li>)}</ul></section>)}
        <section>
          <h4>Columns</h4>
          <ul className="er-insp-cols">
            {cols.map((col) => (
              <li key={col.name} title={col.comment || undefined}>
                <span className={`er-insp-badge ${col.primaryKey ? 'pk' : col.foreign ? 'fk' : col.unique ? 'uq' : col.nullable ? 'null' : 'plain'}`}>{col.primaryKey ? 'PK' : col.foreign ? 'FK' : col.unique ? 'UQ' : ''}</span>
                <span className="er-insp-col">{col.name}</span>
                <span className="er-insp-type">{col.type}{col.nullable ? '' : ' · not null'}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </aside>
  )
}

// What the line ends mean.
function Legend({ c }: { c: Colours }) {
  const row = (label: string, draw: ReactNode) => (
    <div className="er-legend-row"><svg width={64} height={20}>{draw}</svg><span>{label}</span></div>
  )
  const line = <path d="M 4 10 H 60" stroke={c.muted} strokeWidth={1.3} />
  const many = childEnd({ x: 60, y: 10 }, -1, false)
  const one = parentEnd({ x: 60, y: 10 }, -1, false)
  const opt = parentEnd({ x: 60, y: 10 }, -1, true)
  return (
    <div className="er-legend">
      {row('many (each row of a table can have many here)', <>{line}<path d={many} stroke={c.muted} strokeWidth={1.3} fill="none" /><circle cx={39} cy={10} r={3.6} fill={c.surface} stroke={c.muted} strokeWidth={1.3} /></>)}
      {row('exactly one (the key can’t be NULL)', <>{line}<path d={one.bars} stroke={c.muted} strokeWidth={1.3} /></>)}
      {row('zero or one (the key may be NULL)', <>{line}<path d={opt.bars} stroke={c.muted} strokeWidth={1.3} /><circle cx={opt.ring!.x} cy={10} r={3.6} fill={c.surface} stroke={c.muted} strokeWidth={1.3} /></>)}
      <div className="er-legend-keys">
        <span><svg width={16} height={14}><KeyMark x={7} y={7} kind="pk" c={c} /></svg>primary key</span>
        <span><svg width={16} height={14}><KeyMark x={8} y={7} kind="fk" c={c} /></svg>foreign key</span>
        <span><svg width={16} height={14}><KeyMark x={8} y={7} kind="unique" c={c} /></svg>unique</span>
        <span><svg width={16} height={14}><KeyMark x={8} y={7} kind="null" c={c} /></svg>may be NULL</span>
      </div>
    </div>
  )
}
