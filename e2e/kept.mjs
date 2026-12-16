// The query history and the tabs kept for the next start, end to end: run
// at the end of each suite (postgres.mjs, clickhouse.mjs, dynamo.mjs). Each
// suite's app has a settings folder of its own (harness.mjs), so
// history.json and session.json here are the test's own.
import { CAPTURE_COPIES, check, MOD, sleep } from './cdp.mjs'

function steps(p) {
  const { evaluate, click, rightClick, key, type, waitFor } = p
  const pane = `[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)`
  const s = {
    pane,
    tabTitles: () => evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`),
    activeTitle: () => evaluate(`document.querySelector('.tab.active .tab-title')?.innerText ?? null`),
    tabOf: (title) => `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === ${JSON.stringify(title)})`,
    // Close All. If SpyDB asks about unsaved edits, say yes.
    closeAll: async () => {
      if (!(await evaluate(`!!document.querySelector('.tabbar .tab')`))) return
      await rightClick(`document.querySelector('.tabbar .tab.active') ?? document.querySelector('.tabbar .tab')`)
      await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Close All')`)
      if (await waitFor(`!!document.querySelector('.save-query[role="alertdialog"] .btn-danger')`, 900)) await click(`document.querySelector('.save-query[role="alertdialog"] .btn-danger')`)
      await waitFor(`!document.querySelector('.tabbar .tab')`)
    },
    showTables: () => click(`[...document.querySelectorAll('.rail-btn')].find((b) => ['Tables & views', 'Tables'].includes(b.title || b.dataset.tip)) /* a hover label sets the title aside: data-tip keeps it */`),
    openHistory: async () => { await click(`document.querySelector('.rail-history')`); await waitFor(`!!document.querySelector('.hist-panel') && !!document.querySelector('.hist-list')`) },
    items: () => evaluate(`[...document.querySelectorAll('.hist-item')].map((li) => ({ sql: [...li.querySelectorAll('.hist-line')].map((l) => l.innerText).join('\\n'), rows: li.querySelector('.hist-rows')?.innerText ?? '', error: li.querySelector('.hist-error')?.innerText ?? '', when: li.querySelector('.hist-when')?.innerText.trim() ?? '', duration: li.querySelector('.hist-duration')?.innerText ?? '', label: li.querySelector('.sq-db')?.innerText ?? '' }))`),
    // The shown tab's editor: its whole text, and a run of new text in it.
    editorText: () => evaluate(`(() => { const c = ${pane}?.querySelector('.cm-content'); return c?.cmTile?.view?.state.doc.toString() ?? c?.innerText ?? null })()`),
    run: async (text) => {
      await click(`${pane}.querySelector('.cm-content')`); await key('a', MOD); await type(text); await key('Enter', MOD)
    },
    newTab: async () => {
      const before = await evaluate(`document.querySelectorAll('.tabbar .tab').length`)
      await key('t', MOD)
      await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${before + 1} && !!${pane}?.querySelector('.cm-content')`)
    },
    // Waits for the kept tabs to be written (half a second after a change), then reloads the page.
    reload: async () => {
      await sleep(1300)
      await evaluate(`setTimeout(() => location.reload(), 50)`)
      await sleep(2500)
      await waitFor(`!!document.querySelector('.rail-engine')`, 20000)
      await sleep(300)
      await evaluate(CAPTURE_COPIES)
    },
    searchHistory: async (text) => {
      await evaluate(`(() => { const i = document.querySelector('.hist-search input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await sleep(500)
    },
  }
  return s
}

const setField = (p, label, value) => p.evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const setValue = (p, js, value) => p.evaluate(`(() => { const el = ${js}; const set = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)

// A filter in the shown table tab's first filter row, applied.
async function filterOn(p, s, column, operator, value) {
  const row = `${s.pane}.querySelectorAll('.filter-bar .filter-row')[0]`
  await p.click(`${row}.querySelector('.field-picker-btn')`); await p.type(column); await p.key('Enter')
  await p.waitFor(`${row}.querySelector('.field-picker-btn').dataset.value === ${JSON.stringify(column)}`)
  await setValue(p, `${row}.querySelector('select[aria-label="Filter operator"]')`, operator)
  await setValue(p, `${row}.querySelector('.filter-value')`, value)
  await p.click(`[...${s.pane}.querySelectorAll('.filter-bar .btn')].find((b) => b.innerText.includes('Apply'))`)
  await sleep(400)
  await p.waitFor(`!${s.pane}.querySelector('.grid-wrap.loading')`)
}
const gridOf = (s) => `${s.pane}.querySelector('.rows-pane:not([hidden]) .grid-wrap')`
const rowCount = (p, s) => p.evaluate(`${gridOf(s)}?.querySelectorAll('tbody tr').length ?? -1`)
const filterShown = (p, s) => p.evaluate(`(() => { const r = ${s.pane}?.querySelectorAll('.filter-bar .filter-row')[0]; return r ? [r.querySelector('.field-picker-btn')?.dataset.value, r.querySelector('select[aria-label="Filter operator"]')?.value, r.querySelector('.filter-value')?.value] : null })()`)
const footer = (p, s) => p.evaluate(`${s.pane}?.querySelector('.grid-footer .grid-status')?.innerText ?? ''`)

// ===== Postgres: the whole of it =====
export async function postgresKept(p, { shots, pg, sql }) {
  const { evaluate, click, rightClick, key, waitFor, shot } = p
  const s = steps(p)
  const formReady = `[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`
  const connect = async () => {
    await waitFor(formReady, 20000)
    for (const [label, value] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(p, label, value)
    if (pg.password) await setField(p, 'Password', pg.password)
    await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect')`)
    return waitFor(`[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes('spydb_ui_test'))`, 15000)
  }
  const openTable = async (name) => {
    await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes(${JSON.stringify(name)}))`)
    await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === ${JSON.stringify(name)} && ${gridOf(s)}?.querySelectorAll('tbody tr').length > 0 && !${s.pane}.querySelector('.grid-wrap.loading')`)
  }
  await evaluate(CAPTURE_COPIES)

  // After the reload above (the theme check), the app waits for a connection: it never connects by itself.
  check('History · after a restart SpyDB shows the connect form and doesn’t connect by itself', await waitFor(formReady, 20000) && !(await evaluate(`!!document.querySelector('.tabbar') || !!document.querySelector('.rail-engine-dot')`)), null)
  check('History · connected again with the form', await connect(), null)
  check('…the tabs open when this suite disconnected come back (spydb_ui_test among them)', await waitFor(`[...document.querySelectorAll('.tabbar .tab .tab-title')].some((t) => t.innerText === 'spydb_ui_test')`), await s.tabTitles())
  // A tab restored in the background loads its rows while hidden: its columns are measured when it comes on screen,
  // not then (every cell measures 0 while hidden, which made every column the narrowest, 56 px, its header and values cut).
  { const background = await evaluate(`[...document.querySelectorAll('.tabbar .tab')].filter((t) => !t.classList.contains('active') && /^spydb_ui_[a-z_]+$/.test(t.querySelector('.tab-title')?.innerText ?? '')).map((t) => t.querySelector('.tab-title').innerText)`)
    const cut = `[...${gridOf(s)}?.querySelectorAll('thead th .grid-col-name') ?? []].filter((n) => n.scrollWidth > n.clientWidth + 1).map((n) => n.innerText)`
    const widths = `[...${gridOf(s)}?.querySelectorAll('thead th[data-col]') ?? []].map((th) => Math.round(th.getBoundingClientRect().width))`
    check('…some restored table tabs loaded in the background', background.length > 0, await s.tabTitles())
    for (const title of background) {
      await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === ${JSON.stringify(title)})`)
      check(`restored ${title}, loaded in the background: no column header cut, not every column the narrowest`,
        await waitFor(`${gridOf(s)}?.querySelectorAll('thead th[data-col]').length > 0 && ${cut}.length === 0 && ${widths}.some((w) => w > 60)`, 10000),
        await evaluate(`({ cut: ${cut}, widths: ${widths} })`))
    }
  }
  await s.closeAll()

  // ----- History: what ran, newest first -----
  await s.openHistory()
  const totalOf = () => evaluate(`Number(document.querySelector('.hist-panel .sidebar-count')?.innerText.replace(/\\D/g, '') ?? -1)`)
  check('the History panel lists the queries this suite ran earlier', await waitFor(`document.querySelectorAll('.hist-item').length > 0`), await s.items())
  const before = await totalOf()
  await s.showTables()
  await openTable('spydb_ui_test')
  await s.openHistory()
  await sleep(400)
  check('a table opened (SpyDB’s own reads) adds nothing to the history', (await totalOf()) === before, [before, await totalOf()])
  // A table tab's </> SQL is kept too.
  await click(`${s.pane}.querySelector('.sql-toggle')`)
  await waitFor(`!!${s.pane}.querySelector('.sql-bar .cm-content')`)
  // The suite changed rows before: the counts come from Postgres.
  const rowsWord = (n) => `${n} row${n === 1 ? '' : 's'}`
  const tabRows = Number(sql('select count(*) from spydb_ui_test where id <= 5'))
  await s.run('SELECT id AS hist_tab FROM spydb_ui_test WHERE id <= 5')
  await waitFor(`!!${s.pane}.querySelector('.results-pane:not([hidden]) .grid-wrap')`)
  check(`a table tab’s </> SQL: in the history, newest, with its ${rowsWord(tabRows)}`, await waitFor(`document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT id AS hist_tab FROM spydb_ui_test WHERE id <= 5'`) && (await s.items())[0].rows === rowsWord(tabRows), (await s.items()).slice(0, 2))
  await s.newTab()
  await s.run('SELECT 1 AS hist_one')
  await waitFor(`${s.pane}.querySelector('.playground-results .grid-wrap')`)
  const bigRows = Number(sql('select count(*) from spydb_ui_big where id <= 7'))
  await s.run('SELECT id AS hist_big FROM spydb_ui_big\nWHERE id <= 7\nORDER BY id')
  await waitFor(`${s.pane}.querySelector('.playground-results .grid-wrap')?.querySelectorAll('tbody tr').length === ${bigRows}`)
  await s.run('SELECT * FROM spydb_no_such_table')
  await waitFor(`${s.pane}.querySelector('.tab-notice-banner')?.innerText.includes('does not exist')`)
  await waitFor(`document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT * FROM spydb_no_such_table'`)
  const top = (await s.items()).slice(0, 3)
  check('History: the queries run, newest first', JSON.stringify(top.map((i) => i.sql)) === JSON.stringify(['SELECT * FROM spydb_no_such_table', 'SELECT id AS hist_big FROM spydb_ui_big\nWHERE id <= 7', 'SELECT 1 AS hist_one']), top)
  check('…each with its rows, time and duration', top[1].rows === rowsWord(bigRows) && top[2].rows === '1 row' && top.every((i) => i.when === 'just now' && /^\d+ ms$/.test(i.duration)), top)
  const red = await evaluate(`(() => { const probe = document.createElement('span'); probe.style.color = 'var(--error)'; document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c === getComputedStyle(document.querySelector('.hist-item .hist-error')).color })()`)
  check('…the failed one shows its error, in red, instead of rows', /relation "spydb_no_such_table" does not exist/i.test(top[0].error) && top[0].rows === '' && red, [top[0], red])
  await shot(`${shots}/history.png`)
  // Search: text anywhere in the SQL.
  await s.searchHistory('HIST_big')
  check('search “HIST_big” narrows the list to that query (any case)', await waitFor(`document.querySelectorAll('.hist-item').length === 1`) && (await s.items())[0].sql.startsWith('SELECT id AS hist_big FROM spydb_ui_big'), await s.items())
  await s.searchHistory('hist_one')
  await waitFor(`document.querySelectorAll('.hist-item').length === 1 && document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT 1 AS hist_one'`)
  const tabsBefore = await evaluate(`document.querySelectorAll('.tabbar .tab').length`)
  await click(`document.querySelector('.hist-item .hist-open')`)
  check('a click opens a new query tab with that SQL', await waitFor(`document.querySelectorAll('.tabbar .tab').length === ${tabsBefore + 1} && document.querySelector('.tab.active .tab-title')?.innerText.startsWith('Query')`) && (await s.editorText()) === 'SELECT 1 AS hist_one', [await s.activeTitle(), await s.editorText()])
  // Right-click: Copy SQL, Open in new tab, Delete from history.
  await rightClick(`document.querySelector('.hist-item .hist-open')`)
  const menu = await evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => b.innerText.trim())`)
  check('right-click: Open in new tab, Copy SQL, Delete from history', ['Open in new tab', 'Copy SQL', 'Delete from history'].every((m) => menu.includes(m)), menu)
  await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Copy SQL')`)
  check('Copy SQL copies the text', await waitFor(`window.__copied === 'SELECT 1 AS hist_one'`), await evaluate(`window.__copied`))
  await rightClick(`document.querySelector('.hist-item .hist-open')`)
  await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Delete from history')`)
  check('Delete from history: gone from the list', await waitFor(`document.querySelectorAll('.hist-item').length === 0`), await s.items())
  await s.searchHistory('')
  check('…and only that one: the others stay', await waitFor(`[...document.querySelectorAll('.hist-item .hist-line')].some((l) => l.innerText === 'SELECT * FROM spydb_no_such_table') && ![...document.querySelectorAll('.hist-item .hist-line')].some((l) => l.innerText === 'SELECT 1 AS hist_one')`), (await s.items()).slice(0, 4))
  await click(`document.querySelector('.hist-all input')`)
  check('All connections: each entry names its connection', await waitFor(`document.querySelector('.hist-item .sq-db')?.innerText === ${JSON.stringify(`${pg.user}@localhost:5432/${pg.db}`)}`), (await s.items()).slice(0, 2))
  await click(`document.querySelector('.hist-all input')`)
  // Clear: asks first.
  await click(`document.querySelector('.hist-clear')`)
  check('Clear asks first', await waitFor(`document.querySelector('.save-query[role="alertdialog"]')?.innerText.includes('Clear the history of this connection?')`), await evaluate(`document.querySelector('.save-query')?.innerText`))
  await click(`[...document.querySelectorAll('.save-query .btn')].find((b) => b.innerText === 'Clear history')`)
  check('…then the list is empty', await waitFor(`document.querySelectorAll('.hist-item').length === 0 && document.querySelector('.hist-panel .tree')?.innerText.includes('No queries run on this connection yet')`), await s.items())

  // ----- The tabs kept for the next start -----
  await s.closeAll()
  await s.newTab()
  await s.run(`SELECT 'kept' AS hist_kept`)
  await waitFor(`${s.pane}.querySelector('.playground-results .grid-wrap')`)
  await s.showTables()
  await openTable('spydb_ui_test')
  await filterOn(p, s, 'n', 'gte', '100')
  const sortBy = (name) => `[...${gridOf(s)}.querySelectorAll('thead .grid-head')].find((b) => b.querySelector('.grid-col-name')?.innerText === '${name}')`
  await click(sortBy('name')); await click(sortBy('name'))
  await waitFor(`${s.pane}.querySelector('.grid-footer .grid-status')?.innerText.includes('sorted by name ↓') && !${s.pane}.querySelector('.grid-wrap.loading')`)
  await rightClick(`[...${gridOf(s)}.querySelectorAll('thead th[data-col]')].find((th) => th.querySelector('.grid-col-name')?.innerText === 'wide1')`)
  await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Hide wide1')`)
  const wantRows = Number(sql('select count(*) from spydb_ui_test where n >= 100'))
  const wantFirst = sql('select id from spydb_ui_test where n >= 100 order by name desc limit 1')
  const status = await footer(p, s)
  check(`the table tab: n ≥ 100 (${wantRows} rows), sorted by name ↓, wide1 hidden`, (await rowCount(p, s)) === wantRows && status.includes('sorted by name ↓') && status.includes('9 of 10 columns'), [await rowCount(p, s), status])
  sql('DROP TABLE IF EXISTS spydb_ui_gone; CREATE TABLE spydb_ui_gone (id int PRIMARY KEY); INSERT INTO spydb_ui_gone VALUES (1)')
  await click(`document.querySelector('.sidebar [aria-label="Refresh tables"]')`)
  await waitFor(`[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes('spydb_ui_gone'))`)
  await openTable('spydb_ui_gone')
  await s.newTab()
  const queryTitle = await s.activeTitle()
  await click(`${s.pane}.querySelector('.cm-content')`); await p.type('SELECT 42 AS kept_sql -- not saved')
  await click(s.tabOf('spydb_ui_test'))
  await rightClick(`document.querySelector('.tab.active')`)
  await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Compare')`)
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test ⇄ spydb_ui_test'`)
  await click(s.tabOf('spydb_ui_test'))
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test'`)
  const titles = await s.tabTitles()
  await sleep(1300) // written half a second after the last change
  sql('DROP TABLE spydb_ui_gone')
  // A restart: the Go side is not connected (a reload alone would pick its connection up again).
  await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
  await waitFor(formReady)
  await s.reload()
  check('restart: not connected by itself, no tabs', await waitFor(formReady, 20000) && !(await evaluate(`!!document.querySelector('.tabbar')`)), null)
  check('connected again with the form', await connect(), null)
  const wantTitles = titles.filter((t) => t !== 'spydb_ui_gone')
  check('every tab is back, in its place, but the dropped table’s', await waitFor(`JSON.stringify([...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)) === ${JSON.stringify(JSON.stringify(wantTitles))}`), [await s.tabTitles(), wantTitles])
  check('…the same tab active (spydb_ui_test)', (await s.activeTitle()) === 'spydb_ui_test', await s.activeTitle())
  check('…a note says SpyDB left out 1 table’s tab: public.spydb_ui_gone', await waitFor(`document.querySelector('.session-note')?.innerText.includes('tab of 1 table that no longer exists') && document.querySelector('.session-note')?.innerText.includes('public.spydb_ui_gone')`), await evaluate(`document.querySelector('.session-note')?.innerText`))
  await waitFor(`${gridOf(s)}?.querySelectorAll('tbody tr').length === ${wantRows} && !${s.pane}.querySelector('.grid-wrap.loading')`)
  const back = await footer(p, s)
  check('…its filter is back: n ≥ 100, applied', JSON.stringify(await filterShown(p, s)) === '["n","gte","100"]' && (await rowCount(p, s)) === wantRows && back.includes('1 filter'), [await filterShown(p, s), await rowCount(p, s), back])
  check('…its sort (name ↓) and its columns (wide1 hidden) too', back.includes('sorted by name ↓') && back.includes('9 of 10 columns') && (await evaluate(`${gridOf(s)}.querySelector('tbody tr td[data-col="0"]')?.innerText`)) === wantFirst, [back, await evaluate(`${gridOf(s)}.querySelector('tbody tr td[data-col="0"]')?.innerText`), wantFirst])
  await shot(`${shots}/kept-tabs.png`)
  await click(`document.querySelector('.session-note [aria-label="Dismiss"]')`)
  check('the note goes when dismissed', await waitFor(`!document.querySelector('.session-note')`), null)
  await click(s.tabOf(queryTitle))
  check(`${queryTitle}: its unsaved SQL is back`, await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === ${JSON.stringify(queryTitle)}`) && (await s.editorText()) === 'SELECT 42 AS kept_sql -- not saved', await s.editorText())
  await click(s.tabOf('spydb_ui_test ⇄ spydb_ui_test'))
  check('the compare tab is back, rows on both sides', await waitFor(`[...${s.pane}.querySelectorAll('.compare-pane')].length === 2 && [...${s.pane}.querySelectorAll('.compare-pane')].every((side) => side.querySelector('.rows-pane:not([hidden]) .grid-wrap tbody tr'))`, 15000), null)
  await s.openHistory()
  check('History survives the restart', await waitFor(`[...document.querySelectorAll('.hist-item .hist-line')].some((l) => l.innerText === "SELECT 'kept' AS hist_kept")`), (await s.items()).slice(0, 3))
  // A reload while the Go side is still connected picks the connection up again, and the tabs with it.
  const nowTitles = await s.tabTitles()
  await s.reload()
  check('a reload while connected: the connection and every tab come back at once', await waitFor(`JSON.stringify([...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)) === ${JSON.stringify(JSON.stringify(nowTitles))}`, 15000), [await s.tabTitles(), nowTitles])
  // Close every tab: the kept list empties, and after the next restart none come back.
  await s.closeAll()
  await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
  await waitFor(formReady)
  await s.reload()
  await connect()
  await sleep(1500)
  check('every tab closed before a restart: none come back', !(await evaluate(`!!document.querySelector('.tabbar .tab')`)) && (await evaluate(`!!document.querySelector('.workspace-empty')`)), await s.tabTitles())
  check('no page errors (history and kept tabs)', p.errors.length === 0, p.errors)
}

// ===== ClickHouse: History records a query; tabs come back after a reload =====
export async function clickhouseKept(p, { chUrl }) {
  const { evaluate, click, waitFor } = p
  const s = steps(p)
  const showCH = () => click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH')`)
  const connect = async () => {
    await showCH()
    await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'ClickHouse'`)
    await click(`document.querySelector('.new-connection-btn')`)
    await waitFor(`[...document.querySelectorAll('input')].find((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))?.value === ''`)
    await setField(p, 'Host', chUrl.hostname); await setField(p, 'Port', chUrl.port || '8123'); await setField(p, 'Database', 'spydb_ui')
    await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect')`)
    return waitFor(`[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes('spydb_ui_test'))`, 15000)
  }
  check('CH · connected with the form', await connect(), null)
  await s.closeAll()
  await s.newTab()
  await s.run('SELECT count() AS hist_ch FROM spydb_ui_test')
  await waitFor(`${s.pane}.querySelector('.playground-results .grid-wrap')`)
  await s.openHistory()
  check('CH · History records the query, with 1 row', await waitFor(`document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT count() AS hist_ch FROM spydb_ui_test'`) && (await s.items())[0].rows === '1 row', (await s.items()).slice(0, 2))
  await s.showTables()
  await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes('spydb_ui_test'))`)
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test' && ${gridOf(s)}?.querySelectorAll('tbody tr').length > 0`)
  await filterOn(p, s, 'n', 'gte', '100')
  const wantRows = await rowCount(p, s)
  const titles = await s.tabTitles()
  await sleep(1300)
  await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
  await waitFor(`!document.querySelector('.tabbar')`)
  await s.reload()
  check('CH · after a reload: not connected by itself', !(await evaluate(`!!document.querySelector('.tabbar')`)), null)
  check('CH · connected again', await connect(), null)
  check('CH · the tabs are back, the table tab active', await waitFor(`JSON.stringify([...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)) === ${JSON.stringify(JSON.stringify(titles))}`) && (await s.activeTitle()) === 'spydb_ui_test', [await s.tabTitles(), titles, await s.activeTitle()])
  check(`CH · its filter is back (n ≥ 100: ${wantRows} rows)`, await waitFor(`${gridOf(s)}?.querySelectorAll('tbody tr').length === ${wantRows} && !${s.pane}.querySelector('.grid-wrap.loading')`) && JSON.stringify(await filterShown(p, s)) === '["n","gte","100"]', [await filterShown(p, s), await rowCount(p, s)])
  await click(s.tabOf(titles.find((t) => t.startsWith('Query'))))
  check('CH · the query tab’s SQL is back', await waitFor(`!!${s.pane}?.querySelector('.cm-content')`) && (await s.editorText()) === 'SELECT count() AS hist_ch FROM spydb_ui_test', await s.editorText())
  await s.openHistory()
  check('CH · History survives the reload', await waitFor(`document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT count() AS hist_ch FROM spydb_ui_test'`), (await s.items()).slice(0, 2))
  check('no page errors (history and kept tabs)', p.errors.length === 0, p.errors)
}

// ===== DynamoDB: History records a PartiQL run; tabs come back after a reload =====
export async function dynamoKept(p) {
  const { evaluate, click, waitFor } = p
  const s = steps(p)
  const showDy = () => click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'Dy')`)
  await showDy()
  await waitFor(`!!document.querySelector('.dynamo-sidebar')`)
  await s.closeAll()
  await s.newTab()
  check('Dy · ⌘T: a PartiQL tab', (await s.activeTitle())?.startsWith('PartiQL'), await s.activeTitle())
  await s.run('SELECT * FROM "events"')
  await waitFor(`${s.pane}.querySelector('.playground-results .grid-wrap')?.querySelectorAll('tbody tr').length > 0`, 15000)
  const events = await evaluate(`${s.pane}.querySelector('.playground-results .grid-wrap').querySelectorAll('tbody tr').length`)
  await s.openHistory()
  check(`Dy · History records the PartiQL run, with its ${events} items`, await waitFor(`document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT * FROM "events"'`) && (await s.items())[0].rows === `${events} rows`, (await s.items()).slice(0, 2))
  await s.run('SELECT * FROM "no_such_table"')
  check('Dy · a failed run shows its error', await waitFor(`document.querySelector('.hist-item .hist-line')?.innerText === 'SELECT * FROM "no_such_table"' && !!document.querySelector('.hist-item .hist-error')?.innerText`), (await s.items()).slice(0, 2))
  await s.showTables()
  await click(`[...document.querySelectorAll('.dynamo-sidebar .tree-item')].find((b) => b.innerText.startsWith('orders'))`)
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'orders'`)
  const titles = await s.tabTitles()
  const partiql = titles.find((t) => t.startsWith('PartiQL'))
  await sleep(1300)
  await click(`document.querySelector('.dynamo-sidebar .sidebar-footer .danger')`)
  await waitFor(`!document.querySelector('.dynamo-sidebar')`)
  await s.reload()
  check('Dy · after a reload: not signed in by itself', !(await evaluate(`!!document.querySelector('.tabbar') || !!document.querySelector('.dynamo-sidebar')`)), null)
  await showDy()
  await waitFor(`document.querySelector('.aws-card .card-footer .btn-primary')`, 15000)
  await click(`document.querySelector('.aws-card .card-footer .btn-primary')`)
  check('Dy · signed in again', await waitFor(`document.querySelectorAll('.dynamo-sidebar .tree-item').length === 2`, 15000), null)
  check('Dy · the tabs are back, orders active', await waitFor(`JSON.stringify([...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)) === ${JSON.stringify(JSON.stringify(titles))}`) && (await s.activeTitle()) === 'orders', [await s.tabTitles(), titles, await s.activeTitle()])
  check('Dy · orders shows its items', await waitFor(`${s.pane}.querySelector('.rows-pane .grid-wrap')?.querySelectorAll('tbody tr').length > 0`, 15000), null)
  await click(s.tabOf(partiql))
  check('Dy · the PartiQL tab’s statement is back', await waitFor(`!!${s.pane}?.querySelector('.cm-content')`) && (await s.editorText()) === 'SELECT * FROM "no_such_table"', await s.editorText())
  await s.openHistory()
  check('Dy · History survives the reload', await waitFor(`[...document.querySelectorAll('.hist-item .hist-line')].some((l) => l.innerText === 'SELECT * FROM "events"')`), (await s.items()).slice(0, 2))
  check('no page errors (history and kept tabs)', p.errors.length === 0, p.errors)
}
