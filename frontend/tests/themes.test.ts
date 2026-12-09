import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { alpha, applyTheme, contrast, DEFAULT_THEME, legible, mix, SPYDB_DARK, SPYDB_LIGHT, swatch, THEMES, themeById, tokens, type Palette, type Theme } from '../src/themes'

// The colour tokens style.css defines for its own dark theme: every other
// theme must give exactly these.
const cssTokens = (() => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8')
  const root = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')))
  return [...root.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].filter(([, , v]) => /^(#|rgba?\()/.test(v.trim())).map(([, k]) => k)
})()

const sample: Palette = {
  bg: '#282a36', bgPanel: '#21222c', bgSurface: '#343746', bgHover: '#44475a', border: '#191a21', fg: '#f8f8f2', fgMuted: '#6272a4',
  accent: '#bd93f9', accentFg: '#282a36', selection: '#44475a', cursor: '#f8f8f2',
  keyword: '#ff79c6', string: '#f1fa8c', number: '#bd93f9', comment: '#6272a4', function: '#50fa7b', type: '#8be9fd', variable: '#f8f8f2', operator: '#ff79c6',
  red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd',
}
const sampleTheme: Theme = { id: 'sample', name: 'Sample', source: 'test', kind: 'dark', colors: sample }

test('the colour arithmetic', () => {
  assert.equal(mix('#000000', '#ffffff', 0.5), '#808080')
  assert.equal(mix('#ff0000', '#0000ff', 0), '#ff0000')
  assert.equal(mix('#ff0000', '#0000ff', 1), '#0000ff')
  assert.equal(mix('#fff', '#000', 1), '#000000')
  assert.equal(alpha('#7aa2f7', 0.2), 'rgba(122, 162, 247, 0.2)')
  assert.ok(Math.abs(contrast('#000000', '#ffffff') - 21) < 0.01)
  assert.ok(Math.abs(contrast('#ffffff', '#ffffff') - 1) < 0.01)
  // legible moves a faint colour up to the contrast asked, on every background given, and leaves one that reads already.
  const faint = legible('#2a2a2f', '#0e0e10', '#ffffff', 3)
  assert.ok(contrast(faint, '#0e0e10') >= 3, faint)
  const both = legible('#777777', ['#ffffff', '#eeeeee'], '#000000', 4.5)
  assert.ok(contrast(both, '#ffffff') >= 4.5 && contrast(both, '#eeeeee') >= 4.5, both)
  assert.equal(legible('#ececef', '#0e0e10', '#ffffff', 3), '#ececef')
})

test('SpyDB’s own two come first, with no tokens of their own', () => {
  assert.deepEqual(THEMES.slice(0, 2), [SPYDB_DARK, SPYDB_LIGHT])
  assert.equal(DEFAULT_THEME, SPYDB_DARK)
  assert.deepEqual(tokens(SPYDB_DARK), {})
  assert.deepEqual(tokens(SPYDB_LIGHT), {})
  assert.equal(themeById('light'), SPYDB_LIGHT)
  assert.equal(themeById('dark'), SPYDB_DARK)
  assert.equal(themeById('nope'), SPYDB_DARK)
  assert.equal(themeById(null), SPYDB_DARK)
})

test('every theme has its own id, a kind, and a full palette', () => {
  const ids = new Set<string>()
  for (const t of THEMES) {
    assert.ok(!ids.has(t.id), `two themes are ${t.id}`)
    ids.add(t.id)
    assert.ok(t.kind === 'dark' || t.kind === 'light', t.id)
    assert.ok(t.name && t.source, t.id)
    if (t.colors) {
      for (const [k, v] of Object.entries(t.colors)) assert.match(v, /^#[0-9a-f]{6}$/, `${t.id} ${k}: ${v}`)
      assert.deepEqual(Object.keys(t.colors).sort(), Object.keys(sample).sort(), t.id)
    }
  }
})

test('a palette gives exactly the stylesheet’s colour tokens', () => {
  assert.ok(cssTokens.length > 50, String(cssTokens.length))
  assert.deepEqual(Object.keys(tokens(sampleTheme)).sort(), [...cssTokens].sort())
  for (const t of THEMES) if (t.colors) assert.deepEqual(Object.keys(tokens(t)).sort(), [...cssTokens].sort(), t.id)
})

test('every theme reads: text, muted text, focus, values and code against the background', () => {
  for (const t of [sampleTheme, ...THEMES]) {
    if (!t.colors) continue
    const k = tokens(t)
    const bg = k['--bg']
    assert.ok(contrast(k['--text'], bg) >= 4.5, `${t.id}: text ${k['--text']} on ${bg} = ${contrast(k['--text'], bg).toFixed(2)}`)
    for (const key of ['--text-muted', '--focus', '--v-number', '--v-time', '--v-json', '--v-true', '--v-false', '--code-keyword', '--code-string', '--code-number', '--code-type', '--code-name', '--error', '--ok']) {
      assert.ok(contrast(k[key], bg) >= 3, `${t.id}: ${key} ${k[key]} on ${bg} = ${contrast(k[key], bg).toFixed(2)}`)
    }
    assert.ok(contrast(k['--code-comment'], bg) >= 2.5, `${t.id}: comment`)
    assert.ok(contrast(k['--btn-primary-text'], k['--btn-primary-bg']) >= 4.5, `${t.id}: primary button text`)
    // The sidebar and dialogs: text and muted text read there too.
    for (const panel of ['--sidebar', '--surface', '--titlebar', '--grid-head']) {
      assert.ok(contrast(k['--text'], k[panel]) >= 4.5, `${t.id}: text on ${panel} = ${contrast(k['--text'], k[panel]).toFixed(2)}`)
      assert.ok(contrast(k['--text-muted'], k[panel]) >= 3, `${t.id}: muted text on ${panel} = ${contrast(k['--text-muted'], k[panel]).toFixed(2)}`)
    }
    for (const key of ['--kind-table', '--kind-view', '--ok', '--error', '--focus']) assert.ok(contrast(k[key], k['--sidebar']) >= 3, `${t.id}: ${key} on the sidebar`)
    assert.equal(k['--grid-row'], bg)
  }
})

test('table icons take the theme’s accent; views, materialized views and queries other colours, kept apart', () => {
  const d = (a: string, b: string) => { const h = (x: string) => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16)); const [p, q] = [h(a), h(b)]; return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) }
  let apartAll = 0
  for (const t of [sampleTheme, ...THEMES]) {
    if (!t.colors) continue
    const k = tokens(t)
    assert.equal(k['--kind-table'], k['--focus'], `${t.id}: tables take the accent`)
    assert.notEqual(k['--kind-view'], k['--kind-table'], `${t.id}: a view looks like a table`)
    if (d(k['--kind-view'], k['--kind-table']) >= 70 && d(k['--kind-matview'], k['--kind-table']) >= 70 && d(k['--kind-matview'], k['--kind-view']) >= 70) apartAll++
  }
  // Nearly every theme keeps all three clearly apart (a few have too few colours for that).
  assert.ok(apartAll >= THEMES.filter((t) => t.colors).length - 4, `${apartAll} themes keep table, view and materialized view apart`)
  // The Dracula-like sample: tables purple (its accent), views pink (its keywords).
  assert.equal(tokens(sampleTheme)['--kind-table'], '#bd93f9')
  assert.equal(tokens(sampleTheme)['--kind-view'], '#ff79c6')
})

test('the swatch is five colours, from the palette or SpyDB’s own', () => {
  assert.deepEqual(swatch(sampleTheme), ['#282a36', '#bd93f9', '#ff79c6', '#f1fa8c', '#bd93f9'])
  assert.equal(swatch(SPYDB_DARK)[0], '#0e0e10')
  assert.equal(swatch(SPYDB_LIGHT)[0], '#f6f6f8')
})

test('applyTheme sets the kind and the tokens, and takes them off again for SpyDB’s own', () => {
  const set: Record<string, string> = {}
  const root = { style: { setProperty: (k: string, v: string) => { set[k] = v }, removeProperty: (k: string) => { delete set[k] } }, dataset: {} as Record<string, string | undefined> }
  applyTheme(sampleTheme, root)
  assert.equal(root.dataset.theme, 'dark')
  assert.equal(root.dataset.themeId, 'sample')
  assert.equal(set['--bg'], '#282a36')
  assert.equal(Object.keys(set).length, cssTokens.length)
  applyTheme(SPYDB_LIGHT, root)
  assert.equal(root.dataset.theme, 'light')
  assert.equal(root.dataset.themeId, 'light')
  assert.deepEqual(set, {})
})
