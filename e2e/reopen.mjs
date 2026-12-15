// The connections open when SpyDB quits open again at its next start: a
// real restart of the app (its process stopped and started again, with the
// same settings folder), not a reload. Postgres, Redis and ClickHouse (not
// on Windows: no ClickHouse there), the database shown last shown again,
// with their tabs; a disconnected one stays disconnected.
import { check, sleep } from './cdp.mjs'

const withCH = process.platform !== 'win32'

export default async function reopenTest(p, { shots, pg, restart, redisAddr }) {
  const { evaluate, click, waitFor, shot } = p
  const setField = (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const rail = (short) => click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === ${JSON.stringify(short)})`)
  const shown = () => evaluate(`document.querySelector('.rail-engine.active .rail-engine-short')?.innerText ?? null`)
  const dots = () => evaluate(`[...document.querySelectorAll('.rail-engine')].filter((b) => b.querySelector('.rail-engine-dot')).map((b) => b.querySelector('.rail-engine-short').innerText)`)
  const tree = (name) => `[...document.querySelectorAll('.tree-item')].some((b) => b.innerText.includes(${JSON.stringify(name)}))`
  const active = () => evaluate(`document.querySelector('.tab.active .tab-title')?.innerText ?? null`)
  const tabs = () => evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`)
  const openTable = async (name) => {
    await click(`[...document.querySelectorAll('.tree-item')].find((b) => b.innerText.includes(${JSON.stringify(name)}))`)
    return waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === ${JSON.stringify(name)} && [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.grid-wrap tbody tr').length > 0`, 15000)
  }
  const disconnect = () => click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
  // SpyDB quits and starts again: the window loads the new app.
  const restartApp = async () => {
    await sleep(1300) // the kept tabs are written half a second after a change
    await restart()
    await evaluate(`setTimeout(() => location.reload(), 50)`)
    await sleep(2500)
    await waitFor(`!!document.querySelector('.rail-engine')`, 20000)
  }

  // ----- Postgres, then ClickHouse, each with a table tab; Postgres shown last -----
  await waitFor(`[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000)
  for (const [label, value] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(label, value)
  if (pg.password) await setField('Password', pg.password)
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  check('Pg · connected with the form', await waitFor(tree('spydb_reopen_t'), 15000), null)
  check('Pg · spydb_reopen_t open in a tab', await openTable('spydb_reopen_t'), await tabs())

  // Redis: its own form (ids), its keys' sidebar once connected.
  await rail('Rd')
  await waitFor(`!!document.querySelector('form[aria-label="Redis connection"]')`)
  const [rHost, rPort] = [redisAddr.slice(0, redisAddr.lastIndexOf(':')), redisAddr.slice(redisAddr.lastIndexOf(':') + 1)]
  for (const [id, value] of [['redis-host', rHost], ['redis-port', rPort], ['redis-db', '3']]) {
    await evaluate(`(() => { const input = document.getElementById(${JSON.stringify(id)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  }
  await click(`[...document.querySelector('form[aria-label="Redis connection"]').querySelectorAll('.btn')].find((b) => b.innerText.trim() === 'Connect')`)
  check('Rd · connected with the form (database 3)', await waitFor(`!!document.querySelector('aside[aria-label="Redis keys"]')`, 15000), null)
  const want = withCH ? '["Pg","CH","Rd"]' : '["Pg","Rd"]'

  if (withCH) {
  await rail('CH')
  await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'ClickHouse'`)
  await click(`document.querySelector('.new-connection-btn')`)
  await waitFor(`[...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith('Database'))?.value === ''`)
  const chUrl = new URL(process.env.E2E_CH ?? 'http://127.0.0.1:8123')
  await setField('Host', chUrl.hostname); await setField('Port', chUrl.port || '8123'); await setField('Database', 'spydb_ui')
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  check('CH · connected with the form', await waitFor(tree('spydb_ui_test'), 15000), null)
  check('CH · spydb_ui_test open in a tab', await openTable('spydb_ui_test'), await tabs())
  }
  await rail('Pg')
  check('Pg shown, all connected', await waitFor(`document.querySelector('.rail-engine.active .rail-engine-short')?.innerText === 'Pg'`) && JSON.stringify(await dots()) === want, [await shown(), await dots()])

  // ----- A restart: all open again, Postgres shown, the tabs back -----
  await restartApp()
  check('restart · Postgres shown, reconnected by itself, its table listed', await waitFor(tree('spydb_reopen_t'), 20000) && (await shown()) === 'Pg', [await shown(), await dots()])
  check(`restart · the others reconnected too (rail dots ${want})`, await waitFor(`JSON.stringify([...document.querySelectorAll('.rail-engine')].filter((b) => b.querySelector('.rail-engine-dot')).map((b) => b.querySelector('.rail-engine-short').innerText)) === ${JSON.stringify(want)}`, 15000), await dots())
  check('restart · Postgres’s tab is back, active, with its rows', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_reopen_t' && [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.grid-wrap tbody tr').length === 5`, 15000), [await tabs(), await active()])
  check('restart · the “Reconnecting…” note is gone once connected', await waitFor(`!document.querySelector('.reopen-note')`, 10000), await evaluate(`document.querySelector('.reopen-note')?.innerText ?? null`))
  await shot(`${shots}/reopened.png`)
  await rail('Rd')
  check('restart · Redis: its keys’ sidebar, on database 3', await waitFor(`!!document.querySelector('aside[aria-label="Redis keys"]')`, 15000) && (await evaluate(`document.querySelector('aside[aria-label="Redis keys"]')?.innerText ?? ''`)).includes('3'), await evaluate(`document.querySelector('aside[aria-label="Redis keys"]')?.innerText.slice(0, 200) ?? null`))
  if (withCH) {
    await rail('CH')
    check('restart · ClickHouse: its table listed and its tab back', await waitFor(`${tree('spydb_ui_test')} && document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_ui_test'`, 15000), [await tabs(), await active()])
  }

  // ----- Redis disconnected, Redis shown: after a restart it stays disconnected; the others open -----
  await rail('Rd')
  await click(`document.querySelector('aside[aria-label="Redis keys"] [aria-label="Disconnect"]')`)
  await waitFor(`!!document.querySelector('form[aria-label="Redis connection"]')`)
  await restartApp()
  const others = withCH ? '["Pg","CH"]' : '["Pg"]'
  check('restart after a disconnect · Redis shown (shown last), not connected: its form', await waitFor(`!!document.querySelector('form[aria-label="Redis connection"]')`, 15000) && (await shown()) === 'Rd', await shown())
  check(`…the others reconnected by themselves (${others})`, await waitFor(`JSON.stringify([...document.querySelectorAll('.rail-engine')].filter((b) => b.querySelector('.rail-engine-dot')).map((b) => b.querySelector('.rail-engine-short').innerText)) === ${JSON.stringify(others)}`, 15000), await dots())
  await sleep(1000)
  check('…and Redis stays disconnected', JSON.stringify(await dots()) === others && !(await evaluate(`!!document.querySelector('aside[aria-label="Redis keys"]')`)), await dots())
  if (withCH) {
    await rail('CH')
    await waitFor(tree('spydb_ui_test'))
    await disconnect()
    await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'ClickHouse'`)
  }

  // ----- Every one disconnected: a restart opens none -----
  await rail('Pg')
  await waitFor(tree('spydb_reopen_t'))
  await disconnect()
  await waitFor(`[...document.querySelectorAll('input')].some((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith('Database'))`)
  await restartApp()
  await sleep(1500)
  check('restart with none open · the Postgres form, nothing connected', (await shown()) === 'Pg' && (await dots()).length === 0 && !(await evaluate(`!!document.querySelector('.tabbar')`)), [await shown(), await dots()])
  check('no page errors (reopen)', p.errors.length === 0, p.errors)
}
