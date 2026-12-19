// Files (DuckDB) end to end: the app started with a CSV file's path (as the
// system starts it for Open with SpyDB), the file read-only as it is on disk,
// filters and sorting on it, Import as table and edits (cells, NULL, clone,
// delete) saved into DuckDB, the query editor (several statements on one
// connection, files read by SQL, errors with their position, results paged),
// more files added (TSV, JSON, Parquet, Excel sheets, Latin-1, a kind SpyDB
// doesn't open), Save as DuckDB database, the database read back outside the
// app, recent files, a DuckDB database opened from the list, and closing a
// workspace in memory. Only files in the test's own folder (filesDir).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CAPTURE_COPIES, check, MOD, sleep } from './cdp.mjs'
import { appToast, noToast } from './files.mjs'

export default async function duckdb(p, { shots, filesDir, filesseed }) {
const { evaluate, click, dblclick, rightClick, key, type, waitFor, shot } = p
const file = (name) => join(filesDir, name)
const helpers = `window.__t = {
  pane: () => [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden),
  grid: () => __t.pane()?.querySelector('.rows-pane:not([hidden]) .grid-wrap, .playground-results .grid-wrap, .results-pane:not([hidden]) .grid-wrap'),
  col: (name) => [...__t.grid().querySelectorAll('thead th')].findIndex((th) => th.querySelector('.grid-col-name')?.innerText === name),
  rows: () => [...(__t.grid()?.querySelectorAll('tbody.grid-rows tr') ?? [])],
  row: (id) => __t.rows().find((tr) => tr.querySelector('td[data-col="0"]')?.innerText === id),
  cell: (id, name) => __t.row(id)?.children[__t.col(name)],
  bar: () => __t.pane()?.querySelector('.changes-bar')?.innerText ?? '',
  status: () => __t.pane()?.querySelector('.grid-footer .grid-status')?.innerText ?? '',
  tree: () => [...document.querySelectorAll('.tree-item')].map((b) => b.innerText.trim().split('\\n')[0]),
}`
const cell = (id, name) => `__t.cell('${id}', '${name}')`
const rowNum = (id) => `__t.row('${id}').querySelector('td.grid-rownum')`
const treeItem = (name) => `[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.trim().split('\\n')[0] === '${name}')`
const menuItem = (label) => `[...document.querySelectorAll('.row-menu button')].find((b) => b.firstChild?.textContent.trim() === '${label}' || b.innerText.trim() === '${label}')`
const button = (text) => `[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '${text}')`
const activeTitle = () => evaluate(`document.querySelector('.tab.active .tab-title')?.innerText ?? ''`)
const loaded = (name) => `document.querySelector('.tab.active .tab-title')?.innerText === '${name}' && __t.grid() && !__t.pane().querySelector('.grid-wrap.loading') && __t.rows().length > 0`
const openTable = async (name) => { await click(treeItem(name)); await waitFor(loaded(name)); await evaluate(helpers) }
const ids = () => evaluate(`__t.rows().map((tr) => tr.querySelector('td[data-col="0"]').innerText).join(',')`)
const setValue = (js, value) => evaluate(`(() => { const el = ${js}; const set = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)
const filterRow = (i) => `__t.pane().querySelectorAll('.filter-bar .filter-row')[${i}]`
const setFilter = async (i, column, operator, value) => {
  await click(`${filterRow(i)}.querySelector('.field-picker-btn')`); await type(column); await key('Enter')
  await waitFor(`${filterRow(i)}.querySelector('.field-picker-btn').dataset.value === '${column}'`)
  await setValue(`${filterRow(i)}.querySelector('select[aria-label="Filter operator"]')`, operator)
  if (value !== undefined) await setValue(`${filterRow(i)}.querySelector('.filter-value')`, value)
}
const apply = async () => { await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.includes('Apply'))`); await sleep(400); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`) }
const clearFilters = async () => { await click(`[...__t.pane().querySelectorAll('.filter-bar .btn')].find((b) => b.innerText === 'Clear')`); await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`) }
const editRow = async (id, column, value) => { await dblclick(cell(id, column)); await waitFor(`!!${cell(id, column)}?.querySelector('.cell-editor input')`); await key('a', MOD); await type(value); await key('Enter') }
const errorText = () => evaluate(`__t.pane().querySelector('.changes-error')?.innerText ?? ''`)
const runSql = async (sql) => { await click(`__t.pane().querySelector('.cm-content')`); await key('a', MOD); await type(sql); await key('Enter', MOD) }
const results = () => evaluate(`[...(__t.grid()?.querySelectorAll('tbody tr') ?? [])].map((tr) => [...tr.querySelectorAll('td[data-col]')].map((td) => td.innerText).join('|')).join('\\n')`)
// A text box filled as typed (⌘A doesn't select an input's text in headless Chrome: the value is set, with its input event).
const typeInto = async (js, text) => { await click(js); await setValue(js, text) }
// The sidebar's Add files: the dialog, a path typed, Add.
const addFile = async (path) => {
  await click(`document.querySelector('.sidebar-import-btn')`)
  await waitFor(`document.querySelector('[role="dialog"][aria-label="Add files"]')`)
  await typeInto(`document.querySelector('[aria-label="File path"]')`, path)
  await click(`[...document.querySelectorAll('[aria-label="Add files"] .btn-primary')].find((b) => b.innerText === 'Add')`)
}
// A file the app writes: true once test(its text) holds (it is written before the message shows, but give it time).
const fileHas = async (path, test) => {
  for (let i = 0; i < 50; i++) {
    if (existsSync(path) && test(readFileSync(path, 'utf8').replace(/\r\n/g, '\n'))) return true
    await sleep(200)
  }
  return false
}
const fileText = (path) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/g, '\n') : '(no file)')
const saveButton = `document.querySelector('.sidebar-footer [aria-label="Save"]')`
const saveMenuItems = () => evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.firstChild?.textContent.trim()).join(' | ')`)

await evaluate(helpers)
// ----- 1. Started with sales.csv (Open with SpyDB): the Files engine, the file open, read-only -----
check('started with a CSV file: the Files screen shows it as the sales tab, 12 rows', await waitFor(`document.querySelector('.rail-engine.active')?.innerText.trim() === 'Fi' && ${loaded('sales')} && __t.rows().length === 12`, 30000),
  [await evaluate(`document.querySelector('.rail-engine.active')?.innerText`), await activeTitle(), await evaluate(`document.querySelector('.app-toast')?.innerText`)])
await evaluate(helpers)
check('the sidebar lists it as a file (its icon), the strip says In memory, not saved to a file, and DuckDB’s version', await waitFor(`${treeItem('sales')}?.querySelector('.kind-file')`) && /^In memory\s+Not saved to a file · DuckDB v\d/.test(await evaluate(`document.querySelector('.sidebar-footer-db')?.innerText.trim() + '\\n' + document.querySelector('.sidebar-footer-host')?.innerText`)),
  [await evaluate(`__t.tree()`), await evaluate(`document.querySelector('.sidebar-footer')?.innerText`)])
check('the title bar says In memory; the Fi rail button shows open', await evaluate(`document.querySelector('.titlebar-status')?.innerText.includes('In memory') && !!document.querySelector('.rail-engine-files .rail-engine-dot')`), await evaluate(`document.querySelector('.titlebar-status')?.innerText`))
check('read-only, saying why: a CSV file, as it is on disk; Import as table to edit', (await evaluate(`__t.status()`)).includes('read-only: a CSV file, read as it is on disk') && (await evaluate(`__t.status()`)).includes('Import as table'), await evaluate(`__t.status()`))
check('the values as DuckDB read them: a quoted comma kept, an empty amount NULL, dates as dates', (await evaluate(`${cell('3', 'name')}.innerText`)) === 'Cy, Jr' && (await evaluate(`${cell('2', 'amount')}.innerText`)) === 'NULL' && (await evaluate(`${cell('1', 'day')}.innerText`)) === '2024-01-01',
  [await evaluate(`${cell('3', 'name')}.innerText`), await evaluate(`${cell('2', 'amount')}.innerText`), await evaluate(`${cell('1', 'day')}.innerText`)])
await dblclick(cell('1', 'name'))
check('a double-click on a cell of the file opens no editor', !(await evaluate(`!!${cell('1', 'name')}.querySelector('.cell-editor input')`)), null)
await key('Escape')
// Filters and sorting on the file itself.
await setFilter(0, 'amount', 'gt', '60'); await apply()
check('filter amount > 60 on the file: ids 6–12', (await ids()) === '6,7,8,9,10,11,12', await ids())
await setFilter(0, 'name', 'contains', 'jr'); await apply()
check('filter name contains "jr" (any case): the quoted one', (await ids()) === '3', await ids())
await setFilter(0, 'amount', 'is_null'); await apply()
check('filter amount is null: id 2', (await ids()) === '2', await ids())
// Recall an earlier row, including its column and operator. Picking only
// updates the draft, so the user can change the value before running it.
await clearFilters()
const filterInput = `${filterRow(0)}.querySelector('.filter-value')`
const recent = `${filterRow(0)}.querySelectorAll('.filter-history [role=option]')`
await click(filterInput)
check('recent filters show all three conditions', await waitFor(`${recent}.length === 3`), await evaluate(`${recent}.length`))
await shot(`${shots}/f1-recent.png`)
await type('jr')
await key('ArrowDown')
await key('Enter')
check('Enter recalls name contains jr without running it', await evaluate(`${filterRow(0)}.querySelector('.field-picker-btn').dataset.value === 'name' && ${filterRow(0)}.querySelector('select').value === 'contains' && ${filterInput}.value === 'jr' && ${recent}.length === 0`) && (await ids()).split(',').length === 12, await ids())
await key('Enter')
check('next Enter applies the restored condition', await waitFor(`__t.rows().length === 1`) && (await ids()) === '3', await ids())
await click(filterInput)
await click(`${recent}[1]`)
check('click recalls a different column and a no-value condition', await evaluate(`${filterRow(0)}.querySelector('.field-picker-btn').dataset.value === 'amount' && ${filterRow(0)}.querySelector('select').value === 'is_null' && ${filterInput}.disabled`), null)
await clearFilters()
await click(`[...__t.grid().querySelectorAll('thead th')].find((th) => th.querySelector('.grid-col-name')?.innerText === 'amount').querySelector('.grid-col-name')`)
await waitFor(`!__t.pane().querySelector('.grid-wrap.loading')`); await sleep(300)
const sorted1 = await ids()
check('a click on amount sorts by it', sorted1.startsWith('1,3,4') || sorted1.startsWith('12,11,10') || sorted1.startsWith('2,12'), sorted1)
await shot(`${shots}/f1-file.png`)

// ----- 2. Import as table: the file's rows copied into DuckDB, then edited there -----
await rightClick(treeItem('sales'))
check('the file’s menu: Import as table (with what it does) and Copy file path; no Table details', await waitFor(`!!${menuItem('Import as table')}`) && await evaluate(`!!${menuItem('Copy file path')} && !${menuItem('Table details…')}`),
  await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await evaluate(CAPTURE_COPIES)
await click(menuItem('Copy file path'))
check('Copy file path copies the CSV’s full path', await waitFor(`window.__copied === ${JSON.stringify(file('sales.csv'))}`), await evaluate(`window.__copied`))
await rightClick(treeItem('sales'))
await waitFor(`!!${menuItem('Import as table')}`)
await click(menuItem('Import as table'))
check('imported: the message says the file doesn’t change; the tab reads it again, editable', await waitFor(`(${appToast}).includes('is a table now') && !__t.status().includes('read-only')`, 15000),
  [await evaluate(appToast), await evaluate(`__t.status()`)])
await waitFor(loaded('sales')); await evaluate(helpers)
check('the sidebar shows it as a table now (no file icon)', await waitFor(`${treeItem('sales')} && !${treeItem('sales')}.querySelector('.kind-file')`), await evaluate(`${treeItem('sales')}?.innerHTML.slice(0, 200)`))
await editRow('1', 'name', 'Ann Lee')
await editRow('2', 'amount', '15.25')
check('2 unsaved changes in 2 rows', (await evaluate(`__t.bar()`)).includes('2 unsaved changes in 2 rows'), await evaluate(`__t.bar()`))
await key('s', MOD)
check('⌘S: saved 2 rows', await waitFor(`__t.bar().includes('Saved 2 rows')`), [await evaluate(`__t.bar()`), await errorText()])
// Save to file: a table tab's edits go to the file the table came from, without asking (the workspace is in memory).
check('…and to sales.csv, the file it came from, without asking: the message names it, the file has the edits', await waitFor(`(${appToast}).includes('Saved sales to') && (${appToast}).includes('sales.csv')`, 15000)
  && await fileHas(file('sales.csv'), (t) => t.startsWith('id,name,amount,day\n') && t.includes('1,Ann Lee,10.5') && t.includes('2,Bob,15.25') && t.trim().split('\n').length === 13)
  && await evaluate(`!document.querySelector('[role="dialog"]')`),
  [await evaluate(appToast), fileText(file('sales.csv')).slice(0, 200)])
await evaluate(helpers)
await editRow('4', 'amount', 'lots')
await key('s', MOD)
check('text into a number: DuckDB’s own error, nothing saved', await waitFor(`/Could not convert|Conversion Error/i.test(__t.pane().querySelector('.changes-error')?.innerText ?? '') && /Nothing was saved/.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`), await errorText())
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await waitFor(`!__t.bar() || !__t.bar().includes('unsaved')`)
// NULL from the cell's menu.
await rightClick(cell('5', 'amount'))
const nullItem = await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim()).find((t) => /NULL/.test(t)) ?? ''`)
if (nullItem) {
  await click(menuItem(nullItem))
  await key('s', MOD)
  check(`${nullItem}: saved as NULL`, await waitFor(`__t.bar().includes('Saved 1 row') && ${cell('5', 'amount')}.innerText === 'NULL'`), [await evaluate(`__t.bar()`), await evaluate(`${cell('5', 'amount')}.innerText`)])
} else {
  await key('Escape')
  check('the cell menu offers Set to NULL', false, await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
}
// Clone row: a copy above the rows; its id changed to 13; ⌘S adds it.
await rightClick(rowNum('12'))
check('the row menu offers Clone row', await waitFor(`!!${menuItem('Clone row')}`), await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`))
await click(menuItem('Clone row'))
const newCell = (name) => `__t.grid().querySelector('tbody.grid-new-rows tr').children[__t.col('${name}')]`
check('Clone row: one new row, a copy of row 12', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 1`) && (await evaluate(`${newCell('name')}.innerText`)) === 'Lou', await evaluate(`${newCell('name')}?.innerText`))
await dblclick(newCell('id')); await waitFor(`!!${newCell('id')}.querySelector('.cell-editor input')`); await key('a', MOD); await type('13'); await key('Enter')
await dblclick(newCell('name')); await waitFor(`!!${newCell('name')}.querySelector('.cell-editor input')`); await key('a', MOD); await type('Max'); await key('Enter')
await key('s', MOD)
check('⌘S: the new row added', await waitFor(`__t.grid().querySelectorAll('tbody.grid-new-rows tr').length === 0 && /added 1 new row|Added 1 new row/i.test(__t.bar())`), [await evaluate(`__t.bar()`), await errorText()])
// Delete a row.
await click(`__t.pane().querySelector('.grid-pager [aria-label="Reload rows"]')`); await sleep(500); await waitFor(loaded('sales')); await evaluate(helpers)
await rightClick(rowNum('7'))
await waitFor(`!!${menuItem('Delete whole row…')}`)
await click(menuItem('Delete whole row…'))
check('the delete dialog names the row and the table', await waitFor(`document.querySelector('.delete-rows')?.innerText.includes('sales')`), await evaluate(`document.querySelector('.delete-rows')?.innerText`))
await waitFor(`!document.querySelector('.delete-rows .btn-danger')?.disabled`)
await click(`document.querySelector('.delete-rows .btn-danger')`)
check('deleted: row 7 gone, 12 rows left', await waitFor(`__t.bar().includes('Deleted 1') && !__t.row('7') && __t.rows().length === 12`), [await evaluate(`__t.bar()`), await ids()])
check('each later save went to sales.csv too, without asking: NULL, Max added, row 7 gone', await fileHas(file('sales.csv'), (t) => t.includes('5,Eve,,') && t.includes('13,Max,120.5') && !/^7,/m.test(t) && t.trim().split('\n').length === 13)
  && await evaluate(`!document.querySelector('[role="dialog"]')`), fileText(file('sales.csv')))
await shot(`${shots}/f2-edits.png`)

// ----- 3. The query editor: one connection (SET, temp tables carry over), files read by SQL, errors, paging -----
await key('t', MOD)
await evaluate(helpers)
check('⌘T: a DuckDB query tab, the hint says what carries over', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query') && __t.pane().querySelector('.sql-pane-hint')?.innerText.includes('temporary tables carry over')`),
  await evaluate(`__t.pane()?.querySelector('.sql-pane-hint')?.innerText`))
await runSql('SELECT id, name, amount FROM sales WHERE id IN (1, 2, 5, 13) ORDER BY id')
check('the edits are in the table: Ann Lee, 15.25, NULL, and Max (13)', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 4`) && (await results()) === '1|Ann Lee|10.50\n2|Bob|15.25\n5|Eve|NULL\n13|Max|120.50' || (await results()) === '1|Ann Lee|10.5\n2|Bob|15.25\n5|Eve|NULL\n13|Max|120.5',
  await results())
// A plain SELECT from one table: its rows are editable, as in the table tab; a save goes to the table (and its file).
check('…and editable there: the footer names the table', await evaluate(`__t.pane().querySelector('.grid-footer .grid-status')?.innerText.includes('editable (main.sales')`), await evaluate(`__t.pane().querySelector('.grid-footer .grid-status')?.innerText`))
await editRow('2', 'name', 'Bobby')
await key('s', MOD)
// A query result's edits: saved in the table, then its rows go to a file of their own, asked for; never sales.csv.
const queryPath = `document.querySelector('[role="dialog"][aria-label="Save the query’s rows to a file"] [aria-label="Query file"]')`
check('an edit in the query result: saved in sales; then it asks for a file of the query’s own, beside sales.csv', await waitFor(`__t.bar().includes('Saved 1 row')`) && await waitFor(`${queryPath}?.value === ${JSON.stringify(file('sales-query.csv'))}`),
  [await evaluate(`__t.bar()`), await errorText(), await evaluate(`${queryPath}?.value ?? document.querySelector('[role="dialog"]')?.innerText`)])
await click(`[...document.querySelectorAll('[role="dialog"] .btn-primary')].find((b) => b.innerText === 'Save')`)
check('sales-query.csv: the query’s 4 rows with Bobby; sales.csv unchanged by it', await waitFor(`(${appToast}).includes('sales-query.csv')`, 15000)
  && await fileHas(file('sales-query.csv'), (t) => t === 'id,name,amount\n1,Ann Lee,10.5\n2,Bobby,15.25\n5,Eve,\n13,Max,120.5\n') && !fileText(file('sales.csv')).includes('Bobby'),
  [await evaluate(appToast), fileText(file('sales-query.csv'))])
await runSql(`CREATE TEMP TABLE picked AS SELECT * FROM read_json_auto('${file('people.json').replace(/'/g, "''")}'); SELECT name, tags, addr FROM picked ORDER BY id`)
check('two statements on one connection: CREATE TABLE, then the JSON’s rows with lists and structs as DuckDB writes them', await waitFor(`__t.pane().innerText.includes('2 statements') && __t.pane().innerText.includes('✓ CREATE TABLE')`) && await waitFor(`[...__t.pane().querySelectorAll('.sql-results-stack td[data-col]')].some((td) => td.innerText === "{'city': Pune}")`),
  await evaluate(`__t.pane().innerText.slice(0, 400)`))
await runSql('SELECT count(*) AS n FROM picked')
check('…the temporary table is still there in the next run', await waitFor(`(${'__t.grid()'})?.querySelector('tbody tr td[data-col="0"]')?.innerText === '3'`), await results())
await runSql(`SELECT kind, count(*) AS n FROM '${file('events.parquet').replace(/'/g, "''")}' GROUP BY kind ORDER BY kind`)
check('a Parquet file read by its path in SQL', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 3`) && (await results()) === 'kind 0|833\nkind 1|834\nkind 2|833', await results())
// The sidebar's Save, with a query result shown: the result as CSV or Excel, or the whole workspace.
await click(saveButton)
check('Save with a query result: the result as CSV or Excel, or the whole workspace as a DuckDB database', await waitFor(`!!${menuItem('Query result (3 rows) as CSV…')}`) && await evaluate(`!!${menuItem('Query result (3 rows) as Excel…')} && !!${menuItem('Whole workspace as DuckDB database…')}`), await saveMenuItems())
await click(menuItem('Query result (3 rows) as CSV…'))
await waitFor(`document.querySelector('[aria-label="Result file"]')`)
await typeInto(`document.querySelector('[aria-label="Result file"]')`, file('kinds.csv'))
await click(`[...document.querySelectorAll('[role="dialog"] .btn-primary')].find((b) => b.innerText === 'Save')`)
check('saved: kinds.csv holds the 3 rows of the result, the message says where', await waitFor(`(${appToast}).includes('Saved 3 rows to') && (${appToast}).includes('kinds.csv')`, 15000)
  && await fileHas(file('kinds.csv'), (t) => t.trim().split('\n').length === 4 && t.includes('kind 1,834')), [await evaluate(appToast), fileText(file('kinds.csv'))])
await runSql('SELECT *\nFROMM sales')
check('a syntax error: DuckDB’s message, and where (line 2)', await waitFor(`__t.pane().innerText.includes('Query failed') && /syntax error/i.test(__t.pane().innerText) && __t.pane().innerText.includes('Line 2')`), await evaluate(`__t.pane().querySelector('.tab-notice-banner')?.innerText`))
await runSql("SELECT id FROM sales ORDER BY 'name'")
check('a column in single quotes: DuckDB’s error, and a hint that it is text, with the column as it should be written', await waitFor(`/non-integer literal/.test(__t.pane().querySelector('.tab-notice-banner')?.textContent ?? '') && __t.pane().querySelector('.tab-notice-banner')?.textContent.includes("'name' in single quotes is text, not a column")`),
  await evaluate(`__t.pane().querySelector('.tab-notice-banner')?.textContent`))
await runSql('SELECT 1 AS a;\nSELECT nope FROM sales')
check('the second statement fails: named, with the first said to have run (in its details)', await waitFor(`/nope/.test(__t.pane().innerText) && __t.pane().querySelector('.tab-notice-banner')?.textContent.includes('The statement before it ran.')`), await evaluate(`__t.pane().querySelector('.tab-notice-banner')?.textContent`))
await runSql('SELECT range AS n FROM range(2500)')
check('2,500 rows, paged 1,000 at a time', await waitFor(`__t.grid()?.querySelectorAll('tbody tr').length === 1000 && __t.pane().innerText.includes('of 2,500')`), await evaluate(`__t.pane().querySelector('.grid-footer')?.innerText`))
await click(`__t.pane().querySelector('.grid-pager [aria-label="Next page"]')`)
check('page 2: rows 1,001–2,000', await waitFor(`__t.grid()?.querySelector('tbody tr td[data-col="0"]')?.innerText === '1000'`), await evaluate(`__t.grid()?.querySelector('tbody tr td[data-col="0"]')?.innerText`))
await runSql('CREATE TABLE made AS SELECT range AS id FROM range(3); INSERT INTO made VALUES (10), (11)')
check('DDL and INSERT: their tags; the sidebar lists the new table', await waitFor(`__t.pane().innerText.includes('✓ CREATE TABLE') && __t.pane().innerText.includes('✓ INSERT 2')`) && await waitFor(`${treeItem('made')}`), await evaluate(`__t.pane().querySelector('.tab-notice')?.innerText`))
await shot(`${shots}/f3-query.png`)

// ----- 4. More files: TSV, JSON, Parquet, Excel (a table per sheet), Latin-1, a kind SpyDB doesn't open -----
await noToast(p)
await addFile(file('data.tsv'))
check('a TSV file added: its tab, read-only as a TSV file', await waitFor(`${loaded('data')}`) && (await evaluate(`(${helpers}, __t.status())`)).includes('a TSV file'), [await activeTitle(), await evaluate(`__t.status()`)])
await evaluate(helpers)
check('…its rows split on tabs', (await evaluate(`${cell('A1', 'label')}?.innerText`)) === 'first one', await evaluate(`__t.grid()?.innerText.slice(0, 120)`))
await addFile(file('events.parquet'))
check('Parquet: its first 100 rows, read-only as a Parquet file', await waitFor(`${loaded('events')} && __t.status().includes('rows 1–100')`, 15000) && (await evaluate(`(${helpers}, __t.status())`)).includes('a Parquet file'), [await activeTitle(), await evaluate(`__t.status()`)])
await evaluate(helpers)
await addFile(file('people.json'))
check('JSON: a list column and a struct column', await waitFor(`${loaded('people')}`) && (await evaluate(`(${helpers}, __t.cell('1', 'addr')?.innerText)`)) === "{'city': Pune}", await evaluate(`__t.grid()?.innerText.slice(0, 200)`))
await evaluate(helpers)
await noToast(p)
await addFile(file('book.xlsx'))
check('Excel: a table per sheet (book_q1, book_q2), the empty sheet left out, saying so', await waitFor(`${treeItem('book_q1')} && ${treeItem('book_q2')}`, 15000) && await waitFor(`(${appToast}).includes('Sheet "Empty" is empty')`),
  [await evaluate(`__t.tree()`), await evaluate(appToast)])
await evaluate(helpers)
await openTable('book_q1')
check('…a sheet’s rows, editable (Excel sheets are imported as tables)', (await evaluate(`${cell('North', 'revenue')}?.innerText`)) === '120' && !(await evaluate(`__t.status()`)).includes('read-only'), [await evaluate(`__t.grid()?.innerText.slice(0, 100)`), await evaluate(`__t.status()`)])
await noToast(p)
await addFile(file('latin1.csv'))
check('a Latin-1 CSV: read, with a note (not an error)', await waitFor(`(${appToast}).includes('isn’t UTF-8') || (${appToast}).includes("isn't UTF-8")`) && await waitFor(`${loaded('latin1')}`) && !(await evaluate(`document.querySelector('.app-toast')?.classList.contains('error')`)),
  await evaluate(appToast))
await evaluate(helpers)
check('…é read right', (await evaluate(`${cell('Paris', 'note')}?.innerText`)) === 'café', await evaluate(`__t.grid()?.innerText`))
await noToast(p)
await click(`document.querySelector('.sidebar-import-btn')`)
await waitFor(`document.querySelector('[aria-label="File path"]')`)
await typeInto(`document.querySelector('[aria-label="File path"]')`, file('notes.docx'))
await click(`[...document.querySelectorAll('[aria-label="Add files"] .btn-primary')].find((b) => b.innerText === 'Add')`)
check('a .docx: refused in the dialog, naming the kinds SpyDB opens', await waitFor(`document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText.includes('doesn’t open .docx') || document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText.includes("doesn't open .docx")`),
  await evaluate(`document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText`))
await typeInto(`document.querySelector('[aria-label="File path"]')`, file('gone.csv'))
await click(`[...document.querySelectorAll('[aria-label="Add files"] .btn-primary')].find((b) => b.innerText === 'Add')`)
check('a file that isn’t there: said so', await waitFor(`/isn.t there/.test(document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText ?? '')`), await evaluate(`document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText`))
await key('Escape')
await waitFor(`!document.querySelector('[aria-label="Add files"]')`)
// A DuckDB database over this workspace (it has tables in memory): refused, nothing lost.
await addFile(file('shop.duckdb'))
check('a DuckDB database over a workspace with tables in memory: refused, saying they’d be lost', await waitFor(`/would be lost/.test(document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText ?? '')`), await evaluate(`document.querySelector('[aria-label="Add files"] .save-query-error')?.innerText`))
await key('Escape')
await shot(`${shots}/f4-files.png`)

// ----- 5. Save as DuckDB database: the workspace goes into a file, the tabs stay -----
const tabsBefore = await evaluate(`[...document.querySelectorAll('.tabbar .tab-title')].map((t) => t.innerText).join(',')`)
await click(saveButton)
check('Save with a table shown: its rows as CSV or Excel, or the whole workspace', await waitFor(`!!${menuItem('Whole workspace as DuckDB database…')}`) && /All rows of \w+ as CSV…/.test(await saveMenuItems()), await saveMenuItems())
await click(menuItem('Whole workspace as DuckDB database…'))
await waitFor(`document.querySelector('[aria-label="New database file"]')`)
await typeInto(`document.querySelector('[aria-label="New database file"]')`, file('work'))
await click(`[...document.querySelectorAll('[aria-label="Save as DuckDB database"] .btn-primary')].find((b) => b.innerText === 'Save')`)
check('saved as work.duckdb: the message, the strip says DuckDB file, the title bar work.duckdb', await waitFor(`(${appToast}).includes('Saved as') && document.querySelector('.sidebar-footer-host')?.innerText.startsWith('DuckDB file') && document.querySelector('.titlebar-status')?.innerText.includes('work.duckdb')`, 15000),
  [await evaluate(appToast), await evaluate(`document.querySelector('.sidebar-footer')?.innerText`)])
check('the tabs stay open, the same ones', (await evaluate(`[...document.querySelectorAll('.tabbar .tab-title')].map((t) => t.innerText).join(',')`)) === tabsBefore, [tabsBefore, await evaluate(`[...document.querySelectorAll('.tabbar .tab-title')].map((t) => t.innerText).join(',')`)])
await click(saveButton)
check('a database file: Save offers the rows shown, not Save as DuckDB database', await waitFor(`/as CSV…/.test([...document.querySelectorAll('.row-menu button')].map((b) => b.innerText).join(' '))`) && await evaluate(`!${menuItem('Whole workspace as DuckDB database…')}`), await saveMenuItems())
await key('Escape')
await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'sales')`)
await waitFor(loaded('sales')); await evaluate(helpers)
await editRow('3', 'amount', '33')
await key('s', MOD)
check('an edit after the save: saved in the file', await waitFor(`__t.bar().includes('Saved 1 row')`), [await evaluate(`__t.bar()`), await errorText()])

// ----- 6. Close the workspace: read the database file back outside the app; recent files -----
await click(`document.querySelector('.sidebar-footer [aria-label="Close workspace"]')`)
check('closed: the Files screen again (a database file asks nothing)', await waitFor(`document.querySelector('.files-start')`), null)
const saved = filesseed('query', file('work.duckdb'), 'SELECT id, name, amount FROM sales ORDER BY id')
check('work.duckdb holds the edits: Ann Lee, Bobby 15.25, NULL, 33, row 7 gone, Max added', saved === ['1 | Ann Lee | 10.5', '2 | Bobby | 15.25', '3 | Cy, Jr | 33.0', '4 | Dee | 40.5', '5 | Eve | NULL', '6 | Fay | 60.5', '8 | Hal | 80.5', '9 | Ivy | 90.5', '10 | Jon | 100.5', '11 | Kim | 110.5', '12 | Lou | 120.5', '13 | Max | 120.5'].join('\n'), saved)
const savedViews = filesseed('query', file('work.duckdb'), `SELECT string_agg(table_name || ':' || table_type, ',' ORDER BY table_name) FROM information_schema.tables WHERE table_schema = 'main'`)
check('…and every table and file of the workspace (the files as views, the temp table not)', savedViews === 'book_q1:BASE TABLE,book_q2:BASE TABLE,data:VIEW,events:VIEW,latin1:VIEW,made:BASE TABLE,people:VIEW,sales:BASE TABLE', savedViews)
const recentGroup = `[...document.querySelectorAll('.conn-group')].find((g) => g.getAttribute('aria-label') === 'Recent files')`
check('Recent files lists work.duckdb first, then the files opened', await waitFor(`${recentGroup}?.querySelectorAll('.conn-item').length >= 6 && ${recentGroup}.querySelector('.conn-item .conn-name')?.innerText === 'work.duckdb'`),
  await evaluate(`${recentGroup}?.innerText`))
check('…each with its folder under it', await evaluate(`${recentGroup}.querySelector('.conn-item .conn-sub')?.innerText === ${JSON.stringify(filesDir)}`), await evaluate(`${recentGroup}.querySelector('.conn-item .conn-sub')?.innerText`))
await click(`${recentGroup}.querySelector('.conn-item')`)
check('a click puts its path in the box', await waitFor(`document.getElementById('files-path')?.value === ${JSON.stringify(file('work.duckdb'))}`), await evaluate(`document.getElementById('files-path')?.value`))
await dblclick(`${recentGroup}.querySelector('.conn-item')`)
check('a double-click opens it: its tables in the sidebar, the tabs as they were', await waitFor(`document.querySelector('.titlebar-status')?.innerText.includes('work.duckdb') && ${treeItem('made')} && ${treeItem('sales')}`, 15000),
  [await evaluate(`__t.tree()`), await evaluate(`[...document.querySelectorAll('.tabbar .tab-title')].map((t) => t.innerText)`)])
await click(`document.querySelector('.sidebar-footer [aria-label="Close workspace"]')`)
await waitFor(`document.querySelector('.files-start')`)
// Remove from the list: the file stays.
await click(`${recentGroup}.querySelector('.conn-item .conn-delete')`)
await waitFor(`${button('Remove')}`)
await click(button('Remove'))
check('Remove takes it off the list; the file stays', await waitFor(`${recentGroup}.querySelector('.conn-item .conn-name')?.innerText !== 'work.duckdb'`) && filesseed('query', file('work.duckdb'), 'SELECT count(*) FROM sales') === '12',
  await evaluate(`${recentGroup}?.innerText`))

// ----- 7. A DuckDB database by its path; an empty workspace, closed with its tables -----
await typeInto(`document.getElementById('files-path')`, file('shop.duckdb'))
await click(`[...document.querySelectorAll('.files-path .btn-primary')].find((b) => b.innerText === 'Open')`)
check('shop.duckdb opens: its items table', await waitFor(`${treeItem('items')}`, 15000), await evaluate(`__t.tree()`))
await openTable('items')
await editRow('3', 'price', '9.99')
await key('s', MOD)
check('an edit of a table with a primary key: saved', await waitFor(`__t.bar().includes('Saved 1 row')`), [await evaluate(`__t.bar()`), await errorText()])
await editRow('2', 'name', '')
await rightClick(cell('2', 'name'))
const nullName = await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim()).find((t) => /NULL/.test(t)) ?? ''`)
if (nullName) { await click(menuItem(nullName)) } else { await key('Escape') }
await key('s', MOD)
check('NULL into a NOT NULL column: refused by DuckDB, nothing saved', await waitFor(`/NOT NULL|null/i.test(__t.pane().querySelector('.changes-error')?.innerText ?? '')`), await errorText())
await click(`[...__t.pane().querySelectorAll('.changes-bar .btn')].find((b) => b.innerText === 'Discard')`)
await click(`document.querySelector('.sidebar-footer [aria-label="Close workspace"]')`)
await waitFor(`document.querySelector('.files-start')`)
check('shop.duckdb: the price saved, the name unchanged', filesseed('query', file('shop.duckdb'), 'SELECT id, name, price FROM items ORDER BY id') === '1 | pen | 1.50\n2 | book | 12.00\n3 | bag | 9.99',
  filesseed('query', file('shop.duckdb'), 'SELECT id, name, price FROM items ORDER BY id'))
await click(`[...document.querySelectorAll('.files-action')].find((b) => b.innerText.includes('Empty workspace'))`)
check('Empty workspace: open, no tables, the empty screen points to SQL', await waitFor(`document.querySelector('.titlebar-status')?.innerText.includes('In memory') && document.querySelector('.workspace-empty')?.innerText.includes('SELECT * FROM')`), await evaluate(`document.querySelector('.workspace-empty')?.innerText`))
await key('t', MOD)
await evaluate(helpers)
await runSql('CREATE TABLE notes AS SELECT 1 AS id')
await waitFor(`${treeItem('notes')}`)
await click(`document.querySelector('.sidebar-footer [aria-label="Close workspace"]')`)
check('Close workspace with a table in memory: asks first', await waitFor(`document.querySelector('[role="alertdialog"][aria-label="Close the workspace?"]')`), null)
await click(`[...document.querySelectorAll('[role="alertdialog"] .btn')].find((b) => b.innerText === 'Cancel')`)
check('Cancel: still open, the table there', await waitFor(`!document.querySelector('[role="alertdialog"]') && ${treeItem('notes')}`), null)
await click(`document.querySelector('.sidebar-footer [aria-label="Close workspace"]')`)
await waitFor(`document.querySelector('[role="alertdialog"]')`)
await click(`document.querySelector('[role="alertdialog"] .btn-danger')`)
check('closed: the Files screen, the tabs of the workspace gone', await waitFor(`document.querySelector('.files-start') && document.querySelectorAll('.tabbar .tab').length === 0`), await evaluate(`document.querySelectorAll('.tabbar .tab').length`))
await shot(`${shots}/f5-closed.png`)

// ----- 7. ⌘P on the Files screen: search the computer's data files (here SPYDB_SEARCH_ROOTS: the test's folder) -----
check('the Files screen offers search files with ⌘P', await evaluate(`!!${button('search files')}`), await evaluate(`document.querySelector('.files-start')?.innerText`))
await key('p', MOD)
const paletteInput = `document.querySelector('.palette input')`
check('⌘P: the palette, to search files', await waitFor(`${paletteInput}?.placeholder.startsWith('Search files on')`), await evaluate(`${paletteInput}?.placeholder`))
const foundList = () => evaluate(`[...document.querySelectorAll('.palette-file')].map((li) => li.title).join(',')`)
await setValue(paletteInput, 'QUERY sales')
check('words in any order, any case: sales-query.csv, with its folder (a long one by its end)', await waitFor(`[...document.querySelectorAll('.palette-file')].map((li) => li.title).join(',') === ${JSON.stringify(file('sales-query.csv'))}`, 15000)
  && await evaluate(`${JSON.stringify(filesDir)}.endsWith(document.querySelector('.palette-file .palette-folder')?.innerText.replace(/^…/, '') || '-')`), await foundList())
await setValue(paletteInput, 'sales')
check('“sales”: both CSVs, sales.csv and sales-query.csv', await waitFor(`document.querySelectorAll('.palette-file').length === 2`), await foundList())
await setValue(paletteInput, 'zz-nothing')
check('no match: said so', await waitFor(`document.querySelector('.palette .palette-empty')?.innerText.includes('No ')`), await evaluate(`document.querySelector('.palette')?.innerText`))
await setValue(paletteInput, 'query')
await waitFor(`document.querySelectorAll('.palette-file').length === 1`)
await key('Enter')
check('Enter opens it: a workspace in memory, its tab', await waitFor(`!document.querySelector('.palette') && document.querySelector('.tab.active .tab-title')?.innerText.startsWith('sales') && document.querySelector('.titlebar-status')?.innerText.includes('In memory')`, 15000),
  [await activeTitle(), await evaluate(`document.querySelector('.titlebar-status')?.innerText`), await evaluate(appToast)])
await evaluate(helpers)
await key('p', MOD)
await waitFor(`${paletteInput}`)
check('in a workspace, ⌘P names tables and files', await evaluate(`${paletteInput}?.placeholder.includes('or search files')`), await evaluate(`${paletteInput}?.placeholder`))
await setValue(paletteInput, 'query')
check('…the table first, then the file', await waitFor(`document.querySelectorAll('.palette-item:not(.palette-file)').length === 1 && document.querySelectorAll('.palette-file').length === 1`), await evaluate(`document.querySelector('.palette')?.innerText`))
await shot(`${shots}/f6-search.png`)
await key('Escape')
check('no errors in the page', p.errors.length === 0, p.errors)
}
