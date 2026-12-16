// ClickHouse end to end: the connect form (Secure, Test, Save), the sidebar,
// Table details, filters of every shape, sorting, paging and rows loading on
// as you scroll, edits (cells, NULL, the JSON view, several rows, a
// two-column key, a Memory table matched by whole rows), deletes, read-only
// views, the query editor (several statements in one session, errors with
// their position, cancel, results paged), find, the tab bar, disconnecting
// and the saved connection, and switching engines with both connected. Every
// change is checked against ClickHouse itself. Only the database spydb_ui,
// which run.mjs makes (and drops).
import { CAPTURE_COPIES, check, MOD, SHIFT, sleep } from './cdp.mjs'
import { ch, changedKeys, snapshot } from './clickhouse-local.mjs'
import { clickhouseKept } from './kept.mjs'
import { appToast, editorText, importSqlFile, moreMenu, noToast, pick, sqlFiles } from './files.mjs'
import { findValueClickHouse } from './findvalue.mjs'

export default async function clickhouse(p, { shots }) {
const { evaluate, click, clickWith, dblclick, rightClick, key, type, waitFor, shot } = p
const helpers = `window.__t = {
  pane: () => [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden),
  grid: () => __t.pane().querySelector('.rows-pane:not([hidden]) .grid-wrap, .playground-results .grid-wrap, .results-pane:not([hidden]) .grid-wrap'),
  col: (name) => [...__t.grid().querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === name),
  row: (id) => [...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === id),
  cell: (id, name) => __t.row(id)?.children[__t.col(name)],
  bar: () => __t.pane().querySelector('.changes-bar')?.innerText ?? '',
  status: () => __t.pane().querySelector('.grid-footer .grid-status')?.innerText ?? '',
}`
const cell = (id, name) => `__t.cell('${id}', '${name}')`
const numOf = (id) => `__t.row('${id}').querySelector('td.grid-rownum')`
const cellAt = (row, name) => `__t.grid().querySelectorAll('tbody tr')[${row}].children[__t.col('${name}')]`
const setField = async (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('${label}')); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, '${value}'); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const setValue = (js, value) => evaluate(`(() => { const el = ${js}; const set = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)
const fieldValue = (label) => evaluate(`[...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('${label}'))?.value`)
const button = (text) => `[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '${text}')`
const treeItem = (name) => `[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('${name}'))`
const openTable = async (name) => { await click(treeItem(name)); await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === '${name}' && __t.grid() && !__t.pane().querySelector('.grid-wrap.loading') && __t.grid().querySelectorAll('tbody tr').length > 0`); await evaluate(helpers) }
const idsShown = () => evaluate(`[...__t.grid().querySelectorAll('tbody tr')].map((tr) => tr.querySelector('td[data-col="0"]').innerText)`)
const shownIds = async () => (await idsShown()).sort((a, b) => a - b).join(',')
const trueIds = (where, table = 'spydb_ui_test') => ch(`SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM ${table} WHERE ${where} ORDER BY id)`)
const saveAll = async () => { await key('s', MOD); await sleep(800) }
const editRow = async (id, column, value) => { await dblclick(cell(id, column)); await key('a', MOD); await type(value); await key('Enter') }
const dialogText = () => evaluate(`document.querySelector('.delete-rows')?.innerText ?? ''`)
const filterRow = (i) => `__t.pane().querySelectorAll('.filter-bar .filter-row')[${i}]`
const setFilter = async (i, column, operator, value) => {
  await click(`${filterRow(i)}.querySelector('.field-picker-btn')`); await type(column); await key('Enter')
  await waitFor(`${filterRow(i)}.querySelector('.field-picker-btn').dataset.value === '${column}'`)
  await setValue(`${filterRow(i)}.querySelector('select[aria-label="Filter operator"]')`, operator)
  if (value !== undefined) await setValue(`${filterRow(i)}.querySelector('.filter-value')`, value)
}
const addFilterRow = () => click(`__t.pane().querySelector('.filter-bar [aria-label="Add filter"]')`)
const apply = async () => { await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.includes('Apply'))`); await sleep(400); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`) }
const clearFilters = async () => { await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`) }
// Every row as JSON by id, to see exactly which rows a save or delete changed.
let before = await snapshot('spydb_ui_test')
const sameExcept = async (ids, what, table = 'spydb_ui_test') => {
  const after = await snapshot(table)
  const diff = changedKeys(before, after)
  check(`${what}: of ${table}, only ${ids.length ? ids.join(', ') : 'nothing'} changed`, JSON.stringify(diff) === JSON.stringify(ids.map(String).sort((a, b) => a - b)), diff)
  before = after
}

await evaluate(helpers)
// ----- The connect screen: the CH rail button, its form, Secure, Test, Save, Connect -----
await click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH')`)
check('the ClickHouse form is there, named so', await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'ClickHouse' && [...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000), await evaluate(`document.querySelector('.card-subtitle')?.innerText`))
check('its defaults: localhost, 8123, no user or database', (await fieldValue('Host')) === 'localhost' && (await fieldValue('Port')) === '8123' && (await fieldValue('User')) === '' && (await fieldValue('Database')) === '', [await fieldValue('Host'), await fieldValue('Port')])
check('no Active connections or Import from URL: those are Postgres’s', await evaluate(`!${button('Active connections')} && !${button('Import from URL')}`), null)
await click(`document.getElementById('secure')`)
check('Secure (HTTPS) on: the port becomes 8443', await waitFor(`document.getElementById('secure').checked && [...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('Port'))?.value === '8443'`), await fieldValue('Port'))
await click(`document.getElementById('secure')`)
check('…and off: 8123 again', await waitFor(`[...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('Port'))?.value === '8123'`), await fieldValue('Port'))
const chUrl = new URL(process.env.E2E_CH ?? 'http://127.0.0.1:8123')
const filled = [await setField('Host', chUrl.hostname), await setField('Port', chUrl.port || '8123'), await setField('Database', 'spydb_ui')]
check('host, port and database filled in', filled.every(Boolean), filled)
await click(button('Test'))
check('Test: connected, naming the database, the user and the version', await waitFor(`document.querySelector('.banner')?.innerText.includes('Connected to spydb_ui on') && document.querySelector('.banner')?.innerText.includes('(ClickHouse ')`, 15000), await evaluate(`document.querySelector('.banner')?.innerText`))
await setField('Port', '1')
await click(button('Test'))
check('a port nothing listens on: a plain sentence, and ClickHouse’s own words as the detail', await waitFor(`document.querySelector('.banner')?.innerText.includes('Nothing is accepting connections on')`, 15000), await evaluate(`document.querySelector('.banner')?.innerText`))
await setField('Port', chUrl.port || '8123')
await setField('Database', 'no_such_database')
await click(button('Test'))
check('a database that isn’t there: named', await waitFor(`document.querySelector('.banner')?.innerText.includes('no database "no_such_database"')`, 15000), await evaluate(`document.querySelector('.banner')?.innerText`))
await setField('Database', 'spydb_ui')
// Save it under a name: it lands in the sidebar under ClickHouse.
await evaluate(`(() => { const i = document.getElementById('connection-name'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'E2E CH'); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
await click(`[...document.querySelectorAll('.save-connection .btn')].find((b) => b.innerText === 'Save')`)
const chGroup = `[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'ClickHouse connections')`
check('saved: listed under ClickHouse in the sidebar', await waitFor(`document.querySelector('.save-connection-note')?.innerText.includes('Saved') && ${chGroup}?.innerText.includes('E2E CH')`), await evaluate(`${chGroup}?.innerText`))
await click(button('Connect'))
check('connected: the sidebar lists spydb_ui_test', await waitFor(`${treeItem('spydb_ui_test')}`, 15000), null)
check('the sidebar’s strip says ClickHouse and its version; the title bar the database', await evaluate(`document.querySelector('.sidebar-footer-host')?.innerText.includes('CH 2') && document.querySelector('.sidebar-footer-db')?.innerText.includes('spydb_ui')`), await evaluate(`document.querySelector('.sidebar-footer')?.innerText`))
check('the CH rail button shows connected; no New table or Import buttons (Postgres’s)', await evaluate(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH').querySelector('.rail-engine-dot') && !document.querySelector('.sidebar-header [aria-label="New table"]') && !document.querySelector('.sidebar-import-btn')`), null)
check('the connection’s database is listed first, system is not listed', await evaluate(`(() => { const names = [...document.querySelectorAll('.tree-schema, .schema-name, .tree-group-name')].map((e) => e.innerText.trim()); return document.querySelector('.tree').innerText.indexOf('spydb_ui') >= 0 && !document.querySelector('.tree').innerText.includes('system') })()`), await evaluate(`document.querySelector('.tree')?.innerText.slice(0, 200)`))
check('the sidebar shows about how many rows each table has', await waitFor(`${treeItem('spydb_ui_big')}?.querySelector('.tree-rows')?.innerText === '~250'`), await evaluate(`${treeItem('spydb_ui_big')}?.querySelector('.tree-rows')?.innerText`))

// ----- The File actions: Copy connection string (ClickHouse's HTTP URL) and Import SQL file… -----
await evaluate(CAPTURE_COPIES)
const files = sqlFiles({ 'answer.sql': 'SELECT 41 + 1 AS answer' })
const more = await moreMenu(p)
check('the More menu: Copy connection string on; no password, so no “with password” item', more.some((i) => i.label === 'Copy connection string' && !i.disabled) && !more.some((i) => i.label === 'Copy connection string with password'), more)
await pick(p, 'Copy connection string')
const chString = `${chUrl.protocol}//default@${chUrl.hostname}:${chUrl.port || '8123'}/?database=spydb_ui`
check(`Copy connection string copies exactly ${chString}`, await waitFor(`window.__copied === ${JSON.stringify(chString)} && (${appToast}) === 'Copied the connection string.'`), [await evaluate(`window.__copied`), await evaluate(appToast)])
await importSqlFile(p, files.paths['answer.sql'])
check('Import SQL file…: a ClickHouse query tab named after the file, with its text', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'answer.sql' && document.querySelector('.tab-panel-query:not([hidden]) .cm-editor')`) && (await evaluate(editorText)) === 'SELECT 41 + 1 AS answer',
  [await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`), await evaluate(editorText)])
await click(`__t.pane().querySelector('.cm-content')`); await key('Enter', MOD)
check('…and its SQL runs on ClickHouse: answer 42', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 1 && __t.row('42')`), await evaluate(`__t.grid()?.innerText.slice(0, 80)`))
await noToast(p); await importSqlFile(p, files.paths['latin1.sql'])
check('a file not in UTF-8 is refused', await waitFor(`(${appToast}) === 'latin1.sql is not UTF-8 text: save it as UTF-8, then import it again.'`), await evaluate(appToast))
await noToast(p); await importSqlFile(p, files.paths['huge.sql'])
check('a file over 20 MB is refused', await waitFor(`(${appToast}) === 'huge.sql is larger than 20 MB: open it in an editor instead.'`), await evaluate(appToast))
await click(`document.querySelector('.tab.active .tab-close')`)
check('the imported tab closes: no tabs open', await waitFor(`document.querySelectorAll('.tabbar .tab').length === 0`), await evaluate(`document.querySelectorAll('.tabbar .tab').length`))
files.remove()

// ----- Table details: engine, keys, columns and the CREATE statement -----
await rightClick(treeItem('spydb_ui_test'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Table details…')`)
check('Table details: the engine, the sorting key, the columns with types, and SHOW CREATE TABLE', await waitFor(`(() => { const d = document.querySelector('.details-dialog'); if (!d) return false; const t = d.innerText.toLowerCase(); return t.includes('spydb_ui.spydb_ui_test') && t.includes('mergetree') && t.includes('sorting key') && t.includes('uint32') && t.includes('nullable(string)') && t.includes('sorting, primary') && t.includes('create table spydb_ui.spydb_ui_test') && t.includes('order by id') })()`),
  await evaluate(`document.querySelector('.details-dialog')?.innerText`))
await key('Escape')
check('Esc closes it', await waitFor(`!document.querySelector('.details-dialog')`), null)

// ----- The table: 20 rows, every filter shape checked against ClickHouse, sorting -----
await openTable('spydb_ui_test')
check('table opens: 20 rows, the footer says edits are mutations', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 20`) && (await evaluate(`__t.status()`)).includes('edits run as mutations'), await evaluate(`__t.status()`))
check('20 rows in ClickHouse before any edit', Object.keys(before).length === 20, Object.keys(before).length)
const filterCase = async (what, where) => { const want = await trueIds(where); check(`filter ${what}: exactly the rows ClickHouse says (${want || 'none'})`, (await shownIds()) === want, [await shownIds(), want]) }
await setFilter(0, 'name', 'contains', 'NAME 1'); await apply(); await filterCase('name contains "NAME 1" (case doesn’t matter)', `name ILIKE '%name 1%'`)
await setFilter(0, 'n', 'gte', '100'); await apply(); await filterCase('n ≥ 100', `n >= 100`)
await setFilter(0, 'flag', 'eq', 'true'); await apply(); await filterCase('flag = true', `flag`)
await setFilter(0, 'name', 'starts', 'name 2'); await apply(); await filterCase('name starts with "name 2"', `name LIKE 'name 2%'`)
await setFilter(0, 'n', 'neq', '50'); await apply(); await filterCase('n ≠ 50', `n <> 50`)
await setFilter(0, 'tags', 'contains', 't1'); await apply(); await filterCase('an array column contains "t1" (as text)', `toString(tags) LIKE '%t1%'`)
await addFilterRow(); await setFilter(0, 'n', 'gt', '50'); await setFilter(1, 'flag', 'eq', 'true'); await apply(); await filterCase('n > 50 AND flag = true', `n > 50 AND flag`)
await setFilter(1, 'note', 'is_null'); await apply(); await filterCase('n > 50 AND note is null', `n > 50 AND note IS NULL`)
await setFilter(1, 'note', 'is_not_null'); await setFilter(0, 'n', 'lt', '40'); await apply(); await filterCase('n < 40 AND note is not null', `n < 40 AND note IS NOT NULL`)
// in and not in: a list of values, spaces and a trailing comma ignored, quotes keeping a comma inside a value.
await setFilter(0, 'id', 'in', ' 3, 5 ,7, 999,'); await setFilter(1, 'name', 'not_in', '"name 3", "no, such"'); await apply(); await filterCase('id in (3, 5, 7, 999) AND name not in ("name 3", "no, such")', `id IN (3,5,7,999) AND name NOT IN ('name 3','no, such')`)
await setFilter(0, 'name', 'in', 'name 2, name 4, nope'); await setFilter(1, 'n', 'gt', '0'); await apply(); await filterCase('name in (name 2, name 4, nope) AND n > 0', `name IN ('name 2','name 4','nope') AND n > 0`)
await setFilter(0, 'tags', 'in', `"['t1']"`); await apply(); await filterCase(`tags in ("['t1']") AND n > 0`, `tags IN (['t1']) AND n > 0`)
// A column of lines pasted into an "in" value (copied from a spreadsheet) becomes the comma list.
await setFilter(0, 'id', 'in', '')
const pasted = await evaluate(`(() => { const input = ${filterRow(0)}.querySelector('.filter-value'); input.focus(); const dt = new DataTransfer(); dt.setData('text/plain', '2\\n4\\n6\\n'); input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return input.value })()`)
check('a pasted column of lines becomes "2, 4, 6"', pasted === '2, 4, 6', pasted)
await apply(); await filterCase('id in the pasted 2, 4, 6 AND n > 0', `id IN (2,4,6) AND n > 0`)
// Apply with the same filter reads the rows again (no ⌘R needed): a change made elsewhere shows.
await setFilter(0, 'id', 'eq', '1'); await apply(); await filterCase('id = 1 AND n > 0', `id = 1 AND n > 0`)
await ch(`ALTER TABLE spydb_ui_test UPDATE name = 'renamed 1' WHERE id = 1 SETTINGS mutations_sync = 2`)
await apply()
check('Apply again: the row shows the name changed behind SpyDB’s back', await waitFor(`__t.grid().querySelector('tbody tr')?.children[__t.col('name')]?.innerText === 'renamed 1'`), await evaluate(`__t.grid().querySelector('tbody tr')?.children[__t.col('name')]?.innerText`))
await ch(`ALTER TABLE spydb_ui_test UPDATE name = 'name 1' WHERE id = 1 SETTINGS mutations_sync = 2`)
await setFilter(0, 'id', 'in', ', ,'); await apply()
check('an in filter with no values: told so', await waitFor(`__t.pane().querySelector('.table-error')?.innerText.includes('Give the in filter on id at least one value')`), await evaluate(`__t.pane().querySelector('.table-error')?.innerText`))
await setFilter(0, 'n', 'eq', 'abc'); await apply()
check('a value of the wrong type: ClickHouse’s own error, shown', await waitFor(`__t.pane().querySelector('.table-error')?.innerText.includes('Cannot parse string \\'abc\\' as Int32')`), await evaluate(`__t.pane().querySelector('.table-error')?.innerText`))
await clearFilters()
check('Clear: all 20 rows again', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 20`), await evaluate(`__t.grid()?.querySelectorAll('tbody tr').length`))
// A filter's column comes first; Clear puts the columns back.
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
await clearFilters()
check('Clear: id first again', await waitFor(`__t.col('id') === 1`), await evaluate(`__t.col('id')`))
const sortBy = (name) => `[...__t.grid().querySelectorAll('thead .grid-head')].find((b) => b.querySelector('.grid-col-name')?.innerText === '${name}')`
await click(sortBy('n')); await click(sortBy('n'))
check('sorted by n ↓: id 20 first', await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '20'`), await evaluate(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText`))
await click(sortBy('n'))
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '1'`)
check('the key column is marked, and can’t be edited: no editor opens on it', await evaluate(`${cell('1', 'id')}.closest('tr') && __t.grid().querySelectorAll('thead th')[__t.col('id')].innerText.length > 0`) && await (async () => { await dblclick(cell('1', 'id')); await sleep(300); return !(await evaluate(`document.querySelector('.cell-editor')`)) })(), await evaluate(`!!document.querySelector('.cell-editor')`))

// ----- Edits: a cell, NULL and back, the JSON view, exactly those rows -----
await editRow('3', 'name', 'renamed')
check('changes bar says rows', (await evaluate(`__t.bar()`)).includes('1 unsaved change in 1 row'), await evaluate(`__t.bar()`))
await saveAll()
check('saved: “Saved 1 row to spydb_ui.spydb_ui_test”', await waitFor(`__t.bar().includes('Saved 1 row to spydb_ui.spydb_ui_test')`), await evaluate(`__t.bar()`))
check('ClickHouse has it', (await ch(`SELECT name FROM spydb_ui_test WHERE id = 3`)) === 'renamed', await ch(`SELECT name FROM spydb_ui_test WHERE id = 3`))
await sameExcept([3], 'one cell saved')
await click(cell('2', 'note')); await key('Backspace')
check('Backspace on a Nullable cell: NULL, unsaved', await waitFor(`${cell('2', 'note')}.innerText === 'NULL' && __t.bar().includes('1 unsaved change')`), await evaluate(`${cell('2', 'note')}.innerText`))
await saveAll()
check('…saved: NULL in ClickHouse', await waitFor(`__t.bar().includes('Saved 1 row')`) && (await ch(`SELECT isNull(note) FROM spydb_ui_test WHERE id = 2`)) === '1', await ch(`SELECT note FROM spydb_ui_test WHERE id = 2`))
await sameExcept([2], 'NULL saved')
await click(cell('2', 'n')); await key('Backspace')
await saveAll()
check('NULL into a column that isn’t Nullable: refused with the reason, nothing written', await waitFor(`__t.pane().querySelector('.changes-error')?.innerText.includes('n can’t be NULL: its type is Int32') || __t.pane().querySelector('.changes-error')?.innerText.includes("n can't be NULL: its type is Int32")`), await evaluate(`__t.pane().querySelector('.changes-error')?.innerText`))
await sameExcept([], 'refused NULL')
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await waitFor(`!__t.bar()`)
await editRow('4', 'n', 'forty')
await saveAll()
check('text into an Int32: ClickHouse’s own error, nothing written', await waitFor(`__t.pane().querySelector('.changes-error')?.innerText.includes('Cannot parse')`), await evaluate(`__t.pane().querySelector('.changes-error')?.innerText`))
await sameExcept([], 'refused text in a number')
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await waitFor(`!__t.bar()`)
// The JSON view of a row: one value changed, applied, saved.
await dblclick(`__t.row('4').children[0]`)
await waitFor(`document.querySelector('.json-modal .cm-content')`)
const row4 = JSON.parse(await evaluate(`document.querySelector('.json-modal .cm-content').cmTile.view.state.doc.toString()`))
check('row JSON: keys and typed values (numbers as numbers, the Bool as a boolean, the array as its text)', row4.id === 4 && row4.n === 40 && row4.flag === true && row4.tags === "['t0']" && row4.note === null, row4)
row4.n = 41
await evaluate(`(() => { const v = document.querySelector('.json-modal .cm-content').cmTile.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(JSON.stringify(row4, null, 2))} } }) })()`)
await sleep(500)
await click(`[...document.querySelectorAll('.json-modal .btn-primary')].find((b) => b.innerText === 'Apply')`)
await waitFor(`!document.querySelector('.json-modal')`)
await saveAll()
check('JSON edit saved', await waitFor(`__t.bar().includes('Saved 1 row')`) && (await ch(`SELECT n FROM spydb_ui_test WHERE id = 4`)) === '41', await ch(`SELECT n FROM spydb_ui_test WHERE id = 4`))
await sameExcept([4], 'JSON view edit')
// An array cell edits as ClickHouse writes it.
await editRow('5', 'tags', `['a','b']`)
await saveAll()
check('an Array(String) cell saved as typed', await waitFor(`__t.bar().includes('Saved 1 row')`) && (await ch(`SELECT tags FROM spydb_ui_test WHERE id = 5`)) === `['a','b']`, await ch(`SELECT tags FROM spydb_ui_test WHERE id = 5`))
await sameExcept([5], 'array edit')
// Several rows in one save: exactly those, each with its own value, in one message.
for (const id of ['2', '7', '14', '17']) await editRow(id, 'name', `edited ${id}`)
check('4 unsaved changes in 4 rows', (await evaluate(`__t.bar()`)).includes('4 unsaved changes in 4 rows'), await evaluate(`__t.bar()`))
await saveAll()
check('saved 4', await waitFor(`__t.bar().includes('Saved 4 rows')`), await evaluate(`__t.bar()`))
await sameExcept([2, 7, 14, 17], 'four cells saved')
check('each got its own value', (await ch(`SELECT arrayStringConcat(groupArray(name), ',') FROM (SELECT name FROM spydb_ui_test WHERE id IN (2, 7, 14, 17) ORDER BY id)`)) === 'edited 2,edited 7,edited 14,edited 17', null)
// A row changed behind the grid's back: the save is refused, naming the row and the column; nothing is written.
await editRow('1', 'name', 'mine 1'); await editRow('8', 'name', 'mine 8')
await ch(`ALTER TABLE spydb_ui_test UPDATE name = 'theirs' WHERE id = 8 SETTINGS mutations_sync = 2`)
before = await snapshot('spydb_ui_test')
await saveAll()
check('a save of 2 where 1 changed meanwhile is refused, naming it', await waitFor(`__t.bar().includes('2 unsaved changes') && __t.pane().querySelector('.changes-error')?.innerText.includes('id = \\'8\\'') && __t.pane().querySelector('.changes-error')?.innerText.includes('name is now \\'theirs\\'')`), await evaluate(`__t.pane().querySelector('.changes-error')?.innerText`))
await sameExcept([], 'refused save: nothing written, not even row 1')
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"]')`); await sleep(600)
await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)
check('reloaded: the row shows what ClickHouse holds', (await evaluate(`${cell('8', 'name')}.innerText`)) === 'theirs', await evaluate(`${cell('8', 'name')}.innerText`))
await shot(`${shots}/c1-edits.png`)

// ----- Deletes: one row, several picked, named by key; the dialog has no cascades to check -----
await rightClick(numOf('6'))
check('a ClickHouse row’s menu offers Clone row', await evaluate(`[...document.querySelectorAll('.row-menu button')].some((b) => b.innerText.trim() === 'Clone row')`), await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete whole row…')`)
check('the delete dialog names the row by its key and the table, without Postgres’s role line', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('id = 6') && document.querySelector('.delete-rows')?.innerText.includes('spydb_ui.spydb_ui_test') && !document.querySelector('.delete-rows')?.innerText.includes('as role')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('deleted in ClickHouse', await waitFor(`!__t.row('6')`) && (await ch(`SELECT count() FROM spydb_ui_test WHERE id = 6`)) === '0', null)
await sameExcept([6], 'one row deleted')
await click(numOf('9')); await clickWith(numOf('12'), SHIFT)
await rightClick(numOf('10'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete 4 whole rows…')`)
check('the dialog names the 4, and says each is checked just before its own delete', await waitFor(`['id = 9', 'id = 10', 'id = 11', 'id = 12'].every((n) => document.querySelector('.delete-rows')?.innerText.includes(n)) && document.querySelector('.delete-rows')?.innerText.includes('no transactions')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('deleted 4', await waitFor(`__t.bar().includes('Deleted 4 rows') && __t.grid().querySelectorAll('tbody tr').length === 15`), await evaluate(`__t.bar()`))
await sameExcept([9, 10, 11, 12], 'four rows deleted')
// A delete where one row changed meanwhile: refused before anything goes.
await click(numOf('13')); await clickWith(numOf('15'), MOD)
await ch(`ALTER TABLE spydb_ui_test UPDATE n = 999 WHERE id = 15 SETTINGS mutations_sync = 2`)
before = await snapshot('spydb_ui_test')
await rightClick(numOf('15'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete 2'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('a delete of 2 where 1 changed meanwhile is refused, naming the column', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('changed since you loaded it') && document.querySelector('.delete-rows')?.innerText.includes('n is now')`), await dialogText())
await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`)
await sameExcept([], 'refused delete: nothing deleted')
check('both rows still there', (await ch(`SELECT count() FROM spydb_ui_test WHERE id IN (13, 15)`)) === '2', null)
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"]')`); await sleep(600); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)

// ----- More deletes: Esc and Cancel leave everything; inside a filter, while sorted; select all with the count typed; the last row -----
await click(numOf('13')); await clickWith(numOf('15'), SHIFT)
await rightClick(numOf('14'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete 3'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
before = await snapshot('spydb_ui_test')
await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`)
await sameExcept([], 'Esc on the dialog: nothing deleted')
await rightClick(numOf('14'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`[...document.querySelectorAll('.delete-rows .btn')].find((b) => b.innerText === 'Cancel')`)
await waitFor(`!document.querySelector('.delete-rows')`)
await sameExcept([], 'Cancel: nothing deleted')
check('the 3 rows are still there', (await ch(`SELECT count() FROM spydb_ui_test WHERE id IN (13, 14, 15)`)) === '3', null)
// Inside a filter: the rows deleted are the ones that match, by their keys.
await setFilter(0, 'flag', 'eq', 'true'); await apply()
const flagged = await idsShown()
check('filter flag = true: exactly those rows', flagged.join(',') === (await trueIds('flag')), [flagged, await trueIds('flag')])
await click(numOf(flagged[0])); await clickWith(numOf(flagged[1]), MOD)
await rightClick(numOf(flagged[1]))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete 2'))`)
check('the dialog names the 2 filtered rows by key', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('id = ${flagged[0]}') && document.querySelector('.delete-rows')?.innerText.includes('id = ${flagged[1]}')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 2 rows')`)
await sameExcept([flagged[0], flagged[1]], 'a delete inside a filter')
// The grid reads the rows again after the delete: wait for it (a slow runner shows the old rows a moment).
check('…the grid shows the filter’s rows without them', await waitFor(`[...__t.grid().querySelectorAll('tbody tr')].map((tr) => tr.querySelector('td[data-col="0"]').innerText).join(',') === '${flagged.slice(2).join(',')}'`), [await idsShown(), flagged.slice(2)])
await clearFilters()
// Sorted the other way round: the row deleted is the row meant (the biggest n: id 15, set to 999 above).
const topN = await ch('SELECT id FROM spydb_ui_test ORDER BY n DESC LIMIT 1')
await click(sortBy('n')); await click(sortBy('n'))
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '${topN}'`)
await rightClick(`__t.grid().querySelector('tbody tr td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete whole row'))`)
check(`sorted by n ↓, the first row is id ${topN}: the dialog says so`, await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('id = ${topN}')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 1')`)
await sameExcept([topN], 'delete while sorted')
await click(sortBy('n'))
await waitFor(`__t.grid().querySelector('tbody tr td[data-col="0"]')?.innerText === '1'`)
// Select all: more than 5 rows must be typed as a number; a wrong number keeps Delete off; the right one deletes them all.
const leftNow = (await idsShown()).length
await click(numOf('1')); await key('a', MOD)
check(`⌘A picks every row (${leftNow})`, (await evaluate(`__t.grid().querySelectorAll('tbody tr.row-selected').length`)) === leftNow, await evaluate(`__t.grid().querySelectorAll('tbody tr.row-selected').length`))
await rightClick(numOf('1'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('whole rows…'))`)
await waitFor(`document.querySelector('.delete-rows .save-query-input')`)
check(`deleting all ${leftNow} asks you to type the number`, await evaluate(`document.querySelector('.delete-rows')?.innerText.includes('${leftNow}')`), await dialogText())
await click(`document.querySelector('.delete-rows .save-query-input')`); await type(String(leftNow - 1))
check('a wrong number keeps Delete off', await waitFor(`document.querySelector('.delete-rows .btn-danger')?.disabled === true`), null)
await evaluate(`(() => { const i = document.querySelector('.delete-rows .save-query-input'); i.focus(); i.select() })()`); await type(String(leftNow))
check('the right number turns it on', await waitFor(`document.querySelector('.delete-rows .btn-danger')?.disabled === false`), null)
before = await snapshot('spydb_ui_test')
await click(`document.querySelector('.delete-rows .btn-danger')`)
check(`deleted all ${leftNow}: the table is empty, and says so`, await waitFor(`__t.bar().includes('Deleted ${leftNow} rows') && __t.pane().querySelector('.grid-empty')?.innerText === 'This table is empty.'`), [await evaluate(`__t.bar()`), await evaluate(`__t.pane().querySelector('.grid-empty')?.innerText`)])
check('…and ClickHouse has none', (await ch('SELECT count() FROM spydb_ui_test')) === '0', await ch('SELECT count() FROM spydb_ui_test'))
await ch(`INSERT INTO spydb_ui_test SELECT number + 1, concat('name ', toString(number + 1)), (number + 1) * 10, number % 2 = 1, [concat('t', toString(number % 3))], if(number % 4 = 3, NULL, concat('note ', toString(number + 1))), repeat('w', 40), repeat('x', 40), repeat('y', 40), repeat('z', 40) FROM numbers(20)`)
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"]')`); await sleep(600); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)
check('reloaded after the rows were put back: 20 again', (await idsShown()).length === 20, (await idsShown()).length)
before = await snapshot('spydb_ui_test')

// ----- A two-column key, a Memory table matched by whole rows, a view -----
await openTable('spydb_ui_pair')
check('three short columns stay short: the last ends well before the pane’s edge, the rest is filler', await evaluate(`(() => { const g = __t.grid(); const w = g.getBoundingClientRect(); const ths = [...g.querySelectorAll('thead th[data-col]')]; const last = ths[ths.length - 1].getBoundingClientRect(); return ths.length === 3 && last.width < 220 && last.right < w.right - 300 && !!g.querySelector('th.grid-filler') })()`),
  await evaluate(`[...__t.grid().querySelectorAll('thead th[data-col]')].map((th) => Math.round(th.getBoundingClientRect().width))`))
await shot(`${shots}/c4-pair.png`)
const pairs = () => ch(`SELECT arrayStringConcat(groupArray(concat(toString(a), toString(b), ':', note)), ',') FROM (SELECT * FROM spydb_ui_pair ORDER BY a, b)`)
const pairRow = (a, b) => `[...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]').innerText === '${a}' && tr.querySelector('td[data-col="1"]').innerText === '${b}')`
await rightClick(`${pairRow(1, 2)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`)
check('the dialog names a = 1, b = 2', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('a = 1, b = 2')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 1')`)
check('only (1,2) went; (1,1) and (1,3) with the same a stay', (await pairs()) === '11:n11,13:n13,21:n21,22:n22,23:n23,31:n31,32:n32,33:n33', await pairs())
await dblclick(`${pairRow(1, 3)}.children[__t.col('note')]`); await key('a', MOD); await type('changed'); await key('Enter')
await saveAll()
check('edit (1,3): only it', (await pairs()) === '11:n11,13:changed,21:n21,22:n22,23:n23,31:n31,32:n32,33:n33', await pairs())
await openTable('spydb_ui_nokey')
check('a Memory table with two rows the same: read-only, saying why', await waitFor(`__t.status().includes('read-only: rows repeat')`), await evaluate(`__t.status()`))
await ch(`ALTER TABLE spydb_ui_nokey DELETE WHERE status = 'a' SETTINGS mutations_sync = 2`)
await ch(`INSERT INTO spydb_ui_nokey VALUES ('a', 1)`)
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"]')`); await sleep(600); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`)
const nokey = () => ch(`SELECT arrayStringConcat(groupArray(concat(status, toString(n))), ',') FROM (SELECT * FROM spydb_ui_nokey ORDER BY status, n)`)
check('with every row different: editable, matched by every value', await waitFor(`__t.status().includes('rows are matched by every value')`) && (await nokey()) === 'a1,b2,c3', await evaluate(`__t.status()`))
const nokeyRow = (status) => `[...__t.grid().querySelectorAll('tbody tr')].find((tr) => tr.querySelector('td[data-col="0"]').innerText === '${status}')`
await dblclick(`${nokeyRow('b')}.children[__t.col('n')]`); await key('a', MOD); await type('9'); await key('Enter')
await saveAll()
check('edit the b row of a Memory table: one changes', await waitFor(`__t.bar().includes('Saved 1 row')`) && (await nokey()) === 'a1,b9,c3', await nokey())
await rightClick(`${nokeyRow('c')}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete'))`)
check('a whole-row delete is named by its number and first values', await waitFor(`/row \\d+: status = c/.test(document.querySelector('.delete-rows')?.innerText ?? '')`), await dialogText())
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 1')`)
check('…and only it went', (await nokey()) === 'a1,b9', await nokey())
await openTable('spydb_ui_view')
check('a view: read-only, saying so', await waitFor(`__t.status().includes('read-only: a view')`), await evaluate(`__t.status()`))
await dblclick(cellAt(0, 'name'))
check('…no editor opens on it', !(await evaluate(`document.querySelector('.cell-editor')`)), null)

// ----- Paging and rows loading on as you scroll -----
await openTable('spydb_ui_big')
const shownRows = () => evaluate(`__t.grid().querySelectorAll('tbody tr').length`)
const toBottom = () => evaluate(`__t.grid().scrollTop = __t.grid().scrollHeight`)
check('250 rows: page 1 shows 100, of ~3 pages', (await idsShown()).length === 100 && (await evaluate(`__t.pane().querySelector('.grid-page-total')?.innerText`)) === 'of ~3', await evaluate(`__t.pane().querySelector('.grid-page-total')?.innerText`))
await toBottom()
check('scrolled to the bottom: the next 100 load on under them, rows 1–200', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 200 && __t.status().includes('rows 1–200')`), [await shownRows(), await evaluate(`__t.status()`)])
await toBottom()
check('…and again, to the last of the 250', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 250`), await shownRows())
await click(`__t.pane().querySelector('.grid-pager [aria-label="Next page"]')`)
check('the next page: rows 101–200, one page again', await waitFor(`__t.grid().querySelectorAll('tbody tr').length === 100 && __t.status().includes('rows 101–200')`), await evaluate(`__t.status()`))
let bigBefore = await snapshot('spydb_ui_big')
await click(numOf('105')); await clickWith(numOf('150'), MOD); await clickWith(numOf('199'), MOD)
await rightClick(numOf('150'))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete 3'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`); await waitFor(`__t.bar().includes('Deleted 3')`)
{ const diff = changedKeys(bigBefore, await snapshot('spydb_ui_big')); check('page 2, delete 3 apart: exactly those', JSON.stringify(diff) === JSON.stringify(['105', '150', '199']), diff) }
check('…247 rows left', (await ch('SELECT count() FROM spydb_ui_big')) === '247', null)
await setFilter(0, 'grp', 'eq', 'B'); await apply()
const bs = await idsShown()
check('filter grp = B: exactly the B rows', bs.join(',') === (await ch(`SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM spydb_ui_big WHERE grp = 'B' ORDER BY id LIMIT 100)`)), null)
bigBefore = await snapshot('spydb_ui_big')
await editRow(bs[1], 'val', '777'); await editRow(bs[5], 'val', '888')
await saveAll()
{ const diff = changedKeys(bigBefore, await snapshot('spydb_ui_big')); check('edits inside a filter: only those 2', JSON.stringify(diff) === JSON.stringify([bs[1], bs[5]].sort((a, b) => a - b)), diff) }
await clearFilters()

// ----- The query editor: statements in one session, tags, errors with a position, cancel, paged results, FORMAT -----
await key('t', MOD)
await evaluate(helpers)
check('⌘T: a query tab', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query')`), null)
check('no Visual explain for ClickHouse: no button, and the hint doesn’t name it', await evaluate(`!__t.pane().querySelector('.sql-explain') && !__t.pane().querySelector('.sql-pane-hint')?.innerText.includes('visual explain')`), await evaluate(`__t.pane().querySelector('.sql-pane-hint')?.innerText`))
check('the editor says what carries over: SET and USE', await evaluate(`__t.pane().querySelector('.sql-pane-hint')?.innerText.includes('SET and USE carry over')`), await evaluate(`__t.pane().querySelector('.sql-pane-hint')?.innerText`))
const runSql = async (sql) => { await click(`__t.pane().querySelector('.cm-content')`); await key('a', MOD); await type(sql); await key('Enter', MOD) }
await runSql('SELECT * FROM spydb_ui_test ORDER BY id')
const left = Number(await ch('SELECT count() FROM spydb_ui_test'))
check(`results: the ${left} rows left, read-only`, await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === ${left}`) && (await evaluate(`__t.pane().innerText`)).includes('read-only: query results'), await evaluate(`__t.grid()?.querySelectorAll('tbody tr').length`))
await runSql(`SELECT 1 AS a, 'bb' AS b`)
check('query results with two short columns: both short, the rest is filler', await waitFor(`(() => { const g = __t.grid(); if (!g || g.querySelectorAll('tbody tr').length !== 1) return false; const w = g.getBoundingClientRect(); const ths = [...g.querySelectorAll('thead th[data-col]')]; const last = ths[ths.length - 1].getBoundingClientRect(); return ths.length === 2 && last.width < 160 && last.right < w.right - 300 })()`),
  await evaluate(`[...(__t.grid()?.querySelectorAll('thead th[data-col]') ?? [])].map((th) => Math.round(th.getBoundingClientRect().width))`))
await runSql(`SET max_threads = 1; SELECT getSetting('max_threads') AS mt`)
check('two statements in one run: SET then SELECT, the setting seen by the next', await waitFor(`__t.pane().innerText.includes('2 statements') && __t.pane().innerText.includes('✓ SET') && [...__t.pane().querySelectorAll('.sql-results-stack td[data-col="0"]')].some((td) => td.innerText === '1')`), await evaluate(`__t.pane().innerText.slice(0, 300)`))
await runSql(`CREATE TABLE spydb_ui_made (id UInt8) ENGINE = Memory; INSERT INTO spydb_ui_made VALUES (1), (2), (3)`)
check('DDL and INSERT: their command tags, rows written', await waitFor(`__t.pane().innerText.includes('✓ CREATE TABLE') && __t.pane().innerText.includes('✓ INSERT 3')`), await evaluate(`__t.pane().querySelector('.tab-notice')?.innerText`))
check('…and the sidebar lists the new table', await waitFor(`${treeItem('spydb_ui_made')}`), null)
await runSql('SELECT *\nFROMM spydb_ui_test')
check('a syntax error: the message, and where (line 2, column 7)', await waitFor(`__t.pane().innerText.includes('Query failed') && __t.pane().innerText.includes('Syntax error') && __t.pane().innerText.includes('Line 2, column 7')`), await evaluate(`__t.pane().querySelector('.tab-notice-banner')?.innerText`))
await runSql('SELECT sum(number) FROM numbers(300000000000)')
check('a slow query: Cancel is offered', await waitFor(`[...__t.pane().querySelectorAll('.btn-danger')].some((b) => b.innerText.includes('Cancel'))`), null)
await click(`[...__t.pane().querySelectorAll('.btn-danger')].find((b) => b.innerText.includes('Cancel'))`)
check('cancelled: the banner says ClickHouse stopped it', await waitFor(`__t.pane().innerText.includes('Query cancelled') && __t.pane().innerText.includes('ClickHouse stopped the query')`, 15000), await evaluate(`__t.pane().querySelector('.tab-notice-banner')?.innerText`))
check('…and it is gone from the server', await (async () => { for (let i = 0; i < 50; i++) { if ((await ch(`SELECT count() FROM system.processes WHERE query LIKE '%300000000000%' AND query NOT LIKE '%system.processes%'`)) === '0') return true; await sleep(100) } return false })(), null)
await runSql('SELECT number FROM numbers(2500)')
check('the session is fine after a cancel: 2,500 rows, paged 1,000 at a time', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 1000 && __t.pane().innerText.includes('of 2,500')`), await evaluate(`__t.pane().querySelector('.grid-footer')?.innerText`))
await click(`__t.pane().querySelector('.grid-pager [aria-label="Next page"]')`)
check('page 2 of the results: rows 1,001–2,000', await waitFor(`__t.grid()?.querySelector('tbody tr td[data-col="0"]')?.innerText === '1000'`), await evaluate(`__t.grid()?.querySelector('tbody tr td[data-col="0"]')?.innerText`))
await runSql('SELECT 1 AS a FORMAT JSON')
check('a query with its own FORMAT: shown as lines of text, with a note', await waitFor(`__t.pane().innerText.includes('shown as text') && __t.grid()?.querySelector('tbody tr td[data-col="0"]')?.innerText === '{'`), await evaluate(`__t.pane().querySelector('.grid-footer')?.innerText`))
await runSql('DROP TABLE spydb_ui_made')
// The check before a dangerous query: ClickHouse counts the table (a Memory table: count()), then Run anyway.
check('DROP TABLE asks first, with its 3 rows', await waitFor(`document.querySelector('.danger-check .danger-title')?.innerText === 'This drops a table with 3 rows'`, 10000),
  await evaluate(`document.querySelector('.danger-check')?.innerText`))
await click(`document.querySelector('.danger-check .danger-run')`)
check('DROP TABLE: its tag', await waitFor(`__t.pane().innerText.includes('✓ DROP TABLE')`), await evaluate(`__t.pane().querySelector('.tab-notice')?.innerText`))
await shot(`${shots}/c2-query.png`)

// ----- Copy as JSON, find, the tab bar -----
await openTable('spydb_ui_test')
await evaluate(CAPTURE_COPIES)
await rightClick(numOf('1'))
check('the row menu offers Copy 1 row as JSON, CSV, Text, Markdown', await waitFor(`document.querySelector('.row-menu')?.innerText.includes('Copy 1 row as')`), await evaluate(`document.querySelector('.row-menu')?.innerText`))
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'JSON')`)
await sleep(300)
{ let copied = null; try { copied = JSON.parse(await evaluate(`window.__copied`))?.[0] } catch { /* not JSON */ } check('Copy as JSON: the row, with numbers as numbers and the Bool as a boolean', copied?.id === 1 && copied?.n === 10 && copied?.flag === false && copied?.tags === "['t0']", copied) }
await click(cellAt(0, 'id'))
await key('f', MOD)
check('⌘F opens the find box', await waitFor(`document.querySelector('.grid-find input') === document.activeElement`), null)
await type('name 1')
check('"name 1": the 11 cells found (name 1, name 10 … name 19), the first selected', await waitFor(`document.querySelector('.grid-find-count')?.innerText === '1 of 11'`) && (await evaluate(`__t.grid().querySelectorAll('td.cell-found').length`)) === 11, await evaluate(`document.querySelector('.grid-find-count')?.innerText`))
await key('Escape')
await waitFor(`!document.querySelector('.grid-find')`)
let tabCount = await evaluate(`document.querySelectorAll('.tabbar .tab').length`)
for (let i = 0; i < 10; i++) { await evaluate(`document.activeElement.blur()`); await key('t', MOD); await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${tabCount + 1}`); tabCount++ }
check('10 more tabs with ⌘T: the bar overflows and scrolls to the last', await waitFor(`(() => { const bar = document.querySelector('.tabbar'); const t = bar.querySelector('.tab.active').getBoundingClientRect(); const b = bar.getBoundingClientRect(); return bar.scrollWidth > bar.clientWidth && bar.scrollLeft > 0 && t.left >= b.left - 1 && t.right <= b.right + 1 })()`), null)

// ----- Export: the Save dialog can't open headless, but the menu offers the table and the filtered rows -----
await openTable('spydb_ui_test')
await click(`__t.pane().querySelector('.export-btn')`)
check('Export offers the full table as CSV and Excel', await waitFor(`document.querySelector('.export-dropdown')?.innerText.includes('Full table') && document.querySelector('.export-dropdown')?.innerText.includes('CSV')`), await evaluate(`document.querySelector('.export-dropdown')?.innerText`))
await key('Escape')

// ----- Clone row on ClickHouse: the key is copied, to be changed (the save refuses a key a row has: SpyDB tells rows
// apart by it); every value is checked before anything is written; the new rows go in with one INSERT -----
{
for (let i = 0; i < 8; i++) {
  const open = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_big')`
  if (!(await evaluate(`!!${open}`))) break
  await click(`${open}.querySelector('.tab-close')`); await sleep(250)
}
await openTable('spydb_ui_big')
const bigSnap = () => snapshot('spydb_ui_big')
const newCount = () => evaluate(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length`)
const newCell = (k, name) => `__t.grid().querySelectorAll('tbody.grid-new-rows tr')[${k}].children[__t.col('${name}')]`
const rowNum = (id) => `[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}').querySelector('td.grid-rownum')`
const item = (label) => `[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === '${label}')`
const errText = () => evaluate(`__t.pane().querySelector('.changes-error')?.innerText ?? ''`)
const editNew = async (k, name, value) => { await dblclick(newCell(k, name)); await waitFor(`!!${newCell(k, name)}.querySelector('.cell-editor input')`); await key('a', MOD); await type(value); await key('Enter') }
const [first, second] = (await ch(`SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM spydb_ui_big ORDER BY id LIMIT 2)`)).split(',')
const firstRow = await ch(`SELECT concat(grp, '|', toString(val)) FROM spydb_ui_big WHERE id = ${first}`)
let snap = await bigSnap()
await rightClick(rowNum(first)); await click(item('Clone row'))
check('Clone row: a new row with the key copied (to be changed) and the other values', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 1`) && (await evaluate(`${newCell(0, 'id')}.innerText`)) === first && `${await evaluate(`${newCell(0, 'grp')}.innerText`)}|${await evaluate(`${newCell(0, 'val')}.innerText`)}` === firstRow, [await evaluate(`${newCell(0, 'id')}.innerText`), firstRow])
await key('s', MOD)
check(`saved as it is: refused, a row with id = ${first} is there already; nothing written`, await waitFor(`/is there already/.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`) && (await newCount()) === 1, await errText())
{ const d = changedKeys(snap, await bigSnap()); check('…the table is as it was', d.length === 0, d) }
await editNew(0, 'id', '9001')
await editNew(0, 'val', 'abc')
await key('Escape'); await key('s', MOD)
check('a value that isn’t a number: refused before anything is written', await waitFor(`/Cannot parse/.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`), await errText())
{ const d = changedKeys(snap, await bigSnap()); check('…the table is as it was', d.length === 0, d) }
await editNew(0, 'val', '4242')
await key('Escape'); await key('s', MOD)
check('id 9001: added; the new row goes', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && !document.querySelector('.tab.active .tab-dirty')`), [await newCount(), await errText()])
check('…in ClickHouse: id 9001 with the row’s group and val 4242', (await ch(`SELECT concat(grp, '|', toString(val)) FROM spydb_ui_big WHERE id = 9001`)) === `${firstRow.split('|')[0]}|4242`, await ch(`SELECT concat(grp, '|', toString(val)) FROM spydb_ui_big WHERE id = 9001`))
{ const d = changedKeys(snap, await bigSnap()); check('…only that row added', JSON.stringify(d) === '["9001"]', d) }
// Two clones and an edit, saved together; then two clones with one key between them: refused, nothing written.
snap = await bigSnap()
await click(rowNum(first)); await clickWith(rowNum(second), SHIFT)
await rightClick(rowNum(first)); await click(item('Clone 2 rows'))
await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 2`)
await editNew(0, 'id', '9002'); await editNew(1, 'id', '9003')
await key('Escape')
await dblclick(`[...__t.grid().querySelectorAll('tbody.grid-rows tr')].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${second}').children[__t.col('val')]`); await key('a', MOD); await type('777'); await key('Enter')
await key('s', MOD)
check('two clones and an edit: saved', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && /Saved 1 row and added 2 new rows/.test(__t.pane().querySelector('.changes-bar')?.innerText ?? '')`), [await newCount(), await errText()])
{ const d = changedKeys(snap, await bigSnap()); check(`…exactly ${second}, 9002 and 9003 changed`, JSON.stringify(d) === JSON.stringify([second, '9002', '9003'].sort()), d) }
snap = await bigSnap()
await rightClick(rowNum(first)); await click(item('Clone row'))
await rightClick(rowNum(first)); await click(item('Clone row'))
await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 2`)
await editNew(0, 'id', '9010'); await editNew(1, 'id', '9010')
await key('Escape'); await key('s', MOD)
check('two new rows with one key: refused', await waitFor(`/same id = '9010' as new row 1/.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`), await errText())
{ const d = changedKeys(snap, await bigSnap()); check('…nothing written', d.length === 0, d) }
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
check('Discard: the new rows go, the tab is saved', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && !document.querySelector('.tab.active .tab-dirty')`), await newCount())
await click(`document.querySelector('.tab.active .tab-close')`)
}

// ----- Compare: two ClickHouse tables side by side; each side edits and deletes in its own table only (rows found by its sorting key) -----
{
const side = (s) => `document.querySelector('.tab-panel:not([hidden]) .compare-pane[data-side="${s}"]')`
const sgrid = (s) => `${side(s)}?.querySelector('.rows-pane:not([hidden]) .grid-wrap')`
const sids = (s) => evaluate(`[...(${sgrid(s)}?.querySelectorAll('tbody tr') ?? [])].map((tr) => tr.querySelector('td[data-col="0"]').innerText).sort((a, b) => a - b).join(',')`)
const scol = (s, name) => `[...${sgrid(s)}.querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === '${name}')`
const srow = (s, id) => `[...(${sgrid(s)}?.querySelectorAll('tbody tr') ?? [])].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}')`
const scell = (s, id, name) => `${srow(s, id)}?.children[${scol(s, name)}]`
const sloaded = async (s) => { await sleep(250); return waitFor(`!!${sgrid(s)} && !${side(s)}.querySelector('.grid-wrap.loading')`) }
const spicked = (s) => evaluate(`${side(s)}?.querySelector('.compare-head .field-picker-btn')?.dataset.value ?? ''`)
const title = () => evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`)
await openTable('spydb_ui_test')
await rightClick(`document.querySelector('.tab.active')`)
const menu = await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`)
check('a ClickHouse table tab’s menu: Compare, right after Duplicate', menu.indexOf('Compare') === menu.indexOf('Duplicate') + 1 && menu.includes('Compare'), menu)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
check('Compare: “spydb_ui_test ⇄ spydb_ui_test”, both sides with the 20 rows', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_test' && ${sgrid('left')}?.querySelectorAll('tbody tr').length > 0 && ${sgrid('right')}?.querySelectorAll('tbody tr').length > 0`) && (await sids('left')) === (await trueIds('true')) && (await sids('right')) === (await trueIds('true')), [await title(), await sids('left'), await sids('right')])
await click(`${side('right')}.querySelector('.compare-head .field-picker-btn')`); await type('spydb_ui_big'); await key('Enter')
check('the right shows spydb_ui_big: its first 100 rows, the name follows', await waitFor(`${sgrid('right')}?.querySelectorAll('tbody tr').length === 100 && document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_big'`) && (await spicked('right')).endsWith('spydb_ui_big'), [await title(), await spicked('right')])
// Ids that are there now (earlier sections deleted some): three on the left, two on the right.
const leftIds = (await ch(`SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM spydb_ui_test ORDER BY id LIMIT 3)`)).split(',')
const [r1, r2] = (await ch(`SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM spydb_ui_big ORDER BY id LIMIT 2)`)).split(',')
const leftIn = `id IN (${leftIds.join(', ')})`
// A filter on the left only.
const lrow = `${side('left')}.querySelectorAll('.filter-bar .filter-row')[0]`
await click(`${lrow}.querySelector('.field-picker-btn')`); await type('id'); await key('Enter')
await waitFor(`${lrow}.querySelector('.field-picker-btn').dataset.value === 'id'`)
await setValue(`${lrow}.querySelector('select[aria-label="Filter operator"]')`, 'in')
await setValue(`${lrow}.querySelector('.filter-value')`, leftIds.join(', '))
await click(`[...${side('left')}.querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.includes('Apply'))`); await sloaded('left')
check(`a filter on the left (${leftIn}): exactly those; the right keeps its 100`, (await sids('left')) === leftIds.join(',') && (await evaluate(`${sgrid('right')}.querySelectorAll('tbody tr').length`)) === 100, [await sids('left'), await evaluate(`${sgrid('right')}.querySelectorAll('tbody tr').length`)])
// An edit on each side: each in its own table only.
let testBefore = await snapshot('spydb_ui_test'), bigBefore = await snapshot('spydb_ui_big')
await dblclick(scell('right', r1, 'val')); await key('a', MOD); await type('321'); await key('Enter'); await key('s', MOD)
check(`an edit on the right, saved: spydb_ui_big id ${r1} has val 321`, await waitFor(`!document.querySelector('.tab.active .tab-dirty') && ${scell('right', r1, 'val')}?.innerText === '321'`) && (await ch(`SELECT val FROM spydb_ui_big WHERE id = ${r1}`)) === '321', await ch(`SELECT val FROM spydb_ui_big WHERE id = ${r1}`))
{ const d1 = changedKeys(bigBefore, await snapshot('spydb_ui_big')), d2 = changedKeys(testBefore, await snapshot('spydb_ui_test')); check('…only that row of spydb_ui_big changed, nothing in spydb_ui_test', JSON.stringify(d1) === JSON.stringify([r1]) && d2.length === 0, [d1, d2]) }
testBefore = await snapshot('spydb_ui_test'); bigBefore = await snapshot('spydb_ui_big')
await dblclick(scell('left', leftIds[1], 'name')); await key('a', MOD); await type('left five'); await key('Enter'); await key('s', MOD)
check(`an edit on the left, saved: spydb_ui_test id ${leftIds[1]} is “left five”`, await waitFor(`!document.querySelector('.tab.active .tab-dirty') && ${scell('left', leftIds[1], 'name')}?.innerText === 'left five'`) && (await ch(`SELECT name FROM spydb_ui_test WHERE id = ${leftIds[1]}`)) === 'left five', await ch(`SELECT name FROM spydb_ui_test WHERE id = ${leftIds[1]}`))
{ const d1 = changedKeys(testBefore, await snapshot('spydb_ui_test')), d2 = changedKeys(bigBefore, await snapshot('spydb_ui_big')); check('…only that row of spydb_ui_test changed, nothing in spydb_ui_big', JSON.stringify(d1) === JSON.stringify([leftIds[1]]) && d2.length === 0, [d1, d2]) }
// A delete on the right: only that row of spydb_ui_big.
testBefore = await snapshot('spydb_ui_test'); bigBefore = await snapshot('spydb_ui_big')
await rightClick(`${srow('right', r2)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete whole row'))`)
check('a delete on the right: the dialog names spydb_ui_big and its key', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('spydb_ui_big') && document.querySelector('.delete-rows')?.innerText.includes('id = ${r2}')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('…gone from the right', await waitFor(`!${srow('right', r2)}`), null)
{ const d1 = changedKeys(bigBefore, await snapshot('spydb_ui_big')), d2 = changedKeys(testBefore, await snapshot('spydb_ui_test')); check(`…only id ${r2} left spydb_ui_big; spydb_ui_test untouched`, JSON.stringify(d1) === JSON.stringify([r2]) && d2.length === 0, [d1, d2]) }
check('…the left still shows its three', (await sids('left')) === leftIds.join(','), await sids('left'))
// SQL on each side keeps its own result: Go keeps each side's rows under its own tab id.
await click(`${side('left')}.querySelector('.sql-toggle')`); await click(`${side('left')}.querySelector('.cm-content')`); await key('a', MOD); await type('SELECT * FROM spydb_ui_test ORDER BY id'); await key('Enter', MOD)
await click(`${side('right')}.querySelector('.sql-toggle')`); await click(`${side('right')}.querySelector('.cm-content')`); await key('a', MOD); await type('SELECT * FROM spydb_ui_big WHERE id <= 30 ORDER BY id'); await key('Enter', MOD)
const testRows = Number(await ch('SELECT count() FROM spydb_ui_test')), big30 = Number(await ch('SELECT count() FROM spydb_ui_big WHERE id <= 30'))
check(`SQL on each side: ${testRows} rows on the left, ${big30} on the right`, await waitFor(`${side('left')}.querySelector('.results-pane:not([hidden]) .grid-wrap')?.querySelectorAll('tbody tr').length === ${testRows} && ${side('right')}.querySelector('.results-pane:not([hidden]) .grid-wrap')?.querySelectorAll('tbody tr').length === ${big30}`), [await evaluate(`${side('left')}.querySelector('.results-pane:not([hidden]) .grid-wrap')?.querySelectorAll('tbody tr').length`), await evaluate(`${side('right')}.querySelector('.results-pane:not([hidden]) .grid-wrap')?.querySelectorAll('tbody tr').length`)])
await click(`${side('left')}.querySelector('.sql-toggle')`); await click(`${side('right')}.querySelector('.sql-toggle')`)
// ⌘R reads both again.
await ch(`ALTER TABLE spydb_ui_test UPDATE name = 'reloaded' WHERE id = ${leftIds[0]} SETTINGS mutations_sync = 2`)
await ch(`ALTER TABLE spydb_ui_big UPDATE val = 999 WHERE id = ${r1} SETTINGS mutations_sync = 2`)
await key('r', MOD)
check('⌘R: both sides show what changed behind SpyDB’s back', await waitFor(`${scell('left', leftIds[0], 'name')}?.innerText === 'reloaded' && ${scell('right', r1, 'val')}?.innerText === '999'`), [await evaluate(`${scell('left', leftIds[0], 'name')}?.innerText`), await evaluate(`${scell('right', r1, 'val')}?.innerText`)])
await shot(`${shots}/c-compare.png`)
await click(`document.querySelector('.tab.active .tab-close')`)
check('closed: no compare tab left', await waitFor(`![...document.querySelectorAll('.tabbar .tab-title')].some((t) => t.innerText.includes('⇄'))`), null)
}

// ----- Compare, the same table on both sides: the stale side can't save over a change, or touch a row the other side deleted -----
{
for (let i = 0; i < 8; i++) {
  const open = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test')`
  if (!(await evaluate(`!!${open}`))) break
  await click(`${open}.querySelector('.tab-close')`); await sleep(250)
}
await openTable('spydb_ui_test')
const side = (s) => `document.querySelector('.tab-panel:not([hidden]) .compare-pane[data-side="${s}"]')`
const sgrid = (s) => `${side(s)}?.querySelector('.rows-pane:not([hidden]) .grid-wrap')`
const scol = (s, name) => `[...${sgrid(s)}.querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === '${name}')`
const srow = (s, id) => `[...(${sgrid(s)}?.querySelectorAll('tbody tr') ?? [])].find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === '${id}')`
const scell = (s, id, name) => `${srow(s, id)}?.children[${scol(s, name)}]`
const rightError = () => evaluate(`${side('right')}.querySelector('.changes-error')?.innerText ?? ''`)
await rightClick(`document.querySelector('.tab.active')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_test' && ${sgrid('left')}?.querySelectorAll('tbody tr').length > 0 && ${sgrid('right')}?.querySelectorAll('tbody tr').length > 0`)
const [sa, sb] = (await ch(`SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM spydb_ui_test ORDER BY id LIMIT 2)`)).split(',')
await dblclick(scell('left', sa, 'name')); await key('a', MOD); await type('left wins'); await key('Enter'); await key('s', MOD)
check(`the left saves row ${sa}`, await waitFor(`!document.querySelector('.tab.active .tab-dirty')`) && (await ch(`SELECT name FROM spydb_ui_test WHERE id = ${sa}`)) === 'left wins', await ch(`SELECT name FROM spydb_ui_test WHERE id = ${sa}`))
let snap = await snapshot('spydb_ui_test')
// The same column: the right still shows the old name and changes it too: refused, naming the row and the column.
await dblclick(scell('right', sa, 'name')); await key('a', MOD); await type('right loses'); await key('Enter'); await key('s', MOD)
check('the right, still showing the old name, saves a name over it: refused, naming the row and the column', await waitFor(`/id = '?${sa}'?/.test(${side('right')}.querySelector('.changes-error')?.innerText ?? '') && /changed since you loaded it: name/.test(${side('right')}.querySelector('.changes-error')?.innerText ?? '')`), await rightError())
{ const d = changedKeys(snap, await snapshot('spydb_ui_test')); check('…nothing written: the left’s name stays', d.length === 0 && (await ch(`SELECT name FROM spydb_ui_test WHERE id = ${sa}`)) === 'left wins', d) }
await click(`[...${side('right')}.querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
// Another column of that row: the right's save goes in, only that column; the left's name stays.
await dblclick(scell('right', sa, 'n')); await key('a', MOD); await type('4321'); await key('Enter'); await key('s', MOD)
check('the right saves n of that row (a column the left left alone); the left’s name stays', await waitFor(`!document.querySelector('.tab.active .tab-dirty')`) && (await ch(`SELECT n FROM spydb_ui_test WHERE id = ${sa}`)) === '4321' && (await ch(`SELECT name FROM spydb_ui_test WHERE id = ${sa}`)) === 'left wins', [await ch(`SELECT n, name FROM spydb_ui_test WHERE id = ${sa}`), await rightError()])
{ const d = changedKeys(snap, await snapshot('spydb_ui_test')); check('…only that row changed', JSON.stringify(d) === JSON.stringify([sa]), d) }
await rightClick(`${srow('left', sb)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete whole row'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check(`row ${sb} deleted on the left; the right still shows it`, await waitFor(`!${srow('left', sb)}`) && (await ch(`SELECT count() FROM spydb_ui_test WHERE id = ${sb}`)) === '0' && (await evaluate(`!!${srow('right', sb)}`)), null)
snap = await snapshot('spydb_ui_test')
await dblclick(scell('right', sb, 'name')); await key('a', MOD); await type('ghost'); await key('Enter'); await key('s', MOD)
check('an edit of that deleted row from the right: refused (isn’t there any more)', await waitFor(`/isn't there any more/.test(${side('right')}.querySelector('.changes-error')?.innerText ?? '')`), await rightError())
{ const d = changedKeys(snap, await snapshot('spydb_ui_test')); check('…nothing written, nothing put back', d.length === 0, d) }
await click(`[...${side('right')}.querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await rightClick(`${srow('right', sb)}.querySelector('td.grid-rownum')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes('Delete whole row'))`)
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled || /isn't there|changed|deleted/i.test(document.querySelector('.delete-rows')?.innerText ?? '')`)
if (await evaluate(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)) await click(`document.querySelector('.delete-rows .btn-danger')`)
check('a delete of that row from the right: refused, saying so', await waitFor(`/isn't there|changed|deleted/i.test(document.querySelector('.delete-rows')?.innerText ?? '')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
{ const d = changedKeys(snap, await snapshot('spydb_ui_test')); check('…nothing else deleted', d.length === 0, d) }
if (await evaluate(`!!document.querySelector('.delete-rows')`)) { await key('Escape'); await waitFor(`!document.querySelector('.delete-rows')`) }
await click(`document.querySelector('.tab.active .tab-close')`)
await waitFor(`![...document.querySelectorAll('.tabbar .tab-title')].some((t) => t.innerText.includes('⇄'))`)
}

// ----- Columns: draw only the columns picked; an edit with the key hidden still lands on its row (found by its sorting key) -----
{
// A fresh tab: the old ones keep the filters and sorts of earlier checks.
for (let i = 0; i < 8; i++) {
  const open = `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_ui_test')`
  if (!(await evaluate(`!!${open}`))) break
  await click(`${open}.querySelector('.tab-close')`); await sleep(250)
}
await openTable('spydb_ui_test')
const shownCols = () => evaluate(`[...__t.grid().querySelectorAll('thead th[data-col]')].map((th) => th.querySelector('.grid-col-name')?.innerText)`)
const all = (await shownCols()).length
await click(`__t.pane().querySelector('.columns-btn')`)
await evaluate(`[...__t.pane().querySelectorAll('.columns-item')].find((li) => li.querySelector('.columns-name').innerText === 'name').querySelector('.columns-only').click()`)
await key('Escape')
check(`“only” on name: just name drawn, the button says 1/${all}`, await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === 1`) && JSON.stringify(await shownCols()) === '["name"]' && (await evaluate(`__t.pane().querySelector('.columns-btn').innerText.trim()`)) === `Columns 1/${all}`, [await shownCols(), await evaluate(`__t.pane().querySelector('.columns-btn').innerText.trim()`)])
const firstId = await ch('SELECT toString(min(id)) FROM spydb_ui_test')
const before = await snapshot('spydb_ui_test')
await dblclick(`__t.grid().querySelector('tbody tr td[data-col="1"]')`); await key('a', MOD); await type('key hidden'); await key('Enter'); await key('s', MOD)
check(`an edit with id hidden saves to id ${firstId}`, await waitFor(`!document.querySelector('.tab.active .tab-dirty')`) && (await ch(`SELECT name FROM spydb_ui_test WHERE id = ${firstId}`)) === 'key hidden', await ch(`SELECT name FROM spydb_ui_test WHERE id = ${firstId}`))
{ const d = changedKeys(before, await snapshot('spydb_ui_test')); check('…only that row changed', JSON.stringify(d) === JSON.stringify([firstId]), d) }
await rightClick(`[...__t.grid().querySelectorAll('thead th[data-col]')].find((th) => th.querySelector('.grid-col-name')?.innerText === 'name')`)
await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Show all columns')`)
check(`Show all columns: all ${all} again`, await waitFor(`__t.grid().querySelectorAll('thead th[data-col]').length === ${all}`), await shownCols())
}

await findValueClickHouse(p, { shots }) // Find a value in every table (findvalue.mjs); its tabs close again

// ----- Switching engines keeps ClickHouse connected; disconnect; the saved connection connects again -----
tabCount = await evaluate(`document.querySelectorAll('.tabbar .tab').length`) // the tabs open now, to find again after the switch
await click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'Pg')`)
check('Pg shows Postgres’s connect form; CH still marked connected', await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'PostgreSQL'`) && (await evaluate(`!![...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH').querySelector('.rail-engine-dot')`)), null)
await click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH')`)
check('back on CH: the tables and the tabs are as they were', await waitFor(`${treeItem('spydb_ui_test')} && document.querySelectorAll('.tabbar .tab').length === ${tabCount}`), await evaluate(`document.querySelectorAll('.tabbar .tab').length`))
await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
check('disconnected: the form says so', await waitFor(`document.querySelector('.banner')?.innerText.includes('Disconnected')`), await evaluate(`document.querySelector('.banner')?.innerText`))
await dblclick(`[...${chGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('E2E CH'))`)
check('double-clicking the saved connection connects again, with its tabs back', await waitFor(`${treeItem('spydb_ui_test')} && document.querySelectorAll('.tabbar .tab').length === ${tabCount}`, 15000), await evaluate(`document.querySelectorAll('.tabbar .tab').length`))
await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
await waitFor(`${chGroup}?.innerText.includes('E2E CH')`)
// The saved connection, edited and connected: the change is kept without Save changes.
await click(`[...${chGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('E2E CH'))`)
await waitFor(`[...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))?.value === 'spydb_ui'`)
await setField('Database', 'default')
await click(button('Connect'))
check('connected to default after editing the saved connection', await waitFor(`document.querySelector('.sidebar-footer-db')?.innerText.includes('default')`, 15000), await evaluate(`document.querySelector('.sidebar-footer')?.innerText`))
await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
check('…and the saved connection now says default, with no Save changes clicked', await waitFor(`[...${chGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes('E2E CH'))?.innerText.includes('/default')`), await evaluate(`${chGroup}?.innerText`))
check('…still one ClickHouse connection saved', (await evaluate(`${chGroup}.querySelectorAll('.conn-item').length`)) === 1, await evaluate(`${chGroup}?.innerText`))
// A new connection, connected without a name or a Save: kept under a name of its own.
await click(`document.querySelector('.new-connection-btn')`)
await waitFor(`[...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))?.value === ''`)
await setField('Host', chUrl.hostname); await setField('Port', chUrl.port || '8123'); await setField('Database', 'spydb_ui')
await click(button('Connect'))
check('a new connection connects', await waitFor(`${treeItem('spydb_ui_test')}`, 15000), null)
await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
check('…and is kept, named after its database and host', await waitFor(`${chGroup}?.innerText.includes('spydb_ui @ ${chUrl.hostname}')`), await evaluate(`${chGroup}?.innerText`))
check('connecting to it again doesn’t double it', (await evaluate(`${chGroup}.querySelectorAll('.conn-item').length`)) === 2, await evaluate(`${chGroup}?.innerText`))
for (const name of ['E2E CH', 'spydb_ui @ ' + chUrl.hostname]) {
  await evaluate(`[...${chGroup}.querySelectorAll('.conn-item')].find((e) => e.innerText.includes(${JSON.stringify(name)})).querySelector('.conn-delete').click()`)
  await click(`[...${chGroup}.querySelectorAll('.link-btn')].find((b) => b.innerText === 'Delete')`)
  await waitFor(`!${chGroup}.innerText.includes(${JSON.stringify(name)})`)
}
check('deleted: both saved connections are gone from the sidebar', await waitFor(`${chGroup}.querySelectorAll('.conn-item').length === 0`), await evaluate(`${chGroup}?.innerText`))
await shot(`${shots}/c3-connect.png`)

check('no page errors', p.errors.length === 0, p.errors)

// The query history and the tabs kept for the next start (kept.mjs).
await clickhouseKept(p, { chUrl })
}
