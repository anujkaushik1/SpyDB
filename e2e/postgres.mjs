// Postgres end to end: connect, edit a cell, the JSON view, delete (with its
// check of what else goes), a query tab and an edit in its results. Only
// the table spydb_ui_test, which run.mjs makes (and drops) in the test
// database.
import { CAPTURE_COPIES, check, MOD, SHIFT, sleep } from './cdp.mjs'

export default async function postgres(p, { shots, pg, sql }) {
const { evaluate, click, clickWith, dblclick, rightClick, key, type, waitFor, shot } = p
const helpers = `window.__t = {
  pane: () => [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden),
  grid: () => __t.pane().querySelector('.rows-pane:not([hidden]) .grid-wrap, .playground-results .grid-wrap, .results-pane:not([hidden]) .grid-wrap'),
  col: (name) => [...__t.grid().querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === name),
  row: (id) => [...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === id),
  cell: (id, name) => __t.row(id)?.children[__t.col(name)],
  bar: () => __t.pane().querySelector('.changes-bar')?.innerText ?? '',
}`
const cell = (id, name) => `__t.cell('${id}', '${name}')`

await evaluate(helpers)
const setField = async (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('${label}')); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, '${value}'); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
// The form must be on screen before it's filled (a slow computer draws it after the page loads).
check('the connect form is there', await waitFor(`[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000), null)
const filled = [await setField('Host', 'localhost'), await setField('Port', '5432'), await setField('User', pg.user), await setField('Database', pg.db)]
check('host, port, user and database filled in', filled.every(Boolean), filled)
if (pg.password) await setField('Password', pg.password)
await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect')`)
check('connected', await waitFor(`[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes('spydb_ui_test'))`, 15000), null)
await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_test'))`)
// Right-click the table in the sidebar: Table details, with its columns and keys.
await rightClick(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_test'))`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Table details…')`)
check('Table details: the facts and the columns with types and the primary key', await waitFor(`(() => { const d = document.querySelector('.details-dialog'); if (!d) return false; const t = d.innerText.toLowerCase(); return t.includes('public.spydb_ui_test') && t.includes('rows (estimate)') && t.includes('size on disk') && t.includes('columns') && t.includes('integer') && t.includes('✓') && t.includes('jsonb') && t.includes('indexes') && t.includes('spydb_ui_test_pkey') })()`),
  await evaluate(`document.querySelector('.details-dialog')?.innerText`))
await key('Escape')
check('Esc closes it', await waitFor(`!document.querySelector('.details-dialog')`), null)
await evaluate(helpers)
check('table opens: 20 rows', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 20`), null)
// Every row as JSON by id, to see exactly which rows a save or delete changed.
const snapshot = () => Object.fromEntries(sql(`select id || E'\t' || row_to_json(t)::text from spydb_ui_test t order by id`).split('\n').filter(Boolean).map((l) => l.split('\t')))
const sameExcept = (before, ids, what) => {
  const after = snapshot()
  const diff = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort()
  check(`${what}: of the rows, only id ${ids.join(', ')} changed`, JSON.stringify(diff) === JSON.stringify(ids.map(String).sort()), diff)
}
let before = snapshot()
check('20 rows in Postgres before any edit', Object.keys(before).length === 20, Object.keys(before).length)

// ----- Filters: every shape, each checked against Postgres directly -----
const setValue = (js, value) => evaluate(`(() => { const el = ${js}; const set = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)
const filterRow = (i) => `__t.pane().querySelectorAll('.filter-bar .filter-row')[${i}]`
const setFilter = async (i, column, operator, value) => {
  await click(`${filterRow(i)}.querySelector('.field-picker-btn')`); await type(column); await key('Enter')
  await waitFor(`${filterRow(i)}.querySelector('.field-picker-btn').dataset.value === '${column}'`)
  await setValue(`${filterRow(i)}.querySelector('select[aria-label="Filter operator"]')`, operator)
  if (value !== undefined) await setValue(`${filterRow(i)}.querySelector('.filter-value')`, value)
}
const addFilterRow = () => click(`__t.pane().querySelector('.filter-bar [aria-label="Add filter"]')`)
const apply = async () => { await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.includes('Apply'))`); await sleep(400) }
const shownIds = () => evaluate(`[...__t.grid().querySelectorAll('tbody tr')].map((tr) => tr.querySelector('td[data-col="0"]').innerText).sort((a, b) => a - b).join(',')`)
const trueIds = (where) => sql(`select coalesce(string_agg(id::text, ',' order by id), '') from spydb_ui_test where ${where}`)
const filterCase = async (what, where) => { check(`filter ${what}: exactly the rows Postgres says (${trueIds(where) || 'none'})`, await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`) && (await shownIds()) === trueIds(where), [await shownIds(), trueIds(where)]) }
await setFilter(0, 'name', 'contains', 'name 1'); await apply(); await filterCase('name contains "name 1"', `name like '%name 1%'`)
await setFilter(0, 'n', 'gte', '100'); await apply(); await filterCase('n ≥ 100', `n >= 100`)
await setFilter(0, 'flag', 'eq', 'true'); await apply(); await filterCase('flag = true', `flag`)
await setFilter(0, 'name', 'starts', 'name 2'); await apply(); await filterCase('name starts with "name 2"', `name like 'name 2%'`)
await setFilter(0, 'n', 'neq', '50'); await apply(); await filterCase('n ≠ 50', `n <> 50`)
await addFilterRow(); await setFilter(0, 'n', 'gt', '50'); await setFilter(1, 'flag', 'eq', 'true'); await apply(); await filterCase('n > 50 AND flag = true', `n > 50 and flag`)
await setFilter(1, 'parent_id', 'is_null'); await apply(); await filterCase('n > 50 AND parent_id is null', `n > 50 and parent_id is null`)
await setFilter(1, 'parent_id', 'is_not_null'); await setFilter(0, 'n', 'lt', '40'); await apply(); await filterCase('n < 40 AND parent_id is not null', `n < 40 and parent_id is not null`)
// in and not in: a list of values, spaces and a trailing comma ignored, quotes keeping a comma inside a value.
await setFilter(0, 'id', 'in', ' 3, 5 ,7, 999,'); await setFilter(1, 'name', 'not_in', '"name 3", "no, such"'); await apply(); await filterCase('id in (3, 5, 7, 999) AND name not in ("name 3", "no, such")', `id in (3,5,7,999) and name not in ('name 3','no, such')`)
await setFilter(0, 'name', 'in', 'name 2, name 4, nope'); await setFilter(1, 'n', 'gt', '0'); await apply(); await filterCase('name in (name 2, name 4, nope) AND n > 0', `name in ('name 2','name 4','nope') and n > 0`)
// A column of lines pasted into an "in" value (copied from a spreadsheet) becomes the comma list.
await setFilter(0, 'id', 'in', '')
const pasted = await evaluate(`(() => { const input = ${filterRow(0)}.querySelector('.filter-value'); input.focus(); const dt = new DataTransfer(); dt.setData('text/plain', '2\\n4\\n6\\n'); input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return input.value })()`)
check('a pasted column of lines becomes "2, 4, 6"', pasted === '2, 4, 6', pasted)
await apply(); await filterCase('id in the pasted 2, 4, 6 AND n > 0', `id in (2,4,6) and n > 0`)
await setFilter(0, 'id', 'in', ', ,'); await apply()
check('an in filter with no values: told so', await waitFor(`__t.pane().querySelector('.table-error')?.innerText.includes('Give the in filter on id at least one value')`), await evaluate(`__t.pane().querySelector('.table-error')?.innerText`))
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`)
check('Clear: all 20 rows again', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 20`), await evaluate(`__t.grid()?.querySelectorAll('tbody tr').length`))

// Pin the foreign-key column: it sticks next to the row numbers while the grid scrolls sideways, link button and all.
const headerOf = (name) => `[...__t.grid().querySelectorAll('thead th')].find((th) => th.querySelector('.grid-col-name')?.innerText === '${name}')`
await evaluate(`${headerOf('parent_id')}.querySelector('.grid-pin').click()`)
await waitFor(`__t.grid().querySelector('th.pinned .grid-col-name')?.innerText === 'parent_id'`)
const pinnedLeft = await evaluate(`__t.grid().querySelector('tbody tr td.pinned').getBoundingClientRect().left`)
await evaluate(`__t.grid().scrollLeft = 400`)
await sleep(300)
check('a pinned foreign-key column stays put while scrolling (its cells are sticky too)', await evaluate(`(() => { const td = __t.grid().querySelector('tbody tr td.pinned'); return getComputedStyle(td).position === 'sticky' && Math.abs(td.getBoundingClientRect().left - ${pinnedLeft}) < 1 && __t.grid().scrollLeft > 300 && td.innerText.trim().startsWith('1') })()`),
  await evaluate(`[getComputedStyle(__t.grid().querySelector('tbody tr td.pinned')).position, __t.grid().querySelector('tbody tr td.pinned').getBoundingClientRect().left, ${pinnedLeft}, __t.grid().scrollLeft]`))
await evaluate(`__t.grid().querySelector('th.pinned .grid-pin').click()`)
await waitFor(`!__t.grid().querySelector('th.pinned')`)
await evaluate(`__t.grid().scrollLeft = 0`)
await dblclick(cell('3', 'name')); await key('a', MOD); await type('renamed'); await key('Enter')
check('changes bar says rows', (await evaluate(`__t.bar()`)).includes('1 unsaved change in 1 row'), await evaluate(`__t.bar()`))
await key('s', MOD); await sleep(800)
check('saved: “Saved 1 row to public.spydb_ui_test”', await waitFor(`__t.bar().includes('Saved 1 row to public.spydb_ui_test')`), await evaluate(`__t.bar()`))
check('Postgres has it', sql(`select name from spydb_ui_test where id = 3`) === 'renamed', sql(`select name from spydb_ui_test where id = 3`))
sameExcept(before, [3], 'one cell saved')

await dblclick(`__t.row('4').children[0]`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const row4 = JSON.parse(await evaluate(`document.querySelector('.json-modal .cm-content').innerText`))
check('row JSON as before: keys and types', row4.id === 4 && row4.n === 40 && row4.flag === true && row4.j?.k === 4, row4)
row4.n = 41
await click(`document.querySelector('.json-modal .cm-content')`); await key('a', MOD); await type(JSON.stringify(row4)); await sleep(500)
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
await key('s', MOD); await sleep(800)
check('JSON edit saved', sql(`select n from spydb_ui_test where id = 4`) === '41', sql(`select n from spydb_ui_test where id = 4`))
await dblclick(`__t.row('5').children[0]`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const row5 = JSON.parse(await evaluate(`document.querySelector('.json-modal .cm-content').innerText`))
row5.extra = 1
await click(`document.querySelector('.json-modal .cm-content')`); await key('a', MOD); await type(JSON.stringify(row5)); await sleep(500)
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
check('Postgres JSON view still refuses new keys', await waitFor(`document.querySelector('.json-modal-status.error')?.innerText.includes('isn’t a column')`), await evaluate(`document.querySelector('.json-modal-status')?.innerText`))
await click(`[...document.querySelectorAll('.json-modal .btn')].find((b) => b.innerText === 'Cancel')`); await sleep(300)
await click(`[...document.querySelectorAll('.json-modal .btn')].find((b) => b.innerText === 'Discard')`).catch(() => {})

await rightClick(`__t.row('6').children[0]`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
check('delete dialog checks effects (database + role shown)', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('as role') && document.querySelector('.delete-rows')?.innerText.includes('public.spydb_ui_test')`),
  await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
before = snapshot()
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('deleted in Postgres', await waitFor(`!__t.row('6')`) && sql(`select count(*) from spydb_ui_test where id = 6`) === '0', null)
sameExcept(before, [6], 'one row deleted')

await key('t', MOD)
await evaluate(helpers)
check('⌘T: a query tab', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query')`), null)
await click(`__t.pane().querySelector('.cm-content')`); await type('SELECT * FROM spydb_ui_test ORDER BY id'); await key('Enter', MOD)
check('results: 19 rows, editable', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 19`), null)
before = snapshot()
await dblclick(cell('7', 'name')); await key('a', MOD); await type('from results'); await key('Enter'); await key('s', MOD); await sleep(800)
check('result edit saved', sql(`select name from spydb_ui_test where id = 7`) === 'from results', sql(`select name from spydb_ui_test where id = 7`))
sameExcept(before, [7], 'query result edit')
check('…and the result shows it without rerunning', (await evaluate(`${cell('7', 'name')}?.innerText`)) === 'from results', null)
await shot(`${shots}/p1-query.png`)
// ----- The JSON view's search, on a long document (every row as JSON) -----
await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_test'))`)
await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 19`)
const rowBy = (id) => `[...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}')`
const numOf = (id) => `${rowBy(id)}.querySelector('td.grid-rownum')`
await click(numOf('1'))
await key('a', MOD)
check('⌘A selects every row', (await evaluate(`__t.grid().querySelectorAll('tbody tr.row-selected').length`)) === 19, await evaluate(`__t.grid().querySelectorAll('tbody tr.row-selected').length`))
await rightClick(numOf('1'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.startsWith('View') && b.innerText.includes('JSON'))`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const searchState = () => evaluate(`(() => { const v = document.querySelector('.json-modal .cm-content').cmTile.view; const sel = v.state.selection.main; const sc = v.scrollDOM; const b = v.lineBlockAt(sel.from); return { count: document.querySelector('.json-modal .json-search-count')?.innerText ?? '', line: v.state.doc.lineAt(sel.from).number, text: v.state.doc.sliceString(sel.from, sel.to), visible: b.top >= sc.scrollTop && b.top + b.height <= sc.scrollTop + sc.clientHeight, lines: v.state.doc.lines } })()`)
const docLines = (await searchState()).lines
check('a long document: well over a screen of lines', docLines > 150, docLines)
await click(`document.querySelector('.json-modal .cm-content')`)
await key('f', MOD)
await waitFor(`document.querySelector('.json-modal .cm-search input[name="search"]')`)
// A new query: the field's text is selected (a synthetic ⌘A doesn't select in a plain input), typed over,
// then a keyup so the editor's own panel commits the query too, as it does for a person's typing.
const search = async (text) => { await evaluate(`(() => { const i = document.querySelector('.json-modal .cm-search input[name="search"]'); i.focus(); i.select() })()`); await type(text); await evaluate(`document.querySelector('.json-modal .cm-search input[name="search"]').dispatchEvent(new KeyboardEvent('keyup', { key: 'x', bubbles: true }))`); await sleep(250) }
await search('name 20')
let st = await searchState()
check('search: the one match near the end is selected and scrolled into view', st.count === '1 of 1' && st.text === 'name 20' && st.visible, st)
await search('name 1')
st = await searchState()
check('"name 1": 11 matches (name 1, name 10 … name 19), the first selected', st.count === '1 of 11' && st.text === 'name 1' && st.visible, st)
await key('Enter'); st = await searchState()
check('Enter: the second, in view', st.count === '2 of 11' && st.visible, st)
await key('Enter', SHIFT); st = await searchState()
check('Shift+Enter: back to the first', st.count === '1 of 11', st)
await key('Enter', SHIFT); st = await searchState()
check('Previous from the first wraps to the last, in view', st.count === '11 of 11' && st.visible, st)
await click(`[...document.querySelectorAll('.json-modal .cm-search button')].find((b) => b.name === 'next')`); st = await searchState()
check('Next from the last wraps to the first', st.count === '1 of 11', st)
await click(`document.querySelector('.json-modal .cm-search input[name="word"]')`); await sleep(250); st = await searchState()
check('by word: only "name 1" itself', st.count === '1 of 1' && st.text === 'name 1', st)
await click(`document.querySelector('.json-modal .cm-search input[name="word"]')`)
await search('NAME 1'); st = await searchState()
check('case doesn’t matter unless asked: still 11', st.count === '1 of 11', st)
await click(`document.querySelector('.json-modal .cm-search input[name="case"]')`); await sleep(250); st = await searchState()
check('match case: no match for NAME, and it says so', st.count === 'No matches', st)
await click(`document.querySelector('.json-modal .cm-search input[name="case"]')`)
await click(`document.querySelector('.json-modal .cm-search input[name="re"]')`)
await search('name 2\\d'); st = await searchState()
check('regexp: name 2\\d finds name 20 only', st.count === '1 of 1' && st.text === 'name 20', st)
await click(`document.querySelector('.json-modal .cm-search input[name="re"]')`)
await search('qqqq'); st = await searchState()
check('nothing: "No matches"', st.count === 'No matches', st)
await key('Escape')
await waitFor(`!document.querySelector('.json-modal .cm-search')`)
await key('Escape')
await waitFor(`!document.querySelector('.json-modal')`)

// ----- Several rows at once: exactly those change, nothing else, never the other table -----
const parentSnapshot = () => sql(`select id || E'\\t' || row_to_json(t)::text from spydb_ui_parent t order by id`)
const parentBefore = parentSnapshot()
const selectedCount = () => evaluate(`__t.grid().querySelectorAll('tbody tr.row-selected').length`)
const dialogText = () => evaluate(`document.querySelector('.delete-rows')?.innerText ?? ''`)
// A click, then Shift-click: a range of 4 (ids 9–12).
await click(numOf('9')); await clickWith(numOf('12'), SHIFT)
check('click + Shift-click selects the 4 rows between', (await selectedCount()) === 4, await selectedCount())
// Right-click on a row outside the selection: only that row is meant, and the selection is left alone (rows pick by their numbers only).
await rightClick(numOf('15'))
check('right-clicking an unselected row leaves the 4 picked and means just that row', (await selectedCount()) === 4 && await waitFor(`[...document.querySelectorAll('.row-menu button')].some((b) => b.innerText.trim() === 'Delete whole row…')`), [await selectedCount(), await evaluate(`document.querySelector('.row-menu')?.innerText.split('\\n')[0]`)])
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
check('…and the dialog names only id = 15', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('Delete the whole row') && document.querySelector('.delete-rows')?.innerText.includes('id = 15')`), await dialogText())
before = snapshot()
await click(`[...document.querySelectorAll('.delete-rows .btn')].find((b) => b.innerText === 'Cancel')`)
await waitFor(`!document.querySelector('.delete-rows')`)
sameExcept(before, [], 'Cancel: nothing deleted')
// The range again, right-click inside it: 4 whole rows, named, and exactly those go.
await click(numOf('9')); await clickWith(numOf('12'), SHIFT)
await rightClick(numOf('10'))
check('right-clicking inside the selection keeps all 4', (await selectedCount()) === 4, await selectedCount())
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete 4 whole rows…')`)
check('the dialog names the 4', await waitFor(`['id = 9', 'id = 10', 'id = 11', 'id = 12'].every((n) => document.querySelector('.delete-rows')?.innerText.includes(n))`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
before = snapshot()
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('deleted 4', await waitFor(`__t.bar().includes('Deleted 4 rows') && __t.grid().querySelectorAll('tbody tr').length === 15`), await evaluate(`__t.bar()`))
sameExcept(before, [9, 10, 11, 12], 'four rows deleted together')
check('the other table is untouched', parentSnapshot() === parentBefore, null)
// ⌘-click: 3 rows apart (2, 7, 14), plus an edit in each and in 17: one save, exactly 4 rows.
await click(numOf('2')); await clickWith(numOf('7'), MOD); await clickWith(numOf('14'), MOD)
check('⌘-click adds rows one by one', (await selectedCount()) === 3, await selectedCount())
before = snapshot()
for (const id of ['2', '7', '14', '17']) { await dblclick(cell(id, 'name')); await key('a', MOD); await type(`edited ${id}`); await key('Enter') }
check('4 unsaved changes in 4 rows', (await evaluate(`__t.bar()`)).includes('4 unsaved changes in 4 rows'), await evaluate(`__t.bar()`))
await key('s', MOD); await sleep(800)
check('saved 4', await waitFor(`__t.bar().includes('Saved 4 rows')`), await evaluate(`__t.bar()`))
sameExcept(before, [2, 7, 14, 17], 'four cells saved together')
check('each got its own value', sql(`select string_agg(name, ',' order by id) from spydb_ui_test where id in (2,7,14,17)`) === 'edited 2,edited 7,edited 14,edited 17', null)
// Sorted the other way round: the row edited is the row meant.
const sortBy = (name) => `[...__t.grid().querySelectorAll('thead .grid-head')].find((b) => b.querySelector('.grid-col-name')?.innerText === '${name}')`
await click(sortBy('n')); await click(sortBy('n'))
check('sorted by n ↓: id 20 first', await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '20'`), await evaluate(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText`))
before = snapshot()
await dblclick(`__t.grid().querySelector('tbody tr').children[__t.col('name')]`); await key('a', MOD); await type('top row'); await key('Enter')
await key('s', MOD); await sleep(800)
sameExcept(before, [20], 'edit while sorted')
check('…with the right value', sql(`select name from spydb_ui_test where id = 20`) === 'top row', null)
await click(sortBy('n'))
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '1'`)
// A pinned column, then a delete of 2 picked with ⌘: the pin changes nothing about which rows go.
await evaluate(`${sortBy('name').replace('.grid-head', 'th')}.querySelector('.grid-pin').click()`)
await waitFor(`__t.grid().querySelector('th.pinned')`)
await click(numOf('3')); await clickWith(numOf('18'), MOD)
await rightClick(numOf('18'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete 2 whole rows…')`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
before = snapshot()
await click(`document.querySelector('.delete-rows .btn-danger')`)
await waitFor(`__t.bar().includes('Deleted 2 rows')`)
sameExcept(before, [3, 18], 'two rows deleted with a column pinned')
await evaluate(`__t.grid().querySelector('th.pinned .grid-pin').click()`)
// Select all and delete: more than 5 rows must be typed as a number; a wrong number keeps the button off.
await click(numOf('1')); await key('a', MOD)
await rightClick(numOf('1'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('whole rows…'))`)
await waitFor(`document.querySelector('.delete-rows .save-query-input')`)
check('deleting all 13 asks you to type the number', await evaluate(`document.querySelector('.delete-rows')?.innerText.includes('13')`), await dialogText())
await click(`document.querySelector('.delete-rows .save-query-input')`); await type('12')
check('a wrong number keeps Delete off', await waitFor(`document.querySelector('.delete-rows .btn-danger')?.disabled === true`), null)
before = snapshot()
await key('Escape')
await waitFor(`!document.querySelector('.delete-rows')`)
sameExcept(before, [], 'Esc: nothing deleted')
check('13 rows still there', sql(`select count(*) from spydb_ui_test`) === '13', null)
check('the other table is still untouched', parentSnapshot() === parentBefore, null)


// ===== More: paging, filtered edits, duplicates without a key, a two-column key, conflicts among several, the multi-row JSON view, foreign keys, query results =====
const tableSnap = (table, order) => Object.fromEntries(sql(`select ${order} || E'\t' || row_to_json(t)::text from ${table} t order by ${order}`).split('\n').filter(Boolean).map((l) => l.split('\t')))
const diffOf = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort((a, b) => a - b)
const onlyThese = (what, table, order, before, ids) => { const diff = diffOf(before, tableSnap(table, order)); check(`${what}: of ${table}, only ${ids.length ? ids.join(', ') : 'nothing'} changed`, JSON.stringify(diff) === JSON.stringify(ids.map(String).sort((a, b) => a - b)), diff) }
const openTable = async (name) => { await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('${name}'))`); await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${name}' && __t.grid()?.querySelectorAll('tbody tr').length > 0`); await evaluate(helpers) }
const idsShown = () => evaluate(`[...__t.grid().querySelectorAll('tbody tr')].map((tr) => tr.querySelector('td[data-col="0"]').innerText)`)
const deleteSelected = async (count) => { await rightClick(`__t.grid().querySelector('tbody tr.row-selected td.grid-rownum')`); await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`); await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`); await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted ${count}')`) }
const saveAll = async () => { await key('s', MOD); await sleep(800) }
const editRow = async (id, column, value) => { await dblclick(`${rowBy(id)}.children[__t.col('${column}')]`); await key('a', MOD); await type(value); await key('Enter') }

// Paging: page 2 of 250 rows, delete 3 picked with ⌘; page 3, edit 2; exactly those, every time.
await openTable('spydb_ui_big')
check('250 rows: page 1 shows 100', (await idsShown()).length === 100 && (await evaluate(`__t.pane().querySelector('.grid-page-total')?.innerText`)) === 'of ~3', await evaluate(`__t.pane().querySelector('.grid-page-total')?.innerText`))
await click(`__t.pane().querySelector('.pager-btn[aria-label="Next page"]')`)
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '101'`)
let bigBefore = tableSnap('spydb_ui_big', 'id')
await click(numOf('105')); await clickWith(numOf('150'), MOD); await clickWith(numOf('199'), MOD)
await deleteSelected(3)
onlyThese('page 2, delete 3 apart', 'spydb_ui_big', 'id', bigBefore, [105, 150, 199])
check('…247 rows left', sql('select count(*) from spydb_ui_big') === '247', null)
await evaluate(`(() => { const i = __t.pane().querySelector('.page-input'); i.focus(); i.select() })()`); await type('3'); await key('Enter')
await waitFor(`Number(__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText) > 200`)
const page3 = await idsShown()
bigBefore = tableSnap('spydb_ui_big', 'id')
await editRow(page3[0], 'val', '-1'); await editRow(page3[page3.length - 1], 'val', '-2')
await saveAll()
onlyThese('page 3, edit the first and last rows', 'spydb_ui_big', 'id', bigBefore, [page3[0], page3[page3.length - 1]])
check('…with their own values', sql(`select string_agg(val::text, ',' order by id) from spydb_ui_big where id in (${page3[0]}, ${page3[page3.length - 1]})`) === '-1,-2', null)
// A filter, then edits and a delete inside it: only rows that match are touched.
await click(`__t.pane().querySelector('.pager-btn[aria-label="Previous page"]')`); await click(`__t.pane().querySelector('.pager-btn[aria-label="Previous page"]')`)
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '1'`)
await setFilter(0, 'grp', 'eq', 'B'); await apply()
await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)
const bs = await idsShown()
check('filter grp = B: exactly the B rows', bs.join(',') === sql(`select string_agg(id::text, ',' order by id) from (select id from spydb_ui_big where grp = 'B' order by id limit 100) q`), null)
bigBefore = tableSnap('spydb_ui_big', 'id')
await editRow(bs[1], 'val', '777'); await editRow(bs[5], 'val', '888')
await saveAll()
onlyThese('edits inside a filter', 'spydb_ui_big', 'id', bigBefore, [bs[1], bs[5]])
bigBefore = tableSnap('spydb_ui_big', 'id')
await click(numOf(bs[2])); await clickWith(numOf(bs[3]), SHIFT)
await deleteSelected(2)
onlyThese('a delete inside a filter', 'spydb_ui_big', 'id', bigBefore, [bs[2], bs[3]])
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`)
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '1'`)

// No primary key, identical rows: the one picked goes, the others stay; an edit changes one.
await openTable('spydb_ui_nokey')
const nokey = () => sql(`select string_agg(status || n, ',' order by status, n) from spydb_ui_nokey`)
check('3 identical a|1 rows to start', nokey() === 'a1,a1,a1,b2,b2,c3', nokey())
const nokeyRows = () => evaluate(`[...__t.grid().querySelectorAll('tbody tr')].map((tr) => tr.querySelector('td[data-col="0"]').innerText + tr.querySelector('td[data-col="1"]').innerText)`)
const aRows = (await nokeyRows()).map((t, i) => [t, i]).filter(([t]) => t === 'a1').map(([, i]) => i)
await click(`__t.grid().querySelectorAll('tbody tr')[${aRows[1]}].querySelector('td.grid-rownum')`)
await deleteSelected(1)
check('delete one of three identical rows: two remain', nokey() === 'a1,a1,b2,b2,c3', nokey())
const aRows2 = (await nokeyRows()).map((t, i) => [t, i]).filter(([t]) => t === 'a1').map(([, i]) => i)
await dblclick(`__t.grid().querySelectorAll('tbody tr')[${aRows2[0]}].children[__t.col('n')]`); await key('a', MOD); await type('9'); await key('Enter')
await saveAll()
check('edit one of two identical rows: one changes', nokey() === 'a1,a9,b2,b2,c3', nokey())

// A two-column key: the dialog names both parts; only that row goes or changes.
await openTable('spydb_ui_pair')
const pairs = () => sql(`select string_agg(a::text || b::text || ':' || note, ',' order by a, b) from spydb_ui_pair`)
const pairRow = (a, b) => `[...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]').innerText === '${a}' && tr.querySelector('td[data-col="1"]').innerText === '${b}')`
await rightClick(`${pairRow(1, 2)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`)
check('the dialog names a = 1, b = 2', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('a = 1, b = 2')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 1')`)
check('only (1,2) went; (1,1) and (1,3) with the same a stay', pairs() === '11:n11,13:n13,21:n21,22:n22,23:n23,31:n31,32:n32,33:n33', pairs())
await dblclick(`${pairRow(1, 3)}.children[__t.col('note')]`); await key('a', MOD); await type('changed'); await key('Enter')
await saveAll()
check('edit (1,3): only it', pairs() === '11:n11,13:changed,21:n21,22:n22,23:n23,31:n31,32:n32,33:n33', pairs())

// Conflicts among several: one row changed behind the grid's back refuses the whole save, and the whole delete.
await openTable('spydb_ui_test')
await editRow('1', 'name', 'mine 1'); await editRow('2', 'name', 'mine 2')
sql(`update spydb_ui_test set name = 'theirs' where id = 2`)
before = snapshot()
await saveAll()
check('a save of 2 where 1 changed meanwhile is refused, naming it', await waitFor(`__t.bar().includes('2 unsaved changes') && __t.pane().querySelector('.changes-error')?.innerText.includes('id = 2')`), await evaluate(`__t.pane().querySelector('.changes-error')?.innerText`))
sameExcept(before, [], 'refused save: nothing written, not even row 1')
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"], .grid-pager .sidebar-icon-btn')`); await sleep(600)
await click(numOf('4')); await clickWith(numOf('5'), MOD)
sql(`update spydb_ui_test set n = 999 where id = 5`)
await rightClick(numOf('5'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete 2'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
before = snapshot()
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('a delete of 2 where 1 changed meanwhile is refused, naming the column', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('changed by someone else') && document.querySelector('.delete-rows')?.innerText.includes('(n)')`), await dialogText())
await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`)
sameExcept(before, [], 'refused delete: nothing deleted')
check('both rows still there', sql(`select count(*) from spydb_ui_test where id in (4, 5)`) === '2', null)
await click(`__t.pane().querySelector('.grid-pager .sidebar-icon-btn')`); await sleep(600)

// The JSON view of 2 rows: change one value in each, Apply, save: exactly those 2.
await click(numOf('1')); await clickWith(numOf('7'), MOD)
await rightClick(numOf('7'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.startsWith('View 2 rows as JSON'))`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const two = JSON.parse(await evaluate(`document.querySelector('.json-modal .cm-content').cmTile.view.state.doc.toString()`))
two[0].n = 1111; two[1].n = 7777
await evaluate(`(() => { const v = document.querySelector('.json-modal .cm-content').cmTile.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(JSON.stringify(two, null, 2))} } }) })()`)
await sleep(600)
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
await waitFor(`!document.querySelector('.json-modal')`)
check('the JSON view queued 2 changes in 2 rows', (await evaluate(`__t.bar()`)).includes('2 unsaved changes in 2 rows'), await evaluate(`__t.bar()`))
before = snapshot()
await saveAll()
sameExcept(before, [1, 7], 'JSON view of 2 rows saved')
check('…with the values typed', sql(`select string_agg(n::text, ',' order by id) from spydb_ui_test where id in (1, 7)`) === '1111,7777', null)

// Foreign keys: a parent still pointed at can't go (Postgres refuses; nothing changes); one no longer pointed at can.
await openTable('spydb_ui_parent')
const parentNow = () => tableSnap('spydb_ui_parent', 'id')
let parentSnap = parentNow()
await rightClick(numOf('1'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('deleting a parent that rows point at is refused by Postgres, shown in the dialog', await waitFor(`/foreign key|still referenced|violates/i.test(document.querySelector('.delete-rows')?.innerText ?? '')`), await dialogText())
await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`)
onlyThese('refused: the parent table is untouched', 'spydb_ui_parent', 'id', parentSnap, [])
parentSnap = parentNow()
await rightClick(numOf('6'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 1')`)
onlyThese('a parent nothing points at any more goes', 'spydb_ui_parent', 'id', parentSnap, [6])

// ===== Cell ranges and tab dragging: drag down a column (or Shift+↓); Backspace sets every cell to NULL, a paste fills them, ⌘C copies them; only those cells change. =====
await openTable('spydb_ui_test')
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"]')`); await sleep(600)
await evaluate(CAPTURE_COPIES) // what ⌘C copies lands in window.__copied
const paste = async (text) => { await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(text)}); document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`); await sleep(300) }
const inRange = () => evaluate(`__t.grid().querySelectorAll('td.cell-in-range').length`)
const changed = () => evaluate(`__t.grid().querySelectorAll('td.cell-changed').length`)
const toast = () => evaluate(`document.querySelector('.copy-toast')?.innerText ?? ''`)
const cellAt = (row, name) => `__t.grid().querySelectorAll('tbody tr')[${row}].children[__t.col('${name}')]`
const [r1, r2, r3, r4] = await idsShown()
check('spydb_ui_test reloaded: 13 rows', (await idsShown()).length === 13, await idsShown())
await p.drag(cell(r1, 'n'), cell(r3, 'n'))
check('dragging down 3 cells of n: the first is selected, the 2 below are in the range', (await inRange()) === 2 && await evaluate(`${cell(r1, 'n')}.classList.contains('cell-selected') && ${cell(r2, 'n')}.classList.contains('cell-in-range') && ${cell(r3, 'n')}.classList.contains('cell-in-range')`), await inRange())
check('…and no text got selected on the way', (await evaluate(`window.getSelection().toString()`)) === '', await evaluate(`window.getSelection().toString()`))
before = snapshot()
await key('Backspace')
check('Backspace sets the 3 cells to NULL, unsaved', (await toast()) === '3 cells set to NULL (unsaved)' && (await changed()) === 3 && (await evaluate(`${cell(r2, 'n')}.innerText`)) === 'NULL' && (await evaluate(`__t.bar()`)).includes('3 unsaved'), [await toast(), await changed(), await evaluate(`__t.bar()`)])
sameExcept(before, [], 'nothing is written until saved')
await saveAll()
sameExcept(before, [r1, r2, r3], '3 cells NULL, saved')
check('…n is NULL in exactly those rows', trueIds('n is null') === [r1, r2, r3].join(','), trueIds('n is null'))
// A paste fills the range: one value into all 4 cells.
await p.drag(cell(r1, 'n'), cell(r4, 'n'))
await paste('42')
check('pasting 42 into a range of 4 fills all 4, unsaved', (await toast()) === 'Pasted into 4 cells (unsaved)' && (await changed()) === 4 && (await evaluate(`${cell(r4, 'n')}.innerText`)) === '42', [await toast(), await changed()])
before = snapshot()
await saveAll()
sameExcept(before, [r1, r2, r3, r4], 'pasted into 4 cells, saved')
check('…n = 42 in exactly those rows', trueIds('n = 42') === [r1, r2, r3, r4].join(','), trueIds('n = 42'))
// Shift+↓ grows the range from the keyboard; 3 pasted lines go cell by cell.
await click(cell(r1, 'name')); await key('ArrowDown', SHIFT); await key('ArrowDown', SHIFT)
check('Shift+↓ twice: a range of 3 cells', (await inRange()) === 2 && await evaluate(`${cell(r3, 'name')}.classList.contains('cell-in-range')`), await inRange())
await paste('first\nsecond\nthird\n')
const names3 = () => evaluate(`[${cell(r1, 'name')}, ${cell(r2, 'name')}, ${cell(r3, 'name')}].map((c) => c.innerText).join('|')`)
check('3 pasted lines land in the 3 cells, in order', (await changed()) === 3 && (await names3()) === 'first|second|third', [await changed(), await names3()])
before = snapshot()
await saveAll()
sameExcept(before, [r1, r2, r3], '3 pasted lines, saved')
check('…the names in Postgres', sql(`select string_agg(name, ',' order by id) from spydb_ui_test where id in (${r1}, ${r2}, ${r3})`) === 'first,second,third', null)
// ⌘C copies the range as lines of tab-separated values; Esc lets go of it.
await p.drag(cell(r1, 'name'), cell(r2, 'n'))
await key('c', MOD)
check('⌘C copies a 2×2 range as tab-separated lines', (await toast()) === 'Copied 4 cells' && (await evaluate(`window.__copied`)) === 'first\t42\nsecond\t42', [await toast(), await evaluate(`window.__copied`)])
await key('Escape')
check('Esc clears the range, the cell stays selected', (await inRange()) === 0 && (await evaluate(`__t.grid().querySelectorAll('td.cell-selected').length`)) === 1, null)
// NULL into the key column: Postgres refuses, and nothing at all is written.
await p.drag(cellAt(0, 'id'), cellAt(1, 'id')); await key('Backspace')
check('2 id cells set to NULL, unsaved', (await changed()) === 2 && (await evaluate(`${cellAt(0, 'id')}.innerText`)) === 'NULL', await changed())
before = snapshot()
await saveAll()
check('NULL in the primary key: refused by Postgres', await waitFor(`/null value|not-null|violates/i.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`), await evaluate(`__t.pane().querySelector('.changes-error')?.innerText`))
sameExcept(before, [], 'refused: nothing written')
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
check('Discard: the ids are back', (await changed()) === 0 && (await evaluate(`${cellAt(0, 'id')}.innerText`)) === String(r1), await evaluate(`${cellAt(0, 'id')}.innerText`))

// Tabs drag into another order, which stays when switching tabs.
const tabTitles = () => evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`)
const tabOrder = async (expected) => { await waitFor(`JSON.stringify([...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)) === ${JSON.stringify(JSON.stringify(expected))}`, 3000); return JSON.stringify(await tabTitles()) === JSON.stringify(expected) }
const tabOf = (title) => `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === '${title}')`
const titles = await tabTitles()
const others = titles.filter((t) => t !== 'spydb_ui_test')
check('several tabs are open', titles.length >= 4 && titles.includes('spydb_ui_test'), titles)
await p.drag(tabOf('spydb_ui_test'), `document.querySelectorAll('.tabbar .tab')[${titles.length - 1}]`, { dx: 20 })
check('dragging spydb_ui_test past the last tab puts it last', await tabOrder([...others, 'spydb_ui_test']), await tabTitles())
await click(tabOf(others[0])); await sleep(300)
await click(tabOf('spydb_ui_test')); await evaluate(helpers)
check('…its rows are still there after switching away and back', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test'`) && (await idsShown()).length === 13, await idsShown())
check('the order stays after switching tabs', await tabOrder([...others, 'spydb_ui_test']), await tabTitles())
await p.drag(tabOf('spydb_ui_test'), `document.querySelector('.tabbar .tab')`, { dx: -20 })
check('dragged before the first tab: first', await tabOrder(['spydb_ui_test', ...others]), await tabTitles())
await shot(`${shots}/p9-range.png`)

// Query results: 3 rows edited in a SELECT's results save to exactly those rows; a JOIN's results are read-only.
await key('t', MOD)
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query')`)
await evaluate(helpers)
await click(`__t.pane().querySelector('.cm-content')`); await type('SELECT id, name, n FROM spydb_ui_test ORDER BY id'); await key('Enter', MOD)
await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 13`)
before = snapshot()
for (const id of ['1', '8', '20']) { await dblclick(cell(id, 'name')); await key('a', MOD); await type(`result ${id}`); await key('Enter') }
await saveAll()
sameExcept(before, [1, 8, 20], 'three result rows saved')
check('…with their values', sql(`select string_agg(name, ',' order by id) from spydb_ui_test where id in (1, 8, 20)`) === 'result 1,result 8,result 20', null)
await click(`__t.pane().querySelector('.cm-content')`); await key('a', MOD); await type('SELECT t.id, t.name, p.label FROM spydb_ui_test t JOIN spydb_ui_parent p ON p.id = t.parent_id ORDER BY t.id'); await key('Enter', MOD)
await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 13`)
check('a JOIN’s results are read-only, with the reason', await waitFor(`__t.pane().innerText.includes('read-only') || __t.pane().innerText.includes('Read-only')`), null)
await p.drag(cellAt(0, 'name'), cellAt(2, 'name'))
await key('Backspace')
check('Backspace on a range in read-only results changes nothing', (await toast()) === 'These columns can’t be edited' && (await changed()) === 0, [await toast(), await changed()])
check('the other tables ended as they should', sql('select count(*) from spydb_ui_big') === '245' && nokey() === 'a1,a9,b2,b2,c3', [sql('select count(*) from spydb_ui_big'), nokey()])

// ===== Rows load on as you scroll (↓ on the last row too), a filter's column comes first, cells pick as cells, never as text =====
await openTable('spydb_ui_big')
const bigRows = Number(sql('select count(*) from spydb_ui_big'))
const shownRows = () => evaluate(`__t.grid().querySelectorAll('tbody tr').length`)
const pickedCell = () => evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell ?? null`)
const toBottom = () => evaluate(`__t.grid().scrollTop = __t.grid().scrollHeight`)
const status = () => evaluate(`__t.pane().querySelector('.grid-status').innerText`)
check('spydb_ui_big: the first 100 rows', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 100`), await shownRows())
await click(cellAt(60, 'grp'))
const picked = await pickedCell()
await toBottom()
check('scrolled to the bottom: the next 100 load on under them, rows 1–200', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 200 && __t.pane().querySelector('.grid-status').innerText.includes('rows 1–200')`), [await shownRows(), await status()])
check('…and the selected cell stayed selected', (await pickedCell()) === picked, [picked, await pickedCell()])
await toBottom()
check(`…and again, to the last of the ${bigRows}`, await waitFor(`__t.grid().querySelectorAll('tbody tr').length === ${bigRows}`), await shownRows())
await toBottom(); await sleep(600)
check('at the end nothing more is asked for', (await shownRows()) === bigRows, await shownRows())
await click(`__t.pane().querySelector('.grid-pager [aria-label="Next page"]')`)
check('the next page: rows 101–200, one page again', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 100 && __t.pane().querySelector('.grid-status').innerText.includes('rows 101–200')`), await status())
await click(cellAt(80, 'grp'))
for (let i = 0; i < 19; i++) await key('ArrowDown')
check(`↓ down to the last row loads the next page on: rows 101–${bigRows}, the cell still selected`, await waitFor(`__t.grid().querySelectorAll('tbody tr').length === ${bigRows - 100}`) && (await pickedCell()) === (await evaluate(`${cellAt(99, 'grp')}.dataset.cell`)), [await shownRows(), await pickedCell()])
await key('ArrowDown')
check('…and the next ↓ moves into them', (await pickedCell()) === (await evaluate(`${cellAt(100, 'grp')}.dataset.cell`)), await pickedCell())
// A filter's column comes first, so what was searched for is in view; Clear puts the columns back.
await openTable('spydb_ui_test')
await setFilter(0, 'n', 'gte', '100'); await apply()
check('a filter on n: n is the first column shown', await waitFor(`!__t.pane().querySelector('.grid-wrap.loading') && __t.col('n') === 1`), await evaluate(`[...__t.grid().querySelectorAll('thead th')].map((th) => th.querySelector('.grid-col-name')?.innerText)`))
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.includes('Clear'))`)
check('Clear: id first again', await waitFor(`!__t.pane().querySelector('.grid-wrap.loading') && __t.col('id') === 1`), await evaluate(`__t.col('id')`))
// A cell goes NULL from its right-click menu, or with Backspace on it; the editor itself shows no NULL.
await rightClick(cellAt(1, 'name'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Set to NULL')`)
check('Set to NULL from the menu: the cell is NULL, unsaved', await waitFor(`${cellAt(1, 'name')}.classList.contains('cell-changed') && ${cellAt(1, 'name')}.innerText === 'NULL' && __t.bar().includes('1 unsaved change')`), [await evaluate(`${cellAt(1, 'name')}.innerText`), await evaluate(`__t.bar()`)])
await click(cellAt(2, 'n')); await key('Backspace')
check('Backspace on a selected cell: NULL too, 2 unsaved', await waitFor(`${cellAt(2, 'n')}.innerText === 'NULL' && __t.bar().includes('2 unsaved changes')`), [await evaluate(`${cellAt(2, 'n')}.innerText`), await evaluate(`__t.bar()`)])
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await waitFor(`!__t.bar()`)
await dblclick(cellAt(1, 'name'))
check('the editor has no NULL button', await waitFor(`document.querySelector('.cell-editor input')`) && (await evaluate(`[...document.querySelectorAll('.cell-editor button')].filter((b) => b.innerText === 'NULL').length`)) === 0, await evaluate(`[...document.querySelectorAll('.cell-editor button')].map((b) => b.innerText)`))
await key('Escape')
// Rows are picked by their numbers only: ⌘-click or Shift-click on a cell picks cells; a right-click picks nothing, its menu acts on the row under it.
await click(cellAt(3, 'name'))
await clickWith(cellAt(5, 'name'), MOD)
check('⌘-click on a cell: that cell, no row', (await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`)) === 0 && (await pickedCell()) === (await evaluate(`${cellAt(5, 'name')}.dataset.cell`)), [await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`), await pickedCell()])
await clickWith(cellAt(7, 'name'), SHIFT)
check('Shift-click on a cell: a range of cells, no row', (await evaluate(`__t.grid().querySelectorAll('td.cell-in-range').length`)) === 2 && (await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`)) === 0, [await evaluate(`__t.grid().querySelectorAll('td.cell-in-range').length`), await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`)])
await key('Escape')
await rightClick(cellAt(9, 'name'))
check('a right-click on a cell: the menu is for that one row, and no row gets picked', await waitFor(`document.querySelector('.row-menu')`) && (await evaluate(`document.querySelector('.row-menu')?.innerText.includes('Copy 1 row as')`)) && (await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`)) === 0, [await evaluate(`document.querySelector('.row-menu')?.innerText.split('\\n')[0]`), await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`)])
await key('Escape')
await click(`__t.grid().querySelectorAll('tbody tr')[2].querySelector('td.grid-rownum')`)
await clickWith(`__t.grid().querySelectorAll('tbody tr')[4].querySelector('td.grid-rownum')`, MOD)
check('clicks on the numbers pick rows: 2 picked', await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length === 2`), await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`))
await rightClick(`__t.grid().querySelectorAll('tbody tr')[4].querySelector('td.grid-rownum')`)
check('a right-click inside the picked rows: the menu is for both', await waitFor(`document.querySelector('.row-menu')?.innerText.includes('Copy 2 rows as')`), await evaluate(`document.querySelector('.row-menu')?.innerText.split('\\n')[0]`))
await key('Escape')
await key('Escape')
// Dragging over cells picks a range of cells: no text gets selected, no row.
await p.drag(cellAt(0, 'name'), cellAt(2, 'name'))
check('a drag over cells picks the cells, not their text, and no row', (await evaluate(`__t.grid().querySelectorAll('td.cell-in-range').length`)) >= 2 && (await evaluate(`window.getSelection().toString()`)) === '' && (await evaluate(`__t.grid().querySelectorAll('tr.row-selected').length`)) === 0 && (await evaluate(`getComputedStyle(${cellAt(0, 'name')}).userSelect`)) === 'none',
  [await evaluate(`__t.grid().querySelectorAll('td.cell-in-range').length`), await evaluate(`window.getSelection().toString()`), await evaluate(`getComputedStyle(${cellAt(0, 'name')}).userSelect`)])
await key('Escape')

// ===== Find in the grid (⌘F / Ctrl+F): cells and column names match, Enter steps through them, the grid scrolls to each (sideways too); the tab bar scrolls to the tab opened or picked =====
await openTable('spydb_ui_test')
const findBox = () => evaluate(`(() => { const f = document.querySelector('.grid-find'); return f ? { open: true, count: f.querySelector('.grid-find-count').innerText, focused: document.activeElement === f.querySelector('input') } : { open: false } })()`)
const selectedCell = () => evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell ?? null`)
const cellId = (js) => evaluate(`(${js})?.dataset.cell ?? null`)
const colInView = (name) => evaluate(`(() => { const th = __t.grid().querySelectorAll('thead th')[__t.col('${name}')]; const w = __t.grid().getBoundingClientRect(), r = th.getBoundingClientRect(); return r.left >= w.left - 1 && r.right <= w.right + 1 })()`)
const retype = async (text) => { await evaluate(`document.querySelector('.grid-find input').select()`); await type(text) }
await click(cellAt(0, 'id'))
await key('f', MOD)
check('⌘F opens the find box with its input focused', await waitFor(`document.querySelector('.grid-find input') === document.activeElement`), await findBox())
// Whatever row 7's name is by now (earlier steps renamed some): every cell with that text counts, the first (by row, then column) is selected.
const probe = await evaluate(`${cellAt(6, 'name')}.innerText`)
const probeCells = await evaluate(`(() => { const q = ${JSON.stringify(probe)}.toLowerCase(); const at = (td) => td.dataset.cell.split('-').map(Number); return [...__t.grid().querySelectorAll('tbody td[data-cell]')].filter((td) => td.innerText.toLowerCase().includes(q)).sort((a, b) => at(a)[0] - at(b)[0] || at(a)[1] - at(b)[1]).map((td) => td.dataset.cell) })()`)
await type(probe)
check(`"${probe}": ${probeCells.length} found, the first selected`, probeCells.length > 0 && await waitFor(`document.querySelector('.grid-find-count')?.innerText === '1 of ${probeCells.length}'`) && (await selectedCell()) === probeCells[0], [await findBox(), probeCells, await selectedCell()])
check('…and exactly those cells are marked as found', (await evaluate(`__t.grid().querySelectorAll('td.cell-found').length`)) === probeCells.length, await evaluate(`__t.grid().querySelectorAll('td.cell-found').length`))
check('the last column starts off screen (the table is wider than the pane)', !(await colInView('wide4')) && (await evaluate(`__t.grid().scrollLeft`)) === 0, [await colInView('wide4'), await evaluate(`__t.grid().scrollLeft`)])
await retype('wide4')
check('a column name finds the column: the grid scrolls sideways to it and its top cell is selected', await waitFor(`document.querySelector('.grid-find-count')?.innerText === '1 of 1' && __t.grid().scrollLeft > 0`) && (await colInView('wide4')) && (await selectedCell()) === (await cellId(cellAt(0, 'wide4'))), [await findBox(), await colInView('wide4'), await selectedCell()])
await retype('1')
check('"1": many matches, the first current', await waitFor(`/^1 of \\d+$/.test(document.querySelector('.grid-find-count')?.innerText ?? '') && parseInt(document.querySelector('.grid-find-count').innerText.split(' of ')[1]) > 10`), await findBox())
const first1 = await selectedCell()
await key('Enter')
check('Enter: the next match is selected', await waitFor(`document.querySelector('.grid-find-count')?.innerText.startsWith('2 of ')`) && (await selectedCell()) !== first1, [await findBox(), first1, await selectedCell()])
await key('Enter', SHIFT)
check('Shift+Enter: back to the first', await waitFor(`document.querySelector('.grid-find-count')?.innerText.startsWith('1 of ')`) && (await selectedCell()) === first1, [await findBox(), await selectedCell()])
await retype('qqqq')
check('nothing matching says No matches', await waitFor(`document.querySelector('.grid-find-count')?.innerText === 'No matches'`) && (await evaluate(`__t.grid().querySelectorAll('td.cell-found').length`)) === 0, await findBox())
await key('Escape')
check('Esc closes it and the grid has focus again', await waitFor(`!document.querySelector('.grid-find') && document.activeElement === __t.grid()`), [await findBox(), await evaluate(`document.activeElement?.className`)])
await evaluate(`document.activeElement.blur()`)
await key('f', MOD)
check('⌘F with nothing in the tab focused still opens it', await waitFor(`document.querySelector('.grid-find input') === document.activeElement`), await findBox())
await key('Escape')
// The tab bar: 12 query tabs opened with ⌘T overflow it; it scrolls to the one just opened, and back to the first when that is picked.
const barState = () => evaluate(`(() => { const bar = document.querySelector('.tabbar'); const t = bar.querySelector('.tab.active').getBoundingClientRect(); const b = bar.getBoundingClientRect(); return { overflow: bar.scrollWidth > bar.clientWidth, scrolled: bar.scrollLeft > 0, visible: t.left >= b.left - 1 && t.right <= b.right + 1, title: bar.querySelector('.tab.active .tab-title').innerText } })()`)
let tabCount = await evaluate(`document.querySelectorAll('.tabbar .tab').length`)
for (let i = 0; i < 12; i++) {
  await evaluate(`document.activeElement.blur()`)
  await key('t', MOD)
  await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${tabCount + 1}`)
  tabCount++
}
check('12 tabs opened with ⌘T: the bar overflows, scrolled to the last one, which is in view', await waitFor(`(() => { const bar = document.querySelector('.tabbar'); const t = bar.querySelector('.tab.active').getBoundingClientRect(); const b = bar.getBoundingClientRect(); return bar.scrollWidth > bar.clientWidth && bar.scrollLeft > 0 && t.left >= b.left - 1 && t.right <= b.right + 1 })()`), await barState())
await evaluate(`(() => { const first = document.querySelector('.tabbar .tab'); first.focus({ preventScroll: true }); first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })()`)
check('picking the first tab scrolls the bar back to it', await waitFor(`(() => { const bar = document.querySelector('.tabbar'); const first = bar.querySelector('.tab'); const b = bar.getBoundingClientRect(), t = first.getBoundingClientRect(); return first.classList.contains('active') && bar.scrollLeft === 0 && t.left >= b.left - 1 && t.right <= b.right + 1 })()`), await barState())

// ===== New table: the form on the left, the SQL on the right, in step both ways =====
await click(`document.querySelector('.sidebar-header [aria-label="New table"]')`)
await waitFor(`document.querySelector('.create-table')`)
const ct = (sel) => `document.querySelector('.create-table ${sel}')`
const ctRow = (i, field) => `document.querySelectorAll('.create-table .ct-columns tbody tr')[${i}].querySelector('[data-field="${field}"]')`
// The SQL pane is a CodeMirror editor: its text comes through the view (innerText would have the gutter's line numbers in it).
const ctView = `document.querySelector('.create-table .ct-sql .cm-content')?.cmTile.view`
const ctSqlJs = `(${ctView}?.state.doc.toString() ?? '')`
const ctSql = () => evaluate(ctSqlJs)
const ctSqlHas = (...parts) => waitFor(`(() => { const t = ${ctSqlJs}; return ${JSON.stringify(parts)}.every((w) => t.includes(w)) })()`)
const ctFooter = () => evaluate(`document.querySelector('.create-table .ct-footer-note')?.innerText ?? ''`)
const ctDisabled = () => evaluate(`document.querySelector('.create-table .ct-create').disabled`)
// Puts text in the SQL pane the way the JSON editor tests do: through the editor's own dispatch (a user edit, so the form follows).
const ctSetSql = (text) => evaluate(`(() => { const v = ${ctView}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(text)} } }) })()`)
await setValue(ct('[aria-label="Table name"]'), 'spydb_ui_made')
check('a new table starts with an id: bigint, key, identity by default', await ctSqlHas('"id" bigint GENERATED BY DEFAULT AS IDENTITY', 'PRIMARY KEY ("id")'), await ctSql())
await click(ct('.ct-add-column')); await setValue(ctRow(1, 'name'), 'name'); await setValue(ctRow(1, 'type'), 'text'); await click(ctRow(1, 'notNull')); await setValue(ctRow(1, 'default'), "'new'")
await click(ct('.ct-add-column')); await setValue(ctRow(2, 'name'), 'parent_id'); await setValue(ctRow(2, 'type'), 'integer'); await click(ctRow(2, 'notNull'))
check('the SQL follows as columns are typed', await ctSqlHas('"name" text NOT NULL DEFAULT ', "'new'", '"parent_id" integer NOT NULL'), await ctSql())
await click(ct('.ct-add-fk'))
check('a foreign key with nothing picked says what it needs, and Create table waits', await waitFor(`document.querySelector('.create-table .ct-footer-note')?.innerText.includes('pick the column') && document.querySelector('.create-table .ct-create').disabled`), await ctFooter())
check('…and the SQL pane keeps its last SQL meanwhile (no empty pane at each half-filled row)', (await ctSql()).includes('"parent_id" integer NOT NULL'), await ctSql())
await click(`[...document.querySelectorAll('.create-table .ct-fk .ct-chips.own .ct-chip')].find((b) => b.innerText === 'parent_id')`)
await setValue(ct('.ct-fk .ct-ref'), 'public.spydb_ui_parent')
check('pointing at spydb_ui_parent picks its key, id', await waitFor(`[...document.querySelectorAll('.create-table .ct-fk .ct-chips.ref .ct-chip.on')].map((b) => b.innerText).join() === 'id'`), await evaluate(`[...document.querySelectorAll('.create-table .ct-fk .ct-chips.ref .ct-chip')].map((b) => b.innerText + (b.classList.contains('on') ? '*' : ''))`))
await setValue(ct('.ct-fk [data-field="onDelete"]'), 'CASCADE')
await click(ct('.ct-add-unique'))
await click(`[...document.querySelectorAll('.create-table .ct-unique .ct-chip')].find((b) => b.innerText === 'parent_id')`)
await click(`[...document.querySelectorAll('.create-table .ct-unique .ct-chip')].find((b) => b.innerText === 'name')`)
await click(ct('.ct-add-check')); await setValue(ct('.ct-check .input'), "name <> ''")
await setValue(ct('[aria-label="Comment"]'), 'made by the test')
check('the SQL has the lot', await ctSqlHas('FOREIGN KEY ("parent_id") REFERENCES "public"."spydb_ui_parent" ("id") ON DELETE CASCADE', 'UNIQUE ("parent_id", "name")', "CHECK (name <> '')", 'COMMENT ON TABLE "public"."spydb_ui_made" IS ', "'made by the test'"), await ctSql())
await shot(`${shots}/p10-new-table-panes.png`)
check('two panes side by side: the form on the left scrolls on its own, the SQL on the right with line numbers', await evaluate(`(() => { const form = document.querySelector('.create-table .ct-form'); const f = form.getBoundingClientRect(); const s = document.querySelector('.create-table .ct-sql-pane').getBoundingClientRect(); return f.right <= s.left + 1 && s.width > 300 && getComputedStyle(form).overflowY === 'auto' && !!document.querySelector('.create-table .ct-sql .cm-lineNumbers') })()`), null)
// SQL → form: a column and a unique typed into the SQL, as a person writes them (unquoted, lower-case), reach the form; the SQL text stays as typed.
const written = await ctSql()
const edited = written
  .replace('"parent_id" integer NOT NULL,', '"parent_id" integer NOT NULL,\n  qty integer not null default 1 check (qty > 0),')
  .replace('UNIQUE ("parent_id", "name"),', 'UNIQUE ("parent_id", "name"),\n  unique (name, qty),')
check('(the SQL has the lines the test edits)', edited.includes('unique (name, qty)') && edited.includes('qty integer not null'), written)
await ctSetSql(edited)
check('a column typed in the SQL shows in the form with its name, type, not null, default and check', await waitFor(`(() => { const r = document.querySelectorAll('.create-table .ct-columns tbody tr')[3]; if (!r) return false; const f = (n) => r.querySelector('[data-field="' + n + '"]'); return f('name').value === 'qty' && f('type').value === 'integer' && f('notNull').checked && f('default').value === '1' && f('check').value === 'qty > 0' })()`),
  await evaluate(`[...document.querySelectorAll('.create-table .ct-columns tbody tr')].map((r) => r.querySelector('[data-field="name"]').value)`))
check('…and the unique typed in the SQL is a second unique with name and qty picked', await waitFor(`(() => { const u = document.querySelectorAll('.create-table .ct-unique')[1]; return !!u && [...u.querySelectorAll('.ct-chip.on')].map((b) => b.innerText).join() === 'name,qty' })()`),
  await evaluate(`[...document.querySelectorAll('.create-table .ct-unique')].map((u) => [...u.querySelectorAll('.ct-chip.on')].map((b) => b.innerText).join())`))
check('the foreign key read from the SQL keeps its table and column', await waitFor(`document.querySelector('.create-table .ct-fk .ct-ref')?.value === 'public.spydb_ui_parent' && [...document.querySelectorAll('.create-table .ct-fk .ct-chips.ref .ct-chip.on')].map((b) => b.innerText).join() === 'id'`), await evaluate(`document.querySelector('.create-table .ct-fk')?.innerText`))
await sleep(600)
check('the SQL stays as typed: nothing rewritten under the cursor', (await ctSql()) === edited, await ctSql())
check('Create table is enabled: the SQL reads and the form has all it needs', !(await ctDisabled()), await ctFooter())
// Form → SQL: a change in the form writes the SQL again, as SpyDB writes it.
await setValue(ctRow(3, 'type'), 'bigint')
check('a form edit writes the SQL again, with the change', await ctSqlHas('"qty" bigint NOT NULL DEFAULT 1 CHECK (qty > 0)', 'UNIQUE ("name", "qty")'), await ctSql())
const good = await ctSql()
// Broken SQL, typed: Create table waits, and the footer says what and where.
await click(ct('.ct-sql .cm-content')); await key('a', MOD); await type('CREATE TABLE "public"."spydb_ui_made" ("id" bigint, "name" text DEFAULT')
check('half-typed SQL: Create table is disabled and the footer says what is expected, with the line and column', await waitFor(`(() => { const f = document.querySelector('.create-table .ct-footer-note')?.innerText ?? ''; return /Expected .*Line 1, column \\d+/.test(f) && document.querySelector('.create-table .ct-create').disabled })()`), await ctFooter())
// Esc in the SQL pane closes its suggestions, not the dialog.
await type(' NU')
check('typing in the SQL pane suggests SQL words', await waitFor(`document.querySelector('.create-table .cm-tooltip-autocomplete')`), null)
await key('Escape')
check('Esc closes the suggestions, and the dialog stays open', await waitFor(`!document.querySelector('.cm-tooltip-autocomplete') && !!document.querySelector('.create-table')`),
  await evaluate(`({ suggestions: !!document.querySelector('.cm-tooltip-autocomplete'), dialog: !!document.querySelector('.create-table') })`))
await ctSetSql(good.replace("\"name\" text NOT NULL DEFAULT 'new',", '"name" text NOT NULL DEFAULT ,'))
check('a problem on a later line names that line', await waitFor(`/Expected .*Line 3, column \\d+/.test(document.querySelector('.create-table .ct-footer-note')?.innerText ?? '')`), await ctFooter())
check('…said once, in the footer', await evaluate(`document.querySelector('.create-table').innerText.split('Line 3, column').length === 2`), await evaluate(`document.querySelector('.create-table').innerText`))
check('long lines wrap in the SQL pane: no scroll to the side', await evaluate(`(() => { const s = document.querySelector('.create-table .ct-sql .cm-scroller'); return s.scrollWidth <= s.clientWidth + 1 })()`), await evaluate(`(() => { const s = document.querySelector('.create-table .ct-sql .cm-scroller'); return [s.scrollWidth, s.clientWidth] })()`))
await shot(`${shots}/p11-new-table-sql-problem.png`)
await ctSetSql(good.replace('\n);', '\n) INHERITS (x);'))
check('INHERITS: the message names it, Create table stays disabled', await waitFor(`(document.querySelector('.create-table .ct-footer-note')?.innerText ?? '').includes('INHERITS') && document.querySelector('.create-table .ct-create').disabled`), await ctFooter())
check('…and the form kept its last good state', await evaluate(`document.querySelectorAll('.create-table .ct-columns tbody tr').length === 4 && ${ctRow(3, 'type')}.value === 'bigint'`), await evaluate(`[...document.querySelectorAll('.create-table .ct-columns tbody tr')].map((r) => r.querySelector('[data-field="type"]').value)`))
await ctSetSql(good)
check('the SQL put right: Create table is back', await waitFor(`!document.querySelector('.create-table .ct-create').disabled`), await ctFooter())
await click(ct('.ct-create'))
check('Create table: the dialog closes and the new table opens in a tab', await waitFor(`!document.querySelector('.create-table') && document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_made'`), await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`))
check('…and the sidebar lists it', await waitFor(`[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes('spydb_ui_made'))`), null)
const madeCons = sql(`select string_agg(pg_get_constraintdef(oid), ' | ' order by contype, conname) from pg_constraint where conrelid = 'public.spydb_ui_made'::regclass`)
check('Postgres has the key, the foreign key with ON DELETE CASCADE, both uniques and the checks', ['PRIMARY KEY (id)', 'FOREIGN KEY (parent_id) REFERENCES spydb_ui_parent(id) ON DELETE CASCADE', 'UNIQUE (parent_id, name)', 'UNIQUE (name, qty)', "CHECK ((qty > 0))", "CHECK ((name <> ''::text))"].every((w) => madeCons.includes(w)), madeCons)
check('…the identity, NOT NULL, the defaults and the comment', sql(`select attidentity from pg_attribute where attrelid = 'public.spydb_ui_made'::regclass and attname = 'id'`) === 'd' && sql(`select attnotnull from pg_attribute where attrelid = 'public.spydb_ui_made'::regclass and attname = 'name'`) === 't' && sql(`select column_default from information_schema.columns where table_name = 'spydb_ui_made' and column_name = 'name'`) === "'new'::text" && sql(`select obj_description('public.spydb_ui_made'::regclass, 'pg_class')`) === 'made by the test', [sql(`select attidentity from pg_attribute where attrelid = 'public.spydb_ui_made'::regclass and attname = 'id'`), sql(`select obj_description('public.spydb_ui_made'::regclass, 'pg_class')`)])
const qtyMade = sql(`select data_type || ' ' || is_nullable || ' ' || column_default from information_schema.columns where table_name = 'spydb_ui_made' and column_name = 'qty'`)
check('…and the column typed in the SQL: bigint, NOT NULL, default 1', qtyMade === 'bigint NO 1', qtyMade)
// Making it again fails with Postgres's message, and the dialog stays open.
// This time the SQL is written by hand: REFERENCES without a schema or columns
// points at public.spydb_ui_parent and its key, id, as in Postgres.
await click(`document.querySelector('.sidebar-header [aria-label="New table"]')`)
await waitFor(`document.querySelector('.create-table')`)
await ctSetSql('create table spydb_ui_made (\n  id int primary key,\n  parent int references spydb_ui_parent\n)')
check('REFERENCES spydb_ui_parent: the form points at public.spydb_ui_parent with its key, id, picked', await waitFor(`document.querySelector('.create-table .ct-fk .ct-ref')?.value === 'public.spydb_ui_parent' && [...document.querySelectorAll('.create-table .ct-fk .ct-chips.ref .ct-chip.on')].map((b) => b.innerText).join() === 'id' && [...document.querySelectorAll('.create-table .ct-fk .ct-chips.ref .ct-chip')].length === 2`),
  await evaluate(`document.querySelector('.create-table .ct-fk')?.innerText`))
check('…the name and the columns are in the form, and Create table is enabled', await waitFor(`${ct('[aria-label="Table name"]')}.value === 'spydb_ui_made' && document.querySelectorAll('.create-table .ct-columns tbody tr').length === 2 && !document.querySelector('.create-table .ct-create').disabled`), await ctFooter())
await click(ct('.ct-create'))
check('a table that exists: Postgres says so, nothing closes', await waitFor(`document.querySelector('.create-table .banner, .create-table [class*="banner"]')?.innerText.includes('already exists')`), await evaluate(`document.querySelector('.create-table')?.innerText.match(/already exists[^\\n]*/)?.[0]`))
await key('Escape')
await waitFor(`!document.querySelector('.create-table')`)

// ===== Columns stay as wide as their content; a connect keeps the connection in the sidebar by itself =====
await openTable('spydb_ui_pair')
check('three short columns stay short: the last ends well before the pane’s edge, the rest is filler', await evaluate(`(() => { const g = __t.grid(); const w = g.getBoundingClientRect(); const ths = [...g.querySelectorAll('thead th[data-col]')]; const last = ths[ths.length - 1].getBoundingClientRect(); return ths.length === 3 && last.width < 220 && last.right < w.right - 300 && !!g.querySelector('th.grid-filler') })()`),
  await evaluate(`[...__t.grid().querySelectorAll('thead th[data-col]')].map((th) => Math.round(th.getBoundingClientRect().width))`))
await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
const pgGroup = `[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'PostgreSQL connections')`
check('disconnected: the connection made at the start was kept, named after its database and host', await waitFor(`${pgGroup}?.innerText.includes('${pg.db} @ localhost')`), await evaluate(`${pgGroup}?.innerText`))
await evaluate(`[...${pgGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('${pg.db} @ localhost')).querySelector('.conn-delete').click()`)
await click(`[...${pgGroup}.querySelectorAll('.link-btn')].find((b) => b.innerText === 'Delete')`)
check('deleted: gone from the sidebar', await waitFor(`!${pgGroup}.innerText.includes('${pg.db} @ localhost')`), null)

check('no page errors', p.errors.length === 0, p.errors)
}
