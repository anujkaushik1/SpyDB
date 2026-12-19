// MongoDB end to end: connect with a connection string, the collections, a
// collection's pages, sorting and filters, editing (a cell, Add field, the
// JSON view, removing a field), delete, the query editor behind </> and in
// a ⌘T tab, the tab menu, ⌘R, ⌘P, switching databases, saved connections,
// Postgres, DynamoDB and MongoDB connected at once; then safety: look-alike
// _ids, twins, Set to NULL, a pasted range, the JSON view of several,
// changes made meanwhile, picked and select-all deletes while sorted and
// filtered, Compare with the same collection on both sides, Columns, and
// documents loaded on as the grid scrolls. Only the databases
// spydb_test_e2e (seeded by run.mjs with mongoseed) and spydb_test_e2e_other.
import { execFileSync } from 'node:child_process'
import { check, MOD, sleep } from './cdp.mjs'

export default async function mongo(p, { shots, pg, mongoUrl, root }) {
const { evaluate, click, dblclick, rightClick, key, type, waitFor, shot } = p
const DB = 'spydb_test_e2e'
const helpers = `window.__t = {
  pane: () => [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden),
  grid: (where) => { const pane = __t.pane(); return where === 'results' ? pane.querySelector('.results-pane:not([hidden]) .grid-wrap, .playground-results .grid-wrap') : pane.querySelector('.rows-pane .grid-wrap') },
  col: (where, name) => [...__t.grid(where).querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === name),
  colType: (where, name) => [...__t.grid(where).querySelectorAll('thead th')].find((th) => th.querySelector('.grid-col-name')?.innerText === name)?.querySelector('.grid-col-type')?.innerText ?? null,
  row: (where, id) => [...__t.grid(where).querySelectorAll('tbody tr')].find((tr) => tr.children[1]?.innerText === id),
  cell: (where, id, name) => __t.row(where, id)?.children[__t.col(where, name)],
  rows: (where) => __t.grid(where)?.querySelectorAll('tbody tr').length ?? -1,
  ids: (where) => [...(__t.grid(where)?.querySelectorAll('tbody tr') ?? [])].map((tr) => tr.children[1]?.innerText),
  bar: (where) => (where === 'results' ? __t.pane().querySelector('.results-pane') : __t.pane()).querySelector('.changes-bar')?.innerText ?? '',
  error: () => __t.pane().querySelector('.changes-error')?.innerText ?? '',
  notice: () => __t.pane().querySelector('.tab-notice, .tab-notice-banner')?.innerText ?? '',
  status: () => __t.pane().querySelector('.rows-pane .grid-status')?.innerText ?? '',
  mongoForm: () => document.querySelector('form[aria-label="MongoDB connection"]'),
}`
const cell = (id, name, where = 'docs') => `__t.cell('${where}', '${id}', '${name}')`
const text = (id, name, where = 'docs') => evaluate(`${cell(id, name, where)}?.innerText`)
const editCell = async (id, name, value, where = 'docs') => { await dblclick(cell(id, name, where)); await key('a', MOD); await type(value); await key('Enter') }
const save = async () => { await key('s', MOD); await sleep(700) }
const setCode = async (selector, value) => { await click(selector); await key('a', MOD); await type(value); await sleep(200) }
const run = async () => { await key('Enter', MOD); await sleep(300) }
// A form field by id, set the way React notices.
const setInput = (id, value) => evaluate(`(() => { const input = document.getElementById(${JSON.stringify(id)}); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const setLabelled = (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const choose = (selector, value) => evaluate(`(() => { const s = ${selector}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
// The filter bar's field picker: open it, search, Enter.
const pickField = async (name) => { await click(`__t.pane().querySelector('.filter-bar .field-picker-btn')`); await type(name); await key('Enter'); await waitFor(`__t.pane().querySelector('.filter-bar .field-picker-btn').dataset.value === '${name}'`) }
const formButton = (label) => `[...__t.mongoForm().querySelectorAll('.btn')].find((b) => b.innerText === '${label}')`
const railButton = (short) => `[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === '${short}')`
// Every document of a collection (mongoseed dump: _id → the document as
// canonical JSON, so types count), to see what a save or delete changed.
const snapshot = (collection) => JSON.parse(execFileSync('go', ['run', './e2e/mongoseed', mongoUrl, 'dump', DB, collection], { cwd: root, encoding: 'utf8' }))
const changedIds = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort()
const idOf = (n) => `{"_id":{"$numberInt":"${n}"}}`
const sameExcept = (before, ids, what) => {
  const diff = changedIds(before, snapshot('orders'))
  check(`${what}: of 120 orders, only _id ${ids.join(', ')} changed`, JSON.stringify(diff) === JSON.stringify(ids.map(idOf).sort()), diff)
}

await evaluate(helpers)

// 1. The rail has MongoDB; the connections sidebar groups every database's saved connections.
check('the rail: Pg, Dy, CH, Mg, Rd, Fi', (await evaluate(`[...document.querySelectorAll('.rail-engine')].map((b) => b.innerText.trim()).join(',')`)) === 'Pg,Dy,CH,Mg,Rd,Fi',
  await evaluate(`[...document.querySelectorAll('.rail-engine')].map((b) => b.innerText.trim())`))
check('the sidebar has a PostgreSQL, DynamoDB, ClickHouse, MongoDB and Redis group, and Recent files', (await evaluate(`[...document.querySelectorAll('.conn-group')].map((e) => e.getAttribute('aria-label')).join(',')`)) === 'PostgreSQL connections,DynamoDB connections,ClickHouse connections,MongoDB connections,Redis connections,Recent files',
  await evaluate(`[...document.querySelectorAll('.conn-group')].map((e) => e.getAttribute('aria-label'))`))
// A DynamoDB profile clicked from Postgres's screen: the rail goes to Dy and its sign-in shows that profile.
await click(`[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'DynamoDB connections').querySelector('.conn-item')`)
check('clicking it shows DynamoDB’s sign-in with that profile', await waitFor(`document.querySelector('.rail-engine.active')?.innerText.trim() === 'Dy' && document.getElementById('aws-profile')?.value === 'demo' && !document.querySelector('.aws-card')?.closest('[hidden]')`),
  await evaluate(`[document.querySelector('.rail-engine.active')?.innerText, document.getElementById('aws-profile')?.value]`))
check('no Recent section', !(await evaluate(`document.querySelector('aside[aria-label="Connections"]').innerText.includes('RECENT')`)), null)
await click(railButton('Mg'))
check('Mg lit on the rail; MongoDB’s form; New MongoDB connection', await waitFor(`document.querySelector('.rail-engine.active')?.innerText.trim() === 'Mg' && __t.mongoForm() && document.querySelector('.new-connection-btn')?.title.includes('MongoDB')`), null)
// The rail's Theme… list: SpyDB Light, then back to SpyDB Dark; MongoDB's mark takes the theme's MongoDB colour.
await click(`document.querySelector('.rail-theme')`)
await waitFor(`document.querySelector('.theme-picker')`)
await type('spydb light'); await key('Enter')
check('a theme from the rail: SpyDB Light applies and is remembered', await waitFor(`document.documentElement.dataset.theme === 'light' && localStorage.getItem('spydb-theme') === 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(246, 246, 248)'`), await evaluate(`[document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor]`))
check('…and MongoDB’s mark has its light colour', (await evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--mongo').trim()`)) === '#15803d', await evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--mongo')`))
await sleep(400)
await shot(`${shots}/m0-light.png`)
await click(`document.querySelector('.rail-theme')`)
await waitFor(`document.querySelector('.theme-picker')`)
await type('spydb dark'); await key('Enter')
check('…and back to dark', await waitFor(`document.documentElement.dataset.theme === 'dark'`), null)
await shot(`${shots}/m1-connect.png`)

// 2. A connection string: a non-MongoDB one is refused before anything is sent.
await click(`[...document.querySelectorAll('.import-url-btn')].find((b) => b.innerText.includes('connection string'))`)
await setInput('mongo-uri', 'postgres://nope')
await click(formButton('Test'))
check('a non-MongoDB string is refused', await waitFor(`__t.mongoForm().querySelector('.field-error')?.innerText.includes('mongodb://')`), null)
await setInput('mongo-uri', mongoUrl)
await setInput('mongo-database', DB)
await click(formButton('Test'))
check('Test: connection successful', await waitFor(`__t.mongoForm().querySelector('.banner-ok')?.innerText.includes('Connected to MongoDB')`, 15000), await evaluate(`__t.mongoForm().querySelector('.banner')?.innerText`))
await click(formButton('Connect'))
check('connected: the picker shows the database', await waitFor(`document.querySelector('.mongo-sidebar .db-picker-name')?.innerText === '${DB}'`, 15000), null)
check('collections with about how many documents', await waitFor(`[...document.querySelectorAll('.mongo-sidebar .tree-item')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()).join(',') === 'alike ~6,bulk ~12,orders ~120,people ~2'`),
  await evaluate(`[...document.querySelectorAll('.mongo-sidebar .tree-item')].map((b) => b.innerText)`))

// 3. A collection: a page of 50, columns, types, paging, sorting, filters.
await click(`[...document.querySelectorAll('.mongo-sidebar .tree-item')].find((b) => b.innerText.includes('orders'))`)
await evaluate(helpers)
check('orders opens: 50 documents', await waitFor(`__t.rows('docs') === 50`), await evaluate(`__t.rows('docs')`))
check('columns: _id first, then in document order', (await evaluate(`[...__t.grid('docs').querySelectorAll('thead .grid-col-name')].map((e) => e.innerText).join(',')`)) === '_id,status,total,placed,address,note',
  await evaluate(`[...__t.grid('docs').querySelectorAll('thead .grid-col-name')].map((e) => e.innerText)`))
check('header types: int, long, date, object', (await evaluate(`['_id', 'total', 'placed', 'address'].map((c) => __t.colType('docs', c)).join(',')`)) === 'int,long,date,object',
  await evaluate(`['_id', 'total', 'placed', 'address'].map((c) => __t.colType('docs', c))`))
check('a field a document hasn’t got is an empty, hatched cell', await evaluate(`${cell('1', 'note')}.classList.contains('cell-absent')`), null)
check('a date shows as ISO 8601', (await text('1', 'placed')) === '2024-01-02T00:00:00.000Z', await text('1', 'placed'))
await shot(`${shots}/m2-collection.png`)
await click(`__t.pane().querySelector('.pager-btn[aria-label="Next page"]')`)
check('next page: 51–100', await waitFor(`__t.ids('docs')[0] === '51' && __t.rows('docs') === 50`), await evaluate(`__t.ids('docs').slice(0, 2)`))
await click(`__t.pane().querySelector('.pager-btn[aria-label="Next page"]')`)
check('last page: 20, and Next is off', await waitFor(`__t.rows('docs') === 20 && __t.pane().querySelector('.pager-btn[aria-label="Next page"]').disabled`), await evaluate(`__t.rows('docs')`))
const sortBy = `[...__t.grid('docs').querySelectorAll('thead .grid-head')].find((b) => b.querySelector('.grid-col-name')?.innerText === 'total')`
await click(sortBy)
await click(sortBy)
check('sorted by total ↓, back on page 1', await waitFor(`__t.ids('docs')[0] === '120' && __t.status().includes('sorted by total ↓')`), await evaluate(`[__t.ids('docs').slice(0, 3), __t.status()]`))
let before = snapshot('orders')
await editCell('116', 'status', 'SORTED')
await save()
check('an edit while sorted ↓ saves', await waitFor(`__t.bar().includes('Saved 1 document to orders')`), await evaluate(`[__t.bar(), __t.error()]`))
sameExcept(before, [116], 'edit while sorted')
await click(sortBy)
await pickField('status')
check('the field picker searches (fuzzy: "sts" lists status first)', await evaluate(`(async () => { const b = __t.pane().querySelector('.filter-bar .field-picker-btn'); b.click(); await new Promise((r) => setTimeout(r, 50)); const i = __t.pane().querySelector('.field-picker-search input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'sts'); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 50)); const first = __t.pane().querySelector('.field-picker-item')?.dataset.name; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return first })()`) === 'status', null)
await click(`__t.pane().querySelector('.filter-bar .filter-value')`)
await type('PAID')
await key('Enter')
check('filter status = PAID: 40', await waitFor(`__t.rows('docs') === 40`), await evaluate(`__t.rows('docs')`))
await pickField('total')
await choose(`__t.pane().querySelector('.filter-bar select[aria-label="Filter condition"]')`, 'gte')
await evaluate(`(() => { const input = __t.pane().querySelector('.filter-bar .filter-value'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '11000'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
await click(`__t.pane().querySelector('.filter-bar .filter-value')`)
await key('Enter')
check('filter total ≥ 11000, typed as a number: 11', await waitFor(`__t.rows('docs') === 11`), await evaluate(`__t.rows('docs')`))
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`)
check('Clear: page 1 again', await waitFor(`__t.rows('docs') === 50 && __t.ids('docs')[0] === '1'`), await evaluate(`__t.rows('docs')`))

// A recent filter changes the field and operator together with the value.
const recentInput = `__t.pane().querySelector('.filter-value')`
const recentList = `__t.pane().querySelectorAll('.filter-history [role=option]')`
await click(recentInput)
check('recent filters include both conditions for orders', await waitFor(`${recentList}.length === 2`), await evaluate(`${recentList}.length`))
await shot(`${shots}/m2-recent.png`)
await click(`${recentList}[0]`)
check('recall total ≥ 11000 without applying', await evaluate(`__t.pane().querySelector('.field-picker-btn').dataset.value === 'total' && __t.pane().querySelector('.select-operator').value === 'gte' && ${recentInput}.value === '11000' && __t.rows('docs') === 50`), null)
await key('Enter')
check('recalled total is still numeric', await waitFor(`__t.rows('docs') === 11`), await evaluate(`__t.rows('docs')`))
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`)
await waitFor(`__t.rows('docs') === 50`)
await click(recentInput)
await click(`__t.pane().querySelector('.filter-history-head button')`)
await click(recentInput)
check('clearing recent filters removes suggestions', await evaluate(`${recentList}.length === 0`), null)

// 4. Edit a cell: a long stays a long; ⌘S saves in place.
before = snapshot('orders')
check('120 orders before any edit', Object.keys(before).length === 120, Object.keys(before).length)
await editCell('1', 'total', '150')
check('the edit waits in the changes bar', (await evaluate(`__t.bar()`)).includes('1 unsaved change in 1 document'), await evaluate(`__t.bar()`))
check('the tab shows the unsaved dot', await evaluate(`!!document.querySelector('.tab.active .tab-dirty')`), null)
await save()
check('Saved 1 document to orders', await waitFor(`__t.bar().includes('Saved 1 document to orders')`), await evaluate(`[__t.bar(), __t.error()]`))
check('shown in place; total is still a long', (await text('1', 'total')) === '150' && (await evaluate(`__t.colType('docs', 'total')`)) === 'long',
  [await text('1', 'total'), await evaluate(`__t.colType('docs', 'total')`)])
sameExcept(before, [1], 'one cell saved')
await editCell('2', 'total', 'lots')
await save()
check('text in a whole-number field is refused, saying why', await waitFor(`__t.error().includes('isn’t a whole number')`), await evaluate(`__t.error()`))
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)

// 5. Two documents edited, saved together; no "+ Field" button (the JSON view adds fields).
check('no "+ Field" button', !(await evaluate(`[...__t.pane().querySelectorAll('.grid-pager .btn')].some((b) => b.innerText.includes('Field'))`)), null)
before = snapshot('orders')
await editCell('3', 'total', '301')
await editCell('4', 'total', '401')
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText.includes('Save'))`)
check('Saved 2 documents', await waitFor(`__t.bar().includes('Saved 2 documents to orders')`), await evaluate(`[__t.bar(), __t.error()]`))
sameExcept(before, [3, 4], 'two documents saved together')

// 6. The JSON view: change, add (typed by the JSON), remove; _id can't change.
await dblclick(`__t.row('docs', '5').children[0]`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const shown = await evaluate(`document.querySelector('.json-modal .cm-content').innerText`)
check('JSON view: each value as its type', shown.includes('"total": 500') && shown.includes('"$date": "2024-01-06T00:00:00.000Z"') && shown.includes('"_id": 5'), shown.slice(0, 300))
const doc5 = JSON.parse(shown)
delete doc5.address
doc5.status = 'GIFTED'
doc5.tags = ['a', 'b']
doc5.score = 7
await setCode(`document.querySelector('.json-modal .cm-content')`, JSON.stringify(doc5, null, 2))
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
check('4 unsaved changes in 1 document', await waitFor(`__t.bar().includes('4 unsaved changes in 1 document')`), await evaluate(`__t.bar()`))
check('fields added in the JSON get columns', await evaluate(`__t.col('docs', 'tags') > 0 && __t.col('docs', 'score') > 0`), null)
await save()
check('JSON changes saved', await waitFor(`__t.bar().includes('Saved 1 document')`), await evaluate(`[__t.bar(), __t.error()]`))
check('address gone, status changed, score an int, tags an array', (await evaluate(`${cell('5', 'address')}.classList.contains('cell-absent')`)) && (await text('5', 'status')) === 'GIFTED'
  && (await evaluate(`__t.colType('docs', 'score')`)) === 'int' && (await evaluate(`__t.colType('docs', 'tags')`)) === 'array',
  [await text('5', 'status'), await evaluate(`__t.colType('docs', 'score')`), await evaluate(`__t.colType('docs', 'tags')`)])
await dblclick(`__t.row('docs', '6').children[0]`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const doc6 = JSON.parse(await evaluate(`document.querySelector('.json-modal .cm-content').innerText`))
doc6._id = 600
await setCode(`document.querySelector('.json-modal .cm-content')`, JSON.stringify(doc6, null, 2))
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
check('changing _id in the JSON is refused', await waitFor(`document.querySelector('.json-modal-status.error')?.innerText.includes('_id can’t be changed')`), await evaluate(`document.querySelector('.json-modal-status')?.innerText`))
await click(`[...document.querySelectorAll('.json-modal .btn')].find((b) => b.innerText === 'Cancel')`)
await sleep(300)
await click(`[...document.querySelectorAll('.json-modal .btn')].find((b) => b.innerText === 'Discard')`).catch(() => {})

// 7. The cell editor's ✕ takes a field off.
await dblclick(cell('11', 'status'))
await click(`[...__t.pane().querySelectorAll('.cell-editor .cell-null-btn')].find((b) => b.innerText === '✕')`)
await save()
check('✕ removed status from document 11', await waitFor(`${cell('11', 'status')}?.classList.contains('cell-absent') && __t.bar().includes('Saved 1 document')`), await evaluate(`[__t.bar(), __t.error()]`))

// 8. Delete from the row menu.
await rightClick(`__t.row('docs', '7').children[0]`)
const menu = await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`)
check('row menu speaks of documents', menu[0] === 'View document as JSON' && menu.includes('Delete whole document…'), menu)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole document…')`)
check('delete asks first, naming the document', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('Delete the whole document from orders') && document.querySelector('.delete-rows')?.innerText.includes('_id = ')`),
  await evaluate(`document.querySelector('.delete-rows')?.innerText`))
before = snapshot('orders')
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('Deleted 1 document; gone from the page', await waitFor(`__t.bar().includes('Deleted 1 document from orders') && !__t.row('docs', '7')`), await evaluate(`__t.bar()`))
sameExcept(before, [7], 'one document deleted')
check('119 orders remain', Object.keys(snapshot('orders')).length === 119, null)

// 9. The query editor behind </>: find (editable), aggregate, writes, a typo.
// (Of the 40 NEW orders, 7 was deleted above.)
await click(`__t.pane().querySelector('.filter-bar .sql-toggle')`)
check('</> shows the editor with db.orders.find({})', await waitFor(`__t.pane().querySelector('.sql-bar .cm-content')?.innerText.includes('db.orders.find({})')`), null)
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.find({status: "PAID"}).sort({total: -1})')
await run()
check('find: 40 results, editable', await waitFor(`__t.rows('results') === 40 && __t.pane().querySelector('.results-pane .grid-status')?.innerText.includes('editable (orders)')`),
  await evaluate(`[__t.rows('results'), __t.notice()]`))
before = snapshot('orders')
await editCell('120', 'status', 'PAID-X', 'results')
await save()
check('a result edit saves', await waitFor(`${cell('120', 'status', 'results')}?.innerText === 'PAID-X' && __t.bar('results').includes('Saved 1 document')`),
  await evaluate(`[__t.bar('results'), __t.pane().querySelector('.results-pane .changes-error')?.innerText]`))
sameExcept(before, [120], 'query result edit')
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.aggregate([{$group: {_id: "$status", n: {$sum: 1}}}, {$sort: {_id: 1}}])')
await run()
check('aggregate: groups, read-only', await waitFor(`__t.rows('results') >= 3 && __t.pane().querySelector('.results-pane .grid-status')?.innerText.includes('read-only')`), await evaluate(`[__t.rows('results'), __t.notice()]`))
await shot(`${shots}/m3-aggregate.png`)
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.find({status: })')
await run()
check('a typo says where: line 1, column 25', await waitFor(`__t.notice().includes('line 1, column 25')`), await evaluate(`__t.notice()`))
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.updateMany({status: "NEW"}, {$set: {status: "OPEN"}})')
await run()
check('updateMany: ✓ matched 39, changed 39', await waitFor(`__t.notice().includes('Matched 39 documents, changed 39')`), await evaluate(`__t.notice()`))
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.deleteMany({status: "OPEN"})')
await run()
check('deleteMany: ✓ deleted 39', await waitFor(`__t.notice().includes('Deleted 39 documents')`), await evaluate(`__t.notice()`))
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.insertOne({_id: 1000, status: "NEW", total: 5})')
await run()
check('insertOne: ✓ inserted (_id 1000)', await waitFor(`__t.notice().includes('Inserted 1 document (_id 1000)')`), await evaluate(`__t.notice()`))
await setCode(`__t.pane().querySelector('.sql-bar .cm-content')`, 'db.orders.countDocuments({})')
await run()
check('countDocuments: 81 documents', await waitFor(`__t.notice().includes('81 documents')`), await evaluate(`__t.notice()`))
await click(`__t.pane().querySelector('.sql-bar .sql-toggle')`)
check('back to the documents, reloaded: the NEW ones are gone', await waitFor(`__t.rows('docs') === 50 && !__t.ids('docs').includes('1')`), await evaluate(`__t.ids('docs').slice(0, 5)`))

// 10. ⌘T: a query tab; insertMany makes a collection (the sidebar reloads); ⌘R in the collection.
await key('t', MOD)
check('⌘T opens a query tab on orders', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query') && document.querySelector('.tab-panel:not([hidden]) .sql-pane .cm-content')?.innerText.includes('db.orders.find({})')`), null)
await evaluate(helpers)
await setCode(`__t.pane().querySelector('.sql-pane .cm-content')`, 'db.events.insertMany([{kind: "a"}, {kind: "b"}, {kind: "c", at: ISODate("2024-05-01T00:00:00Z")}])')
await run()
check('insertMany: ✓ inserted 3', await waitFor(`__t.notice().includes('Inserted 3 documents')`), await evaluate(`__t.notice()`))
check('the sidebar lists events', await waitFor(`[...document.querySelectorAll('.mongo-sidebar .tree-item')].some((b) => b.innerText.includes('events'))`), null)
await setCode(`__t.pane().querySelector('.sql-pane .cm-content')`, 'db.orders.updateOne({_id: 3}, {$set: {status: "VIA-OTHER-TAB"}})')
await run()
check('updateOne in the query tab', await waitFor(`__t.notice().includes('Matched 1 document, changed 1')`), await evaluate(`__t.notice()`))
await click(`[...document.querySelectorAll('.tab')].find((t) => t.innerText.includes('orders'))`)
await evaluate(helpers)
check('the collection tab still shows the old value', (await text('3', 'status')) === 'PAID', await text('3', 'status'))
await key('r', MOD)
check('⌘R reloads it', await waitFor(`${cell('3', 'status')}?.innerText === 'VIA-OTHER-TAB'`), await text('3', 'status'))

// 11. The tab menu: Duplicate keeps the filters; Close Others; Copy Name.
await pickField('status')
await click(`__t.pane().querySelector('.filter-bar .filter-value')`)
await type('SHIPPED')
await key('Enter')
check('filter status = SHIPPED', await waitFor(`__t.rows('docs') > 0 && __t.status().startsWith('1 filter')`), await evaluate(`__t.status()`))
await rightClick(`document.querySelector('.tab.active')`)
const tabMenu = await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`)
check('tab menu: Close … Close All, Duplicate, Compare, Copy Name', tabMenu.join(',') === 'Close,Close Others,Close Tabs to Right,Close All,Duplicate,Compare,Copy Name', tabMenu)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Duplicate')`)
await evaluate(helpers)
check('Duplicate: a second orders tab, same filter', await waitFor(`[...document.querySelectorAll('.tab')].filter((t) => t.innerText.includes('orders')).length === 2 && __t.status().startsWith('1 filter') && __t.rows('docs') > 0`), await evaluate(`__t.status()`))
await rightClick(`document.querySelector('.tab.active')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Close Others')`)
check('Close Others: one tab left', await waitFor(`document.querySelectorAll('.tab').length === 1`), await evaluate(`document.querySelectorAll('.tab').length`))
await rightClick(`document.querySelector('.tab.active')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Copy Name')`)
check('Copy Name: orders', await waitFor(`document.querySelector('.copy-toast')?.innerText.includes('orders')`), await evaluate(`document.querySelector('.copy-toast')?.innerText`))

// 12. ⌘P: go to a collection.
await key('p', MOD)
check('⌘P lists the collections', await waitFor(`[...document.querySelectorAll('.palette-item')].map((i) => i.innerText).join(' ').includes('people')`), null)
await type('peo')
await key('Enter')
check('…and opens one', await waitFor(`document.querySelector('.tab.active')?.innerText.includes('people')`), null)
// people's _ids are ObjectIds: an edit and a delete there touch only that document.
await evaluate(helpers)
check('people: 2 documents', await waitFor(`__t.rows('docs') === 2`), await evaluate(`__t.rows('docs')`))
const people = await evaluate(`__t.ids('docs')`)
const peopleBefore = snapshot('people')
await editCell(people[0], 'city', 'Goa')
await save()
check('an ObjectId document saves', await waitFor(`__t.bar().includes('Saved 1 document to people')`), await evaluate(`[__t.bar(), __t.error()]`))
let peopleDiff = changedIds(peopleBefore, snapshot('people'))
check('only that ObjectId document changed', peopleDiff.length === 1 && peopleDiff[0].includes(people[0]) && snapshot('people')[peopleDiff[0]].includes('"city":"Goa"'), peopleDiff)
await rightClick(`__t.row('docs', '${people[1]}').children[0]`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole document…')`)
await waitFor(`document.querySelector('.delete-rows .btn-danger')`)
const peopleMid = snapshot('people')
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('an ObjectId document deletes', await waitFor(`__t.bar().includes('Deleted 1 document from people') && __t.rows('docs') === 1`), await evaluate(`__t.bar()`))
peopleDiff = changedIds(peopleMid, snapshot('people'))
check('only that ObjectId document went', peopleDiff.length === 1 && peopleDiff[0].includes(people[1]) && Object.keys(snapshot('people')).length === 1, peopleDiff)

// 12b. ⌘P finds a collection in any database, as "database.collection", and opens it here; the other
// database's orders is a tab of its own, and an edit there changes that database only.
{
const OTHER = 'spydb_test_e2e_other'
const otherDump = (collection) => JSON.parse(execFileSync('go', ['run', './e2e/mongoseed', mongoUrl, 'dump', OTHER, collection], { cwd: root, encoding: 'utf8' }))
const items = () => evaluate(`[...document.querySelectorAll('.palette-item .palette-name')].map((i) => i.innerText)`)
const tabsBefore = await evaluate(`document.querySelectorAll('.tab').length`)
await key('p', MOD)
check('⌘P lists every database’s collections, as database.collection', await waitFor(`[...document.querySelectorAll('.palette-item .palette-name')].map((i) => i.innerText).includes('${OTHER}.only_other')`, 15000), await items())
{ const list = await items()
  check('…this database’s collections first; system.* not offered', list.indexOf(`${DB}.orders`) >= 0 && list.indexOf(`${DB}.orders`) < list.indexOf(`${OTHER}.orders`) && !list.some((n) => /\.system\./.test(n)), list) }
await type('only_ot')
await key('Enter')
check('…Enter opens it here: a tab named after its database, with its one document', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${OTHER}.only_other' && __t.rows('docs') === 1`, 15000),
  await evaluate(`[document.querySelector('.tab.active .tab-title')?.innerText, __t.rows('docs')]`))
check('…the sidebar stays on this database, and doesn’t mark the other’s collection', (await evaluate(`document.querySelector('.mongo-sidebar .db-picker-name')?.innerText`)) === DB && !(await evaluate(`!!document.querySelector('.mongo-sidebar .tree-item.active')`)),
  await evaluate(`[document.querySelector('.mongo-sidebar .db-picker-name')?.innerText, document.querySelector('.mongo-sidebar .tree-item.active')?.innerText]`))
await key('p', MOD)
await type(`${OTHER}.orders`)
await key('Enter')
check('the other database’s orders: a tab of its own, with its own one document (OTHER), not this database’s 120',
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${OTHER}.orders' && __t.rows('docs') === 1 && __t.pane().querySelector('.rows-pane .grid-wrap tbody')?.innerText.includes('OTHER')`, 15000),
  await evaluate(`[document.querySelector('.tab.active .tab-title')?.innerText, __t.rows('docs')]`))
check('…its tab says its database', (await evaluate(`document.querySelector('.tab.active')?.getAttribute('title')`)) === `${OTHER}.orders`, await evaluate(`document.querySelector('.tab.active')?.getAttribute('title')`))
const thisBefore = snapshot('orders'), otherBefore = otherDump('orders')
await evaluate(helpers)
await editCell('1', 'status', 'EDITED HERE')
await save()
check('an edit there saves', await waitFor(`__t.bar().includes('Saved 1 document to orders')`), await evaluate(`[__t.bar(), __t.error()]`))
{ const after = otherDump('orders')
  check(`…to ${OTHER}.orders only: its document 1 changed`, JSON.stringify(changedIds(otherBefore, after)) === JSON.stringify([idOf(1)]) && after[idOf(1)].includes('"status":"EDITED HERE"'), changedIds(otherBefore, after)) }
check(`…and ${DB}.orders not at all`, changedIds(thisBefore, snapshot('orders')).length === 0, changedIds(thisBefore, snapshot('orders')))
// (The orders tab left open earlier is a duplicate, a tab of its own: ⌘P opens orders' own tab, which then closes again.)
const nTabs = await evaluate(`document.querySelectorAll('.tab').length`)
await key('p', MOD)
await type('orders')
await key('Enter')
check(`⌘P "orders": this database’s comes first (its many documents), not the other’s one`,
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'orders' && __t.rows('docs') > 1`, 15000), await evaluate(`[document.querySelector('.tab.active .tab-title')?.innerText, __t.rows('docs')]`))
if ((await evaluate(`document.querySelectorAll('.tab').length`)) === nTabs + 1) {
  await click(`document.querySelector('.tab.active .tab-close')`)
  await waitFor(`document.querySelectorAll('.tab').length === ${nTabs}`)
}
// The sidebar's filter finds collections of the other databases too, under "In other databases".
const sideFilter = `document.querySelector('.mongo-sidebar .sidebar-search input')`
await click(sideFilter)
await type('only_ot')
check('the sidebar filter: nothing in this database, and "In other databases" has the other’s only_other',
  await waitFor(`(() => { const sb = document.querySelector('.mongo-sidebar'); return sb.querySelector('.tree-section')?.innerText.toLowerCase() === 'in other databases' && [...sb.querySelectorAll('.tree-elsewhere .tree-item')].map((b) => b.innerText.trim()).join('|') === '${OTHER}.only_other' && /No collections in ${DB} match/.test(sb.innerText) })()`, 15000),
  await evaluate(`document.querySelector('.mongo-sidebar .tree')?.innerText`))
await key('Enter')
check('…Enter goes to its tab, the one ⌘P opened (no second tab)', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${OTHER}.only_other'`) && (await evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].filter((t) => t.innerText === '${OTHER}.only_other').length`)) === 1,
  await evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`))
await click(sideFilter); await key('Escape'); await type('ord') // Esc empties it (⌘A doesn't select in a plain input here)
check('"ord": this database’s orders first, then the other’s, as database.orders', await waitFor(`(() => { const sb = document.querySelector('.mongo-sidebar'); const here = [...sb.querySelectorAll('.tree-items:not(.tree-elsewhere) .tree-item')].map((b) => b.innerText.split('~')[0].trim()); const there = [...sb.querySelectorAll('.tree-elsewhere .tree-item')].map((b) => b.innerText.trim()); return here.join('|') === 'orders' && there.join('|') === '${OTHER}.orders' })()`),
  await evaluate(`document.querySelector('.mongo-sidebar .tree')?.innerText`))
await key('ArrowDown'); await key('Enter')
check('…↓ to the other’s and Enter: its tab', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${OTHER}.orders'`), await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`))
await click(sideFilter); await key('Escape')
check('Esc empties the filter: this database’s collections only, no other section', await waitFor(`!document.querySelector('.mongo-sidebar .tree-section') && document.querySelector('.mongo-sidebar .sidebar-search input').value === ''`), null)
for (const title of [`${OTHER}.orders`, `${OTHER}.only_other`]) {
  const tab = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === '${title}')`
  await click(`${tab}.querySelector('.tab-close')`)
  await waitFor(`!${tab}`)
  await sleep(250)
}
check('both tabs close again', await waitFor(`document.querySelectorAll('.tab').length === ${tabsBefore}`), await evaluate(`document.querySelectorAll('.tab').length`))
}

// 13. Another database on the server: its own (no) tabs; back again.
await click(`document.querySelector('.mongo-sidebar .db-picker-button')`)
check('the picker lists this server’s databases', await waitFor(`[...document.querySelectorAll('.db-menu-item')].some((b) => b.innerText.trim() === '${DB}')`), null)
await type('spydb_test_e2e_other')
await key('Enter')
check('a new database opens, with no tabs', await waitFor(`document.querySelector('.mongo-sidebar .db-picker-name')?.innerText === 'spydb_test_e2e_other' && document.querySelectorAll('.tab').length === 0`), null)
await click(`document.querySelector('.mongo-sidebar .db-picker-button')`)
await waitFor(`[...document.querySelectorAll('.db-menu-item')].some((b) => b.innerText.trim() === '${DB}')`)
await click(`[...document.querySelectorAll('.db-menu-item')].find((b) => b.innerText.trim() === '${DB}')`)
check('back: its tabs come back', await waitFor(`document.querySelectorAll('.tab').length === 2`), await evaluate(`document.querySelectorAll('.tab').length`))

// 14. Postgres, DynamoDB and MongoDB connected at once; switching keeps each.
await click(railButton('Pg'))
check('Pg: Postgres’s connect screen (Mongo stays connected)', await waitFor(`!document.querySelector('.mongo-sidebar') && document.querySelector('aside[aria-label="Connections"]') && document.querySelector('.rail-engine-mongo .rail-engine-dot')`), null)
await setLabelled('Host', 'localhost'); await setLabelled('Port', '5432'); await setLabelled('User', pg.user); await setLabelled('Database', pg.db)
if (pg.password) await setLabelled('Password', pg.password)
await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect')`)
check('Postgres connected too', await waitFor(`!!document.querySelector('.sidebar[aria-label="Tables and views"]')`, 15000), null)
await click(railButton('Dy'))
await waitFor(`document.querySelector('.aws-card .card-footer .btn-primary')`)
await click(`document.querySelector('.aws-card .card-footer .btn-primary')`)
check('DynamoDB signed in too', await waitFor(`!!document.querySelector('.dynamo-sidebar')`, 15000), null)
await click(railButton('Mg'))
check('Mg: still connected, its tabs as they were', await waitFor(`document.querySelector('.mongo-sidebar .db-picker-name')?.innerText === '${DB}' && document.querySelectorAll('.tab').length === 2`), null)
await click(railButton('Pg'))
check('Pg: still connected', await waitFor(`!!document.querySelector('.sidebar[aria-label="Tables and views"]') && !document.querySelector('.mongo-sidebar')`), null)
await click(railButton('Dy'))
check('Dy: still signed in', await waitFor(`!!document.querySelector('.dynamo-sidebar')`), null)
check('every engine shows connected on the rail', (await evaluate(`[...document.querySelectorAll('.rail-engine .rail-engine-dot')].length`)) === 3, await evaluate(`[...document.querySelectorAll('.rail-engine')].map((b) => b.title)`))
await click(railButton('Mg'))
await waitFor(`!!document.querySelector('.mongo-sidebar')`)

// 15. Disconnect: the form says so; Save puts it under MongoDB in the sidebar; double-click reconnects.
await click(`document.querySelector('.mongo-sidebar .sidebar-footer .danger')`)
check('disconnected: the form says so', await waitFor(`__t.mongoForm()?.querySelector('.banner-info')?.innerText.includes('Disconnected')`), null)
check('Postgres and DynamoDB still connected', (await evaluate(`[...document.querySelectorAll('.rail-engine .rail-engine-dot')].length`)) === 2, null)
const mongoGroup = `[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'MongoDB connections')`
check('the connection was kept by itself on connect: one entry under MongoDB, named after its database',
  await waitFor(`${mongoGroup}?.querySelectorAll('.conn-item').length === 1 && ${mongoGroup}.querySelector('.conn-name')?.innerText.startsWith('${DB} @ ')`),
  await evaluate(`[...(${mongoGroup}?.querySelectorAll('.conn-name') ?? [])].map((e) => e.innerText)`))
await setInput('mongo-connection-name', 'E2E local')
await click(formButton('Save changes')) // the form holds the entry kept on connect
check('saved under its new name, still one entry under MongoDB', await waitFor(`[...${mongoGroup}.querySelectorAll('.conn-name')].map((e) => e.innerText).join() === 'E2E local'`),
  await evaluate(`[...${mongoGroup}.querySelectorAll('.conn-name')].map((e) => e.innerText)`))
await click(`[...${mongoGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('E2E local'))`)
check('clicking it shows MongoDB’s form with it', await waitFor(`__t.mongoForm() && document.getElementById('mongo-connection-name')?.value === 'E2E local'`), await evaluate(`document.getElementById('mongo-connection-name')?.value`))
await dblclick(`[...${mongoGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('E2E local'))`)
check('double-clicking it reconnects, tabs back', await waitFor(`document.querySelectorAll('.tab').length === 2 && !!document.querySelector('.mongo-sidebar')`, 15000), null)
await shot(`${shots}/m4-final.png`)

// 16. After the reconnect the shown tab read its documents again, so its edits save.
await evaluate(helpers)
check('reconnected: the shown tab (people) read again', await waitFor(`__t.rows('docs') === 1 && !__t.pane().querySelector('.grid-wrap.loading')`), await evaluate(`__t.rows('docs')`))
const person = (await evaluate(`__t.ids('docs')`))[0]
let pb = snapshot('people')
await editCell(person, 'name', 'After reconnect')
await save()
check('…and an edit there saves (not refused as read over the old connection)', await waitFor(`__t.bar().includes('Saved 1 document to people')`), await evaluate(`[__t.bar(), __t.error()]`))
check('…only that document changed', JSON.stringify(changedIds(pb, snapshot('people'))) === JSON.stringify([`{"_id":{"$oid":"${person}"}}`]), changedIds(pb, snapshot('people')))

// 17. Look-alike _ids (1 and "1", an ObjectId and its hex as text) and two twins (10, 11), all with the same fields:
// each edit, Set to NULL, paste, JSON view and delete changes exactly the documents meant.
const dumpOf = (collection) => JSON.parse(execFileSync('go', ['run', './e2e/mongoseed', mongoUrl, 'dump', DB, collection], { cwd: root, encoding: 'utf8' }))
const meddle = (collection, id, field, value) => execFileSync('go', ['run', './e2e/mongoseed', mongoUrl, 'set', DB, collection, id, field, value], { cwd: root, stdio: 'inherit' })
const onlyChanged = (what, collection, before, keys) => {
  const diff = changedIds(before, dumpOf(collection))
  check(`${what}: of ${collection}, only ${keys.length ? keys.join(' ') : 'nothing'} changed`, JSON.stringify(diff) === JSON.stringify([...keys].sort()), diff)
}
const A = { int1: '{"_id":{"$numberInt":"1"}}', str1: '{"_id":"1"}', oid: '{"_id":{"$oid":"64f1c0ffee00000000000001"}}', hex: '{"_id":"64f1c0ffee00000000000001"}', t10: '{"_id":{"$numberInt":"10"}}', t11: '{"_id":{"$numberInt":"11"}}' }
const rowAt = (i) => `__t.grid('docs').querySelectorAll('tbody tr')[${i}]`
// The _ids shown, from the _id column wherever it is (a filter's field moves to the front).
const idsShown = () => evaluate(`[...__t.grid('docs').querySelectorAll('tbody tr')].map((tr) => tr.children[__t.col('docs', '_id')]?.innerText)`)
const cellAt = (i, name) => `${rowAt(i)}.children[__t.col('docs', '${name}')]`
const numAt = (i) => `${rowAt(i)}.querySelector('td.grid-rownum')`
const editAt = async (i, name, value) => { await dblclick(cellAt(i, name)); await key('a', MOD); await type(value); await key('Enter') }
const saved = async (what) => {
  await key('s', MOD)
  check(`${what}: saved`, await waitFor(`!__t.pane().querySelector('.rows-pane td.cell-changed') && !__t.error()`), await evaluate(`[__t.bar(), __t.error()]`))
}
const discard = () => click(`[...__t.pane().querySelectorAll('.rows-pane .changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
const menuItem = (start) => `[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim().startsWith('${start}'))`
const confirmDelete = async () => { await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`); await click(`document.querySelector('.delete-rows .btn-danger')`) }
const openCollection = async (name) => {
  await click(`[...document.querySelectorAll('.mongo-sidebar .tree-item')].find((b) => b.innerText.includes('${name}'))`)
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${name}'`)
  await evaluate(helpers)
}

await openCollection('alike')
check('alike: 6 documents; two show _id 1, two show the same hex', await waitFor(`__t.rows('docs') === 6`)
  && JSON.stringify(await evaluate(`__t.ids('docs')`)) === JSON.stringify(['1', '1', '64f1c0ffee00000000000001', '64f1c0ffee00000000000001', '10', '11']), await evaluate(`__t.ids('docs')`))
check('…and the _id column says it holds three types', (await evaluate(`__t.colType('docs', '_id')`)) === 'int / string / objectId', await evaluate(`__t.colType('docs', '_id')`))
let ab = dumpOf('alike')
await editAt(1, 'city', 'text one'); await saved('the text "1"')
onlyChanged('an edit of _id "1" (text)', 'alike', ab, [A.str1])
ab = dumpOf('alike')
await editAt(0, 'city', 'int one'); await saved('the int 1')
onlyChanged('an edit of _id 1 (int)', 'alike', ab, [A.int1])
ab = dumpOf('alike')
await editAt(3, 'city', 'hex text'); await saved('the hex as text')
onlyChanged('an edit of the hex as text', 'alike', ab, [A.hex])
ab = dumpOf('alike')
await editAt(2, 'city', 'object id'); await saved('the ObjectId')
onlyChanged('an edit of the ObjectId', 'alike', ab, [A.oid])
ab = dumpOf('alike')
await editAt(5, 'city', 'twin 11'); await saved('twin 11')
onlyChanged('an edit of twin 11 (10 held the very same)', 'alike', ab, [A.t11])

// Set to NULL from a cell's menu, on twin 10.
ab = dumpOf('alike')
await rightClick(cellAt(4, 'city'))
await click(menuItem('Set to NULL'))
await saved('Set to NULL')
onlyChanged('Set to NULL on twin 10', 'alike', ab, [A.t10])
check('…city is null there, and n is still a long', dumpOf('alike')[A.t10].includes('"city":null') && dumpOf('alike')[A.t10].includes('"n":{"$numberLong":"7"}'), dumpOf('alike')[A.t10])

// A paste into a range of 3 cells: the int 1, the text "1" and the ObjectId; n stays a long.
const paste = async (text) => { await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(text)}); document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`); await sleep(300) }
await p.drag(cellAt(0, 'n'), cellAt(2, 'n'))
await paste('5')
check('a paste of 5 fills the 3 cells of the range, unsaved', (await evaluate(`__t.grid('docs').querySelectorAll('td.cell-changed').length`)) === 3, await evaluate(`__t.bar()`))
ab = dumpOf('alike')
await saved('the paste')
onlyChanged('a paste into 3 cells', 'alike', ab, [A.int1, A.str1, A.oid])
check('…each n now a long 5', [A.int1, A.str1, A.oid].every((k) => dumpOf('alike')[k].includes('"n":{"$numberLong":"5"}')), [A.int1, A.str1, A.oid].map((k) => dumpOf('alike')[k]))

// The JSON view of 2 documents (the hex text and twin 11): a change in each, a field added to one.
await click(numAt(3)); await p.clickWith(numAt(5), MOD)
await rightClick(numAt(5))
await click(menuItem('View 2 documents as JSON'))
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const twoDocs = JSON.parse(await evaluate(`document.querySelector('.json-modal .cm-content').cmTile.view.state.doc.toString()`))
check('the JSON view shows the 2 picked, by their own _ids', twoDocs.length === 2 && twoDocs[0]._id === '64f1c0ffee00000000000001' && twoDocs[1]._id === 11, twoDocs)
twoDocs[0].n = 333; twoDocs[1].n = 555; twoDocs[1].tag = 'json'
await evaluate(`(() => { const v = document.querySelector('.json-modal .cm-content').cmTile.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(JSON.stringify(twoDocs, null, 2))} } }) })()`)
await sleep(500)
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
check('3 unsaved changes in 2 documents', await waitFor(`__t.bar().includes('3 unsaved changes in 2 documents')`), await evaluate(`__t.bar()`))
ab = dumpOf('alike')
await saved('the JSON view of 2')
onlyChanged('the JSON view of 2 documents', 'alike', ab, [A.hex, A.t11])
check('…n stays a long in both', dumpOf('alike')[A.hex].includes('"n":{"$numberLong":"333"}') && dumpOf('alike')[A.t11].includes('"n":{"$numberLong":"555"}'), [dumpOf('alike')[A.hex], dumpOf('alike')[A.t11]])

// Someone else changes a document between load and save: the save is refused, nothing written.
await editAt(5, 'city', 'mine')
meddle('alike', '{"$numberInt":"11"}', 'city', '"Agra"')
ab = dumpOf('alike')
await key('s', MOD)
check('a save of a field someone changed meanwhile is refused, saying so', await waitFor(`__t.error().includes('city changed since you loaded it')`), await evaluate(`__t.error()`))
onlyChanged('the refused save', 'alike', ab, [])
await discard()
// The same with a change of type only: the int 10's n made the int 7 where it was the long 7.
await editAt(4, 'n', '8')
meddle('alike', '{"$numberInt":"10"}', 'n', '{"$numberInt":"7"}')
ab = dumpOf('alike')
await key('s', MOD)
check('…and when only the type changed (a long 7 made an int 7)', await waitFor(`__t.error().includes('its type or something inside it is different now')`), await evaluate(`__t.error()`))
onlyChanged('the refused save (type only)', 'alike', ab, [])
await discard()
// A delete of a document changed meanwhile (a field added): refused.
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload documents"]')`); await sleep(500)
await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)
meddle('alike', '{"$numberInt":"10"}', 'extra', '"added"')
ab = dumpOf('alike')
await rightClick(numAt(4))
await click(menuItem('Delete whole document'))
await confirmDelete()
check('a delete of a document changed meanwhile is refused, naming the change', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('extra was added since you loaded it')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`)
onlyChanged('the refused delete', 'alike', ab, [])
// Deletes of the ObjectId, then of its hex as text: each only itself.
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload documents"]')`); await sleep(500)
await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)
ab = dumpOf('alike')
await rightClick(numAt(2)); await click(menuItem('Delete whole document')); await confirmDelete()
check('the ObjectId document deleted', await waitFor(`__t.bar().includes('Deleted 1 document from alike') && __t.rows('docs') === 5`), await evaluate(`__t.bar()`))
onlyChanged('a delete of the ObjectId', 'alike', ab, [A.oid])
ab = dumpOf('alike')
await rightClick(numAt(2)); await click(menuItem('Delete whole document')); await confirmDelete()
check('the hex text document deleted', await waitFor(`__t.rows('docs') === 4`), await evaluate(`__t.bar()`))
onlyChanged('a delete of the hex as text', 'alike', ab, [A.hex])

// 18. bulk: picked deletes while sorted and filtered; select all inside a filter, with the count typed.
await openCollection('bulk')
check('bulk: 12 documents', await waitFor(`__t.rows('docs') === 12`), await evaluate(`__t.rows('docs')`))
const nHead = `[...__t.grid('docs').querySelectorAll('thead .grid-head')].find((b) => b.querySelector('.grid-col-name')?.innerText === 'n')`
await click(nHead); await click(nHead)
check('sorted by n ↓', await waitFor(`__t.ids('docs')[0] === '12' && __t.status().includes('sorted by n ↓')`), await evaluate(`__t.ids('docs')`))
await pickField('grp')
await click(`__t.pane().querySelector('.filter-bar .filter-value')`); await type('A'); await key('Enter')
check('filter grp = A, sorted: 11, 9, 7, 5, 3, 1', await waitFor(`JSON.stringify([...__t.grid('docs').querySelectorAll('tbody tr')].map((tr) => tr.children[__t.col('docs', '_id')]?.innerText)) === '["11","9","7","5","3","1"]'`), await idsShown())
let bb = dumpOf('bulk')
await click(numAt(1)); await p.clickWith(numAt(4), MOD)
await rightClick(numAt(4))
await click(menuItem('Delete 2 whole documents'))
await confirmDelete()
check('2 picked deleted', await waitFor(`__t.bar().includes('Deleted 2 documents from bulk')`), await evaluate(`__t.bar()`))
onlyChanged('2 picked while sorted and filtered (9 and 3)', 'bulk', bb, ['{"_id":{"$numberInt":"9"}}', '{"_id":{"$numberInt":"3"}}'])
const filterValue = `__t.pane().querySelector('.filter-bar .filter-value')`
await evaluate(`(() => { const input = ${filterValue}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'B'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
await click(filterValue); await key('Enter')
check('filter grp = B: the 6 even ones', await waitFor(`JSON.stringify([...__t.grid('docs').querySelectorAll('tbody tr')].map((tr) => tr.children[__t.col('docs', '_id')]?.innerText)) === '["12","10","8","6","4","2"]'`), await idsShown())
await click(numAt(0)); await key('a', MOD)
await rightClick(numAt(0))
await click(menuItem('Delete 6 whole documents'))
await waitFor(`document.querySelector('.delete-rows .save-query-input')`)
await click(`document.querySelector('.delete-rows .save-query-input')`); await type('5')
check('deleting all 6 asks for the number typed; a wrong one keeps Delete off', await waitFor(`document.querySelector('.delete-rows .btn-danger')?.disabled === true`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await key('Backspace'); await type('6')
bb = dumpOf('bulk')
await confirmDelete()
check('select all inside the filter: 6 deleted', await waitFor(`__t.bar().includes('Deleted 6 documents from bulk')`), await evaluate(`__t.bar()`))
onlyChanged('select all inside grp = B', 'bulk', bb, ['2', '4', '6', '8', '10', '12'].map((n) => `{"_id":{"$numberInt":"${n}"}}`))
check('…the A ones outside the filter remain: 1, 5, 7, 11', JSON.stringify(Object.keys(dumpOf('bulk')).sort()) === JSON.stringify(['1', '5', '7', '11'].map((n) => `{"_id":{"$numberInt":"${n}"}}`).sort()), Object.keys(dumpOf('bulk')))

// 19. Compare: the same collection (orders) on both sides. A side left stale by the other side's
// save or delete has its own save and delete refused; orders stays as the other side left it.
await click(`[...document.querySelectorAll('.tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'orders')`)
await rightClick(`document.querySelector('.tab.active')`)
check('a collection tab’s menu offers Compare', await evaluate(`!!${menuItem('Compare')}`), await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await click(menuItem('Compare'))
const cmpSide = (s) => `document.querySelector('.tab-panel:not([hidden]) .compare-pane[data-side="${s}"]')`
const cmpGrid = (s) => `${cmpSide(s)}?.querySelector('.rows-pane:not([hidden]) .grid-wrap')`
const cmpCol = (s, name) => `[...${cmpGrid(s)}.querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === '${name}')`
const cmpRow = (s, id) => `[...(${cmpGrid(s)}?.querySelectorAll('tbody tr') ?? [])].find((tr) => tr.children[${cmpCol(s, '_id')}]?.innerText === '${id}')`
const cmpCell = (s, id, name) => `${cmpRow(s, id)}?.children[${cmpCol(s, name)}]`
const cmpError = (s) => evaluate(`${cmpSide(s)}?.querySelector('.rows-pane .changes-error')?.innerText ?? ''`)
check('Compare opens “orders ⇄ orders”, both sides loaded', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'orders ⇄ orders' && ${cmpGrid('left')}?.querySelectorAll('tbody tr').length > 0 && ${cmpGrid('right')}?.querySelectorAll('tbody tr').length > 0`),
  await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`))
check('…both sides start with the tab’s filter (status = SHIPPED)', await evaluate(`[${cmpSide('left')}, ${cmpSide('right')}].every((side) => side.querySelector('.grid-status')?.innerText.startsWith('1 filter'))`), null)
check('…each side’s picker lists the collections', await evaluate(`${cmpSide('right')}.querySelector('.compare-head .field-picker-btn')?.dataset.value === 'orders'`), null)
let ob = dumpOf('orders')
await dblclick(cmpCell('left', '8', 'total')); await key('a', MOD); await type('808'); await key('Enter'); await key('s', MOD)
check('the left saves order 8', await waitFor(`!document.querySelector('.tab.active .tab-dirty') && ${cmpCell('left', '8', 'total')}?.innerText === '808'`), await cmpError('left'))
onlyChanged('the left side’s save', 'orders', ob, ['{"_id":{"$numberInt":"8"}}'])
ob = dumpOf('orders')
await dblclick(cmpCell('right', '8', 'total')); await key('a', MOD); await type('999'); await key('Enter'); await key('s', MOD)
check('the right (stale) saving order 8’s total is refused', await waitFor(`(${cmpSide('right')}.querySelector('.rows-pane .changes-error')?.innerText ?? '').includes('total changed since you loaded it')`), await cmpError('right'))
onlyChanged('the right side’s refused save', 'orders', ob, [])
await click(`[...${cmpSide('right')}.querySelectorAll('.rows-pane .changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await rightClick(`${cmpRow('left', '14')}.querySelector('td.grid-rownum')`)
await click(menuItem('Delete whole document')); await confirmDelete()
check('the left deletes order 14', await waitFor(`!${cmpRow('left', '14')}`), null)
ob = dumpOf('orders')
await rightClick(`${cmpRow('right', '14')}.querySelector('td.grid-rownum')`)
await click(menuItem('Delete whole document')); await confirmDelete()
check('the right’s delete of order 14 (gone) is refused', await waitFor(`(document.querySelector('.delete-rows')?.innerText ?? '').includes('isn’t there any more')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`)
await dblclick(cmpCell('right', '14', 'status')); await key('a', MOD); await type('BACK'); await key('Enter'); await key('s', MOD)
check('…and its edit of order 14 too', await waitFor(`(${cmpSide('right')}.querySelector('.rows-pane .changes-error')?.innerText ?? '').includes('isn’t there any more')`), await cmpError('right'))
onlyChanged('the right side’s refused delete and edit', 'orders', ob, [])
await click(`[...${cmpSide('right')}.querySelectorAll('.rows-pane .changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await shot(`${shots}/m5-compare.png`)

// 20. The orders tab: Columns hides a field; a scroll to the end loads the next page.
await click(`[...document.querySelectorAll('.tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'orders')`)
await evaluate(helpers)
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`)
check('orders, its filter cleared: the first 50', await waitFor(`!__t.pane().querySelector('.grid-wrap.loading') && __t.rows('docs') === 50`), await evaluate(`__t.rows('docs')`))
await click(`__t.pane().querySelector('.columns-btn')`)
await evaluate(`[...__t.pane().querySelectorAll('.columns-item')].find((li) => li.querySelector('.columns-name')?.innerText === 'address').querySelector('input').click()`)
await key('Escape')
check('Columns: address hidden, the button says so', await waitFor(`__t.col('docs', 'address') < 0 && __t.pane().querySelector('.columns-btn')?.innerText.includes('Columns')`), await evaluate(`__t.pane().querySelector('.columns-btn')?.innerText`))
await click(`__t.pane().querySelector('.columns-btn')`); await click(`[...__t.pane().querySelectorAll('.columns-menu .link-btn')].find((b) => b.innerText === 'Show all')`); await key('Escape')
check('Show all: address back', await waitFor(`__t.col('docs', 'address') > 0`), null)
const ordersLeft = Object.keys(snapshot('orders')).length
await evaluate(`__t.grid('docs').scrollTop = __t.grid('docs').scrollHeight`)
check(`scrolled to the end: the next page loads under the first (${ordersLeft} in all)`, await waitFor(`__t.rows('docs') === ${ordersLeft}`), await evaluate(`__t.rows('docs')`))
check('…each document once', await evaluate(`new Set(__t.ids('docs')).size === __t.rows('docs')`), null)
await click(`__t.grid('docs').querySelector('tbody td[data-cell]')`); await key('f', MOD); await type('VIA-OTHER-TAB')
check('⌘F finds a value among the documents loaded: “1 of 1”', await waitFor(`__t.pane().querySelector('.grid-find-count')?.innerText === '1 of 1'`), await evaluate(`__t.pane().querySelector('.grid-find-count')?.innerText`))
await key('Escape')

check('no page errors', p.errors.length === 0, p.errors)
}
