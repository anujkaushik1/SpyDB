import { PALETTES } from './themePalettes'

export type Kind = 'dark' | 'light'

// The colours a theme is made from: the same few for every theme, as its
// own editor shows them. Every value is #rrggbb.
export type Palette = {
  bg: string        // the editor's background: the grid, the query editor
  bgPanel: string   // the sidebar's
  bgSurface: string // dialogs, menus, inputs
  bgHover: string   // a row or item under the mouse
  border: string
  fg: string
  fgMuted: string
  accent: string    // focus rings, links, the chosen item
  accentFg: string  // text on the accent (primary buttons)
  selection: string
  cursor: string
  keyword: string; string: string; number: string; comment: string
  function: string; type: string; variable: string; operator: string
  red: string; green: string; yellow: string; blue: string; magenta: string; cyan: string
}

export type Theme = {
  id: string
  name: string
  source: string   // who made it: "SpyDB", "VS Code built-in", "VS Code: One Dark Pro by Binaryify", "Beekeeper Studio"
  kind: Kind       // dark or light: the stylesheet's own rules for images, scrollbars and form controls follow it
  colors?: Palette // none for SpyDB's two, which style.css defines
}

export const SPYDB_DARK: Theme = { id: 'dark', name: 'SpyDB Dark', source: 'SpyDB', kind: 'dark' }
export const SPYDB_LIGHT: Theme = { id: 'light', name: 'SpyDB Light', source: 'SpyDB', kind: 'light' }
export const DEFAULT_THEME = SPYDB_DARK
export const THEMES: Theme[] = [SPYDB_DARK, SPYDB_LIGHT, ...PALETTES]

// The theme with this id, else SpyDB Dark (an id from an older copy, or none).
export const themeById = (id: string | null | undefined): Theme => THEMES.find((t) => t.id === id) ?? DEFAULT_THEME

// ----- colour arithmetic on #rrggbb -----
type RGB = [number, number, number]
const rgb = (color: string): RGB => {
  let h = color.trim().replace('#', '')
  if (h.length === 3 || h.length === 4) h = h.slice(0, 3).split('').map((c) => c + c).join('')
  const n = parseInt(h.slice(0, 6), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const hex = (c: RGB) => '#' + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')
// mix is a, moved t of the way to b (0: a, 1: b).
export const mix = (a: string, b: string, t: number) => {
  const x = rgb(a), y = rgb(b)
  return hex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t])
}
export const alpha = (color: string, a: number) => { const [r, g, b] = rgb(color); return `rgba(${r}, ${g}, ${b}, ${a})` }
const luminance = (color: string) => {
  const [r, g, b] = rgb(color).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
// contrast is WCAG's ratio, 1 (the same) to 21 (black on white).
export const contrast = (a: string, b: string) => {
  const la = luminance(a), lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
// legible is color, moved towards `towards` until it reads at `min`
// contrast on every background in bgs (or as far as that gets): a theme's
// faint text, comment grey or pale focus colour must still read in a grid.
export const legible = (color: string, bgs: string | string[], towards: string, min: number) => {
  const all = Array.isArray(bgs) ? bgs : [bgs]
  let c = color
  for (let i = 0; i < 40 && all.some((bg) => contrast(c, bg) < min); i++) c = mix(c, towards, 0.1)
  return c
}

// behind is a panel colour (the sidebar, a dialog) blended towards the
// editor's background until text reads on it at `min`: a theme whose
// sidebar wants a text colour of its own (Slack's aubergine) gets a
// lighter or darker shade of it instead.
const behind = (panel: string, bg: string, text: string, min: number) => {
  for (let x = 1; x > 0; x -= 0.1) { const c = mix(bg, panel, x); if (contrast(text, c) >= min) return c }
  return bg
}

// apart is the first of candidates that differs clearly from every colour
// in taken (or the last, when none does): a view's icon must not look like
// a table's when a theme's accent and keyword colours are alike.
const distance = (a: string, b: string) => { const x = rgb(a), y = rgb(b); return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) }
const apart = (candidates: string[], taken: string[], min = 70) =>
  candidates.find((c) => taken.every((t) => distance(c, t) >= min)) ?? candidates[candidates.length - 1]

// tokens is every colour token of style.css's :root, derived from a
// theme's palette; SpyDB's own two give none (the stylesheet holds theirs).
// The names match style.css: a test keeps them so.
export function tokens(theme: Theme): Record<string, string> {
  const c = theme.colors
  if (!c) return {}
  const dark = theme.kind === 'dark'
  // Faint colours move towards white on a dark theme, black on a light one:
  // the same hue, readable. Text reads at 4.5:1, everything else at 3:1.
  const extreme = dark ? '#ffffff' : '#000000'
  const text = legible(c.fg, c.bg, extreme, 4.5)
  const panel = behind(c.bgPanel, c.bg, text, 4.5)
  const surface = behind(c.bgSurface, c.bg, text, 4.5)
  const muted = legible(c.fgMuted, [c.bg, panel, surface], extreme, 3)
  const vivid = (color: string) => legible(color, [c.bg, panel], extreme, 3) // values in the grid, marks in the sidebar
  const accent = vivid(c.accent)
  // The icons of tables (the sidebar, tabs, pickers) take the theme's accent,
  // as its buttons do; views, materialized views and queries take other
  // colours of the theme, each clearly apart from the ones before.
  const kindTable = accent
  const kindView = apart([vivid(c.keyword), vivid(c.magenta), vivid(c.type)], [kindTable])
  const kindMatview = apart([vivid(c.number), vivid(c.yellow), vivid(c.cyan)], [kindTable, kindView])
  const kindQuery = apart([vivid(c.string), vivid(c.green), vivid(c.function)], [kindTable, kindView, kindMatview])
  const onAccent = legible(c.accentFg, accent, contrast('#ffffff', accent) >= contrast('#000000', accent) ? '#ffffff' : '#000000', 4.5)
  const brand = dark ? { pg: '#8fb8e0', dynamo: '#f5b45c', clickhouse: '#f2c94c', mongo: '#6fcf97', redis: '#f07167', files: '#5ccfe6' } : { pg: '#336791', dynamo: '#c2410c', clickhouse: '#b58a00', mongo: '#15803d', redis: '#c0392b', files: '#0e7490' }
  return {
    '--bg': c.bg,
    '--titlebar': panel,
    '--surface': surface,
    '--surface-sunken': mix(c.bg, panel, 0.5),
    '--border': c.border,
    '--border-hover': mix(c.border, text, 0.2),
    '--text': text,
    '--text-muted': muted,
    '--text-subtle': mix(muted, c.bg, 0.3),
    '--focus': accent,
    '--focus-ring': alpha(accent, 0.22),
    '--ok': vivid(c.green),
    '--warn': vivid(c.yellow),
    '--error': vivid(c.red),
    '--error-ring': alpha(c.red, 0.2),
    '--sidebar': panel,
    '--kind-table': kindTable,
    '--kind-view': kindView,
    '--kind-matview': kindMatview,
    '--kind-query': kindQuery,
    '--kind-connections': vivid(c.green),
    '--v-text': text,
    '--v-number': vivid(c.number),
    '--v-time': vivid(c.magenta),
    '--v-json': vivid(c.cyan),
    '--v-true': vivid(c.green),
    '--v-false': vivid(c.red),
    '--v-null': mix(muted, c.bg, 0.45),
    '--fk': vivid(c.yellow),
    '--grid-head': panel,
    '--grid-row': c.bg,
    '--grid-row-alt': mix(c.bg, c.fg, 0.025),
    '--grid-row-hover': c.bgHover,
    '--grid-rownum': mix(c.bg, panel, 0.6),
    '--grid-line': mix(c.bg, c.border, 0.6),
    '--grid-col-line': alpha(c.fg, 0.05),
    '--hover-weak': alpha(c.fg, 0.04),
    '--hover': alpha(c.fg, 0.06),
    '--hover-strong': alpha(c.fg, 0.1),
    '--accent-bg': alpha(accent, 0.14),
    '--accent-bg-strong': alpha(accent, 0.24),
    '--btn-primary-bg': accent,
    '--btn-primary-bg-hover': mix(accent, extreme, 0.12),
    '--btn-primary-text': onAccent,
    '--btn-bg': mix(c.bg, c.fg, 0.07),
    '--btn-bg-hover': mix(c.bg, c.fg, 0.11),
    '--rownum-hover': mix(c.bg, accent, 0.18),
    '--row-selected': mix(c.bg, accent, 0.16),
    '--row-selected-num': mix(c.bg, accent, 0.5),
    '--overlay': dark ? 'rgba(0, 0, 0, 0.55)' : 'rgba(20, 20, 30, 0.35)',
    '--shadow': dark ? 'rgba(0, 0, 0, 0.55)' : 'rgba(20, 20, 30, 0.18)',
    '--pg': brand.pg,
    '--dynamo': brand.dynamo,
    '--clickhouse': brand.clickhouse,
    '--mongo': brand.mongo,
    '--redis': brand.redis,
    '--files': brand.files,
    '--code-keyword': vivid(c.keyword),
    '--code-string': vivid(c.string),
    '--code-number': vivid(c.number),
    '--code-comment': legible(c.comment, c.bg, extreme, 2.5),
    '--code-type': vivid(c.type),
    '--code-name': vivid(c.function),
    '--code-punct': vivid(c.operator),
  }
}

// swatch is the five colours the picker shows for a theme: background, accent, keyword, string, number.
export const swatch = (theme: Theme): [string, string, string, string, string] =>
  theme.colors ? [theme.colors.bg, theme.colors.accent, theme.colors.keyword, theme.colors.string, theme.colors.number]
  : theme.kind === 'dark' ? ['#0e0e10', '#7aa2f7', '#bb9af7', '#9ece6a', '#ff9e64'] : ['#f6f6f8', '#3b6fd9', '#7c3aed', '#15803d', '#c2410c']

type Root = { style: { setProperty(k: string, v: string): void; removeProperty(k: string): void }; dataset: Record<string, string | undefined> }
let appliedKeys: string[] = []

// applyTheme puts a theme on the page: its kind for the stylesheet's own
// dark / light rules, and its tokens inline on the root (none for SpyDB's
// own, so the stylesheet's values show through).
export function applyTheme(theme: Theme, root: Root = document.documentElement) {
  for (const k of appliedKeys) root.style.removeProperty(k)
  const t = tokens(theme)
  for (const [k, v] of Object.entries(t)) root.style.setProperty(k, v)
  appliedKeys = Object.keys(t)
  root.dataset.theme = theme.kind
  root.dataset.themeId = theme.id
}
