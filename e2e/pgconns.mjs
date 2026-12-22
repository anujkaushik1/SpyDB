// How many connections SpyDB holds open to Postgres. SpyDB opens again with
// seven tabs (six tables and Active connections), as a day's work leaves it,
// and pg_stat_activity is read about every 60 ms while it starts, while each
// tab is opened, while it rests, and after a disconnect. Only the throwaway
// spydb_ui_conn_* tables (made by run.mjs) are read.
import { check, sleep } from './cdp.mjs'

const CAP = 4 // postgres/dbservice.go: maxPoolConns
const IDLE_MS = 60_000 + 15_000 // poolIdleTime, and poolHealthCheck: how late the close can be
const TABLES = [1, 2, 3, 4, 5, 6].map((i) => `spydb_ui_conn_${i}`)

export default async function pgconnsTest(p, { shots, pg, sql, restart }) {
  const { evaluate, click, waitFor, shot } = p
  // SpyDB's connections to the test database (psql's own is "psql").
  const count = () => Number(sql(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'SpyDB'`))
  const watch = async (ms) => {
    let peak = 0
    for (const end = Date.now() + ms; Date.now() < end;) {
      peak = Math.max(peak, count())
      await sleep(60)
    }
    return peak
  }
  const byId = (id) => `document.getElementById(${JSON.stringify(id)})`
  const setValue = (id, value) => evaluate(`(() => { const el = ${byId(id)}; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const treeItem = (name) => `[...document.querySelectorAll('.tree-item')].find((b) => b.querySelector('.tree-label')?.innerText === ${JSON.stringify(name)})`
  const tab = (title) => `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === ${JSON.stringify(title)})`
  const rowsShown = (n) => `[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.grid-wrap tbody tr').length === ${n}`
  const titles = () => evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`)

  // ----- Connect, open the six tables and Active connections -----
  await waitFor(`!!${byId('host')}`, 20000)
  for (const [id, value] of [['host', 'localhost'], ['port', '5432'], ['user', pg.user], ['database', pg.db], ['password', pg.password]]) await setValue(id, value)
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  check('connected', await waitFor(`!!(${treeItem(TABLES[0])})`, 20000), null)
  const afterConnect = await watch(1500)
  check(`while the sidebar loads: at most ${CAP} connections (peak ${afterConnect})`, afterConnect <= CAP, afterConnect)

  let peak = 0
  for (const name of TABLES) {
    await click(treeItem(name))
    peak = Math.max(peak, await watch(400))
    await waitFor(rowsShown(20), 15000)
  }
  check(`six tables opened one after another: at most ${CAP} connections (peak ${peak})`, peak <= CAP, peak)
  await click(`document.querySelector('.sidebar-footer [aria-label="Active connections"]')`)
  check('Active connections lists SpyDB’s own', await waitFor(`!!document.querySelector('.tab-panel:not([hidden]) table tbody tr')`, 15000), null)
  const listed = await evaluate(`[...document.querySelectorAll('.tab-panel:not([hidden]) table tbody tr')].length`)
  check(`…at most ${CAP} rows of this database (got ${listed})`, listed <= CAP, listed)

  // ----- SpyDB starts again: the connection and the seven tabs come back -----
  await sleep(1300) // the kept tabs are written half a second after a change
  await restart()
  await evaluate(`setTimeout(() => location.reload(), 50)`)
  const startPeak = await watch(8000)
  await waitFor(`!!document.querySelector('.rail-engine')`, 20000)
  check('the seven tabs came back', await waitFor(`document.querySelectorAll('.tabbar .tab').length === 7`, 15000), await titles())
  check(`at start, with seven tabs: at most ${CAP} connections (peak ${startPeak})`, startPeak <= CAP, startPeak)
  check('only the shown tab (Active connections) is loaded; the six tables wait to be opened', await evaluate(`document.querySelectorAll('.tab-panel').length`) === 1, await evaluate(`document.querySelectorAll('.tab-panel').length`))
  await shot(`${shots}/1-reopened.png`)

  // ----- Each table tab loads when it is first shown, and keeps its page after -----
  peak = 0
  for (const name of TABLES) {
    await click(tab(name))
    peak = Math.max(peak, await watch(300))
    check(`${name}: its rows load when it is shown`, await waitFor(rowsShown(20), 15000), null)
  }
  check(`the six tabs shown one after another: at most ${CAP} connections (peak ${peak})`, peak <= CAP, peak)
  check('…and each stays loaded after (seven panels)', await evaluate(`document.querySelectorAll('.tab-panel').length`) === 7, await evaluate(`document.querySelectorAll('.tab-panel').length`))
  await click(tab(TABLES[0]))
  check('back to the first table: its rows are still there, without a reload', await evaluate(rowsShown(20)), null)

  // ----- At rest: the shared connections close, the SQL editor's stays -----
  const restFrom = Date.now()
  let rest = count()
  while (rest > 1 && Date.now() - restFrom < IDLE_MS + 10_000) { await sleep(500); rest = count() }
  check(`at rest, a minute after the last load: 1 connection, the SQL editor's (got ${rest} after ${Math.round((Date.now() - restFrom) / 1000)} s)`, rest === 1, rest)
  check('…and the seven tabs are still loaded', await evaluate(`document.querySelectorAll('.tab-panel').length`) === 7, await evaluate(`document.querySelectorAll('.tab-panel').length`))
  await shot(`${shots}/2-at-rest.png`)

  // ----- Disconnect: every connection closes -----
  await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
  let left = count()
  for (let i = 0; i < 50 && left > 0; i++) { await sleep(100); left = count() }
  check(`after Disconnect: no connection left (got ${left})`, left === 0, left)
}
