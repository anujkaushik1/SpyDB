// Postgres end to end: connect, edit a cell, the JSON view, delete (with its
// check of what else goes), a query tab and an edit in its results. Only
// the table spydb_ui_test, which run.mjs makes (and drops) in the test
// database.
import { CAPTURE_COPIES, check, MOD, SHIFT, sleep } from './cdp.mjs'
import { postgresKept } from './kept.mjs'
import { appToast, editorText, importSqlFile, moreMenu, noToast, pick, sqlFiles, withBOM } from './files.mjs'
import { findValuePostgres } from './findvalue.mjs'
import { spawn } from 'node:child_process'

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
// Apply with the same filter reads the rows again (no ⌘R needed): a change made elsewhere shows.
await setFilter(0, 'id', 'eq', '1'); await apply(); await filterCase('id = 1 AND n > 0', `id = 1 and n > 0`)
sql(`update spydb_ui_test set name = 'renamed 1' where id = 1`)
await apply()
check('Apply again: the row shows the name changed behind SpyDB’s back', await waitFor(`__t.grid().querySelector('tbody tr')?.children[__t.col('name')]?.innerText === 'renamed 1'`), await evaluate(`__t.grid().querySelector('tbody tr')?.children[__t.col('name')]?.innerText`))
sql(`update spydb_ui_test set name = 'name 1' where id = 1`)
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
// The + after the last tab opens another query tab, with its editor; its × closes it again.
const firstQuery = await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`)
await click(`document.querySelector('.tabbar .tab-add')`)
check('the + after the tabs opens another query tab, with an editor', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query') && document.querySelector('.tab.active .tab-title')?.innerText !== ${JSON.stringify(firstQuery)} && document.querySelector('.tab-panel-query:not([hidden]) .cm-editor')`), await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`))
await click(`document.querySelector('.tab.active .tab-close')`)
await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === ${JSON.stringify(firstQuery)})`)
check('…closed again, the first query tab is back', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === ${JSON.stringify(firstQuery)}`), await evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`))
await click(`__t.pane().querySelector('.cm-content')`); await type('SELECT * FROM spydb_ui_test ORDER BY id'); await key('Enter', MOD)
check('results: 19 rows, editable', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 19`), null)
before = snapshot()
await dblclick(cell('7', 'name')); await key('a', MOD); await type('from results'); await key('Enter'); await key('s', MOD); await sleep(800)
check('result edit saved', sql(`select name from spydb_ui_test where id = 7`) === 'from results', sql(`select name from spydb_ui_test where id = 7`))
sameExcept(before, [7], 'query result edit')
check('…and the result shows it without rerunning', (await evaluate(`${cell('7', 'name')}?.innerText`)) === 'from results', null)
await shot(`${shots}/p1-query.png`)
// ===== Visual explain (⌘E, Postgres): the plan as steps with arrows. It runs on a separate connection in a READ ONLY
// transaction that is always rolled back; a statement that writes is only planned, never run. =====
{
const explained = () => evaluate(`(() => { const v = __t.pane().querySelector('.vx'); if (!v) return null
  return { verdict: v.querySelector('.vx-verdict')?.innerText ?? '', steps: [...v.querySelectorAll('.vx-node')].map((n) => n.querySelector('.vx-node-name').innerText),
    tones: [...v.querySelectorAll('.vx-node')].map((n) => [...n.classList].find((c) => c.startsWith('t-'))), stores: [...v.querySelectorAll('.vx-store-name')].map((e) => e.innerText),
    notes: [...v.querySelectorAll('.vx-note')].map((e) => e.innerText), notice: __t.pane().querySelector('.tab-notice')?.innerText ?? '' } })()`)
const sqlIs = async (text) => { await click(`__t.pane().querySelector('.cm-content')`); await key('a', MOD); await type(text) }
const explainState = () => sql(`select count(*) || ' ' || md5(string_agg(t::text, ',' order by id)) from spydb_ui_explain t`)
const before = explainState()
check('the query tab has a Visual explain button, and the hint names its key', await waitFor(`!!__t.pane().querySelector('.sql-explain') && __t.pane().querySelector('.sql-pane-hint')?.innerText.includes('visual explain')`),
  await evaluate(`__t.pane().querySelector('.sql-pane-hint')?.innerText`))
await sqlIs(`select * from spydb_ui_explain where user_id = 'u42'`)
await key('e', MOD)
check('⌘E on a lookup by an indexed column: the steps drawn, the index read green, the index above its step, the verdict says the index',
  await waitFor(`__t.pane().querySelector('.vx-verdict')?.innerText === 'Index used: spydb_ui_explain_user'`, 15000), await explained())
{ const e = await explained()
  check('…drawn inputs first: a Bitmap Index Scan into a Bitmap Heap Scan (or one Index Scan), the index and the table above them', JSON.stringify(e.steps) === '["Bitmap Index Scan","Bitmap Heap Scan"]' || JSON.stringify(e.steps) === '["Index Scan"]', e)
  check('…every step green', e.tones.every((t) => t === 't-ok') && e.stores.includes('spydb_ui_explain_user'), e)
  check('…the figures: execution and planning time, 25 rows', await evaluate(`(() => { const f = [...__t.pane().querySelectorAll('.vx-fig')].map((x) => x.innerText.replace(/\\s+/g, ' ')); return f.some((x) => /^EXECUTION [\\d.]+ ms$/.test(x)) && f.some((x) => /^PLANNING [\\d.]+ ms$/.test(x)) && f.includes('ROWS 25') })()`),
    await evaluate(`[...__t.pane().querySelectorAll('.vx-fig')].map((x) => x.innerText)`)) }
await click(`__t.pane().querySelector('.vx-node')`) // the first drawn: the index read
check('a click on a step: its plain words and its numbers below', await waitFor(`/^(Bitmap Index Scan|Index Scan)/.test(__t.pane().querySelector('.vx-detail h3')?.innerText ?? '') && __t.pane().querySelector('.vx-detail')?.innerText.includes('spydb_ui_explain_user') && __t.pane().querySelector('.vx-facts')?.innerText.includes('Index Cond')`),
  await evaluate(`__t.pane().querySelector('.vx-detail')?.innerText`))
await shot(`${shots}/p-explain-index.png`)
check('…and the Run button stays in view beside it (a wide plan scrolls in its own box)', await evaluate(`(() => { const b = __t.pane().querySelector('.sql-run').getBoundingClientRect(); const p = __t.pane().getBoundingClientRect(); return b.right <= p.right + 1 && b.width > 20 })()`),
  await evaluate(`[__t.pane().querySelector('.sql-run')?.getBoundingClientRect().right, __t.pane().getBoundingClientRect().right]`))

await click(`[...__t.pane().querySelectorAll('.vx-tab')].find((b) => b.innerText === 'Plan text')`)
check('Plan text: the plan as psql prints it, the picked step marked', await waitFor(`(() => { const t = __t.pane().querySelector('.vx-text')?.innerText ?? ''; return /Bitmap Heap Scan on spydb_ui_explain|Index Scan using spydb_ui_explain_user/.test(t) && /Execution Time: [\\d.]+ ms/.test(t) && !!__t.pane().querySelector('.vx-text-line.picked') })()`),
  await evaluate(`__t.pane().querySelector('.vx-text')?.innerText`))
await shot(`${shots}/p-explain-text.png`)
await click(`[...__t.pane().querySelectorAll('.vx-tab')].find((b) => b.innerText === 'Visual explain')`)

await sqlIs(`select * from spydb_ui_explain where n = 7`)
await click(`__t.pane().querySelector('.sql-explain')`)
check('a filter on a column with no index: the full read red, and the verdict says so',
  await waitFor(`__t.pane().querySelector('.vx-verdict')?.innerText === 'Full table read: spydb_ui_explain'`, 15000), await explained())
check('…the step says how many rows it read and dropped, and the index to add is offered',
  await waitFor(`/Reads 50,000 rows to keep 50 \\(99\\.9%? dropped\\)|Reads 50,000 rows to keep 50/.test(__t.pane().querySelector('.vx-node.t-bad')?.innerText ?? '') && __t.pane().querySelector('.vx-hint pre')?.innerText === 'CREATE INDEX CONCURRENTLY ON spydb_ui_explain (n);'`),
  await evaluate(`[__t.pane().querySelector('.vx-node.t-bad')?.innerText, __t.pane().querySelector('.vx-hint pre')?.innerText]`))
await shot(`${shots}/p-explain-seq.png`)

for (const write of [`delete from spydb_ui_explain where n < 500`, `update spydb_ui_explain set n = 0`,
  `with d as (delete from spydb_ui_explain where id < 10 returning *) select * from d`, `explain analyze insert into spydb_ui_explain values (999999, 'x', 1)`,
  `create table spydb_ui_explain_copy as select * from spydb_ui_explain`]) {
  await sqlIs(write)
  await key('e', MOD)
  check(`"${write.slice(0, 48)}…": estimates only, not run, and it says so`, await waitFor(`/estimates only, not run/.test(__t.pane().querySelector('.tab-notice')?.innerText ?? '') && /didn.t run it/.test(__t.pane().querySelector('.vx-note')?.innerText ?? '')`, 15000), await explained())
  check('…nothing changed in Postgres', explainState() === before && sql(`select count(*) from pg_class where relname = 'spydb_ui_explain_copy'`) === '0', explainState())
}

await sqlIs(`select nosuchcolumn from spydb_ui_explain`)
await key('e', MOD)
check('a mistake: "Visual explain failed", with where it is', await waitFor(`/Visual explain failed/.test(__t.pane().querySelector('.tab-notice-banner')?.innerText ?? '') && /column 8/.test(__t.pane().querySelector('.tab-notice-banner')?.innerText ?? '')`, 15000),
  await evaluate(`__t.pane().querySelector('.tab-notice-banner')?.innerText`))

await sqlIs(`select pg_sleep(30), 'spydb e2e explain cancel'`)
await key('e', MOD)
await waitFor(`/Explaining/.test(__t.pane().querySelector('.tab-notice')?.innerText ?? '')`)
await sleep(400)
await click(`[...__t.pane().querySelectorAll('button')].find((b) => b.innerText.trim() === 'Cancel')`)
check('Cancel stops it: "Visual explain cancelled"', await waitFor(`/Visual explain cancelled/.test(__t.pane().querySelector('.tab-notice-banner')?.innerText ?? '')`, 10000),
  await evaluate(`__t.pane().querySelector('.tab-notice-banner, .tab-notice')?.innerText`))
let left = '1'
for (let i = 0; i < 30 && left !== '0'; i++) { left = sql(`select count(*) from pg_stat_activity where query like '%spydb e2e explain cancel%' and pid <> pg_backend_pid() and state <> 'idle'`); if (left !== '0') await sleep(200) }
check('…and nothing of it runs or waits in Postgres', left === '0', left)

await sqlIs('SELECT * FROM spydb_ui_test ORDER BY id'); await key('Enter', MOD)
await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 19`)
}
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
// The arrow keys walk the columns as shown: ← from the second column shown lands on n, the first.
await click(`__t.grid().querySelector('tbody tr').children[2]`)
check('the second column shown is id (cell 0-0)', await waitFor(`__t.grid().querySelector('td.cell-selected')?.dataset.cell === '0-0'`), await evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell`))
await key('ArrowLeft')
check('← selects n, the first column shown (cell 0-2)', await waitFor(`__t.grid().querySelector('td.cell-selected')?.dataset.cell === '0-2'`), await evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell`))
await key('ArrowRight'); await key('ArrowRight')
check('→ → walks on to name, the third shown (cell 0-1)', await waitFor(`__t.grid().querySelector('td.cell-selected')?.dataset.cell === '0-1'`), await evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell`))
await key('ArrowLeft', SHIFT)
check('Shift+← from name puts id, the column between as shown, in the range', await waitFor(`__t.grid().querySelectorAll('td.cell-in-range').length === 1 && __t.grid().querySelector('td.cell-in-range')?.dataset.cell === '0-0'`), await evaluate(`[...__t.grid().querySelectorAll('td.cell-in-range')].map((td) => td.dataset.cell)`))
await key('Escape')
// Tab in the cell editor moves to the next column as shown: from n (first) to id (second).
await dblclick(`__t.grid().querySelector('tbody tr').children[1]`)
check('double-click on n opens its editor (cell 0-2)', await waitFor(`document.querySelector('.cell-editor')?.closest('td')?.dataset.cell === '0-2'`), await evaluate(`document.querySelector('.cell-editor')?.closest('td')?.dataset.cell`))
await key('Tab')
check('Tab goes on to id, the next column shown (cell 0-0)', await waitFor(`(document.querySelector('.cell-editor')?.closest('td') ?? document.querySelector('td.cell-selected'))?.dataset.cell === '0-0'`), await evaluate(`[document.querySelector('.cell-editor')?.closest('td')?.dataset.cell, document.querySelector('td.cell-selected')?.dataset.cell]`))
await key('Escape')
check('Esc: no editor, nothing changed', await waitFor(`!document.querySelector('.cell-editor')`) && (await changed()) === 0, await changed())
// A pinned column comes before the filter's: name pinned, then n, then id; ← from n lands on name.
await evaluate(`${headerOf('name')}.querySelector('.grid-pin').click()`)
check('name pinned: name, then n, then id', await waitFor(`__t.col('name') === 1 && __t.col('n') === 2 && __t.col('id') === 3`), await evaluate(`[...__t.grid().querySelectorAll('thead th')].map((th) => th.querySelector('.grid-col-name')?.innerText)`))
await click(`__t.grid().querySelector('tbody tr').children[2]`); await key('ArrowLeft')
check('← from n selects name, the pinned one (cell 0-1)', await waitFor(`__t.grid().querySelector('td.cell-selected')?.dataset.cell === '0-1'`), await evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell`))
await evaluate(`__t.grid().querySelector('th.pinned .grid-pin').click()`)
check('unpinned: n, id, name again', await waitFor(`__t.col('n') === 1 && __t.col('id') === 2 && __t.col('name') === 3`), await evaluate(`[...__t.grid().querySelectorAll('thead th')].map((th) => th.querySelector('.grid-col-name')?.innerText)`))
// ⌘C of a range over n, id, name copies them in that order, as shown; a paste on n fills n, then id, in that order too.
await evaluate(CAPTURE_COPIES)
await click(`__t.grid().querySelector('tbody tr').children[1]`); await clickWith(`__t.grid().querySelector('tbody tr').children[3]`, SHIFT)
check('Shift+click from n to name: id, between them as shown, is in the range', await waitFor(`__t.grid().querySelectorAll('td.cell-in-range').length === 2`), await inRange())
await key('c', MOD)
const shownLine = await evaluate(`[1, 2, 3].map((i) => __t.grid().querySelector('tbody tr').children[i].innerText).join('\\t')`)
check('⌘C copies n, id, name in the order shown', await waitFor(`window.__copied === ${JSON.stringify(shownLine)}`), [await evaluate(`window.__copied`), shownLine])
await key('Escape')
await click(`__t.grid().querySelector('tbody tr').children[1]`)
await paste('7\t8')
check('a paste of "7 ⇥ 8" on n fills n, then id (the next shown)', await waitFor(`${cellAt(0, 'n')}.innerText === '7' && ${cellAt(0, 'id')}.innerText === '8'`) && (await changed()) === 2, [await evaluate(`${cellAt(0, 'n')}.innerText`), await evaluate(`${cellAt(0, 'id')}.innerText`), await changed()])
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
check('Discard: nothing changed', await waitFor(`!__t.pane().querySelector('.changes-bar')`) && (await changed()) === 0, await changed())
// Keyboard moves keep the cell in full view: never under the row numbers or a pinned column, never past the right edge.
const inView = () => evaluate(`(() => { const g = __t.grid(); const td = g.querySelector('td.cell-selected'); if (!td) return null; const b = g.getBoundingClientRect(); const r = td.getBoundingClientRect(); const stuck = td.classList.contains('pinned') ? b.left : Math.max(b.left, ...[...g.querySelectorAll('thead th.pinned, thead th.grid-rownum')].map((th) => th.getBoundingClientRect().right)); const top = g.querySelector('thead').getBoundingClientRect().bottom; return { cell: td.dataset.cell, ok: r.left >= stuck - 1 && r.right <= b.left + g.clientWidth + 1 && r.top >= top - 1 && r.bottom <= b.top + g.clientHeight + 1, left: Math.round(r.left), stuck: Math.round(stuck), scrollLeft: g.scrollLeft } })()`)
await click(`__t.grid().querySelector('tbody tr td[data-col="9"]')`)
check('a click on wide4, far right: the grid is scrolled sideways', (await evaluate(`__t.grid().scrollLeft`)) > 0, await evaluate(`__t.grid().scrollLeft`))
for (let i = 0; i < 9; i++) await key('ArrowLeft')
let seen = await inView()
check('← back to the first column shown (n, the filter’s): in full view, not under the row numbers', seen?.cell === '0-2' && seen.ok, seen)
await evaluate(`(() => { const g = __t.grid(); g.scrollLeft = 0; const b = g.getBoundingClientRect(); const r = g.querySelector('tbody tr td[data-col="6"]').getBoundingClientRect(); g.scrollLeft = Math.max(0, r.right - b.left - g.clientWidth + 2) })()`)
await sleep(200)
check('wide1 at the right edge, wide2 past it', await evaluate(`(() => { const g = __t.grid(); const right = g.getBoundingClientRect().left + g.clientWidth; return g.querySelector('tbody tr td[data-col="6"]').getBoundingClientRect().right <= right + 1 && g.querySelector('tbody tr td[data-col="7"]').getBoundingClientRect().right > right + 1 })()`), null)
await dblclick(`__t.grid().querySelector('tbody tr td[data-col="6"]')`); await key('Tab')
seen = await inView()
check('Tab from wide1, the last column in view: wide2 comes into full view', seen?.cell === '0-7' && seen.ok, seen)
await key('Escape')
await evaluate(`${headerOf('name')}.querySelector('.grid-pin').click()`)
await waitFor(`__t.grid().querySelector('th.pinned .grid-col-name')?.innerText === 'name'`)
await click(`__t.grid().querySelector('tbody tr td[data-col="9"]')`)
for (let i = 0; i < 8; i++) await key('ArrowLeft')
seen = await inView()
check('name pinned: ← back to n, the first column after it: in full view, not under the pinned column', seen?.cell === '0-2' && seen.ok, seen)
await key('ArrowLeft')
seen = await inView()
check('…and ← once more selects name, the pinned one, in view', seen?.cell === '0-1' && seen.ok, seen)
await evaluate(`__t.grid().querySelector('th.pinned .grid-pin').click()`)
await waitFor(`!__t.grid().querySelector('th.pinned')`)
await key('Escape')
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
// ===== Clone row: right-click → Clone row puts a copy above the rows, unsaved: the key and the generated column DEFAULT
// (Postgres fills them), every other value copied. ⌘S writes the new rows with the edits in one transaction:
// everything or nothing; each refusal leaves the table as it was. =====
await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_auto'))`)
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_auto' && [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.rows-pane .grid-wrap tbody.grid-rows tr').length === 3`)
await evaluate(helpers)
const autoSnap = () => tableSnap('spydb_ui_auto', 'id')
const newRows = () => evaluate(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length`)
const newCell = (k, name) => `__t.grid().querySelectorAll('tbody.grid-new-rows tr')[${k}].children[__t.col('${name}')]`
const newText = (k, name) => evaluate(`${newCell(k, name)}.innerText`)
const autoRowNum = (id) => `[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}').querySelector('td.grid-rownum')`
const menuItem = (label) => `[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === '${label}')`
const barText = () => evaluate(`__t.pane().querySelector('.changes-bar')?.innerText ?? ''`)
const errorText = () => evaluate(`__t.pane().querySelector('.changes-error')?.innerText ?? ''`)
const editNew = async (k, name, value) => { await dblclick(newCell(k, name)); await waitFor(`!!${newCell(k, name)}.querySelector('.cell-editor input')`); await key('a', MOD); await type(value); await key('Enter') }
let snapA = autoSnap()
await rightClick(autoRowNum(1))
check('the row menu offers Clone row', await waitFor(`!!${menuItem('Clone row')}`), await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await click(menuItem('Clone row'))
check('Clone row: one new row above the rows, the tab unsaved, the bar says 1 new row', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 1`) && await waitFor(`!!document.querySelector('.tab.active .tab-dirty')`) && (await barText()).includes('1 new row'), [await newRows(), await barText()])
const cloneShown = { id: await newText(0, 'id'), code: await newText(0, 'code'), name: await newText(0, 'name'), amount: await newText(0, 'amount'), name_len: await newText(0, 'name_len'), made: await newText(0, 'made') }
const madeOne = await evaluate(`[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '1').children[__t.col('made')].innerText`)
check('…the key and the generated column show DEFAULT; code, name, amount and made are row 1’s', cloneShown.id === 'DEFAULT' && cloneShown.name_len === 'DEFAULT' && cloneShown.code === 'A' && cloneShown.name === 'alpha' && cloneShown.amount === '1.50' && cloneShown.made === madeOne, [cloneShown, madeOne])
check('…nothing written yet', JSON.stringify(autoSnap()) === JSON.stringify(snapA), null)
// Saved as it is, code A clashes with row 1: refused, naming the reason; nothing written; the new row stays.
await key('s', MOD)
check('⌘S with code A taken: refused (duplicate key), nothing saved, the new row kept', await waitFor(`/duplicate key/i.test(__t.pane().querySelector('.changes-error')?.innerText ?? '') && /Nothing was saved/.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`) && (await newRows()) === 1, [await errorText(), await newRows()])
onlyThese('the refused clone', 'spydb_ui_auto', 'id', snapA, [])
// The generated column can't be typed into.
await dblclick(newCell(0, 'name_len'))
check('a double-click on the generated column opens no editor', !(await evaluate(`!!${newCell(0, 'name_len')}.querySelector('.cell-editor input')`)), null)
await key('Escape')
await editNew(0, 'code', 'D')
check('code typed D in the new row', (await newText(0, 'code')) === 'D', await newText(0, 'code'))
await key('s', MOD)
check('⌘S: added; the new row goes, the tab is saved again', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && !document.querySelector('.tab.active .tab-dirty')`), [await newRows(), await barText(), await errorText()])
// The identity gives the next number (the refused try above used one up: sequences don't roll back), so the new row is found by what changed.
const firstNew = diffOf(snapA, autoSnap())
check('…exactly one row added', firstNew.length === 1 && Number(firstNew[0]) > 3, firstNew)
check('…in Postgres: an id from the identity, row 1’s values, code D, name_len worked out', sql(`select code || '|' || name || '|' || amount || '|' || (made = (select made from spydb_ui_auto where id = 1)) || '|' || name_len from spydb_ui_auto where id = ${firstNew[0]}`) === 'D|alpha|1.50|true|5', sql(`select code || '|' || name || '|' || coalesce(amount::text, 'NULL') || '|' || name_len from spydb_ui_auto where id = ${firstNew[0]}`))
onlyThese('Clone row, saved', 'spydb_ui_auto', 'id', snapA, firstNew)
check('…and the grid shows it among the rows', await waitFor(`__t.grid().querySelectorAll('tbody.grid-rows tr').length === 4`), await evaluate(`__t.grid().querySelectorAll('tbody.grid-rows tr').length`))
// Two rows cloned at once, plus an edit of row 1, saved together.
snapA = autoSnap()
await click(autoRowNum(2)); await clickWith(autoRowNum(3), SHIFT)
await rightClick(autoRowNum(2))
check('2 rows picked: the menu offers Clone 2 rows', await waitFor(`!!${menuItem('Clone 2 rows')}`), await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await click(menuItem('Clone 2 rows'))
check('…2 new rows, in the order picked: beta, gamma (gamma’s amount NULL, copied as NULL)', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 2`) && (await newText(0, 'name')) === 'beta' && (await newText(1, 'name')) === 'gamma' && (await newText(1, 'amount')) === 'NULL', [await newText(0, 'name'), await newText(1, 'name'), await newText(1, 'amount')])
await editNew(0, 'code', 'E'); await editNew(1, 'code', 'F')
await key('Escape')
await dblclick(`[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '1').children[__t.col('name')]`); await key('a', MOD); await type('alpha two'); await key('Enter')
check('the bar counts the edit and the 2 new rows', (await barText()).includes('1 unsaved change in 1 row') && (await barText()).includes('2 new rows'), await barText())
await key('s', MOD)
check('⌘S: saved together, the bar says so', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && /Saved 1 row and added 2 new rows/.test(__t.pane().querySelector('.changes-bar')?.innerText ?? '')`), [await barText(), await errorText()])
const twoNew = diffOf(snapA, autoSnap()).filter((id) => id !== '1')
check('…row 1 changed and exactly two rows added', twoNew.length === 2 && diffOf(snapA, autoSnap()).includes('1'), diffOf(snapA, autoSnap()))
check('…in Postgres: row 1 renamed; the two new rows are beta E and gamma F (amount NULL)', sql(`select string_agg(coalesce(code, '-') || ':' || name || ':' || coalesce(amount::text, 'NULL'), ' ' order by id) from spydb_ui_auto where id in (1, ${twoNew.join(', ')})`) === 'A:alpha two:1.50 E:beta:2.00 F:gamma:NULL', sql(`select string_agg(id || ':' || coalesce(code, '-') || ':' || name, ' ' order by id) from spydb_ui_auto`))
onlyThese('two clones and an edit, saved together', 'spydb_ui_auto', 'id', snapA, ['1', ...twoNew])
// Everything or nothing: an edit of row 2 and a clone whose code is taken: neither is written.
snapA = autoSnap()
await rightClick(autoRowNum(3)); await click(menuItem('Clone row'))
await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 1`)
await editNew(0, 'code', 'E')
await key('Escape')
await dblclick(`[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '2').children[__t.col('name')]`); await key('a', MOD); await type('beta two'); await key('Enter')
await key('s', MOD)
check('an edit plus a clone with code E taken: refused, naming the new row', await waitFor(`/The new row: .*duplicate key/i.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`), await errorText())
onlyThese('everything or nothing: the edit of row 2 isn’t written either', 'spydb_ui_auto', 'id', snapA, [])
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
check('Discard: the new row and the edit are gone; the tab is saved', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && !document.querySelector('.tab.active .tab-dirty')`) && (await evaluate(`[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '2').children[__t.col('name')].innerText`)) === 'beta', await barText())
// A new row's menu: Set to NULL, Set to DEFAULT, Remove new row; a typed key is used as given.
await rightClick(autoRowNum(1)); await click(menuItem('Clone row'))
await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 1`)
await rightClick(newCell(0, 'amount'))
check('a new cell’s menu: Set to DEFAULT, Set to NULL, Remove new row', await waitFor(`!!${menuItem('Set to NULL')} && !!${menuItem('Set to DEFAULT')} && !!${menuItem('Remove new row')}`), await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await click(menuItem('Set to NULL'))
check('Set to NULL: amount NULL', (await newText(0, 'amount')) === 'NULL', await newText(0, 'amount'))
await rightClick(newCell(0, 'made')); await click(menuItem('Set to DEFAULT'))
check('Set to DEFAULT: made DEFAULT', (await newText(0, 'made')) === 'DEFAULT', await newText(0, 'made'))
await editNew(0, 'id', '100'); await editNew(0, 'code', 'K')
snapA = autoSnap()
await key('Escape'); await key('s', MOD)
check('⌘S: id 100 as typed, amount NULL, made from its DEFAULT', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0`) && sql(`select id || '|' || code || '|' || coalesce(amount::text, 'NULL') || '|' || (made = '2020-01-01 00:00:00+00') from spydb_ui_auto where id = 100`) === '100|K|NULL|true', [sql(`select count(*) from spydb_ui_auto where id = 100`), await errorText()])
onlyThese('a clone with a typed key, a NULL and a DEFAULT', 'spydb_ui_auto', 'id', snapA, [100])
snapA = autoSnap()
await rightClick(autoRowNum(1)); await click(menuItem('Clone row'))
await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 1`)
await rightClick(`__t.grid().querySelector('tbody.grid-new-rows td.grid-rownum')`); await click(menuItem('Remove new row'))
check('Remove new row: gone, the tab saved, nothing written', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && !document.querySelector('.tab.active .tab-dirty')`) && JSON.stringify(autoSnap()) === JSON.stringify(snapA), null)
await click(`document.querySelector('.tab.active .tab-close')`)

// ===== A table of huge values (12 rows of 1 MB text): the page keeps answering, a cell draws only the start of its value,
// and the value stays whole: ⌘C copies all of it; an edit and a delete there reach their own rows. (A table of PDFs as
// base64 froze the whole window: every character was drawn and measured.) =====
await evaluate(CAPTURE_COPIES)
const hugeOpened = Date.now()
await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_huge'))`)
check('spydb_ui_huge opens: its 12 rows show within 10 s', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_huge' && [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.rows-pane .grid-wrap tbody tr').length === 12`, 10000), (Date.now() - hugeOpened) + ' ms')
await evaluate(helpers)
let pingWorst = 0
for (let k = 0; k < 8; k++) { const s0 = Date.now(); await evaluate('1'); pingWorst = Math.max(pingWorst, Date.now() - s0); await sleep(150) }
check(`…and the page keeps answering (the longest wait ${pingWorst} ms, under 1 s)`, pingWorst < 1000, pingWorst)
const blobCell = (id) => `[...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}').children[__t.col('blob')]`
const blobShown = await evaluate(`(() => { const td = ${blobCell(1)}; return { text: td.innerText.length, title: td.title.length, starts: td.innerText.slice(0, 32), ends: td.innerText.slice(-1) } })()`)
const md5one = sql(`select md5('1')`)
check('a 1 MB cell draws its first 1,000 characters and …; its tooltip is short too', blobShown.text === 1001 && blobShown.ends === '…' && blobShown.starts === md5one && blobShown.title < 1100, blobShown)
await click(blobCell(1)); await key('c', MOD)
check('⌘C on that cell copies the whole value (1,048,576 characters)', await waitFor(`typeof window.__copied === 'string' && window.__copied.length === 1048576`), await evaluate(`typeof window.__copied === 'string' ? window.__copied.length : window.__copied`))
// Snapshots of this table by md5 of each row: whole rows would overflow psql's output buffer.
const hugeSnapshot = () => Object.fromEntries(sql(`select id || E'\t' || md5(row_to_json(t)::text) from spydb_ui_huge t order by id`).split('\n').filter(Boolean).map((l) => l.split('\t')))
const onlyHuge = (what, before, ids) => { const diff = diffOf(before, hugeSnapshot()); check(`${what}: of spydb_ui_huge, only ${ids.join(', ')} changed`, JSON.stringify(diff) === JSON.stringify(ids.map(String)), diff) }
const hugeSnap = hugeSnapshot()
await dblclick(`${blobCell(2)}.parentElement.children[__t.col('name')]`); await key('a', MOD); await type('big two edited'); await key('Enter'); await key('s', MOD); await sleep(1000)
check('an edit of name in a row with a 1 MB value saves to that row; its blob stays whole', sql(`select name || ' ' || length(blob) || ' ' || (blob = repeat(md5('2'), 32768)) from spydb_ui_huge where id = 2`) === 'big two edited 1048576 true', sql(`select name || ' ' || length(blob) from spydb_ui_huge where id = 2`))
onlyHuge('the edit next to a huge value', hugeSnap, [2])
const hugeSnap2 = hugeSnapshot()
await rightClick(`[...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '3').querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('a delete of a row with a 1 MB value (checked whole in Postgres): that row goes', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 11`) && sql(`select count(*) from spydb_ui_huge where id = 3`) === '0', sql(`select count(*) from spydb_ui_huge`))
onlyHuge('the delete of a huge row', hugeSnap2, [3])
await click(`document.querySelector('.tab.active .tab-close')`)

// ===== Compare: two tables side by side in one tab. Each side is a whole table tab (filters, pages, edits, deletes, SQL)
// and touches only its own table; a side's picker shows another table there (asking first over unsaved edits). =====
const cmpSide = (s) => `document.querySelector('.tab-panel:not([hidden]) .compare-pane[data-side="${s}"]')`
const cmpGrid = (s) => `${cmpSide(s)}?.querySelector('.rows-pane:not([hidden]) .grid-wrap')`
const cmpResults = (s) => `${cmpSide(s)}?.querySelector('.results-pane:not([hidden]) .grid-wrap')`
const cmpIds = (s) => evaluate(`[...(${cmpGrid(s)}?.querySelectorAll('tbody tr') ?? [])].map((tr) => tr.querySelector('td[data-col="0"]').innerText).sort((a, b) => a - b).join(',')`)
const cmpCol = (s, name) => `[...${cmpGrid(s)}.querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === '${name}')`
const cmpRow = (s, id) => `[...(${cmpGrid(s)}?.querySelectorAll('tbody tr') ?? [])].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}')`
const cmpCell = (s, id, name) => `${cmpRow(s, id)}?.children[${cmpCol(s, name)}]`
const cmpLoaded = async (s) => { await sleep(250); return waitFor(`!!${cmpGrid(s)} && !${cmpSide(s)}.querySelector('.grid-wrap.loading')`) }
const cmpPicked = (s) => evaluate(`${cmpSide(s)}?.querySelector('.compare-head .field-picker-btn')?.dataset.value ?? null`)
const cmpFilter = async (s, i, column, operator, value) => {
  const row = `${cmpSide(s)}.querySelectorAll('.filter-bar .filter-row')[${i}]`
  await click(`${row}.querySelector('.field-picker-btn')`); await type(column); await key('Enter')
  await waitFor(`${row}.querySelector('.field-picker-btn').dataset.value === '${column}'`)
  await setValue(`${row}.querySelector('select[aria-label="Filter operator"]')`, operator)
  if (value !== undefined) await setValue(`${row}.querySelector('.filter-value')`, value)
}
const cmpButton = (s, label) => `[...${cmpSide(s)}.querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.trim() === '${label}' || b.innerText.includes('${label}'))`
const cmpPick = async (s, table) => { await click(`${cmpSide(s)}.querySelector('.compare-head .field-picker-btn')`); await type(table); await key('Enter') }
const activeTitle = () => evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`)
const truth = (table, where) => sql(`select coalesce(string_agg(id::text, ',' order by id), '') from ${table} where ${where}`)
const dialog = `document.querySelector('.save-query[role="alertdialog"]')`
const dialogButton = (label) => `[...document.querySelectorAll('.save-query-actions .btn')].find((b) => b.innerText.startsWith('${label}'))`
const tabMenuItems = () => evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`)

await openTable('spydb_ui_test')
await setFilter(0, 'n', 'gte', '100'); await apply()
await rightClick(`document.querySelector('.tab.active')`)
let items = await tabMenuItems()
check('a table tab’s menu: Compare, right after Duplicate', items.includes('Compare') && items.indexOf('Compare') === items.indexOf('Duplicate') + 1, items)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
check('Compare opens “spydb_ui_test ⇄ spydb_ui_test”, a left side and a right side', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_test' && !!${cmpSide('left')} && !!${cmpSide('right')}`), await activeTitle())
let titles2 = await tabTitles()
check('…as the tab right after the one it came from, which stays open', titles2[titles2.indexOf('spydb_ui_test ⇄ spydb_ui_test') - 1] === 'spydb_ui_test', titles2)
check('…its tooltip names both tables in full', (await evaluate(`document.querySelector('.tab.active').title`)) === 'Compare public.spydb_ui_test (left) with public.spydb_ui_test (right)', await evaluate(`document.querySelector('.tab.active').title`))
await cmpLoaded('left'); await cmpLoaded('right')
const nBig = truth('spydb_ui_test', 'n >= 100')
check('both sides start with the tab’s filter (n ≥ 100): exactly the rows Postgres says', (await cmpIds('left')) === nBig && (await cmpIds('right')) === nBig, [await cmpIds('left'), await cmpIds('right'), nBig])
check('…and both pickers show spydb_ui_test', (await cmpPicked('left')) === 'public.spydb_ui_test' && (await cmpPicked('right')) === 'public.spydb_ui_test', [await cmpPicked('left'), await cmpPicked('right')])
await click(cmpButton('right', 'Clear')); await cmpLoaded('right')
check('Clear on the right: every row there; the left keeps n ≥ 100', (await cmpIds('right')) === truth('spydb_ui_test', 'true') && (await cmpIds('left')) === nBig, [await cmpIds('right'), await cmpIds('left')])
const twoIds = sql(`select string_agg(id::text, ',' order by id) from (select id from spydb_ui_test order by id limit 2) q`).split(',')
await cmpFilter('left', 0, 'id', 'in', twoIds.join(', ')); await click(cmpButton('left', 'Apply')); await cmpLoaded('left')
check(`a filter on the left (id in ${twoIds.join(', ')}): exactly those there; the right untouched`, (await cmpIds('left')) === twoIds.join(',') && (await cmpIds('right')) === truth('spydb_ui_test', 'true'), [await cmpIds('left'), await cmpIds('right')])

// The right picker: another table there.
await click(`${cmpSide('right')}.querySelector('.compare-head .field-picker-btn')`)
const pickerOptions = await evaluate(`[...${cmpSide('right')}.querySelectorAll('.field-picker-item .field-picker-name')].map((e) => e.innerText)`)
check('the picker lists the connection’s tables by schema and name', ['public.spydb_ui_big', 'public.spydb_ui_parent', 'public.spydb_ui_pair', 'public.spydb_ui_test'].every((t) => pickerOptions.includes(t)), pickerOptions)
await key('Escape')
await cmpPick('right', 'spydb_ui_big')
check('picking spydb_ui_big on the right: its first 100 rows and its own columns there', await waitFor(`${cmpGrid('right')}?.querySelectorAll('tbody tr').length === 100 && ${cmpCol('right', 'grp')} > 0`) && (await cmpPicked('right')) === 'public.spydb_ui_big', [await cmpPicked('right'), await evaluate(`${cmpGrid('right')}?.querySelectorAll('tbody tr').length`)])
check('…the tab’s name follows: “spydb_ui_test ⇄ spydb_ui_big”', (await activeTitle()) === 'spydb_ui_test ⇄ spydb_ui_big', await activeTitle())
check('…and the left is as it was', (await cmpIds('left')) === twoIds.join(','), await cmpIds('left'))

// An edit on each side saves to its own table, and only there.
const bigId = sql('select min(id) from spydb_ui_big')
let testSnap = tableSnap('spydb_ui_test', 'id'), bigSnap = tableSnap('spydb_ui_big', 'id')
await dblclick(cmpCell('right', bigId, 'val')); await key('a', MOD); await type('777'); await key('Enter')
check('an edit on the right: the compare tab shows unsaved', await waitFor(`!!document.querySelector('.tab.active .tab-dirty')`), null)
await key('s', MOD); await sleep(800)
check('⌘S on the right saves it: the dot goes, spydb_ui_big has 777', await waitFor(`!document.querySelector('.tab.active .tab-dirty')`) && sql(`select val from spydb_ui_big where id = ${bigId}`) === '777', sql(`select val from spydb_ui_big where id = ${bigId}`))
onlyThese('the right side’s save', 'spydb_ui_big', 'id', bigSnap, [bigId])
onlyThese('the right side’s save', 'spydb_ui_test', 'id', testSnap, [])
testSnap = tableSnap('spydb_ui_test', 'id'); bigSnap = tableSnap('spydb_ui_big', 'id')
await dblclick(cmpCell('left', twoIds[0], 'name')); await key('a', MOD); await type('left side'); await key('Enter'); await key('s', MOD); await sleep(800)
check('an edit on the left saves to spydb_ui_test', await waitFor(`!document.querySelector('.tab.active .tab-dirty')`) && sql(`select name from spydb_ui_test where id = ${twoIds[0]}`) === 'left side', sql(`select name from spydb_ui_test where id = ${twoIds[0]}`))
onlyThese('the left side’s save', 'spydb_ui_test', 'id', testSnap, [twoIds[0]])
onlyThese('the left side’s save', 'spydb_ui_big', 'id', bigSnap, [])

// A delete on each side removes the row from its own table, and only there.
const bigDel = sql('select id from spydb_ui_big order by id offset 1 limit 1')
testSnap = tableSnap('spydb_ui_test', 'id'); bigSnap = tableSnap('spydb_ui_big', 'id')
await rightClick(`${cmpRow('right', bigDel)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
check('a delete on the right: the dialog names public.spydb_ui_big', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('public.spydb_ui_big')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('…deleted: gone from the right', await waitFor(`!${cmpRow('right', bigDel)}`), null)
onlyThese('the right side’s delete', 'spydb_ui_big', 'id', bigSnap, [bigDel])
onlyThese('the right side’s delete', 'spydb_ui_test', 'id', testSnap, [])
check('…the left still shows its two rows', (await cmpIds('left')) === twoIds.join(','), await cmpIds('left'))
testSnap = tableSnap('spydb_ui_test', 'id'); bigSnap = tableSnap('spydb_ui_big', 'id')
await rightClick(`${cmpRow('left', twoIds[1])}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
check('a delete on the left: the dialog names public.spydb_ui_test', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('public.spydb_ui_test')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('…deleted: the left shows the one row left', await waitFor(`!${cmpRow('left', twoIds[1])}`) && (await cmpIds('left')) === twoIds[0], await cmpIds('left'))
onlyThese('the left side’s delete', 'spydb_ui_test', 'id', testSnap, [twoIds[1]])
onlyThese('the left side’s delete', 'spydb_ui_big', 'id', bigSnap, [])

// SQL on each side (</>): each keeps its own result; Go keeps them apart.
await click(`${cmpSide('left')}.querySelector('.sql-toggle')`)
await click(`${cmpSide('left')}.querySelector('.cm-content')`); await key('a', MOD); await type('SELECT * FROM spydb_ui_test ORDER BY id'); await key('Enter', MOD)
const testCount = Number(sql('select count(*) from spydb_ui_test'))
check(`SQL on the left: its ${testCount} rows there`, await waitFor(`${cmpResults('left')}?.querySelectorAll('tbody tr').length === ${testCount}`), await evaluate(`${cmpResults('left')}?.querySelectorAll('tbody tr').length`))
await click(`${cmpSide('right')}.querySelector('.sql-toggle')`)
await click(`${cmpSide('right')}.querySelector('.cm-content')`); await key('a', MOD); await type('SELECT * FROM spydb_ui_big WHERE id <= 30 ORDER BY id'); await key('Enter', MOD)
const big30 = Number(sql('select count(*) from spydb_ui_big where id <= 30'))
check(`SQL on the right: its ${big30} rows there; the left still shows its ${testCount}`, await waitFor(`${cmpResults('right')}?.querySelectorAll('tbody tr').length === ${big30}`) && (await evaluate(`${cmpResults('left')}?.querySelectorAll('tbody tr').length`)) === testCount, [await evaluate(`${cmpResults('right')}?.querySelectorAll('tbody tr').length`), await evaluate(`${cmpResults('left')}?.querySelectorAll('tbody tr').length`)])
await click(`${cmpSide('left')}.querySelector('.sql-toggle')`); await click(`${cmpSide('right')}.querySelector('.sql-toggle')`)
await cmpLoaded('left'); await cmpLoaded('right')
check('back to the table view on both sides: the rows as before', await waitFor(`${cmpGrid('right')}?.querySelectorAll('tbody tr').length === 100`) && (await cmpIds('left')) === twoIds[0], [await cmpIds('left'), await evaluate(`${cmpGrid('right')}?.querySelectorAll('tbody tr').length`)])

// ⌘F opens the find bar of the side last clicked, never both.
await click(`${cmpGrid('right')}.querySelector('tbody td[data-cell]')`); await key('f', MOD)
check('⌘F after a click on the right: the find bar on the right only', await waitFor(`!!${cmpSide('right')}.querySelector('.grid-find') && !${cmpSide('left')}.querySelector('.grid-find')`), [await evaluate(`!!${cmpSide('right')}.querySelector('.grid-find')`), await evaluate(`!!${cmpSide('left')}.querySelector('.grid-find')`)])
await key('Escape')
await click(`${cmpGrid('left')}.querySelector('tbody td[data-cell]')`); await key('f', MOD)
check('…after a click on the left: on the left only', await waitFor(`!!${cmpSide('left')}.querySelector('.grid-find') && !${cmpSide('right')}.querySelector('.grid-find')`), [await evaluate(`!!${cmpSide('left')}.querySelector('.grid-find')`), await evaluate(`!!${cmpSide('right')}.querySelector('.grid-find')`)])
await key('Escape')

// ⌘R reads both sides again.
sql(`update spydb_ui_test set name = 'reloaded left' where id = ${twoIds[0]}`)
sql(`update spydb_ui_big set val = 4242 where id = ${bigId}`)
await key('r', MOD)
check('⌘R: both sides show what changed behind SpyDB’s back', await waitFor(`${cmpCell('left', twoIds[0], 'name')}?.innerText === 'reloaded left' && ${cmpCell('right', bigId, 'val')}?.innerText === '4242'`), [await evaluate(`${cmpCell('left', twoIds[0], 'name')}?.innerText`), await evaluate(`${cmpCell('right', bigId, 'val')}?.innerText`)])

// The divider: half and half to start; dragged; the keys; a double-click halves it again.
const divider = `document.querySelector('.tab-panel:not([hidden]) .compare-divider')`
const sideWidths = () => evaluate(`[${cmpSide('left')}.getBoundingClientRect().width, ${cmpSide('right')}.getBoundingClientRect().width].map(Math.round)`)
let [lw, rw] = await sideWidths()
check('the two sides start half and half', Math.abs(lw - rw) <= 8, [lw, rw])
await p.drag(divider, divider, { dx: 150 })
let [lw2, rw2] = await sideWidths()
check('dragging the divider 150 px right: the left grows by that, the right shrinks', Math.abs((lw2 - lw) - 150) <= 12 && Math.abs((rw - rw2) - 150) <= 12, [lw, rw, lw2, rw2])
await dblclick(divider)
;[lw2, rw2] = await sideWidths()
check('a double-click on the divider: half and half again', Math.abs(lw2 - rw2) <= 8, [lw2, rw2])
await evaluate(`${divider}.focus()`)
await key('ArrowRight'); await key('ArrowRight')
check('→ → on the divider: 60%', (await evaluate(`${divider}.getAttribute('aria-valuenow')`)) === '60', await evaluate(`${divider}.getAttribute('aria-valuenow')`))
await key('End')
const [lw3, rw3] = await sideWidths()
check('End: 80%, and no further', (await evaluate(`${divider}.getAttribute('aria-valuenow')`)) === '80' && lw3 / (lw3 + rw3) > 0.77 && lw3 / (lw3 + rw3) < 0.82, [lw3, rw3])
await key('ArrowRight')
check('…→ at the end stays at 80%', (await evaluate(`${divider}.getAttribute('aria-valuenow')`)) === '80', null)
await key('Home')
check('Home: 20%', (await evaluate(`${divider}.getAttribute('aria-valuenow')`)) === '20', null)
await key('Enter')
check('Enter: 50%', (await evaluate(`${divider}.getAttribute('aria-valuenow')`)) === '50', null)
await shot(`${shots}/compare.png`)

// A foreign key followed from a side opens its table in a tab of its own, as from a table tab.
const parentOf = sql(`select parent_id from spydb_ui_test where id = ${twoIds[0]}`)
if (parentOf) {
  await evaluate(`${cmpCell('left', twoIds[0], 'parent_id')}.querySelector('.cell-link').click()`)
  check('following a foreign key from the left: spydb_ui_parent opens in its own tab on that row', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_parent' && __t.grid()?.querySelectorAll('tbody tr').length === 1`), await activeTitle())
  await click(`document.querySelector('.tab.active .tab-close')`)
  await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_big')`)
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_big'`)
}

// Switching away and back keeps both sides as they were.
await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test')`)
await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_big')`)
check('away and back: the left’s filter and the right’s table as they were', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_big'`) && (await cmpIds('left')) === twoIds[0] && (await cmpPicked('right')) === 'public.spydb_ui_big' && (await evaluate(`${cmpSide('left')}.querySelector('.filter-value')?.value`)) === twoIds.join(', '), [await cmpIds('left'), await cmpPicked('right')])

// Another table over unsaved edits asks first: Cancel keeps them, the second button throws them away.
await dblclick(cmpCell('right', bigId, 'val')); await key('a', MOD); await type('5'); await key('Enter')
check('an unsaved edit on the right: the tab shows the dot', await waitFor(`!!document.querySelector('.tab.active .tab-dirty')`), null)
await cmpPick('right', 'spydb_ui_parent')
check('picking another table there asks first, naming both tables', await waitFor(`${dialog}?.innerText.includes('spydb_ui_big') && ${dialog}?.innerText.includes('spydb_ui_parent')`), await evaluate(`${dialog}?.innerText`))
await click(dialogButton('Cancel'))
check('Cancel: still spydb_ui_big, the edit still pending', await waitFor(`!${dialog}`) && (await cmpPicked('right')) === 'public.spydb_ui_big' && (await evaluate(`${cmpGrid('right')}.querySelectorAll('td.cell-changed').length`)) === 1, [await cmpPicked('right'), await evaluate(`${cmpGrid('right')}.querySelectorAll('td.cell-changed').length`)])
bigSnap = tableSnap('spydb_ui_big', 'id')
await cmpPick('right', 'spydb_ui_parent')
await waitFor(`!!${dialog}`)
await click(dialogButton('Show spydb_ui_parent'))
const parentCount = Number(sql('select count(*) from spydb_ui_parent'))
check('confirmed: spydb_ui_parent on the right, the edit dropped, the tab saved again', await waitFor(`${cmpGrid('right')}?.querySelectorAll('tbody tr').length === ${parentCount} && !document.querySelector('.tab.active .tab-dirty')`) && (await cmpPicked('right')) === 'public.spydb_ui_parent', [await cmpPicked('right'), await evaluate(`${cmpGrid('right')}?.querySelectorAll('tbody tr').length`)])
onlyThese('the dropped edit', 'spydb_ui_big', 'id', bigSnap, [])
check('…the name follows: “spydb_ui_test ⇄ spydb_ui_parent”', (await activeTitle()) === 'spydb_ui_test ⇄ spydb_ui_parent', await activeTitle())
await cmpPick('left', 'spydb_ui_big')
check('the left side can show another table too, without asking (nothing unsaved): “spydb_ui_big ⇄ spydb_ui_parent”', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_big ⇄ spydb_ui_parent' && ${cmpGrid('left')}?.querySelectorAll('tbody tr').length === 100`) && !(await evaluate(`!!${dialog}`)), await activeTitle())
check('…with no filter: the filter was for spydb_ui_test', (await evaluate(`${cmpSide('left')}.querySelector('.filter-value')?.value ?? ''`)) === '', await evaluate(`${cmpSide('left')}.querySelector('.filter-value')?.value`))

// Duplicate on a compare tab: another with the same two tables. A compare tab's menu has no Compare.
await rightClick(`document.querySelector('.tab.active')`)
items = await tabMenuItems()
check('a compare tab’s menu: Duplicate, no Compare, no Copy Name', items.includes('Duplicate') && !items.includes('Compare') && !items.includes('Copy Name'), items)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Duplicate')`)
titles2 = await tabTitles()
check('Duplicate: a second “spydb_ui_big ⇄ spydb_ui_parent”, both sides there', await waitFor(`[...document.querySelectorAll('.tabbar .tab-title')].filter((t) => t.innerText === 'spydb_ui_big ⇄ spydb_ui_parent').length === 2 && ${cmpGrid('left')}?.querySelectorAll('tbody tr').length === 100 && ${cmpGrid('right')}?.querySelectorAll('tbody tr').length === ${parentCount}`), titles2)
await click(`document.querySelector('.tab.active .tab-close')`)

// Closing a compare tab with an unsaved edit asks first, as any tab does; nothing is written.
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_big ⇄ spydb_ui_parent'`)
const parentId = sql('select min(id) from spydb_ui_parent')
await dblclick(cmpCell('right', parentId, 'label')); await key('a', MOD); await type('never saved'); await key('Enter')
const cmpParentSnap = tableSnap('spydb_ui_parent', 'id')
await click(`document.querySelector('.tab.active .tab-close')`)
check('closing it with an unsaved edit asks first', await waitFor(`${dialog}?.innerText.toLowerCase().includes('unsaved')`), await evaluate(`${dialog}?.innerText`))
await click(dialogButton('Close and discard'))
check('Close and discard: no compare tab left, nothing written', await waitFor(`![...document.querySelectorAll('.tabbar .tab-title')].some((t) => t.innerText.includes('⇄'))`), await tabTitles())
onlyThese('closing over an unsaved edit', 'spydb_ui_parent', 'id', cmpParentSnap, [])

// ===== Compare, the same table on both sides: the side still showing an old row can't save over a change made on the
// other side, and can't touch a row the other side deleted. Each refusal names the row; the table is checked each time. =====
for (let i = 0; i < 8; i++) {
  const open = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test')`
  if (!(await evaluate(`!!${open}`))) break
  await click(`${open}.querySelector('.tab-close')`); await sleep(250)
}
await openTable('spydb_ui_test')
await rightClick(`document.querySelector('.tab.active')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_test'`)
await cmpLoaded('left'); await cmpLoaded('right')
const [sa, sb] = sql(`select string_agg(id::text, ',' order by id) from (select id from spydb_ui_test order by id limit 2) q`).split(',')
check('the same table on both sides: the same rows', (await cmpIds('left')) === (await cmpIds('right')) && (await cmpIds('left')) === truth('spydb_ui_test', 'true'), [await cmpIds('left'), await cmpIds('right')])
const rightError = () => evaluate(`${cmpSide('right')}.querySelector('.changes-error')?.innerText ?? ''`)
const rightDiscard = () => click(`[...${cmpSide('right')}.querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await dblclick(cmpCell('left', sa, 'name')); await key('a', MOD); await type('left wins'); await key('Enter'); await key('s', MOD); await sleep(800)
check(`the left saves row ${sa}`, sql(`select name from spydb_ui_test where id = ${sa}`) === 'left wins', sql(`select name from spydb_ui_test where id = ${sa}`))
let sameSnap = tableSnap('spydb_ui_test', 'id')
// The same column: the right still shows the old name and changes it too: refused, naming the row and the column.
await dblclick(cmpCell('right', sa, 'name')); await key('a', MOD); await type('right loses'); await key('Enter'); await key('s', MOD); await sleep(800)
check('the right, still showing the old name, saves a name over it: refused, naming the row and the column', await waitFor(`/id = ${sa}/.test(${cmpSide('right')}.querySelector('.changes-error')?.innerText ?? '') && /changed by someone else.*name/.test(${cmpSide('right')}.querySelector('.changes-error')?.innerText ?? '')`), await rightError())
onlyThese('the refused save from the stale side', 'spydb_ui_test', 'id', sameSnap, [])
check('…the left’s name stays', sql(`select name from spydb_ui_test where id = ${sa}`) === 'left wins', sql(`select name from spydb_ui_test where id = ${sa}`))
await rightDiscard()
// Another column of that row: the right's save goes in, and only that column: the left's name stays (no one's change is lost).
const nBefore = sql(`select n from spydb_ui_test where id = ${sa}`)
await dblclick(cmpCell('right', sa, 'n')); await key('a', MOD); await type('4321'); await key('Enter'); await key('s', MOD); await sleep(800)
check('the right saves n of that row (a column the left left alone)', await waitFor(`!${cmpSide('right')}.querySelector('.changes-bar .changes-error')`) && sql(`select n from spydb_ui_test where id = ${sa}`) === '4321', [nBefore, sql(`select n from spydb_ui_test where id = ${sa}`), await rightError()])
check('…and the left’s name is still there: both changes kept', sql(`select name from spydb_ui_test where id = ${sa}`) === 'left wins', sql(`select name from spydb_ui_test where id = ${sa}`))
onlyThese('the right’s save of another column', 'spydb_ui_test', 'id', sameSnap, [sa])
await key('r', MOD)
check('⌘R: the right shows the left’s name and its own n', await waitFor(`${cmpCell('right', sa, 'name')}?.innerText === 'left wins' && ${cmpCell('right', sa, 'n')}?.innerText === '4321'`), [await evaluate(`${cmpCell('right', sa, 'name')}?.innerText`), await evaluate(`${cmpCell('right', sa, 'n')}?.innerText`)])
await rightClick(`${cmpRow('left', sb)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check(`row ${sb} deleted on the left; the right still shows it (not read again)`, await waitFor(`!${cmpRow('left', sb)}`) && sql(`select count(*) from spydb_ui_test where id = ${sb}`) === '0' && (await evaluate(`!!${cmpRow('right', sb)}`)), null)
sameSnap = tableSnap('spydb_ui_test', 'id')
await dblclick(cmpCell('right', sb, 'name')); await key('a', MOD); await type('ghost'); await key('Enter'); await key('s', MOD); await sleep(800)
check('an edit of that deleted row from the right: refused (it wasn’t found)', await waitFor(`/id = ${sb}/.test(${cmpSide('right')}.querySelector('.changes-error')?.innerText ?? '') && /wasn't found|deleted/.test(${cmpSide('right')}.querySelector('.changes-error')?.innerText ?? '')`), await rightError())
onlyThese('the refused edit of a deleted row: nothing written, nothing put back', 'spydb_ui_test', 'id', sameSnap, [])
await rightDiscard()
await rightClick(`${cmpRow('right', sb)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled || /changed|deleted|wasn't found|no longer/i.test(document.querySelector('.delete-rows .banner, .delete-rows [class*="error"]')?.innerText ?? '')`)
if (await evaluate(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)) await click(`document.querySelector('.delete-rows .btn-danger')`)
check('a delete of that row from the right: refused, saying so', await waitFor(`/changed|deleted|wasn't found|no longer/i.test(document.querySelector('.delete-rows')?.innerText ?? '') && !/Deleted 1 row/.test(${cmpSide('right')}.querySelector('.changes-bar')?.innerText ?? '')`), [await evaluate(`document.querySelector('.delete-rows')?.innerText`), await evaluate(`${cmpSide('right')}.querySelector('.changes-bar')?.innerText`)])
onlyThese('the refused delete of a deleted row: nothing else deleted', 'spydb_ui_test', 'id', sameSnap, [])
if (await evaluate(`!!document.querySelector('.delete-rows')`)) { await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`) }
await click(`document.querySelector('.tab.active .tab-close')`)
await waitFor(`![...document.querySelectorAll('.tabbar .tab-title')].some((t) => t.innerText.includes('⇄'))`)

// ===== Compare, Show differences: among the rows loaded on both sides, rows with no match on the other side are marked,
// and in matched rows (by key) the cells that differ. Checked against what Postgres holds. =====
for (let i = 0; i < 8; i++) {
  const open = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test')`
  if (!(await evaluate(`!!${open}`))) break
  await click(`${open}.querySelector('.tab-close')`); await sleep(250)
}
await openTable('spydb_ui_test')
await rightClick(`document.querySelector('.tab.active')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_test'`)
await cmpLoaded('left'); await cmpLoaded('right')
const diffBar = () => evaluate(`document.querySelector('.tab-panel:not([hidden]) .compare-diff-summary')?.innerText ?? ''`)
const diffToggle = `document.querySelector('.tab-panel:not([hidden]) .compare-diff-toggle')`
const marked = (s, cls) => evaluate(`[...${cmpGrid(s)}.querySelectorAll('tbody.grid-rows tr.${cls}')].map((tr) => tr.querySelector('td[data-col="0"]').innerText).sort((a, b) => a - b).join(',')`)
const diffCells = (s) => evaluate(`[...${cmpGrid(s)}.querySelectorAll('td.cell-diff')].map((td) => td.closest('tr').querySelector('td[data-col="0"]').innerText + ':' + [...${cmpGrid(s)}.querySelectorAll('thead th')][[...td.parentElement.children].indexOf(td)].querySelector('.grid-col-name').innerText).sort().join(',')`)
const nRows = Number(sql('select count(*) from spydb_ui_test'))
await click(diffToggle)
check('Show differences on the same table: nothing differs, every row the same', await waitFor(`/^0 differ · 0 only on the left · 0 only on the right · ${nRows} the same/.test(document.querySelector('.tab-panel:not([hidden]) .compare-diff-summary')?.innerText ?? '')`) && (await diffBar()).includes('matched by id'), await diffBar())
check('…and no row or cell marked', (await marked('left', 'diff-changed')) === '' && (await marked('left', 'diff-only')) === '' && (await diffCells('left')) === '', null)
const [d1, d2] = sql(`select string_agg(id::text, ',' order by id) from (select id from spydb_ui_test order by id limit 2) q`).split(',')
sql(`update spydb_ui_test set name = 'changed behind' where id = ${d1}`)
await click(`${cmpSide('right')}.querySelector('[aria-label="Reload rows"]')`); await cmpLoaded('right')
check(`a name changed in Postgres, the right side read again: row ${d1} differs, in name only, marked on both sides`, await waitFor(`/^1 differs · 0 only on the left · 0 only on the right/.test(document.querySelector('.tab-panel:not([hidden]) .compare-diff-summary')?.innerText ?? '')`) && (await marked('left', 'diff-changed')) === d1 && (await marked('right', 'diff-changed')) === d1 && (await diffCells('left')) === `${d1}:name` && (await diffCells('right')) === `${d1}:name`, [await diffBar(), await diffCells('left'), await diffCells('right')])
await cmpFilter('right', 0, 'id', 'eq', d2); await click(cmpButton('right', 'Apply')); await cmpLoaded('right')
check(`the right filtered to id ${d2}: every other loaded left row is only on the left`, await waitFor(`/0 differ · ${nRows - 1} only on the left · 0 only on the right · 1 the same/.test(document.querySelector('.tab-panel:not([hidden]) .compare-diff-summary')?.innerText ?? '')`) && (await marked('left', 'diff-only')).split(',').length === nRows - 1 && !(await marked('left', 'diff-only')).split(',').includes(d2), await diffBar())
await click(cmpButton('right', 'Clear')); await cmpLoaded('right')
await cmpPick('right', 'spydb_ui_big')
check('another table on the right (spydb_ui_big): matched by id, the columns both have compared', await waitFor(`/matched by id/.test(document.querySelector('.tab-panel:not([hidden]) .compare-diff-summary')?.innerText ?? '') && ${cmpGrid('right')}?.querySelectorAll('tbody.grid-rows tr').length === 100`), await diffBar())
await click(diffToggle)
check('Hide differences: no marks, no summary', await waitFor(`!document.querySelector('.tab-panel:not([hidden]) .compare-diff-summary') && !${cmpGrid('left')}.querySelector('tr.diff-only, tr.diff-changed, td.cell-diff')`), await diffBar())
sql(`update spydb_ui_test set name = 'name ${d1}' where id = ${d1}`)
await click(`document.querySelector('.tab.active .tab-close')`)

// ===== Monitor (Postgres): figures, graphs, top queries, sessions (cancel a query, end a session), tables. It reads only
// statistics views; Cancel and End act only on the session shown. Two psql processes make a real lock wait. =====
{
const psql = (script) => {
  const child = spawn(process.env.E2E_PSQL ?? 'psql', ['-h', 'localhost', '-U', pg.user, '-d', pg.db, '-v', 'ON_ERROR_STOP=1', '-X', '-q'],
    { env: { ...process.env, PGPASSWORD: pg.password ?? '' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { out += d })
  const done = new Promise((resolve) => child.on('exit', (code) => resolve({ code, out })))
  child.stdin.end(script)
  return { child, done, output: () => out }
}
const mon = `[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelector('.mon')`
await click(`document.querySelector('.sidebar-footer [aria-label="Monitor"]')`)
check('the sidebar’s Monitor button opens the Monitor tab', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'Monitor' && !!${mon}`), await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`))
await evaluate(`(() => { const s = [...${mon}.querySelectorAll('.mon-select select')][1]; const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(s, '2'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
check('the figures: connections out of max, the database’s size', await waitFor(`(() => { const t = [...${mon}.querySelectorAll('.mon-tile')].map((x) => x.innerText.replace(/\\s+/g, ' ')); return t.some((x) => /^CONNECTIONS \\d+ \\/ \\d+/.test(x)) && t.some((x) => /^DATABASE SIZE [\\d.]+ (kB|MB|GB)/.test(x)) })()`, 15000),
  await evaluate(`[...${mon}.querySelectorAll('.mon-tile')].map((x) => x.innerText)`))
sql(`insert into spydb_ui_big select g, 'M', g from generate_series(100000, 100999) g`)
check('graphs: 4, and after the next samples the rows written show', await waitFor(`${mon}.querySelectorAll('.mon-chart').length === 4 && [...${mon}.querySelectorAll('.mon-chart')].find((c) => c.getAttribute('aria-label') === 'Rows per second')?.querySelectorAll('polyline').length > 0`, 20000),
  await evaluate(`${mon}.querySelectorAll('.mon-chart polyline').length`))
check('…transactions per second is a number', await waitFor(`/^TRANSACTIONS \\/ S [\\d.]+k?/.test([...${mon}.querySelectorAll('.mon-tile')][1]?.innerText.replace(/\\s+/g, ' ') ?? '')`, 10000), await evaluate(`[...${mon}.querySelectorAll('.mon-tile')][1]?.innerText`))
sql(`delete from spydb_ui_big where id >= 100000`)
const hasStatements = sql(`select count(*) from pg_extension where extname = 'pg_stat_statements'`) === '1'
check(hasStatements ? 'top queries: listed' : 'top queries: without pg_stat_statements, it says how to add it',
  await waitFor(hasStatements ? `${mon}.querySelectorAll('.mon-queries tbody tr').length > 0` : `/CREATE EXTENSION pg_stat_statements/.test(${mon}.querySelector('[aria-label="Top queries"] .mon-panel-note.warn')?.innerText ?? '')`, 10000),
  await evaluate(`${mon}.querySelector('[aria-label="Top queries"]')?.innerText`))
check('tables: spydb_ui_big among the tables, with its size', await waitFor(`[...${mon}.querySelectorAll('[aria-label="Tables"] tbody tr')].some((r) => r.innerText.includes('public.spydb_ui_big'))`, 35000),
  await evaluate(`[...${mon}.querySelectorAll('[aria-label="Tables"] tbody tr')].map((r) => r.innerText.split('\\t')[0]).slice(0, 8)`))

// A real lock wait: the holder updates a row and keeps its transaction open; the waiter updates the same row.
const lockId = sql(`select min(id) from spydb_ui_test`)
const holder = psql(`BEGIN;\nUPDATE spydb_ui_test SET name = 'monitor holds' WHERE id = ${lockId};\nSELECT 'monitor holds', pg_sleep(60);\n`)
await sleep(800)
const waiter = psql(`UPDATE spydb_ui_test SET name = 'monitor waits' WHERE id = ${lockId};\n`)
const row = (part) => `[...${mon}.querySelectorAll('.mon-sessions tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(part)}))`
check('sessions: the waiting one says which session locks it, and the holder that it blocks others',
  await waitFor(`!!${row('monitor waits')}?.innerText.match(/locked by \\d+/) && !!${row('monitor holds')}?.innerText.includes('blocks others')`, 15000),
  await evaluate(`[...${mon}.querySelectorAll('.mon-sessions tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').slice(0, 160))`))
check('…and the figure counts 1 session waiting on locks', await waitFor(`/^WAITING ON LOCKS [1-9]/.test([...${mon}.querySelectorAll('.mon-tile')][4]?.innerText.replace(/\\s+/g, ' ') ?? '')`), await evaluate(`[...${mon}.querySelectorAll('.mon-tile')][4]?.innerText`))
await shot(`${shots}/p-monitor.png`)
await click(`[...${row('monitor waits')}.querySelectorAll('button')].find((b) => b.innerText === 'Cancel query')`)
check('Cancel query asks first, naming the session and its query', await waitFor(`/Cancel the query of session \\d+/.test(document.querySelector('[role="alertdialog"]')?.innerText ?? '') && document.querySelector('[role="alertdialog"]')?.innerText.includes('monitor waits')`), await evaluate(`document.querySelector('[role="alertdialog"]')?.innerText`))
await click(`[...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.innerText === 'Cancel query')`)
const w = await Promise.race([waiter.done, sleep(8000).then(() => null)])
check('…confirmed: Postgres cancelled the waiting statement (its psql says so), and the row is unchanged', w !== null && /canceling statement due to user request/.test(w.out) && sql(`select name from spydb_ui_test where id = ${lockId}`) !== 'monitor waits',
  [w, sql(`select name from spydb_ui_test where id = ${lockId}`)])
await click(`[...${row('monitor holds')}.querySelectorAll('button')].find((b) => b.innerText === 'End session')`)
await click(`[...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.innerText === 'End session')`)
const h = await Promise.race([holder.done, sleep(8000).then(() => null)])
check('End session: Postgres closed that connection; its open transaction rolled back (the row isn’t "monitor holds")', h !== null && /terminat/i.test(h.out) && sql(`select name from spydb_ui_test where id = ${lockId}`) !== 'monitor holds',
  [h, sql(`select name from spydb_ui_test where id = ${lockId}`)])
check('…and both are gone from the sessions', await waitFor(`!${row('monitor holds')} && !${row('monitor waits')}`, 10000), null)
await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'Monitor').querySelector('.tab-close')`)
}

// ===== ⌘W / Ctrl+W: closes the active tab, one per press; a tab with unsaved edits asks first =====
{
await openTable('spydb_ui_big')
await openTable('spydb_ui_pair')
const titles = () => evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`)
const n0 = (await titles()).length
await evaluate(`document.activeElement?.blur()`)
await key('w', MOD)
check('⌘W closes the active tab (spydb_ui_pair), and only it', await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${n0 - 1} && ![...document.querySelectorAll('.tabbar .tab .tab-title')].some((t) => t.innerText === 'spydb_ui_pair')`), await titles())
const nextActive = await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`)
await key('w', MOD)
check('⌘W again closes the next one, one per press', await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${n0 - 2} && ![...document.querySelectorAll('.tabbar .tab .tab-title')].some((t) => t.innerText === ${JSON.stringify(nextActive)})`), [nextActive, await titles()])
await openTable('spydb_ui_pair')
await dblclick(`__t.grid().querySelector('tbody tr td[data-col="2"]')`); await key('a', MOD); await type('unsaved'); await key('Enter')
await waitFor(`!!document.querySelector('.tab.active .tab-dirty')`)
await evaluate(`document.activeElement?.blur()`)
await key('w', MOD)
check('⌘W on a tab with unsaved edits: it asks first, and the tab stays', await waitFor(`!!document.querySelector('.confirm-dialog, [role="alertdialog"], .modal')`) && (await titles()).includes('spydb_ui_pair'), await evaluate(`document.querySelector('.confirm-dialog, [role="alertdialog"], .modal')?.innerText`))
await click(`[...document.querySelectorAll('.confirm-dialog button, [role="alertdialog"] button, .modal button')].find((b) => /close|discard/i.test(b.innerText))`)
check('…confirmed: closed, nothing saved', await waitFor(`![...document.querySelectorAll('.tabbar .tab .tab-title')].some((t) => t.innerText === 'spydb_ui_pair')`) && sql(`select count(*) from spydb_ui_pair where note = 'unsaved'`) === '0', await titles())
}

// ===== Keyboard shortcuts: change a key (⌘P → ⌘K), a clash, a system key refused, the editor's Run key, kept on disk
// (a reload keeps them), Reset all. =====
{
const dlg = `document.querySelector('.keys-dialog')`
const rowOf = (id) => `${dlg}.querySelector('.keys-row[data-action="${id}"]')`
const keyText = (id) => evaluate(`${rowOf(id)}?.querySelector('.keys-key')?.innerText ?? ''`)
const mac = await evaluate(`/Mac/.test(navigator.platform)`)
const lbl = (k) => (mac ? `⌘${k}` : `Ctrl+${k}`)
const paletteOpen = `!!document.querySelector('.palette:not(.theme-picker) input[aria-label="Table name"]')`
await evaluate(`document.activeElement?.blur()`)
await key(',', MOD)
check('⌘, (Ctrl+,) opens Keyboard shortcuts, every action with its key', await waitFor(`${dlg}?.querySelectorAll('.keys-row').length === 13`) && (await keyText('palette')) === lbl('P') && (await keyText('closeTab')) === lbl('W'),
  [await keyText('palette'), await keyText('closeTab')])
await click(`${rowOf('palette')}.querySelector('.keys-key')`)
check('…click a key: it waits for the new keys', await waitFor(`${rowOf('palette')}.classList.contains('waiting') && ${rowOf('palette')}.innerText.includes('Press the keys')`), await evaluate(`${rowOf('palette')}?.innerText`))
await key('c', MOD)
check('a system key (⌘C, Copy) is refused, and it keeps waiting', await waitFor(`/Copy: pick another/.test(${rowOf('palette')}.querySelector('.keys-problem')?.innerText ?? '')`) && (await keyText('palette')).includes('Press the keys'), await evaluate(`${rowOf('palette')}?.innerText`))
await key('k', MOD)
check('⌘K: Go to a table now has ⌘K, kept at once', await waitFor(`${rowOf('palette')}.querySelector('.keys-key')?.innerText === ${JSON.stringify(lbl('K'))} && /Go to a table or collection: /.test(${dlg}.querySelector('.keys-saved')?.innerText ?? '')`), await keyText('palette'))
await click(`${rowOf('newQuery')}.querySelector('.keys-key')`)
await key('k', MOD)
check('the same key for New query tab: it says whose key it is and asks', await waitFor(`/is Go to a table or collection’s key/.test((${rowOf('newQuery')}.querySelector('.keys-clash')?.innerText ?? '').replace(/\\s+/g, ' '))`), await evaluate(`${rowOf('newQuery')}?.innerText`))
await click(`[...${rowOf('newQuery')}.querySelectorAll('button')].find((b) => b.innerText === 'Cancel')`)
check('…Cancel: nothing changed', (await keyText('newQuery')) === lbl('T') && (await keyText('palette')) === lbl('K'), [await keyText('newQuery'), await keyText('palette')])
await click(`${rowOf('run')}.querySelector('.keys-key')`)
await key('j', MOD)
check('Run in the SQL editor: ⌘J', await waitFor(`${rowOf('run')}.querySelector('.keys-key')?.innerText === ${JSON.stringify(lbl('J'))}`), await keyText('run'))
await key('Escape')
check('Esc closes the panel', await waitFor(`!${dlg}`), null)
check('the sidebar’s hint says the new key', await waitFor(`document.querySelector('.sidebar-search .kbd-hint kbd')?.innerText === ${JSON.stringify(lbl('K'))}`), await evaluate(`document.querySelector('.sidebar-search .kbd-hint kbd')?.innerText`))
await evaluate(`document.activeElement?.blur()`)
await key('p', MOD)
await sleep(300)
check('⌘P no longer opens the table list', !(await evaluate(paletteOpen)), null)
await key('k', MOD)
check('⌘K opens it', await waitFor(paletteOpen), null)
await key('Escape')
await key('t', MOD)
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query')`)
await click(`__t.pane().querySelector('.cm-content')`); await type('SELECT 4242 AS shortcut_run')
await key('Enter', MOD)
await sleep(600)
const ranCol = `[...__t.pane().querySelectorAll('.grid-col-name')].some((n) => n.innerText === 'shortcut_run')`
check('in the SQL editor ⌘↵ no longer runs…', !(await evaluate(ranCol)), await evaluate(`__t.pane().querySelector('.tab-notice')?.innerText ?? ''`))
check('…the hint says ⌘J', (await evaluate(`__t.pane().querySelector('.sql-pane-hint')?.innerText ?? ''`)).startsWith(`${lbl('J')} run`), await evaluate(`__t.pane().querySelector('.sql-pane-hint')?.innerText`))
await key('j', MOD)
check('…⌘J runs it: the result has its column', await waitFor(ranCol), await evaluate(`__t.pane().querySelector('.tab-notice')?.innerText ?? ''`))
await click(`document.querySelector('.tab.active .tab-close')`)
// Kept on disk: a reload (a restart of the window) keeps them.
await evaluate(`location.reload()`)
await sleep(1500)
await waitFor(`!!document.querySelector('.rail')`, 20000)
await sleep(800)
await key(',', MOD)
check('after a reload: ⌘K and ⌘J are still the keys (read back from shortcuts.json)', await waitFor(`${rowOf('palette')}?.querySelector('.keys-key')?.innerText === ${JSON.stringify(lbl('K'))} && ${rowOf('run')}?.querySelector('.keys-key')?.innerText === ${JSON.stringify(lbl('J'))}`, 10000),
  [await keyText('palette'), await keyText('run')])
await click(`[...${dlg}.querySelectorAll('.keys-tools button')].find((b) => b.innerText === 'Reset all')`)
check('Reset all: every key back to its default', await waitFor(`${rowOf('palette')}.querySelector('.keys-key')?.innerText === ${JSON.stringify(lbl('P'))} && ${rowOf('run')}.querySelector('.keys-key')?.innerText === ${JSON.stringify(mac ? '⌘↵' : 'Ctrl+Enter')}`),
  [await keyText('palette'), await keyText('run')])
await key('Escape')
// Connected again after the reload, as the suite was.
await waitFor(`[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database')) || !!document.querySelector('.tree-item')`, 20000)
if (!(await evaluate(`!!document.querySelector('.tree-item')`))) {
  for (const [l, v] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(l, v)
  if (pg.password) await setField('Password', pg.password)
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect')`)
}
check('…and connected again, with the tables', await waitFor(`[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes('spydb_ui_test'))`, 20000), null)
await evaluate(helpers)
}

// ===== Triggers (Postgres): a table's triggers, their function's code; enable, disable, edit, make, delete. Every change
// shows its SQL first, runs in one transaction, and is refused (nothing changed) when what was loaded changed since. =====
{
const trigState = () => sql(`select coalesce(string_agg(t.tgname || ':' || t.tgenabled::text || ':' || pg_get_triggerdef(t.oid, true), ' | ' order by t.tgname), '') from pg_trigger t where t.tgrelid = 'spydb_ui_trig'::regclass and not t.tgisinternal`)
  + ' # ' + sql(`select string_agg(p.proname || ':' || md5(pg_get_functiondef(p.oid)), ' | ' order by p.proname) from pg_proc p where p.proname like 'spydb_ui_trig%'`)
  + ' # ' + sql(`select string_agg(id || ':' || status || ':' || n, ' | ' order by id) from spydb_ui_trig`)
const dlg = `document.querySelector('.triggers-dialog')`
const items = () => evaluate(`[...${dlg}.querySelectorAll('.trg-item:not(.trg-new) .trg-item-name')].map((e) => e.innerText)`)
const pick = (name) => click(`[...${dlg}.querySelectorAll('.trg-item')].find((b) => b.querySelector('.trg-item-name')?.innerText === '${name}')`)
const editorOf = (label) => `[...${dlg}.querySelectorAll('.trg-code')].find((c) => c.querySelector('.trg-code-label').innerText.toLowerCase().startsWith('${label}')).querySelector('.cm-content')`
const setCode = (label, text) => evaluate(`(() => { const v = ${editorOf(label)}.cmTile.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(text)} } }) })()`)
const codeOf = (label) => evaluate(`${editorOf(label)}.cmTile.view.state.doc.toString()`)
const confirmBox = `${dlg}.querySelector('.trg-confirm')`
const confirmRun = async () => { await waitFor(`!!${confirmBox}?.querySelector('.trg-confirm-sql')`, 10000); await click(`[...${confirmBox}.querySelectorAll('.trg-confirm-actions button')].at(-1)`) }

await openTable('spydb_ui_test')
check('a table whose only triggers are its foreign key’s: the Triggers button, with no count', await waitFor(`!!__t.pane().querySelector('.table-triggers') && !__t.pane().querySelector('.table-triggers .sidebar-count')`), await evaluate(`__t.pane().querySelector('.table-triggers')?.innerText`))
await openTable('spydb_ui_trig')
check('a table with 2 triggers: the Triggers button says 2', await waitFor(`__t.pane().querySelector('.table-triggers .sidebar-count')?.innerText === '2'`), await evaluate(`__t.pane().querySelector('.table-triggers')?.innerText`))
await click(`__t.pane().querySelector('.table-triggers')`)
check('the Triggers panel lists both, A to Z', await waitFor(`${dlg}?.querySelectorAll('.trg-item:not(.trg-new)').length === 2`) && JSON.stringify(await items()) === '["inserted","status_changed"]', await items())
await pick('status_changed')
check('status_changed: when it fires, only when, what it runs, and the other trigger with the same function',
  await waitFor(`(() => { const f = ${dlg}.querySelector('.trg-facts')?.innerText ?? ''; return f.includes('AFTER UPDATE OF status, for each row') && f.includes('(old.status IS DISTINCT FROM new.status)') && f.includes('spydb_ui_trig_notify()') && f.includes('inserted on public.spydb_ui_trig') })()`),
  await evaluate(`${dlg}.querySelector('.trg-facts')?.innerText`))
check('…its function’s code, as Postgres keeps it', (await codeOf('function')).includes("PERFORM pg_notify('spydb_status', NEW.id::text)") && (await codeOf('trigger')).startsWith('CREATE TRIGGER status_changed AFTER UPDATE OF status ON spydb_ui_trig'),
  [await codeOf('function'), await codeOf('trigger')])
await shot(`${shots}/p-triggers.png`)

// Disable, then enable: the SQL first, then Postgres says so.
let before = trigState()
await click(`[...${dlg}.querySelectorAll('.trg-head-actions button')].find((b) => b.innerText.startsWith('Disable'))`)
check('Disable…: the exact SQL to run, before it runs', await waitFor(`${confirmBox}?.querySelector('.trg-confirm-sql')?.innerText === 'ALTER TABLE "public"."spydb_ui_trig" DISABLE TRIGGER "status_changed";'`, 10000),
  await evaluate(`${confirmBox}?.innerText`))
check('…nothing runs until it is confirmed', trigState() === before, trigState())
await confirmRun()
check('…confirmed: Postgres has it disabled, and the panel says so', await waitFor(`!${confirmBox} && [...${dlg}.querySelectorAll('.trg-item')].find((b) => b.innerText.includes('status_changed'))?.innerText.includes('disabled')`) && sql(`select tgenabled::text from pg_trigger where tgname = 'status_changed'`) === 'D',
  sql(`select tgenabled::text from pg_trigger where tgname = 'status_changed'`))
sql(`update spydb_ui_trig set status = 'X' where id = 1`)
check('…and a status change no longer runs it', sql(`select count(*) from spydb_ui_trig_log`) === '0', sql(`select count(*) from spydb_ui_trig_log`))
await click(`[...${dlg}.querySelectorAll('.trg-head-actions button')].find((b) => b.innerText.startsWith('Enable'))`)
await confirmRun()
check('Enable: enabled again in Postgres', await waitFor(`!${confirmBox}`) && sql(`select tgenabled::text from pg_trigger where tgname = 'status_changed'`) === 'O', sql(`select tgenabled::text from pg_trigger where tgname = 'status_changed'`))

// Edit the function: the warning names the other trigger; the new code runs from the next change.
await setCode('function', (await codeOf('function')).replace("'status '", "'status v2 '"))
await click(`[...${dlg}.querySelectorAll('.trg-code')].find((c) => c.querySelector('.trg-code-label').innerText.toLowerCase().startsWith('function')).querySelector('.btn')`)
check('Save function…: the SQL, and a warning that another trigger runs it too', await waitFor(`${confirmBox}?.querySelector('.trg-confirm-sql')?.innerText.startsWith('CREATE OR REPLACE FUNCTION public.spydb_ui_trig_notify()') && ${confirmBox}.querySelector('.trg-warnings')?.innerText.includes('inserted on public.spydb_ui_trig')`, 10000),
  await evaluate(`${confirmBox}?.innerText`))
await confirmRun()
await waitFor(`!${confirmBox}`)
sql(`update spydb_ui_trig set status = 'Y' where id = 2`)
check('…saved: a status change now runs the new code', sql(`select string_agg(what, ',') from spydb_ui_trig_log`) === 'status v2 2', sql(`select string_agg(what, ',') from spydb_ui_trig_log`))

// Edit the trigger itself: one more column.
await setCode('trigger', (await codeOf('trigger')).replace('AFTER UPDATE OF status ON', 'AFTER UPDATE OF status, n ON'))
await click(`[...${dlg}.querySelectorAll('.trg-code')].find((c) => c.querySelector('.trg-code-label').innerText.toLowerCase().startsWith('trigger')).querySelector('.btn')`)
check('Save trigger…: a DROP and the new CREATE TRIGGER, in one transaction', await waitFor(`/^DROP TRIGGER "status_changed" ON "public"."spydb_ui_trig";\\n\\nCREATE TRIGGER status_changed AFTER UPDATE OF status, n ON/.test(${confirmBox}?.querySelector('.trg-confirm-sql')?.innerText ?? '')`, 10000),
  await evaluate(`${confirmBox}?.innerText`))
await confirmRun()
check('…saved: Postgres has the new trigger', await waitFor(`!${confirmBox}`) && sql(`select pg_get_triggerdef(oid, true) from pg_trigger where tgname = 'status_changed'`).includes('AFTER UPDATE OF status, n ON'), sql(`select pg_get_triggerdef(oid, true) from pg_trigger where tgname = 'status_changed'`))

// Refused, nothing changed: two statements in one box; a trigger someone changed since it was loaded.
before = trigState()
await setCode('trigger', `CREATE TRIGGER status_changed AFTER UPDATE ON spydb_ui_trig FOR EACH ROW EXECUTE FUNCTION spydb_ui_trig_notify(); DROP TABLE spydb_ui_trig_log`)
await click(`[...${dlg}.querySelectorAll('.trg-code')].find((c) => c.querySelector('.trg-code-label').innerText.toLowerCase().startsWith('trigger')).querySelector('.btn')`)
await confirmRun()
check('two statements in one box: refused, it says so, and nothing changed (the log table is still there)', await waitFor(`/Only one statement can run here/.test(${confirmBox}?.querySelector('.trg-confirm-error')?.innerText ?? '')`, 10000) && trigState() === before && sql(`select to_regclass('spydb_ui_trig_log') is not null`) === 't',
  [await evaluate(`${confirmBox}?.innerText`), trigState()])
await click(`[...${confirmBox}.querySelectorAll('.trg-confirm-actions button')][0]`)
await click(`[...${dlg}.querySelectorAll('.trg-code')].find((c) => c.querySelector('.trg-code-label').innerText.toLowerCase().startsWith('trigger')).querySelector('.link-btn')`)
sql(`drop trigger inserted on spydb_ui_trig; create trigger inserted after insert or delete on spydb_ui_trig for each row execute function spydb_ui_trig_notify()`)
before = trigState()
await pick('inserted')
await click(`[...${dlg}.querySelectorAll('.trg-head-actions button')].find((b) => b.innerText.startsWith('Delete'))`)
await confirmRun()
check('a trigger changed since it was loaded: Delete is refused, nothing changed', await waitFor(`/isn.t there any more|changed since you loaded it/.test(${confirmBox}?.querySelector('.trg-confirm-error')?.innerText ?? '')`, 10000) && trigState() === before,
  [await evaluate(`${confirmBox}?.innerText`), trigState()])
await click(`[...${confirmBox}.querySelectorAll('.trg-confirm-actions button')][0]`)
await click(`${dlg}.querySelector('.details-head .sidebar-icon-btn')`)
await click(`__t.pane().querySelector('.table-triggers')`)
await waitFor(`${dlg}?.querySelectorAll('.trg-item:not(.trg-new)').length === 2`)

// A new trigger, from the template: its function and the trigger; a second time, refused (the function exists).
await click(`${dlg}.querySelector('.trg-new')`)
check('New trigger: a function and a trigger to start from', await waitFor(`(${editorOf('function')})?.innerText.includes('CREATE FUNCTION public.spydb_ui_trig_after_update() RETURNS trigger')`) && (await codeOf('trigger')).includes('AFTER UPDATE ON public.spydb_ui_trig'),
  await codeOf('trigger'))
await click(`[...${dlg}.querySelectorAll('.trg-actions button')].find((b) => b.innerText.startsWith('Create trigger'))`)
check('Create trigger…: the function first, then the trigger', await waitFor(`/^CREATE FUNCTION public\\.spydb_ui_trig_after_update\\(\\)[\\s\\S]*;\\n\\nCREATE TRIGGER spydb_ui_trig_after_update\\n/.test(${confirmBox}?.querySelector('.trg-confirm-sql')?.innerText ?? '')`, 10000),
  await evaluate(`${confirmBox}?.innerText`))
await confirmRun()
check('…made: 3 triggers, the new one picked, and the button says 3', await waitFor(`!${confirmBox} && ${dlg}.querySelectorAll('.trg-item:not(.trg-new)').length === 3 && ${dlg}.querySelector('.trg-name')?.innerText === 'spydb_ui_trig_after_update'`) && sql(`select count(*) from pg_trigger where tgrelid = 'spydb_ui_trig'::regclass and not tgisinternal`) === '3',
  await items())
before = trigState()
await click(`${dlg}.querySelector('.trg-new')`)
await click(`[...${dlg}.querySelectorAll('.trg-actions button')].find((b) => b.innerText.startsWith('Create trigger'))`)
await confirmRun()
check('the same new trigger again: refused (the function exists), nothing changed', await waitFor(`/exists already|already exists/.test(${confirmBox}?.querySelector('.trg-confirm-error')?.innerText ?? '')`, 10000) && trigState() === before,
  [await evaluate(`${confirmBox}?.innerText`), trigState()])
await click(`[...${confirmBox}.querySelectorAll('.trg-confirm-actions button')][0]`)
await pick('spydb_ui_trig_after_update')
await click(`[...${dlg}.querySelectorAll('.trg-head-actions button')].find((b) => b.innerText.startsWith('Delete'))`)
check('Delete…: DROP TRIGGER, and a note that its function stays', await waitFor(`${confirmBox}?.querySelector('.trg-confirm-sql')?.innerText === 'DROP TRIGGER "spydb_ui_trig_after_update" ON "public"."spydb_ui_trig";' && ${confirmBox}.querySelector('.trg-warnings')?.innerText.includes('function stays')`, 10000),
  await evaluate(`${confirmBox}?.innerText`))
await confirmRun()
check('…deleted in Postgres; its function stays', await waitFor(`!${confirmBox} && ${dlg}.querySelectorAll('.trg-item:not(.trg-new)').length === 2`) && sql(`select count(*) from pg_trigger where tgname = 'spydb_ui_trig_after_update'`) === '0' && sql(`select count(*) from pg_proc where proname = 'spydb_ui_trig_after_update'`) === '1',
  await items())
await key('Escape')
check('Esc closes the panel; the button says 2', await waitFor(`!${dlg} && __t.pane().querySelector('.table-triggers .sidebar-count')?.innerText === '2'`), await evaluate(`__t.pane().querySelector('.table-triggers')?.innerText`))
// Table details lists them too.
await rightClick(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_trig') && !b.innerText.includes('log'))`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Table details…')`)
check('Table details: a Triggers section with both', await waitFor(`(() => { const s = [...document.querySelectorAll('.details-section')].find((x) => x.getAttribute('aria-label') === 'Triggers'); return s && s.innerText.includes('status_changed') && s.innerText.includes('inserted') && s.innerText.includes('AFTER UPDATE OF status, n, for each row') })()`),
  await evaluate(`[...document.querySelectorAll('.details-section')].map((x) => x.innerText).join(' | ')`))
await key('Escape')
}

// ===== Columns: draw only the columns picked (the Columns button, a header's right-click menu). The rows keep every value,
// so saves and deletes still find their rows with the key hidden; find, copy and the arrows see only what is drawn. =====
// A fresh tab: the old ones keep the filters and sorts of earlier checks.
for (let i = 0; i < 8; i++) {
  const open = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test')`
  if (!(await evaluate(`!!${open}`))) break
  await click(`${open}.querySelector('.tab-close')`); await sleep(250)
}
await openTable('spydb_ui_test')
await evaluate(CAPTURE_COPIES)
const colsShown = () => evaluate(`[...__t.grid().querySelectorAll('thead th[data-col]')].map((th) => th.querySelector('.grid-col-name')?.innerText)`)
const colsButton = () => evaluate(`__t.pane().querySelector('.columns-btn')?.innerText.trim()`)
const colItem = (name) => `[...__t.pane().querySelectorAll('.columns-item')].find((li) => li.querySelector('.columns-name').innerText === '${name}')`
const headerMenu = async (name) => { await rightClick(`[...__t.grid().querySelectorAll('thead th[data-col]')].find((th) => th.querySelector('.grid-col-name')?.innerText === '${name}')`); return evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => [b.innerText.trim(), b.disabled])`) }
const menuClick = (label) => click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === '${label}')`)
const allCols = await colsShown()
check('Columns: the button is there, and all 10 columns show to start with', (await colsButton()) === 'Columns' && allCols.length === 10, [await colsButton(), allCols])
await click(`__t.pane().querySelector('.columns-btn')`)
const listed = await evaluate(`[...__t.pane().querySelectorAll('.columns-item .columns-name')].map((e) => e.innerText)`)
check('the menu lists the 10 columns, all ticked, its search box focused', listed.length === 10 && (await evaluate(`[...__t.pane().querySelectorAll('.columns-item input')].every((i) => i.checked)`)) && (await evaluate(`document.activeElement?.getAttribute('aria-label')`)) === 'Search columns', listed)
await type('wide')
check('typing “wide” narrows the list to wide1–wide4', JSON.stringify(await evaluate(`[...__t.pane().querySelectorAll('.columns-item .columns-name')].map((e) => e.innerText)`)) === '["wide1","wide2","wide3","wide4"]', await evaluate(`[...__t.pane().querySelectorAll('.columns-item .columns-name')].map((e) => e.innerText)`))
await key('Enter')
check('Enter in the search box doesn’t run the filters: the menu stays open', await evaluate(`!!__t.pane().querySelector('.columns-menu')`), null)
await setValue(`__t.pane().querySelector('.columns-menu input[aria-label="Search columns"]')`, '') // ⌘A doesn't select an input's text in headless Chrome on macOS
await evaluate(`${colItem('name')}.querySelector('.columns-only').click()`)
check('“only” on name: the grid draws just name; the button says 1/10; the footer says so', await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === 1`) && JSON.stringify(await colsShown()) === '["name"]' && (await colsButton()) === 'Columns 1/10' && (await evaluate(`__t.pane().querySelector('.grid-footer .grid-status').innerText`)).includes('1 of 10 columns'), [await colsShown(), await colsButton(), await evaluate(`__t.pane().querySelector('.grid-footer .grid-status').innerText`)])
check('…its box can’t be unticked: one column always shows', await evaluate(`${colItem('name')}.querySelector('input').disabled`), null)
const allRows = Number(sql('select count(*) from spydb_ui_test'))
check(`…and still all ${allRows} rows`, (await evaluate(`__t.grid().querySelectorAll('tbody tr').length`)) === allRows, await evaluate(`__t.grid().querySelectorAll('tbody tr').length`))
await key('Escape')
check('Esc closes the menu', await waitFor(`!__t.pane().querySelector('.columns-menu')`), null)
// With the key hidden, an edit and a delete still go to the row meant.
const rowAt = (n) => `__t.grid().querySelectorAll('tbody tr')[${n}]`
const editId = sql('select id from spydb_ui_test order by id offset 2 limit 1')
let colSnap = tableSnap('spydb_ui_test', 'id')
await dblclick(`${rowAt(2)}.querySelector('td[data-col="1"]')`); await key('a', MOD); await type('only name shown'); await key('Enter'); await key('s', MOD); await sleep(800)
check(`an edit with id hidden saves to its own row (id ${editId})`, await waitFor(`!document.querySelector('.tab.active .tab-dirty')`) && sql(`select name from spydb_ui_test where id = ${editId}`) === 'only name shown', sql(`select name from spydb_ui_test where id = ${editId}`))
onlyThese('an edit with the key hidden', 'spydb_ui_test', 'id', colSnap, [editId])
await rightClick(`${rowAt(2)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'CSV')`)
check('Copy as CSV with only name drawn: only name is copied', await waitFor(`typeof window.__copied === 'string' && window.__copied.split('\\n')[0].trim() === 'name' && window.__copied.includes('only name shown')`) && !(await evaluate(`window.__copied.includes('wwww')`)), await evaluate(`window.__copied`))
const delId2 = sql('select id from spydb_ui_test order by id offset 3 limit 1')
colSnap = tableSnap('spydb_ui_test', 'id')
await rightClick(`${rowAt(3)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check(`a delete with id hidden removes its own row (id ${delId2})`, await waitFor(`__t.grid().querySelectorAll('tbody tr').length === ${allRows - 1}`) && sql(`select count(*) from spydb_ui_test where id = ${delId2}`) === '0', sql(`select count(*) from spydb_ui_test where id = ${delId2}`))
onlyThese('a delete with the key hidden', 'spydb_ui_test', 'id', colSnap, [delId2])
// The arrows walk only the columns drawn.
await click(`${rowAt(0)}.querySelector('td[data-col="1"]')`); await key('ArrowRight'); await key('ArrowLeft'); await key('ArrowRight')
check('with one column drawn, ← and → stay on it', (await evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell`)) === '0-1', await evaluate(`__t.grid().querySelector('td.cell-selected')?.dataset.cell`))
// Tick id as well: id and name, in the table's order.
await click(`__t.pane().querySelector('.columns-btn')`)
await evaluate(`${colItem('id')}.querySelector('input').click()`)
check('ticking id too: id and name, in the table’s order; 2/10', await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === 2`) && JSON.stringify(await colsShown()) === '["id","name"]' && (await colsButton()) === 'Columns 2/10', [await colsShown(), await colsButton()])
await key('Escape')
// A header's right-click menu: Hide, Show only, Show all.
let hm = await headerMenu('name')
check('a header’s right-click menu: Hide name, Show only name, Show all columns', JSON.stringify(hm.map(([l]) => l)) === '["Hide name","Show only name","Show all columns"]' && hm.every(([, d]) => !d), hm)
await menuClick('Hide name')
check('Hide name: only id left', await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === 1`) && JSON.stringify(await colsShown()) === '["id"]', await colsShown())
hm = await headerMenu('id')
check('…Hide id and Show only id are off: it is the last one drawn', hm[0][1] === true && hm[1][1] === true && hm[2][1] === false, hm)
await menuClick('Show all columns')
check('Show all columns: all 10 again, the button says Columns', await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === 10`) && (await colsButton()) === 'Columns', [await colsShown(), await colsButton()])
// Find looks only at the columns drawn: wide1–wide4 hidden, "wwww" finds nothing; drawn again, it does.
await click(`__t.pane().querySelector('.columns-btn')`)
for (const w of ['wide1', 'wide2', 'wide3', 'wide4']) await evaluate(`${colItem(w)}.querySelector('input').click()`)
await key('Escape')
check('wide1–wide4 hidden: 6 columns drawn', await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === 6`), await colsShown())
await click(`${rowAt(0)}.querySelector('td[data-col="1"]')`); await key('f', MOD); await type('wwww')
check('⌘F “wwww” with wide1 hidden: no matches', await waitFor(`document.querySelector('.grid-find-count')?.innerText === 'No matches'`), await evaluate(`document.querySelector('.grid-find-count')?.innerText`))
await key('Escape')
await click(`__t.pane().querySelector('.columns-btn')`); await click(`[...__t.pane().querySelectorAll('.columns-menu .link-btn')].find((b) => b.innerText === 'Show all')`); await key('Escape')
await click(`${rowAt(0)}.querySelector('td[data-col="1"]')`); await key('f', MOD); await evaluate(`document.querySelector('.grid-find input').select()`); await type('wwww')
const wHits = Number(sql(`select count(*) from spydb_ui_test where wide1 like '%wwww%'`)) + Number(sql(`select count(*) from spydb_ui_test where name like '%wwww%'`))
check(`…all drawn again: “wwww” finds its ${wHits} cells`, wHits > 0 && await waitFor(`document.querySelector('.grid-find-count')?.innerText?.endsWith(' of ${wHits}')`), await evaluate(`document.querySelector('.grid-find-count')?.innerText`))
await key('Escape')
// A filter on a hidden column still filters; Apply keeps the choice.
await click(`__t.pane().querySelector('.columns-btn')`); await evaluate(`${colItem('name')}.querySelector('.columns-only').click()`); await key('Escape')
await setFilter(0, 'n', 'gte', '100'); await apply()
check('a filter on n while only name is drawn: exactly the rows Postgres says; n stays hidden', (await evaluate(`__t.grid().querySelectorAll('tbody tr').length`)) === Number(sql('select count(*) from spydb_ui_test where n >= 100')) && JSON.stringify(await colsShown()) === '["name"]', [await colsShown(), await evaluate(`__t.grid().querySelectorAll('tbody tr').length`)])
await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`)
// In Compare, each side draws its own columns.
await rightClick(`document.querySelector('.tab.active')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
await waitFor(`!!${cmpGrid('left')} && !!${cmpGrid('right')}`)
await rightClick(`[...${cmpGrid('left')}.querySelectorAll('thead th[data-col]')].find((th) => th.querySelector('.grid-col-name')?.innerText === 'n')`)
await menuClick('Show only n')
check('Compare: Show only n on the left draws just n there; the right draws all 10', await waitFor(`${cmpGrid('left')}.querySelectorAll('thead th[data-col]').length === 1 && ${cmpGrid('right')}.querySelectorAll('thead th[data-col]').length === 10`), [await evaluate(`${cmpGrid('left')}.querySelectorAll('thead th[data-col]').length`), await evaluate(`${cmpGrid('right')}.querySelectorAll('thead th[data-col]').length`)])
await click(`document.querySelector('.tab.active .tab-close')`)
await shot(`${shots}/columns.png`)

// ===== The File actions: the rail's More menu (New window, Import SQL file…, Copy connection string) =====
await evaluate(CAPTURE_COPIES)
const files = sqlFiles({ 'answer.sql': withBOM('-- héllo ✓\nSELECT 41 + 1 AS answer') })
const labels = (items) => items.map((i) => i.label)
let more = await moreMenu(p)
await shot(`${shots}/file-more-menu.png`)
check('the rail’s More menu: New window, Import SQL file…, Copy connection string',
  ['New window', 'Import SQL file…', 'Copy connection string'].every((l) => labels(more).includes(l)) && !more.find((i) => i.label === 'Copy connection string').disabled, more)
check(`…and Copy connection string with password only when the connection has one (${pg.password ? 'it has' : 'it has none'})`,
  labels(more).includes('Copy connection string with password') === !!pg.password, labels(more))
await pick(p, 'Copy connection string')
const pgString = `postgresql://${encodeURIComponent(pg.user)}@localhost:5432/${encodeURIComponent(pg.db)}?sslmode=prefer`
check(`Copy connection string copies exactly ${pgString}`, await waitFor(`window.__copied === ${JSON.stringify(pgString)} && (${appToast}) === 'Copied the connection string.'`),
  [await evaluate(`window.__copied`), await evaluate(appToast)])
if (pg.password) {
  await noToast(p); await moreMenu(p); await pick(p, 'Copy connection string with password')
  const withPw = `postgresql://${encodeURIComponent(pg.user)}:${encodeURIComponent(pg.password)}@localhost:5432/${encodeURIComponent(pg.db)}?sslmode=prefer`
  check('…with password: the password is in it, and the message says so', await waitFor(`window.__copied === ${JSON.stringify(withPw)} && (${appToast}).includes('The password is in it')`), await evaluate(appToast))
}
await noToast(p); await moreMenu(p); await pick(p, 'New window')
check('New window in the server build (no windows): told so', await waitFor(`(${appToast}) === 'New windows are for the desktop app.'`), await evaluate(appToast))
await noToast(p); await key('n', MOD | SHIFT)
check(`${MOD === 4 ? '⇧⌘N' : 'Ctrl+Shift+N'} asks for a new window too`, await waitFor(`(${appToast}) === 'New windows are for the desktop app.'`), await evaluate(appToast))
const tabsBefore = await evaluate(`document.querySelectorAll('.tabbar .tab').length`)
await importSqlFile(p, files.paths['answer.sql'])
check('Import SQL file…: a query tab named after the file', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'answer.sql' && document.querySelector('.tab-panel-query:not([hidden]) .cm-editor')`), await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`))
check('…with the file’s text, its byte order mark removed', (await evaluate(editorText)) === '-- héllo ✓\nSELECT 41 + 1 AS answer', await evaluate(editorText))
await evaluate(helpers)
await click(`__t.pane().querySelector('.cm-content')`); await key('Enter', MOD)
check('…and its SQL runs: answer 42', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 1 && __t.row('42')`), await evaluate(`__t.grid()?.innerText.slice(0, 80)`))
await noToast(p); await key('o', MOD); await p.setFiles('.sql-file-input', [files.paths['latin1.sql']])
check(`${MOD === 4 ? '⌘O' : 'Ctrl+O'} picks a file too; one not in UTF-8 is refused, no tab opened`, await waitFor(`(${appToast}) === 'latin1.sql is not UTF-8 text: save it as UTF-8, then import it again.'`) && (await evaluate(`document.querySelectorAll('.tabbar .tab').length`)) === tabsBefore + 1,
  [await evaluate(appToast), await evaluate(`document.querySelectorAll('.tabbar .tab').length`)])
await noToast(p); await importSqlFile(p, files.paths['huge.sql'])
check('a file over 20 MB is refused, no tab opened', await waitFor(`(${appToast}) === 'huge.sql is larger than 20 MB: open it in an editor instead.'`) && (await evaluate(`document.querySelectorAll('.tabbar .tab').length`)) === tabsBefore + 1,
  [await evaluate(appToast), await evaluate(`document.querySelectorAll('.tabbar .tab').length`)])
await shot(`${shots}/file-import.png`)
await click(`document.querySelector('.tab.active .tab-close')`)
check('the imported tab closes; the tabs are as before', await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${tabsBefore}`), await evaluate(`document.querySelectorAll('.tabbar .tab').length`))
files.remove()

// ===== Theme…: the rail's last button; ↑ ↓ show a theme at once, Esc goes back, Enter keeps it (remembered) =====
const themeVar = (name) => evaluate(`getComputedStyle(document.documentElement).getPropertyValue('${name}').trim()`)
const themeId = () => evaluate(`document.documentElement.dataset.themeId ?? null`)
await click(`document.querySelector('.rail-theme')`)
check('Theme… opens a list with SpyDB’s two and more, the current one marked', await waitFor(`document.querySelector('.theme-picker') && document.querySelectorAll('.theme-picker .palette-item').length > 2 && document.querySelector('.theme-picker .palette-item.active .theme-current')`), await evaluate(`[...document.querySelectorAll('.theme-picker .palette-item')].slice(0, 4).map((li) => li.innerText)`))
await key('ArrowDown')
check('↓ shows the next theme at once (SpyDB Light: a light page)', await waitFor(`document.documentElement.dataset.themeId === 'light' && document.documentElement.dataset.theme === 'light'`), [await themeId(), await themeVar('--bg')])
await key('Escape')
check('Esc goes back to the theme kept (SpyDB Dark)', await waitFor(`!document.querySelector('.theme-picker') && document.documentElement.dataset.themeId === 'dark' && document.documentElement.dataset.theme === 'dark'`), await themeId())
await click(`document.querySelector('.rail-theme')`)
await type('spydb light'); await key('Enter')
check('typing a name and Enter keeps it: light, and remembered', await waitFor(`!document.querySelector('.theme-picker') && document.documentElement.dataset.themeId === 'light' && localStorage.getItem('spydb-theme') === 'light'`), [await themeId(), await evaluate(`localStorage.getItem('spydb-theme')`)])
check('…the page is light: the stylesheet’s light background', (await themeVar('--bg')) === '#f6f6f8', await themeVar('--bg'))
await click(`document.querySelector('.rail-theme')`)
await type('spydb dark'); await key('Enter')
// Every theme in the list: ↓ through all of them, each one applied at once (its id on the page, its background on the grid); a few pictured.
await openTable('spydb_ui_test')
await click(`document.querySelector('.rail-theme')`)
await waitFor(`document.querySelector('.theme-picker .palette-item.active')`)
const themeCount = await evaluate(`document.querySelectorAll('.theme-picker .palette-item').length`)
check('the list holds SpyDB’s two and the 79 collected (81)', themeCount === 81, themeCount)
await key('ArrowUp'); await key('ArrowUp') // to the top: SpyDB Dark
const seenThemes = []
const pictured = new Set(['dark-plus', 'light-plus', 'dracula', 'solarized-light', 'github-light-default', 'material-theme-lighter', 'slack-theme-aubergine', 'catppuccin-latte', 'beekeeper-default-dark', 'beekeeper-default-light', 'nord', 'monokai'])
for (let i = 0; i < themeCount; i++) {
  const want = await evaluate(`document.querySelector('.theme-picker .palette-item.active')?.dataset.themeId`)
  const ok = await waitFor(`document.documentElement.dataset.themeId === ${JSON.stringify(want)}`, 3000)
  const state = await evaluate(`(() => { const css = getComputedStyle(document.documentElement); const row = __t.grid().querySelector('tbody td[data-cell]'); return { bg: css.getPropertyValue('--grid-row').trim(), cell: row ? getComputedStyle(row.closest('tr')).backgroundColor : '' } })()`)
  seenThemes.push({ id: want, ok, ...state })
  if (pictured.has(want)) await shot(`${shots}/theme-${want}.png`)
  await key('ArrowDown')
}
const notApplied = seenThemes.filter((t) => !t.ok).map((t) => t.id)
check(`↓ through all ${themeCount}: every one applied at once`, seenThemes.length === themeCount && notApplied.length === 0 && new Set(seenThemes.map((t) => t.id)).size === themeCount, notApplied)
await key('Escape')
check('Esc after all that: SpyDB Dark, as kept', await waitFor(`document.documentElement.dataset.themeId === 'dark' && !document.documentElement.style.getPropertyValue('--bg')`), [await themeId(), await evaluate(`document.documentElement.style.getPropertyValue('--bg')`)])
// Searching by maker: "beekeeper" lists Beekeeper Studio's eight, under its heading.
await click(`document.querySelector('.rail-theme')`); await type('beekeeper')
check('typing “beekeeper” lists Beekeeper Studio’s 8, under their heading', await waitFor(`document.querySelectorAll('.theme-picker .palette-item').length === 8 && document.querySelector('.theme-picker .palette-group')?.innerText.toLowerCase().includes('beekeeper')`), await evaluate(`[...document.querySelectorAll('.theme-picker .palette-item')].map((li) => li.dataset.themeId)`))
await key('Escape')
check('and back to SpyDB Dark', await waitFor(`document.documentElement.dataset.themeId === 'dark' && localStorage.getItem('spydb-theme') === 'dark'`), await themeId())
await findValuePostgres(p, { sql, shots }) // Find a value in every table (findvalue.mjs)
await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
const pgGroup = `[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'PostgreSQL connections')`
check('disconnected: the connection made at the start was kept, named after its database and host', await waitFor(`${pgGroup}?.innerText.includes('${pg.db} @ localhost')`), await evaluate(`${pgGroup}?.innerText`))
await evaluate(`[...${pgGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('${pg.db} @ localhost')).querySelector('.conn-delete').click()`)
await click(`[...${pgGroup}.querySelectorAll('.link-btn')].find((b) => b.innerText === 'Delete')`)
check('deleted: gone from the sidebar', await waitFor(`!${pgGroup}.innerText.includes('${pg.db} @ localhost')`), null)

// With nothing connected on screen: no connection string to copy, no tab to import into.
more = await moreMenu(p)
check('on the connect screen, Copy connection string is off: “Connect to a database first.”', more.some((i) => i.label === 'Copy connection string' && i.disabled && i.note === 'Connect to a database first.') && !labels(more).includes('Copy connection string with password'), more)
await pick(p, 'Import SQL file…')
check('…and Import SQL file… says the same', await waitFor(`(${appToast}) === 'Connect to a database first.'`), await evaluate(appToast))
// The string copied above, pasted into the connect form's Import from URL: the same host, port, user and database.
await setField('Host', 'elsewhere'); await setField('Port', '1'); await setField('User', 'nobody'); await setField('Database', 'nothing')
await click(`document.querySelector('.import-url-btn')`)
await waitFor(`document.querySelector('.import-url-input')`)
await evaluate(`(() => { const input = document.querySelector('.import-url-input'); input.focus(); const dt = new DataTransfer(); dt.setData('text/plain', window.__copied); input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
const formNow = () => evaluate(`Object.fromEntries(['Host', 'Port', 'User', 'Database'].map((l) => [l, [...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith(l))?.value]))`)
check('the copied string pasted into Import from URL fills the same host, port, user and database, nothing skipped',
  await waitFor(`document.querySelector('.banner')?.innerText.includes('Imported from URL') && !document.querySelector('.banner')?.innerText.includes('Skipped')`) && JSON.stringify(await formNow()) === JSON.stringify({ Host: 'localhost', Port: '5432', User: pg.user, Database: pg.db }),
  [await formNow(), await evaluate(`document.querySelector('.banner')?.innerText`)])

check('no page errors', p.errors.length === 0, p.errors)

// The theme kept comes back at the next start from SpyDB's settings file, even with the web view's storage empty.
await click(`document.querySelector('.rail-theme')`); await type('dracula'); await key('Enter')
check('Dracula kept', await waitFor(`document.documentElement.dataset.themeId === 'dracula'`), await evaluate(`document.documentElement.dataset.themeId`))
// With Dracula in use (far down the list), typing "nord" and Enter keeps Nord: typing moves to the first match.
await click(`document.querySelector('.rail-theme')`); await type('nord'); await key('Enter')
check('typing “nord”, Enter: Nord, the first match, not the row Dracula was on', await waitFor(`document.documentElement.dataset.themeId === 'nord'`), await evaluate(`document.documentElement.dataset.themeId`))
await sleep(500) // the file is written
await evaluate(`localStorage.clear(); setTimeout(() => location.reload(), 50)`); await sleep(2500)
check('after a reload with the web view’s storage cleared, the page starts with Nord: kept on disk', await waitFor(`document.documentElement.dataset.themeId === 'nord' && document.documentElement.dataset.theme === 'dark'`, 20000), await evaluate(`document.documentElement.dataset.themeId`))

// The query history and the tabs kept for the next start (kept.mjs), on the page started again above.
await postgresKept(p, { shots, pg, sql })
}
