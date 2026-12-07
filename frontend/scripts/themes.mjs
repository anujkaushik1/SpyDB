// Writes src/themePalettes.ts from a collection of palettes (JSON): the
// themes SpyDB offers besides its own two. Run from frontend/:
//   node scripts/themes.mjs path/to/palettes.json
// Each entry: { id, name, source, kind, colors: { bg, bgPanel, … } } as
// src/themes.ts's Theme/Palette; extra fields (url, approximated, …Alpha)
// are dropped. Built-in VS Code themes come first, then the extensions,
// then Beekeeper Studio's, each group in the order collected.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const KEYS = ['bg', 'bgPanel', 'bgSurface', 'bgHover', 'border', 'fg', 'fgMuted', 'accent', 'accentFg', 'selection', 'cursor',
  'keyword', 'string', 'number', 'comment', 'function', 'type', 'variable', 'operator', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan']
// blend is top drawn at opacity a over base, both #rrggbb.
const blend = (base, top, a) => {
  const c = (h, i) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16)
  return '#' + [0, 1, 2].map((i) => Math.round(c(base, i) * (1 - a) + c(top, i) * a).toString(16).padStart(2, '0')).join('')
}
const file = process.argv[2]
if (!file) { console.error('usage: node scripts/themes.mjs palettes.json'); process.exit(2) }
const raw = JSON.parse(readFileSync(file, 'utf8'))
const rank = (t) => (t.source === 'VS Code built-in' ? 0 : t.source.startsWith('VS Code') ? 1 : t.source.startsWith('Beekeeper') ? 2 : 3)
const seen = new Set()
const themes = []
for (const t of raw) {
  const problems = []
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(t.id ?? '')) problems.push(`id ${JSON.stringify(t.id)}`)
  if (seen.has(t.id)) problems.push('id twice')
  if (!t.name || !t.source) problems.push('name/source')
  if (t.kind !== 'dark' && t.kind !== 'light') problems.push(`kind ${t.kind}`)
  const colors = {}
  for (const k of KEYS) {
    const v = typeof t.colors?.[k] === 'string' ? t.colors[k].toLowerCase() : ''
    if (!/^#[0-9a-f]{6}$/.test(v)) problems.push(`${k} ${JSON.stringify(t.colors?.[k])}`)
    colors[k] = v
  }
  // A colour the theme gives with transparency (#rrggbbaa) is drawn over
  // the editor's background (text on the accent: over the accent), so it
  // is blended here: SpyDB's tokens are opaque.
  if (!problems.length) {
    for (const k of KEYS) {
      const a = t.colors[`${k}Alpha`]
      if (typeof a === 'number' && a >= 0 && a < 1) colors[k] = blend(k === 'accentFg' ? colors.accent : colors.bg, colors[k], a)
    }
  }
  if (problems.length) { console.error(`skipped ${t.id ?? t.name}: ${problems.join(', ')}`); continue }
  seen.add(t.id)
  themes.push({ id: t.id, name: t.name, source: t.source, kind: t.kind, colors })
}
themes.sort((a, b) => rank(a) - rank(b))
const line = (t) => `  { id: ${JSON.stringify(t.id)}, name: ${JSON.stringify(t.name)}, source: ${JSON.stringify(t.source)}, kind: '${t.kind}',\n    colors: { ${KEYS.map((k) => `${k}: '${t.colors[k]}'`).join(', ')} } },`
const out = `import type { Theme } from './themes'

// The themes made from other editors' palettes: VS Code's own, the popular
// VS Code extensions, and Beekeeper Studio's. Written by scripts/themes.mjs
// from the collected palettes; edit the collection, not this file.
export const PALETTES: Theme[] = [
${themes.map(line).join('\n')}
]
`
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'themePalettes.ts'), out)
console.log(`${themes.length} themes written`)
