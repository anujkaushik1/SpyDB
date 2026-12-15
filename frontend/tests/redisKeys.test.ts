import assert from 'node:assert/strict'
import { test } from 'node:test'
import { busiestCommands, bytesText, keyTree, parseTTL, prettyJSON, redisLabel, ttlText } from '../src/redis/redisKeys'

const k = (name: string, type = 'string') => ({ name, type, ttlMs: -1 })

test('the key tree: folders by ":", folders first, numbers in order; a folder of one key is the key', () => {
  const tree = keyTree([k('user:10'), k('user:2'), k('user:1:cart', 'hash'), k('user:1:name'), k('session:abc'), k('plain')])
  assert.deepEqual(tree.map((n) => [n.label, n.count, !!n.key]), [['user:', 4, false], ['plain', 1, true], ['session:abc', 1, true]])
  const user = tree[0]
  assert.deepEqual(user.children.map((n) => n.label), ['1:', '2', '10'])
  assert.deepEqual(user.children[0].children.map((n) => [n.label, n.key?.name]), [['cart', 'user:1:cart'], ['name', 'user:1:name']])
})

test('TTL as text, and as typed', () => {
  assert.deepEqual([ttlText(-1), ttlText(45_000), ttlText(192_000), ttlText(7_500_000), ttlText(356_400_000)], ['no expiry', '45s', '3m 12s', '2h 5m', '4d 3h'])
  assert.deepEqual([parseTTL('90'), parseTTL('15m'), parseTTL('2h'), parseTTL('1.5d'), parseTTL(''), parseTTL('none'), parseTTL('soon'), parseTTL('0')], [90_000, 900_000, 7_200_000, 129_600_000, 'none', 'none', null, null])
})

test('JSON values pretty, other text left alone; sizes; connection labels', () => {
  assert.equal(prettyJSON('{"a":1,"b":[1,2]}'), '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}')
  assert.equal(prettyJSON('hello'), null)
  assert.equal(prettyJSON('{broken'), null)
  assert.deepEqual([bytesText(512), bytesText(2048), bytesText(-1)], ['512 B', '2.0 kB', '—'])
  assert.equal(redisLabel({ host: 'cache', port: 6379, username: 'app', db: 2, ssh: { enabled: true, host: 'bastion' } }), 'app@cache:6379/2 via bastion')
  assert.equal(redisLabel({ host: 'localhost', port: 6379 }), 'localhost:6379')
})

test('busiest commands: the window only, without the Monitor’s own reads; a reset counter counts 0', () => {
  const first = [{ name: 'INFO', calls: 10, usec: 1000 }, { name: 'GET', calls: 100, usec: 500 }, { name: 'CLIENT LIST', calls: 10, usec: 100 }, { name: 'SET', calls: 50, usec: 900 }]
  const last = [
    { name: 'INFO', calls: 13, usec: 1300 }, // 3 Monitor samples: all three INFO calls are its own
    { name: 'GET', calls: 140, usec: 700 },
    { name: 'CLIENT LIST', calls: 15, usec: 150 }, // 3 its own, 2 someone else's
    { name: 'SET', calls: 5, usec: 20 }, // went down: CONFIG RESETSTAT meanwhile
    { name: 'HSET', calls: 4, usec: 400 }, // new since the first sample: no base, counts 0
  ]
  const rows = busiestCommands(first, last, 3)
  assert.deepEqual(rows.map((r) => [r.name, r.calls, r.usec]), [['GET', 40, 200], ['CLIENT LIST', 2, 20]])
  assert.equal(Math.round(rows[0].share), 91)
  assert.equal(rows[0].avg, 5)
  assert.deepEqual(busiestCommands(first, first, 0), [])
})
