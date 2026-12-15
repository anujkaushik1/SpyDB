// Redis end to end: the rail's Rd, the connect form (Test, a wrong port,
// Connect, the connection kept in the sidebar), the key tree and the key
// search, each type's value and its edits (string, JSON, hash, list, set,
// sorted set, stream), the guards (a value changed meanwhile, a name taken,
// binary values read-only), expiry, rename, new key, delete one and delete
// several, the database picker, the console (replies, the yes for KEYS /
// FLUSHDB, refused commands, history), the Monitor (figures, commands, slow
// log, clients, End client), ⌘W / ⌘T / ⌘R / ⌘P, a saved connection
// double-clicked, and an SSH tunnel (with its host key) to the same Redis.
// Only keys named spydb_test:* (seeded by run.mjs with redisseed) in db 0
// and db 3.
import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { check, MOD, sleep } from './cdp.mjs'
import { exe, work } from './harness.mjs'

export default async function redis(p, { shots, root, redisAddr }) {
const { evaluate, click, dblclick, key, type, waitFor, shot } = p
const [rHost, rPort] = [redisAddr.slice(0, redisAddr.lastIndexOf(':')), redisAddr.slice(redisAddr.lastIndexOf(':') + 1)]
const seeder = join(work, `redisseed${exe}`)
execFileSync('go', ['build', '-o', seeder, './e2e/redisseed'], { cwd: root, stdio: 'inherit' })
const seed = (...args) => execFileSync(seeder, [redisAddr, ...args], { encoding: 'utf8' }).trim()
const get = (name, db = 0) => JSON.parse(seed('get', String(db), `spydb_test:${name}`))
const other = (db, ...cmd) => seed('do', String(db), ...cmd) // a write by someone else
// Helpers started here (a held client, an SSH server) end with the test, however it ends.
const children = []
const start = (...args) => { const c = spawn(seeder, [redisAddr, ...args]); children.push(c); return c }
try {

await evaluate(`window.__r = {
  form: () => document.querySelector('form[aria-label="Redis connection"]'),
  side: () => document.querySelector('aside[aria-label="Redis keys"]'),
  pane: () => [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden),
  item: (name) => [...document.querySelectorAll('.rk-item-open')].find((b) => b.title.startsWith(name + ' · ')),
  items: () => [...document.querySelectorAll('.rk-item-open')].map((b) => b.title.split(' · ')[0]),
  folder: (label) => [...document.querySelectorAll('.rk-folder')].find((b) => b.querySelector('.tree-label').innerText === label),
  notice: () => __r.pane()?.querySelector('.rk-notice')?.innerText ?? '',
  noticeError: () => !!__r.pane()?.querySelector('.rk-notice.error'),
  rows: () => [...(__r.pane()?.querySelectorAll('.rk-table tbody tr') ?? [])].map((tr) => [...tr.children].slice(0, -1).map((td) => td.innerText.trim())),
  row: (first) => [...__r.pane().querySelectorAll('.rk-table tbody tr')].find((tr) => tr.children[0].innerText.trim() === first),
  btn: (label, root) => [...(root ?? __r.pane()).querySelectorAll('button')].find((b) => b.innerText.trim() === label),
  tabs: () => [...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText),
  activeTab: () => document.querySelector('.tabbar .tab.active .tab-title')?.innerText ?? null,
  dialog: () => document.querySelector('[role="alertdialog"]'),
  value: () => __r.pane()?.querySelector('.rk-string pre')?.innerText ?? null,
  expires: () => [...__r.pane().querySelectorAll('.rk-facts div')].find((d) => d.querySelector('dt').innerText === 'Expires')?.querySelector('dd').innerText,
  log: () => [...(__r.pane()?.querySelectorAll('.rc-entry') ?? [])].map((e) => e.innerText),
}`)
const setInput = (id, value) => evaluate(`(() => { const input = document.getElementById(${JSON.stringify(id)}); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const railButton = (short) => `[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === '${short}')`
const formButton = (label) => `[...__r.form().querySelectorAll('.btn')].find((b) => b.innerText.trim() === '${label}')`
const openKey = async (name) => {
  await click(`__r.item('spydb_test:${name}')`)
  return waitFor(`__r.activeTab() === 'spydb_test:${name}' && (__r.pane().querySelector('.rk-string, .rk-table') || __r.pane().querySelector('.banner'))`)
}
const confirmYes = async () => { await waitFor(`__r.dialog()`); await click(`[...__r.dialog().querySelectorAll('button')].find((b) => b.classList.contains('btn-danger'))`) }
// Edit a cell (double-click its value), type, ⌘↵.
const editCell = async (rowFirst, col, value) => {
  await dblclick(`__r.row(${JSON.stringify(rowFirst)}).children[${col}].querySelector('.rk-val')`)
  await waitFor(`__r.pane().querySelector('.rk-edit textarea')`)
  await selectAll(); await type(value); await key('Enter', MOD)
}
// ⌘A in a plain input or textarea: headless Chrome doesn't select with it, so select as it would.
const selectAll = () => evaluate(`document.activeElement?.select?.()`)
const consoleRun = async (command) => {
  await click(`__r.pane().querySelector('.rc-input input')`)
  await type(command); await key('Enter')
  await sleep(400)
}

// 1. The rail has Rd; its connect form.
await click(railButton('Rd'))
check('Rd on the rail opens Redis’s connect form', await waitFor(`document.querySelector('.rail-engine.active')?.innerText.trim() === 'Rd' && __r.form()`),
  await evaluate(`document.querySelector('.rail-engine.active')?.innerText`))
check('the form starts at localhost:6379, db 0', (await evaluate(`[document.getElementById('redis-host').value, document.getElementById('redis-port').value, document.getElementById('redis-db').value].join(' ')`)) === 'localhost 6379 0',
  await evaluate(`[document.getElementById('redis-host').value, document.getElementById('redis-port').value, document.getElementById('redis-db').value]`))
check('the Redis group in the connections sidebar says none yet', (await evaluate(`[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'Redis connections')?.innerText ?? ''`)).includes('None yet'), null)
await shot(`${shots}/r1-form.png`)

// 2. Nothing on the port: Test says so. Then the right port: Test works, Connect.
await setInput('redis-host', rHost); await setInput('redis-port', '1')
await click(formButton('Test'))
check('Test against a port with nothing on it: Connection failed, connection refused', await waitFor(`__r.form().querySelector('.banner')?.innerText.includes('Connection failed') && __r.form().querySelector('.banner').innerText.includes('refused')`),
  await evaluate(`__r.form().querySelector('.banner')?.innerText`))
await setInput('redis-port', rPort); await setInput('redis-db', '99')
await click(formButton('Connect'))
check('database 99: refused (no such database)', await waitFor(`__r.form()?.querySelector('.banner')?.innerText.includes('no database 99')`), await evaluate(`__r.form()?.querySelector('.banner')?.innerText`))
await setInput('redis-db', '0')
await click(formButton('Test'))
check('Test: Connection successful, with the version', await waitFor(`__r.form().querySelector('.banner')?.innerText.includes('Connection successful')`), await evaluate(`__r.form().querySelector('.banner')?.innerText`))
await click(formButton('Connect'))
check('Connect: the Redis sidebar with the keys', await waitFor(`__r.side() && __r.folder('spydb_test:')`, 15000), await evaluate(`__r.side()?.innerText`))
check('the footer says db0 and the host and port', (await evaluate(`__r.side().querySelector('.sidebar-footer').innerText`)).includes(`db0`) && (await evaluate(`__r.side().querySelector('.sidebar-footer').innerText`)).includes(`${rHost}:${rPort}`),
  await evaluate(`__r.side().querySelector('.sidebar-footer').innerText`))
check('the rail shows Redis connected', await evaluate(`!!${railButton('Rd')}.querySelector('.rail-engine-dot')`), null)
check('the empty main area points to the Console and the Monitor', (await evaluate(`document.querySelector('.workspace-empty')?.innerText ?? ''`)).includes('Console'), await evaluate(`document.querySelector('.workspace-empty')?.innerText`))

// 3. The key tree: folders by ":", a folder of one is the key itself.
await click(`__r.folder('spydb_test:')`)
check('in spydb_test:, the folders pick: user: and the keys', await waitFor(`__r.folder('user:') && __r.folder('pick:') && __r.item('spydb_test:greeting')`),
  await evaluate(`__r.side().querySelector('.tree').innerText`))
const badge = (name) => evaluate(`__r.item('spydb_test:${name}')?.querySelector('.rk-badge')?.innerText`)
check('each key shows its type', (await badge('greeting')) === 'STR' && (await badge('queue')) === 'LIST' && (await badge('tags')) === 'SET' && (await badge('board')) === 'ZSET' && (await badge('events')) === 'STREAM',
  [await badge('greeting'), await badge('queue'), await badge('tags'), await badge('board'), await badge('events')])
check('a key with an expiry shows how long it has left', /^(59m|1h)/.test(await evaluate(`__r.item('spydb_test:ttl').querySelector('.tree-rows')?.innerText ?? ''`)),
  await evaluate(`__r.item('spydb_test:ttl').querySelector('.tree-rows')?.innerText`))
await click(`__r.folder('user:')`)
check('user: opens to user:1 and user:2', await waitFor(`__r.item('spydb_test:user:1') && __r.item('spydb_test:user:2')`), await evaluate(`__r.items()`))
const total = await evaluate(`__r.side().querySelector('.sidebar-count').textContent`)
check('the count says 14 keys of the database', /^14 of \d+/.test(total), total)
await shot(`${shots}/r2-tree.png`)

// 4. Find keys: part of a name, a pattern, Escape for all again; ⌘P puts the cursor there.
await click(`document.querySelector('.tabbar') ?? document.body`)
await key('p', MOD)
check('⌘P puts the cursor in Find keys', await waitFor(`document.activeElement?.getAttribute('aria-label') === 'Find keys'`), await evaluate(`document.activeElement?.outerHTML.slice(0, 80)`))
await type('user'); await key('Enter')
check('“user” finds the two user keys only', await waitFor(`__r.side().querySelector('.sidebar-count').textContent.startsWith('2 of')`), await evaluate(`__r.side().querySelector('.sidebar-count').textContent`))
await selectAll(); await type('spydb_test:pick:*'); await key('Enter')
check('a pattern: spydb_test:pick:* finds 2', await waitFor(`__r.side().querySelector('.sidebar-count').textContent.startsWith('2 of') && !__r.folder('user:')`), await evaluate(`__r.side().querySelector('.sidebar-count').textContent`))
await selectAll(); await type('nothing_like_this'); await key('Enter')
check('no match: it says so', await waitFor(`__r.side().innerText.includes('No keys match')`), null)
await key('Escape')
check('Escape: every key again', await waitFor(`__r.side().querySelector('.sidebar-count').textContent.startsWith('14 of')`), await evaluate(`__r.side().querySelector('.sidebar-count').textContent`))
await waitFor(`__r.item('spydb_test:greeting')`)

// 5. A string: read, edit, ⌘↵ saves; a change by someone else meanwhile is refused.
check('a string opens in a tab with its value', await openKey('greeting') && (await evaluate(`__r.value()`)) === 'hello', await evaluate(`__r.value()`))
check('its facts: never expires, 5 B', (await evaluate(`__r.expires()`)) === 'never' && (await evaluate(`__r.pane().querySelector('.rk-facts').innerText`)).includes('5 B'),
  await evaluate(`__r.pane().querySelector('.rk-facts').innerText`))
await click(`__r.btn('Edit')`)
await waitFor(`__r.pane().querySelector('.rk-edit textarea')`)
await selectAll(); await type('hello world'); await key('Enter', MOD)
check('edit + ⌘↵: Saved, and Redis has it', await waitFor(`__r.notice() === 'Saved.' && __r.value() === 'hello world'`) && get('greeting').value === 'hello world', [await evaluate(`__r.notice()`), get('greeting')])
await click(`__r.btn('Edit')`)
await waitFor(`__r.pane().querySelector('.rk-edit textarea')`)
other(0, 'SET', 'spydb_test:greeting', 'changed by someone else')
await selectAll(); await type('mine'); await click(`__r.btn('Save')`)
check('changed meanwhile: refused, and Redis keeps the other value', await waitFor(`__r.noticeError() && __r.notice().includes('changed since you loaded it')`) && get('greeting').value === 'changed by someone else',
  [await evaluate(`__r.notice()`), get('greeting')])
await click(`__r.btn('Cancel')`)
await key('r', MOD)
check('⌘R reads the key again: the other value', await waitFor(`__r.value() === 'changed by someone else'`), await evaluate(`__r.value()`))

// 6. JSON shows pretty; binary shows hex and can't be edited.
await openKey('json')
check('a JSON string shows indented', (await evaluate(`__r.value()`)).includes('\n  "a": 1'), await evaluate(`__r.value()`))
await openKey('bin')
check('a binary string: hex, read-only', (await evaluate(`__r.value()`)) === '0x00ff1080' && !(await evaluate(`!!__r.btn('Edit')`)) && (await evaluate(`__r.pane().innerText`)).includes('read-only'),
  await evaluate(`__r.value()`))

// 7. A hash: edit a field, add one, an existing name refused, delete one.
await openKey('user:1')
check('a hash: its fields with values', JSON.stringify((await evaluate(`__r.rows()`)).sort()) === JSON.stringify([['age', '36'], ['email', 'ada@example.com'], ['name', 'Ada']]), await evaluate(`__r.rows()`))
await editCell('name', 1, 'Grace')
check('a field edited: Redis has it, the other fields as they were', await waitFor(`__r.notice().includes('saved')`) && JSON.stringify(get('user:1').value) === JSON.stringify({ age: '36', email: 'ada@example.com', name: 'Grace' }),
  get('user:1'))
await click(`__r.btn('Add field')`)
await waitFor(`__r.pane().querySelector('.rk-add')`)
await type('city'); await key('Tab'); await type('London'); await click(`__r.btn('Add')`)
check('Add field: city = London', await waitFor(`__r.row('city')`) && get('user:1').value.city === 'London', get('user:1'))
await click(`__r.btn('Add field')`)
await type('age'); await key('Tab'); await type('99'); await click(`__r.btn('Add')`)
check('adding a field the hash has: refused, age stays 36', await waitFor(`__r.noticeError() && __r.notice().includes('already has a field')`) && get('user:1').value.age === '36', [await evaluate(`__r.notice()`), get('user:1')])
await click(`__r.btn('Cancel')`)
await click(`__r.row('email').querySelector('.rk-x button')`)
await confirmYes()
check('a field deleted (after a yes)', await waitFor(`!__r.row('email')`) && !('email' in get('user:1').value), get('user:1'))
await shot(`${shots}/r3-hash.png`)

// 8. A list: edit an item, add at the start and the end, delete one; paging.
await openKey('queue')
await editCell('1', 1, 'B')
check('a list item edited', await waitFor(`__r.notice().includes('saved')`) && JSON.stringify(get('queue').value) === '["a","B","c"]', get('queue'))
await click(`__r.btn('Add item')`)
await type('first'); await click(`__r.btn('Add at start')`)
await waitFor(`__r.notice().includes('start')`)
await click(`__r.btn('Add item')`)
await type('last'); await click(`__r.btn('Add at end')`)
check('Add at start and Add at end', await waitFor(`__r.notice().includes('end')`) && JSON.stringify(get('queue').value) === '["first","a","B","c","last"]', get('queue'))
await click(`__r.row('2').querySelector('.rk-x button')`)
await confirmYes()
check('item 2 deleted, only it', await waitFor(`__r.notice().includes('deleted')`) && JSON.stringify(get('queue').value) === '["first","a","c","last"]', get('queue'))
other(0, 'LSET', 'spydb_test:queue', '0', 'moved')
await editCell('0', 1, 'mine')
check('an item changed meanwhile: refused', await waitFor(`__r.noticeError()`) && get('queue').value[0] === 'moved', [await evaluate(`__r.notice()`), get('queue')])
await click(`__r.btn('Cancel')`)
await openKey('many')
check('a long list: 200 at first', (await evaluate(`__r.rows().length`)) === 200, await evaluate(`__r.rows().length`))
await click(`__r.btn('Load 200 more')`)
await waitFor(`__r.rows().length === 400`)
await click(`__r.btn('Load 200 more')`)
check('Load 200 more, twice: all 450, the last is item 449, no more button', await waitFor(`__r.rows().length === 450`) && (await evaluate(`__r.rows()[449][1]`)) === 'item 449' && !(await evaluate(`!!__r.btn('Load 200 more')`)),
  await evaluate(`__r.rows().length`))

// 9. A set: add, rename a member (edit), delete.
await openKey('tags')
await click(`__r.btn('Add member')`)
await type('yellow'); await click(`__r.btn('Add')`)
check('a member added', await waitFor(`__r.row('yellow')`) && get('tags').value.includes('yellow'), get('tags'))
await dblclick(`__r.row('red').children[0].querySelector('.rk-val')`)
await waitFor(`__r.pane().querySelector('.rk-edit textarea')`)
await selectAll(); await type('crimson'); await key('Enter', MOD)
check('a member changed: red is crimson', await waitFor(`__r.row('crimson')`) && JSON.stringify(get('tags').value) === '["blue","crimson","green","yellow"]', get('tags'))
await dblclick(`__r.row('crimson').children[0].querySelector('.rk-val')`)
await selectAll(); await type('blue'); await key('Enter', MOD)
check('changed to a member the set has: refused', await waitFor(`__r.noticeError() && __r.notice().includes('already has')`) && get('tags').value.length === 4, [await evaluate(`__r.notice()`), get('tags')])
await click(`__r.btn('Cancel')`)
await click(`__r.row('green').querySelector('.rk-x button')`)
await confirmYes()
check('a member deleted', await waitFor(`!__r.row('green')`) && JSON.stringify(get('tags').value) === '["blue","crimson","yellow"]', get('tags'))

// 10. A sorted set: a score edited, a member added, a bad score refused, one deleted.
await openKey('board')
check('a sorted set: members with scores', JSON.stringify(await evaluate(`__r.rows()`)) === JSON.stringify([['ann', '10'], ['bob', '20']]), await evaluate(`__r.rows()`))
await editCell('ann', 1, '30')
check('a score edited', await waitFor(`__r.notice().includes('saved')`) && JSON.stringify(get('board').value) === '["bob",20,"ann",30]', get('board'))
await click(`__r.btn('Add member')`)
await type('cy'); await key('Tab'); await type('abc'); await click(`__r.btn('Add')`)
check('a score that isn’t a number: refused', await waitFor(`__r.noticeError() && __r.notice().includes('must be a number')`), await evaluate(`__r.notice()`))
await evaluate(`(() => { const i = __r.pane().querySelectorAll('.rk-add input')[1]; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '5'); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
await click(`__r.btn('Add')`)
check('a member added with score 5, first in order', await waitFor(`__r.row('cy')`) && JSON.stringify(get('board').value) === '["cy",5,"bob",20,"ann",30]', get('board'))
await click(`__r.row('bob').querySelector('.rk-x button')`)
await confirmYes()
check('a member deleted', await waitFor(`!__r.row('bob')`) && JSON.stringify(get('board').value) === '["cy",5,"ann",30]', get('board'))

// 11. A stream: entries with fields, add one, delete one.
await openKey('events')
check('a stream: entries 1-1 and 2-1 with their fields', JSON.stringify((await evaluate(`__r.rows()`)).map((r) => r[0])) === '["1-1","2-1"]' && (await evaluate(`__r.rows()[0][1]`)).includes('signup'),
  await evaluate(`__r.rows()`))
await click(`__r.btn('Add entry')`)
await type('kind'); await key('Tab'); await type('logout'); await click(`__r.btn('Add')`)
check('an entry added (a new id)', await waitFor(`__r.rows().length === 3`) && get('events').value.length === 3 && get('events').value[2].Values.kind === 'logout', get('events'))
await click(`__r.row('1-1').querySelector('.rk-x button')`)
await confirmYes()
check('entry 1-1 deleted', await waitFor(`!__r.row('1-1')`) && get('events').value.length === 2, get('events'))

// 12. Expiry: set 90s, then never; a bad one explained.
await openKey('ttl')
check('a key with an expiry: “in 59m …”', /^in (59m|1h)/.test(await evaluate(`__r.expires()`)), await evaluate(`__r.expires()`))
await click(`[...__r.pane().querySelectorAll('.rk-facts .link-btn')][0]`)
await selectAll(); await type('soon'); await key('Enter')
check('an expiry that isn’t one: explained, nothing changed', await waitFor(`__r.noticeError() && __r.notice().includes('90s')`) && get('ttl').ttl > 3000, [await evaluate(`__r.notice()`), get('ttl').ttl])
await selectAll(); await type('90s'); await key('Enter')
const ttl90 = get('ttl').ttl
check('90s: Redis has it (88–90 s left)', await waitFor(`__r.notice().includes('expires in')`) && ttl90 >= 88 && ttl90 <= 90, ttl90)
await click(`[...__r.pane().querySelectorAll('.rk-facts .link-btn')][0]`)
await selectAll(); await key('Backspace'); await key('Enter')
check('empty: it never expires now', await waitFor(`__r.expires() === 'never'`) && get('ttl').ttl === -1, get('ttl'))

// 13. Rename: a name taken is refused; then renamed, its tab follows.
await openKey('gone')
await click(`__r.btn('Rename…')`)
await waitFor(`document.querySelector('[aria-label="Rename key"] input')`)
await selectAll(); await type('spydb_test:greeting'); await key('Enter')
check('rename to a name another key has: refused (RENAMENX)', await waitFor(`__r.noticeError() && __r.notice().includes('exists already')`) && get('gone').value === 'to delete', [await evaluate(`__r.notice()`)])
await click(`__r.btn('Rename…')`)
await waitFor(`document.querySelector('[aria-label="Rename key"] input')`)
await selectAll(); await type('spydb_test:renamed'); await key('Enter')
check('renamed: the tab is the new name; the old key is gone', await waitFor(`__r.activeTab() === 'spydb_test:renamed'`) && get('renamed').value === 'to delete' && get('gone').type === 'none',
  [await evaluate(`__r.tabs()`), get('gone').type])

// 14. Delete the key from its tab (after a yes): the tab closes.
await click(`__r.btn('Delete…')`)
await confirmYes()
check('Delete…: the key is gone and its tab closes', await waitFor(`!__r.tabs().includes('spydb_test:renamed')`) && get('renamed').type === 'none', await evaluate(`__r.tabs()`))

// 15. New key: a hash; a taken name refused.
await click(`__r.side().querySelector('[aria-label="New key"]')`)
await waitFor(`document.querySelector('[role="dialog"][aria-label="New key"]')`)
await type('spydb_test:made')
await evaluate(`(() => { const s = document.querySelector('[role="dialog"][aria-label="New key"] select'); s.value = 'hash'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
await waitFor(`[...document.querySelectorAll('[role="dialog"][aria-label="New key"] label')].some((l) => l.innerText.startsWith('Field'))`)
await click(`[...document.querySelectorAll('[role="dialog"][aria-label="New key"] label')].find((l) => l.innerText.startsWith('Field')).querySelector('input')`)
await type('f1')
await click(`document.querySelector('[role="dialog"][aria-label="New key"] textarea')`)
await type('v1')
await click(`[...document.querySelectorAll('[role="dialog"][aria-label="New key"] label')].find((l) => l.innerText.startsWith('Expires')).querySelector('input')`)
await type('2h')
await click(`__r.btn('Make key', document.querySelector('[role="dialog"][aria-label="New key"]'))`)
const made = get('made')
check('New key: a hash with f1 = v1, 2 h expiry, open in a tab', await waitFor(`__r.activeTab() === 'spydb_test:made'`) && made.type === 'hash' && made.value.f1 === 'v1' && made.ttl > 7000,
  made)
await click(`__r.side().querySelector('[aria-label="New key"]')`)
await waitFor(`document.querySelector('[role="dialog"][aria-label="New key"]')`)
await type('spydb_test:greeting')
await click(`document.querySelector('[role="dialog"][aria-label="New key"] textarea')`)
await type('x')
await click(`__r.btn('Make key', document.querySelector('[role="dialog"][aria-label="New key"]'))`)
check('New key with a name taken: refused, nothing overwritten', await waitFor(`document.querySelector('[role="dialog"][aria-label="New key"] .field-error')?.innerText.includes('exists already')`) && get('greeting').value === 'changed by someone else',
  await evaluate(`document.querySelector('[role="dialog"][aria-label="New key"] .field-error')?.innerText`))
await key('Escape')
await waitFor(`!document.querySelector('[role="dialog"][aria-label="New key"]')`)

// 16. Delete several: tick two, Delete…, a yes; one changed type meanwhile: nothing goes.
await click(`__r.folder('pick:')`)
await waitFor(`__r.item('spydb_test:pick:a')`)
await click(`document.querySelector('[aria-label="Pick spydb_test:pick:a"]')`)
await click(`document.querySelector('[aria-label="Pick spydb_test:pick:b"]')`)
check('two ticked: “2 picked”', await waitFor(`__r.side().querySelector('.rk-picked')?.innerText.includes('2 picked')`), null)
other(0, 'DEL', 'spydb_test:pick:b'); other(0, 'RPUSH', 'spydb_test:pick:b', 'now a list')
await click(`__r.btn('Delete…', __r.side())`)
await confirmYes()
check('one changed type meanwhile: nothing deleted', await waitFor(`__r.side().innerText.includes('Nothing was deleted')`) && get('pick:a').type === 'string' && get('pick:b').type === 'list',
  await evaluate(`__r.side().querySelector('[role="status"]')?.innerText`))
await click(`__r.side().querySelector('[aria-label="Refresh keys"]')`)
await sleep(600)
await waitFor(`__r.item('spydb_test:pick:a')`)
const ticked = await evaluate(`[...__r.side().querySelectorAll('.rk-item input:checked')].length`)
if (ticked === 0) {
  await click(`document.querySelector('[aria-label="Pick spydb_test:pick:a"]')`)
  await click(`document.querySelector('[aria-label="Pick spydb_test:pick:b"]')`)
}
await click(`__r.btn('Delete…', __r.side())`)
await confirmYes()
check('after a refresh: both deleted, “2 keys deleted.”', await waitFor(`__r.side().innerText.includes('2 keys deleted')`) && get('pick:a').type === 'none' && get('pick:b').type === 'none',
  await evaluate(`__r.side().querySelector('[role="status"]')?.innerText`))

// 17. The database picker: db3 has its own key; tabs belong to one database.
const tabsBefore = (await evaluate(`__r.tabs()`)).length
await evaluate(`(() => { const s = __r.side().querySelector('select[aria-label="Database"]'); s.value = '3'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
check('db3: its one key, and the footer says db3', await waitFor(`__r.side().querySelector('.sidebar-count')?.textContent.startsWith('1 of') && __r.item('spydb_test:other') && __r.side().querySelector('.sidebar-footer').innerText.includes('db3')`, 15000),
  await evaluate(`__r.side().innerText`))
check('db0’s tabs are closed in db3', tabsBefore > 0 && (await evaluate(`__r.tabs().length`)) === 0, [tabsBefore, await evaluate(`__r.tabs()`)])
await openKey('other')
check('db3’s key reads “in db3”', (await evaluate(`__r.value()`)) === 'in db3', await evaluate(`__r.value()`))
await evaluate(`(() => { const s = __r.side().querySelector('select[aria-label="Database"]'); s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
await waitFor(`__r.side().querySelector('.sidebar-footer').innerText.includes('db0') && __r.folder('spydb_test:')`, 15000)

// 18. The console: ⌘T opens it; replies; KEYS asks first; FLUSHDB asks (and is cancelled); refused ones; ↑.
await key('t', MOD)
check('⌘T opens the Console', await waitFor(`__r.activeTab() === 'Console' && __r.pane().querySelector('.rc-input input')`), await evaluate(`__r.tabs()`))
await consoleRun('GET spydb_test:greeting')
check('GET: the value', await waitFor(`__r.log().at(-1)?.includes('changed by someone else')`), await evaluate(`__r.log()`))
await consoleRun('HGETALL spydb_test:user:1')
check('HGETALL: a list of fields and values', await waitFor(`[...__r.pane().querySelectorAll('.rc-entry')].at(-1)?.querySelectorAll('.rc-list li').length === 6`), await evaluate(`__r.log().at(-1)`))
await consoleRun('INCR spydb_test:counter')
check('INCR: (integer) 1, and the key list gains it', await waitFor(`__r.log().at(-1)?.includes('(integer) 1')`) && get('counter').value === '1', await evaluate(`__r.log().at(-1)`))
await consoleRun('GET spydb_test:nothing')
check('GET of nothing: (nil)', await waitFor(`__r.log().at(-1)?.includes('(nil)')`), await evaluate(`__r.log().at(-1)`))
await consoleRun('SET "spydb_test:with space" "two words"')
check('quotes: a key and a value with spaces', await waitFor(`__r.log().at(-1)?.includes('OK')`) && JSON.parse(seed('get', '0', 'spydb_test:with space')).value === 'two words', await evaluate(`__r.log().at(-1)`))
await consoleRun('KEYS spydb_test:*')
check('KEYS asks first, and says why', await waitFor(`__r.pane().querySelector('.rc-ask')?.innerText.includes('blocks the server')`), await evaluate(`__r.pane().querySelector('.rc-ask')?.innerText`))
await click(`__r.btn('Run it')`)
check('Run it: KEYS runs', await waitFor(`!__r.pane().querySelector('.rc-ask') && __r.log().at(-1)?.includes('spydb_test:greeting')`), await evaluate(`__r.log().at(-1)`))
const keysBefore = seed('do', '0', 'EXISTS', 'spydb_test:greeting')
await consoleRun('FLUSHDB')
check('FLUSHDB asks first', await waitFor(`__r.pane().querySelector('.rc-ask')?.innerText.includes('deletes every key')`), null)
await click(`__r.btn('Cancel')`)
check('Cancel: nothing ran, the keys are there', await waitFor(`!__r.pane().querySelector('.rc-ask')`) && keysBefore === '1' && seed('do', '0', 'EXISTS', 'spydb_test:greeting') === '1', null)
await consoleRun('SELECT 3')
check('SELECT: refused, use the database picker', await waitFor(`__r.log().at(-1)?.includes('database picker')`), await evaluate(`__r.log().at(-1)`))
await consoleRun('SUBSCRIBE news')
check('SUBSCRIBE: refused (it would wait for ever)', await waitFor(`__r.log().at(-1)?.includes('for ever')`), await evaluate(`__r.log().at(-1)`))
await consoleRun('NOSUCHCOMMAND x')
check('an unknown command: Redis’s error', await waitFor(`__r.log().at(-1)?.toLowerCase().includes('unknown command')`), await evaluate(`__r.log().at(-1)`))
await click(`__r.pane().querySelector('.rc-input input')`)
await key('ArrowUp'); await key('ArrowUp')
check('↑ ↑: the command before the last', (await evaluate(`__r.pane().querySelector('.rc-input input').value`)) === 'SUBSCRIBE news', await evaluate(`__r.pane().querySelector('.rc-input input').value`))
await key('ArrowDown'); await key('ArrowDown')
check('↓ ↓: an empty line again', (await evaluate(`__r.pane().querySelector('.rc-input input').value`)) === '', null)
await shot(`${shots}/r4-console.png`)

// 19. The Monitor: figures, commands that take the time, slow log, clients; End a client.
const held = start('hold', 'spydb_e2e_victim')
let heldOut = ''
held.stdout.on('data', (d) => { heldOut += d })
for (let i = 0; i < 50 && !heldOut.includes('held'); i++) await sleep(100)
await click(`__r.side().querySelector('[aria-label="Monitor"]')`)
check('the Monitor opens with its figures', await waitFor(`__r.activeTab() === 'Monitor' && __r.pane().querySelectorAll('.mon-tile').length === 6`, 15000),
  await evaluate(`__r.pane()?.innerText.slice(0, 300)`))
const tile = (label) => evaluate(`[...__r.pane().querySelectorAll('.mon-tile')].find((t) => t.querySelector('.mon-tile-label').textContent === '${label}')?.querySelector('.mon-tile-value').innerText`)
const keyCount = Number((await tile('Keys')).replace(/\D/g, ''))
check('Keys counts every database’s keys (db0’s 14 and db3’s 1 at least)', keyCount >= 15, await tile('Keys'))
await evaluate(`(() => { const s = __r.pane().querySelector('.mon-select select'); s.value = '2'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
for (let i = 0; i < 5; i++) other(0, 'INCR', 'spydb_test:counter')
check('after the second sample: the commands that take the time list INCR', await waitFor(`[...__r.pane().querySelectorAll('section[aria-label="Busiest commands"] code')].some((c) => c.textContent === 'INCR')`, 15000),
  await evaluate(`__r.pane().querySelector('section[aria-label="Busiest commands"]').innerText`))
check('…and not the Monitor’s own INFO, SLOWLOG GET, CLIENT LIST', !(await evaluate(`[...__r.pane().querySelectorAll('section[aria-label="Busiest commands"] code')].some((c) => ['INFO', 'SLOWLOG GET', 'CLIENT LIST', 'CLIENT ID'].includes(c.textContent))`)),
  await evaluate(`__r.pane().querySelector('section[aria-label="Busiest commands"]').innerText`))
check('the slow log has entries (the seed logs every command)', await waitFor(`__r.pane().querySelectorAll('section[aria-label="Slow log"] tbody tr').length > 0`), null)
check('the clients: the held one, and SpyDB’s own marked (no End on it)', await waitFor(`[...__r.pane().querySelectorAll('section[aria-label="Clients"] tbody tr')].some((r) => r.innerText.includes('spydb_e2e_victim'))`) &&
  (await evaluate(`[...__r.pane().querySelectorAll('section[aria-label="Clients"] tbody tr')].filter((r) => r.querySelector('.mon-user')).every((r) => !r.querySelector('.btn-danger'))`)),
  await evaluate(`__r.pane().querySelector('section[aria-label="Clients"]').innerText`))
await shot(`${shots}/r5-monitor.png`)
await click(`[...__r.pane().querySelectorAll('section[aria-label="Clients"] tbody tr')].find((r) => r.innerText.includes('spydb_e2e_victim')).querySelector('.btn-danger')`)
await confirmYes()
for (let i = 0; i < 50 && !heldOut.includes('ended'); i++) await sleep(100)
check('End client (after a yes): Redis closes that connection', heldOut.includes('ended') && (await waitFor(`__r.pane().querySelector('.mon-notice')?.innerText.includes('ended')`)), heldOut)
held.kill()
await click(`__r.btn('Pause')`)
check('Pause: it says Paused', await waitFor(`__r.pane().querySelector('.mon-live.paused')`), null)

// 20. ⌘W closes the tabs one by one, the active first.
const before = await evaluate(`__r.tabs().length`)
await key('w', MOD)
await sleep(400)
const after1 = await evaluate(`__r.tabs()`)
check('⌘W closes one tab (the Monitor)', after1.length === before - 1 && !after1.includes('Monitor'), [before, after1])
for (let i = 0; i < after1.length; i++) { await key('w', MOD); await sleep(400) }
check('⌘W again and again: no tabs left', (await evaluate(`__r.tabs().length`)) === 0, await evaluate(`__r.tabs()`))

// 21. Disconnect; the saved connection connects again with a double-click.
await click(`__r.side().querySelector('[aria-label="Disconnect"]')`)
check('Disconnect: the form, and it says Disconnected', await waitFor(`__r.form()?.querySelector('.banner')?.innerText.includes('Disconnected')`), null)
check('the connection was kept in the sidebar under Redis (by itself, at Connect)', await waitFor(`[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'Redis connections')?.querySelector('.conn-item')?.innerText.includes('${rPort}')`),
  await evaluate(`[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'Redis connections')?.innerText`))
await dblclick(`[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'Redis connections').querySelector('.conn-item')`)
check('a double-click on the saved connection connects', await waitFor(`__r.side() && __r.folder('spydb_test:')`, 15000), null)
await click(`__r.side().querySelector('[aria-label="Disconnect"]')`)
await waitFor(`__r.form()`)

// 22. Through an SSH tunnel: a wrong password refused; then in, with the host key shown once.
const sshd = start('sshd', 'tunnel', 'secret')
let sshAddr = ''
sshd.stdout.on('data', (d) => { sshAddr += d })
for (let i = 0; i < 50 && !sshAddr.includes('\n'); i++) await sleep(100)
sshAddr = sshAddr.trim()
try {
  await evaluate(`document.querySelector('[aria-label="New connection"], .conn-new')?.click()`)
  await click(`[...__r.form().querySelectorAll('label')].find((l) => l.innerText.includes('Through an SSH tunnel')).querySelector('input')`)
  await waitFor(`document.getElementById('redis-sshHost')`)
  await setInput('redis-host', rHost); await setInput('redis-port', rPort)
  await setInput('redis-sshHost', sshAddr.split(':')[0]); await setInput('redis-sshPort', sshAddr.split(':')[1])
  await setInput('redis-sshUser', 'tunnel'); await setInput('redis-sshPassword', 'wrong')
  await click(formButton('Test'))
  check('SSH with a wrong password: the server refused the sign-in', await waitFor(`__r.form().querySelector('.banner')?.innerText.includes('refused the sign-in')`, 15000), await evaluate(`__r.form().querySelector('.banner')?.innerText`))
  await setInput('redis-sshPassword', 'secret')
  await click(formButton('Connect'))
  check('SSH with the right password: connected through the tunnel', await waitFor(`__r.side() && __r.folder('spydb_test:')`, 15000), await evaluate(`__r.form()?.querySelector('.banner')?.innerText`))
  check('the footer says “via” the SSH server', (await evaluate(`__r.side().querySelector('.sidebar-footer-host').innerText`)).includes(`via ${sshAddr.split(':')[0]}`), await evaluate(`__r.side().querySelector('.sidebar-footer-host').innerText`))
  check('first time: the SSH server’s key is shown (SHA256:…)', (await evaluate(`__r.side().querySelector('.rk-hostkey code')?.innerText ?? ''`)).startsWith('SHA256:'), await evaluate(`__r.side().querySelector('.rk-hostkey')?.innerText`))
  await shot(`${shots}/r6-ssh.png`)
  await click(`__r.folder('spydb_test:')`)
  await waitFor(`__r.item('spydb_test:greeting')`)
  await openKey('greeting')
  check('through the tunnel: a key reads', (await evaluate(`__r.value()`)) === 'changed by someone else', await evaluate(`__r.value()`))
  await click(`__r.btn('Edit')`)
  await selectAll(); await type('via ssh'); await key('Enter', MOD)
  check('through the tunnel: an edit saves', await waitFor(`__r.notice() === 'Saved.'`) && get('greeting').value === 'via ssh', get('greeting'))
  await click(`__r.side().querySelector('[aria-label="Disconnect"]')`)
  await waitFor(`__r.form()`)
  await click(formButton('Connect'))
  check('the second time: no host key note (known now)', await waitFor(`__r.side()`, 15000) && !(await evaluate(`!!__r.side().querySelector('.rk-hostkey')`)), null)
  await click(`__r.side().querySelector('[aria-label="Disconnect"]')`)
  await waitFor(`__r.form()`)
} finally {
  sshd.kill()
}

// 23. Light theme: Redis's mark takes its light colour.
check('Redis has a colour in the theme', (await evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--redis').trim()`)) !== '', null)
check('no errors in the page', p.errors.length === 0, p.errors.slice(0, 5))
} finally {
  for (const c of children) c.kill()
}
}
