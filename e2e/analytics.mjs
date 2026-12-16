// A table's Analytics view (the table tab's Rows | Analytics switch):
// Postgres (spydb_ui_er.customers, made by run.mjs) with its reads,
// writes, rows, size, indexes and queries (or the note on how to add
// pg_stat_statements where it isn't loaded), the live switch, and the rows
// still there on the way back; then ClickHouse (spydb_ui.spydb_ui_test; not
// on Windows, which has no ClickHouse) with its query log.
import { CAPTURE_COPIES, check, sleep } from './cdp.mjs'
import { ch } from './clickhouse-local.mjs'

const withCH = process.platform !== 'win32' && !process.env.E2E_SKIP_CH // E2E_SKIP_CH: no ClickHouse running here

export default async function analyticsTest(p, { shots, pg, sql }) {
  const { evaluate, click, waitFor, shot } = p
  const setField = (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const pane = `[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)`
  const ta = `${pane}?.querySelector('.ta')`
  const tile = (label) => `[...(${ta})?.querySelectorAll('.mon-tile') ?? []].find((t) => t.querySelector('.mon-tile-label')?.innerText.trim().toLowerCase() === ${JSON.stringify(label.toLowerCase())})`
  const tileValue = (label) => evaluate(`${tile(label)}?.querySelector('.mon-tile-value')?.innerText ?? null`)
  const switchTo = (name) => click(`[...${pane}.querySelectorAll('.view-switch button')].find((b) => b.innerText.trim() === ${JSON.stringify(name)})`)
  const inGroup = (schema, table) => `[...[...document.querySelectorAll('.tree-group')].find((g) => g.querySelector('.tree-schema .tree-label')?.innerText === ${JSON.stringify(schema)})?.querySelectorAll('.tree-item') ?? []].find((b) => b.querySelector('.tree-label')?.innerText === ${JSON.stringify(table)})`
  const gridRows = () => evaluate(`${pane}?.querySelectorAll('.grid-wrap tbody tr').length ?? 0`)

  // ----- Postgres -----
  await waitFor(`[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000)
  for (const [label, value] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(label, value)
  if (pg.password) await setField('Password', pg.password)
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  check('Pg · connected', await waitFor(`!!(${inGroup('spydb_ui_er', 'customers')})`, 15000), null)
  await click(inGroup('spydb_ui_er', 'customers'))
  check('Pg · customers open, with its rows', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'customers' && ${pane}?.querySelectorAll('.grid-wrap tbody tr').length > 0`, 15000), null)
  const rowsBefore = await gridRows()

  await switchTo('Analytics')
  check('Pg · Analytics: the tiles, with ~500 live rows', await waitFor(`!!(${tile('Rows')}) && (${tile('Rows')}).innerText.includes('~500')`, 15000), await evaluate(`${ta}?.innerText.slice(0, 400)`))
  check('Pg · reads, rows written, size, cache hit and upkeep tiles', (await Promise.all(['Reads', 'Rows written', 'Size', 'Cache hit', 'Upkeep'].map((l) => evaluate(`!!(${tile(l)})`)))).every(Boolean), null)
  check('Pg · the 500 rows inserted are counted', await waitFor(`/500 inserted/.test(${tile('Rows written')}?.innerText ?? '')`, 15000), await evaluate(`${tile('Rows written')}?.innerText`))
  check('Pg · the indexes: the primary key and the unique email', await waitFor(`(() => { const t = ${ta}?.querySelector('[aria-label="Indexes"]')?.innerText ?? ''; return t.includes('customers_pkey') && t.includes('primary key') && t.includes('customers_email_key') && t.includes('unique') })()`), await evaluate(`${ta}?.querySelector('[aria-label="Indexes"]')?.innerText`))
  // Reads made now show at the next reading (every 5 s while on screen).
  const readsBefore = await tileValue('Reads')
  for (let i = 0; i < 4; i++) sql(`SELECT * FROM spydb_ui_er.customers WHERE id = ${i + 1}`)
  check('Pg · live: new reads show without a click', await waitFor(`${tile('Reads')}?.querySelector('.mon-tile-value')?.innerText !== ${JSON.stringify(readsBefore)}`, 20000), [readsBefore, await tileValue('Reads')])
  check('Pg · the rates chart starts from the second reading', await waitFor(`[...(${ta})?.querySelectorAll('.mon-chart-title') ?? []].some((t) => t.innerText === 'Rows per second')`), null)
  const hasStatements = sql(`select count(*) from pg_extension where extname = 'pg_stat_statements'`) === '1'
  if (hasStatements) {
    check('Pg · queries: the ones on customers, read and write split', await waitFor(`${ta}?.querySelectorAll('.ta-queries tbody tr').length > 0 && !!${ta}?.querySelector('.ta-split')`, 15000), await evaluate(`${ta}?.querySelector('[aria-label="Queries on this table"]')?.innerText.slice(0, 300)`))
    await click(`[...${ta}.querySelectorAll('.mon-tab')].find((b) => b.innerText === 'Slowest')`)
    check('Pg · Slowest: the list sorted by time per run', await waitFor(`${ta}?.querySelector('.mon-tab[aria-selected="true"]')?.innerText === 'Slowest'`), null)
  } else {
    check('Pg · queries: without pg_stat_statements, how to add it', await waitFor(`/CREATE EXTENSION pg_stat_statements/.test(${ta}?.querySelector('[aria-label="Queries on this table"] .mon-panel-note.warn')?.innerText ?? '')`), null)
  }
  await click(`[...${ta}.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Pause')`)
  check('Pg · Pause stops the readings', await waitFor(`${ta}?.querySelector('.ta-live')?.innerText.trim() === 'Paused'`), null)
  await shot(`${shots}/1-postgres.png`)

  await switchTo('Rows')
  check('Pg · back to Rows: the same rows, nothing reloaded away', await waitFor(`!${ta} && ${pane}?.querySelectorAll('.grid-wrap tbody tr').length === ${rowsBefore}`), await gridRows())

  // A view: no counts, but no error either.
  await click(inGroup('spydb_ui_er', 'v_orders'))
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'v_orders'`, 15000)
  await switchTo('Analytics')
  check('Pg · a view: says Postgres keeps no counts for it', await waitFor(`/keeps no read or write counts for a view/.test(${ta}?.innerText ?? '')`, 15000), await evaluate(`${ta}?.innerText.slice(0, 300)`))

  // ----- Index hints: a table read whole again and again -----
  // 60 reads by day: each goes through all 20,000 rows. With pg_stat_statements
  // (Ubuntu) the hint reads the filter from those queries; without it, the
  // foreign key with no index.
  sql(Array.from({ length: 60 }, (_, i) => `SELECT count(*) FROM spydb_ui_er.visits WHERE day = ${i % 30}`).join('; '))
  await click(inGroup('spydb_ui_er', 'visits'))
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'visits'`, 15000)
  await switchTo('Analytics')
  const hintSql = `${ta}?.querySelector('.ta-index-hint-sql')?.innerText`
  const want = hasStatements ? 'CREATE INDEX CONCURRENTLY ON spydb_ui_er.visits (day);' : 'CREATE INDEX CONCURRENTLY ON spydb_ui_er.visits (customer_id);'
  check('Pg · full reads: a suggested index', await waitFor(`${hintSql} === ${JSON.stringify(want)}`, 25000),
    await evaluate(`${ta}?.querySelector('.ta-hints')?.innerText ?? ${ta}?.querySelector('.mon-tiles')?.innerText`))
  check('Pg · …with what it is read from', await evaluate(`/${hasStatements ? 'runs\\) filters? by day' : 'customer_id points at spydb_ui_er.customers with no index'}/.test(${ta}.querySelector('.ta-index-hint-why')?.innerText ?? '')`),
    await evaluate(`${ta}.querySelector('.ta-index-hint-why')?.innerText`))
  await click(`[...${ta}.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Pause')`)
  await evaluate(CAPTURE_COPIES)
  await click(`${ta}.querySelector('.ta-index-copy')`)
  check('Pg · Copy copies the CREATE INDEX', await waitFor(`window.__copied === ${JSON.stringify(want)} && ${ta}.querySelector('.ta-index-copy').innerText.trim() === 'Copied'`), await evaluate(`[window.__copied, ${ta}.querySelector('.ta-index-copy')?.innerText]`))
  await shot(`${shots}/1b-index-hint.png`)
  const theme = await evaluate(`document.documentElement.dataset.theme ?? ''`)
  await evaluate(`document.documentElement.dataset.theme = 'light'`)
  await sleep(400)
  await shot(`${shots}/1c-index-hint-light.png`)
  await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
  const platform = await evaluate(`document.documentElement.dataset.platform ?? ''`)
  await evaluate(`document.documentElement.dataset.platform = 'linux'`)
  await sleep(400)
  await shot(`${shots}/1d-index-hint-no-titlebar.png`)
  await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)}`)
  check('Pg · Copied goes back to Copy', await waitFor(`${ta}.querySelector('.ta-index-copy').innerText.trim() === 'Copy'`, 5000), null)

  // ----- ClickHouse -----
  if (!withCH) { check('no errors in the page', p.errors.length === 0, p.errors); return }
  await ch('SELECT count() FROM spydb_ui_test WHERE n > 0')
  await ch('SELECT count() FROM spydb_ui_test WHERE n > 0')
  await ch('SYSTEM FLUSH LOGS')
  await click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH')`)
  await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'ClickHouse'`)
  await click(`document.querySelector('.new-connection-btn')`)
  await waitFor(`[...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith('Database'))?.value === ''`)
  const chUrl = new URL(process.env.E2E_CH ?? 'http://127.0.0.1:8123')
  await setField('Host', chUrl.hostname); await setField('Port', chUrl.port || '8123'); await setField('Database', 'spydb_ui')
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  const chItem = `[...document.querySelectorAll('.tree-item')].find((b) => b.querySelector('.tree-label')?.innerText === 'spydb_ui_test')`
  check('CH · connected', await waitFor(`!!(${chItem})`, 15000), null)
  await click(chItem)
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test' && ${pane}?.querySelectorAll('.grid-wrap tbody tr').length > 0`, 15000)
  await switchTo('Analytics')
  check('CH · Analytics: 20 rows, the size, the parts', await waitFor(`${tile('Rows')}?.querySelector('.mon-tile-value')?.innerText === '20' && !!(${tile('Size on disk')}) && !!(${tile('Parts')})`, 20000), await evaluate(`${ta}?.innerText.slice(0, 400)`))
  // ClickHouse's own Mac download, run as is, has no query_log: then a note says so.
  if (await ch('EXISTS TABLE system.query_log') === '1') {
    check('CH · the read queries from the log, and the one this tab ran', await waitFor(`Number((${tile('Read queries')})?.querySelector('.mon-tile-value')?.innerText ?? 0) >= 2`, 15000), await tileValue('Read queries'))
    check('CH · the queries list has the probe', await waitFor(`[...(${ta})?.querySelectorAll('.ta-queries tbody tr') ?? []].some((r) => r.innerText.includes('n > 0'))`, 15000), await evaluate(`${ta}?.querySelector('[aria-label="Queries on this table"]')?.innerText.slice(0, 300)`))
  } else {
    check('CH · no query_log on this server: a note says so, no raw error', await waitFor(`/keeps no query log/.test(${ta}?.innerText ?? '') && !/Couldn’t read system.query_log/.test(${ta}?.innerText ?? '')`, 15000), await evaluate(`${ta}?.innerText.slice(0, 500)`))
  }
  // Sizes per column exist only for wide parts; this small table's parts are compact.
  const wide = await ch(`SELECT count() FROM system.parts WHERE database = 'spydb_ui' AND table = 'spydb_ui_test' AND active AND part_type = 'Wide'`)
  if (wide !== '0') check('CH · columns by size', await waitFor(`(${ta})?.querySelector('[aria-label="Columns by size"]')?.innerText.includes('wide1')`), null)
  else check('CH · compact parts: no column sizes, so no Columns panel', await evaluate(`!(${ta})?.querySelector('[aria-label="Columns by size"]')`), null)
  await evaluate(`(() => { const s = ${ta}.querySelector('.ta-window'); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(s, '168'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  check('CH · the window: last 7 days', await waitFor(`${ta}?.querySelector('.ta-sub')?.innerText.includes('last 7 days')`, 15000), await evaluate(`${ta}?.querySelector('.ta-sub')?.innerText`))
  await sleep(300)
  await shot(`${shots}/2-clickhouse.png`)
  check('no errors in the page', p.errors.length === 0, p.errors)
}
