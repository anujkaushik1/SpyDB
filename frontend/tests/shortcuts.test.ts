import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changes, clashes, comboOf, DEFAULTS, label, matches, merged, toAccelerator, toCodeMirror, usable } from '../src/shortcuts'

const ev = (code: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}, key = '') =>
  ({ code, key: key || code.replace(/^Key|^Digit/, '').toLowerCase(), metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift })

test('a key event as a combination: ⌘ is Mod on macOS, Ctrl elsewhere; keys by where they are', () => {
  assert.equal(comboOf(ev('KeyK', { meta: true }), true), 'Mod+K')
  assert.equal(comboOf(ev('KeyK', { ctrl: true }), false), 'Mod+K')
  assert.equal(comboOf(ev('KeyK', { ctrl: true }), true), 'Ctrl+K') // Control on a Mac is its own key
  assert.equal(comboOf(ev('KeyK', { meta: true, alt: true, shift: true }, '˚'), true), 'Mod+Alt+Shift+K') // ⌥ changes the character, not the key
  assert.equal(comboOf(ev('Slash', { meta: true, shift: true }, '?'), true), 'Mod+Shift+/')
  assert.equal(comboOf(ev('Enter', { ctrl: true }, 'Enter'), false), 'Mod+Enter')
  assert.equal(comboOf(ev('MetaLeft', { meta: true }, 'Meta'), true), null)
  assert.equal(matches(ev('KeyP', { meta: true }), 'Mod+P', true), true)
  assert.equal(matches(ev('KeyP', { meta: true, shift: true }), 'Mod+P', true), false) // an extra modifier isn't the same key
})

test('what a combination may not be', () => {
  assert.equal(usable('Mod+K'), '')
  assert.equal(usable('F5'), '')
  assert.match(usable('Mod+C'), /Copy/)
  assert.match(usable('K'), /a key alone is for typing/)
  assert.match(usable('Shift+K'), /a key alone is for typing/)
  assert.match(usable('Mod+Escape'), /Esc and Tab/)
})

test('labels: Apple’s order on macOS; Ctrl+… elsewhere', () => {
  assert.equal(label('Mod+Shift+K', true), '⇧⌘K')
  assert.equal(label('Mod+Alt+Shift+K', true), '⌥⇧⌘K')
  assert.equal(label('Ctrl+Mod+Enter', true), '⌃⌘↵')
  assert.equal(label('Mod+Shift+K', false), 'Ctrl+Shift+K')
  assert.equal(label('Mod+Enter', false), 'Ctrl+Enter')
  assert.equal(label('', true), '—')
})

test('as CodeMirror and the macOS menu name them', () => {
  assert.equal(toCodeMirror('Mod+Shift+Enter'), 'Mod-Shift-Enter')
  assert.equal(toCodeMirror('Mod+E'), 'Mod-e')
  assert.equal(toCodeMirror('Alt+Left'), 'Alt-ArrowLeft')
  assert.equal(toAccelerator('Mod+Shift+K'), 'CmdOrCtrl+Shift+k')
  assert.equal(toAccelerator('Ctrl+Alt+F5'), 'Ctrl+OptionOrAlt+f5')
  assert.equal(toAccelerator('Mod+/'), 'CmdOrCtrl+/')
})

test('clashes: an everywhere-key with any; an editor key only with the editor’s and everywhere’s', () => {
  assert.deepEqual(clashes(DEFAULTS, 'palette', 'Mod+T'), ['newQuery'])
  assert.deepEqual(clashes(DEFAULTS, 'explain', 'Mod+F'), []) // the grid’s ⌘F isn’t in the editor
  assert.deepEqual(clashes(DEFAULTS, 'findRows', 'Mod+W'), ['closeTab'])
  assert.deepEqual(clashes(DEFAULTS, 'palette', 'Mod+S'), ['saveQuery']) // everywhere covers the editor too
})

test('saved changes over the defaults; anything broken is ignored', () => {
  const b = merged({ palette: 'Mod+K', closeTab: '', run: 'Mod+C', nope: 'Mod+J', explain: 'Mod+Shift+E' })
  assert.equal(b.palette, 'Mod+K')
  assert.equal(b.closeTab, '') // none
  assert.equal(b.run, 'Mod+Enter') // ⌘C is Copy: ignored
  assert.equal(b.explain, 'Mod+Shift+E')
  assert.equal('nope' in b, false)
  assert.deepEqual(changes(b), { palette: 'Mod+K', closeTab: '', explain: 'Mod+Shift+E' })
  assert.deepEqual(merged(null), DEFAULTS)
})
