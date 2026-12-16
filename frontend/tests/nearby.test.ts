import assert from 'node:assert/strict'
import { test } from 'node:test'
import { firstName, hue, initials, lineCount, personDetail, preview, sendLabel, since, statusText, type Sent } from '../src/nearby/nearby.ts'

const p = (name: string, computer = 'ubuntu', os = 'linux') => ({ id: 'x'.repeat(32), name, computer, os })

test('initials: two letters, from a full name or a login', () => {
  assert.equal(initials('Anuj Kaushik'), 'AK')
  assert.equal(initials('vishal@ubuntu'), 'VI')
  assert.equal(initials('Rahul Kumar Sharma'), 'RS')
  assert.equal(initials('  '), '?')
  assert.equal(initials('anuj.kaushik'), 'AK')
  assert.equal(initials('Ásta'), 'ÁS')
})

test('an avatar colour stays the same for one ID', () => {
  assert.equal(hue('a91c'), hue('a91c'))
  assert.ok(hue('a91c') >= 0 && hue('a91c') < 360)
  assert.notEqual(hue('a91c'), hue('7f3a'))
})

test('the line under a name: the computer unless the name says it, then the OS', () => {
  assert.equal(personDetail(p('Anuj Kaushik', "Anuj's MacBook Pro", 'darwin')), "Anuj's MacBook Pro · macOS")
  assert.equal(personDetail(p('vishal@ubuntu', 'ubuntu', 'linux')), 'Linux')
  assert.equal(personDetail(p('Rahul', 'DESKTOP-7K3', 'windows')), 'DESKTOP-7K3 · Windows')
})

test('first names for short sentences', () => {
  assert.equal(firstName('Anuj Kaushik'), 'Anuj')
  assert.equal(firstName('vishal@ubuntu'), 'vishal')
  assert.equal(sendLabel([]), 'Send')
  assert.equal(sendLabel([p('Vishal Rao')]), 'Send to Vishal')
  assert.equal(sendLabel([p('A'), p('B'), p('C')]), 'Send to 3 people')
})

test('a preview: the first lines, long ones cut', () => {
  assert.equal(preview('SELECT 1'), 'SELECT 1')
  assert.equal(preview('a\nb\nc\nd\ne\nf', 4), 'a\nb\nc\nd\n…')
  assert.equal(preview('x'.repeat(200), 4, 10), `${'x'.repeat(9)}…`)
  assert.equal(lineCount('  \n'), 0)
  assert.equal(lineCount('a\nb\n'), 2)
})

test('status words and tones', () => {
  const s = (status: Sent['status'], error = ''): Sent => ({ offerId: '1', to: p('V'), status, error, at: 0, preview: '' })
  assert.deepEqual(statusText(s('accepted')), { text: 'Accepted', tone: 'ok' })
  assert.deepEqual(statusText(s('rejected')), { text: 'Declined', tone: 'muted' })
  assert.deepEqual(statusText(s('failed', 'Too many')), { text: 'Too many', tone: 'bad' })
  assert.equal(statusText(s('expired')).text, 'No answer')
})

test('since', () => {
  assert.equal(since(1000, 1000 + 10_000), 'just now')
  assert.equal(since(0, 5 * 60_000), '5 min ago')
  assert.equal(since(0, 3 * 3_600_000), '3 h ago')
})
