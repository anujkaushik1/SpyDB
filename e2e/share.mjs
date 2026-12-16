// Nearby (share/, nearby/): two SpyDBs on one computer find each other (by
// address here, as mDNS is off in the tests), one sends a query from its
// query tab, the other opens it in a new tab or declines it, and a SpyDB
// with receiving off leaves the other's list.
//   A (the page given): "Anuj Kaushik", connected to Postgres, sends.
//   B (openPeer()): "Vishal Sharma", receives; not connected at first, so
//   the accepted query waits for its connection.
import { check, MOD, sleep } from './cdp.mjs'

const SQL_TEXT = 'SELECT id, email\nFROM spydb_ui_er.customers\nWHERE id <= 5\nORDER BY id'

export default async function shareTest(a, { shots, pg, openPeer }) {
  const b = await openPeer()
  try {
    await run(a, b, shots, pg)
  } finally {
    b.close()
  }
}

async function run(a, b, shots, pg) {
  const pane = `document.querySelector('.tab-panel-query:not([hidden])')`
  const editorText = `${pane}?.querySelector('.cm-content')?.cmTile?.view?.state.doc.toString()`
  const connect = async (p) => {
    const setField = (label, value) => p.evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await p.waitFor(`[...document.querySelectorAll('input')].some((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000)
    for (const [label, value] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(label, value)
    if (pg.password) await setField('Password', pg.password)
    await p.click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
    return p.waitFor(`!!document.querySelector('.sidebar-footer')`, 15000)
  }
  const railCount = (p) => p.evaluate(`document.querySelector('.nb-rail-count')?.innerText ?? ''`)
  // Screenshots on the light theme and without a title bar (Ubuntu, Windows), for the design review.
  const variants = async (p, name) => {
    await p.shot(`${shots}/${name}.png`)
    const theme = await p.evaluate(`document.documentElement.dataset.theme ?? ''`)
    await p.evaluate(`document.documentElement.dataset.theme = 'light'`)
    await sleep(450)
    await p.shot(`${shots}/${name}-light.png`)
    await p.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    const platform = await p.evaluate(`document.documentElement.dataset.platform ?? ''`)
    await p.evaluate(`document.documentElement.dataset.platform = ${platform === 'mac' ? "'linux'" : "'mac'"}`)
    await sleep(450)
    await p.shot(`${shots}/${name}-${platform === 'mac' ? 'no-titlebar' : 'mac'}.png`)
    await p.evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)}`)
  }

  // ----- They find each other -----
  check('A has the Nearby button on the rail', await a.waitFor(`!!document.querySelector('.rail-nearby')`), null)
  for (const [p, who] of [[a, 'A'], [b, 'B']]) {
    check(`${who} lists the other SpyDB (the rail’s count says 1)`, await p.waitFor(`document.querySelector('.nb-rail-count')?.innerText === '1'`, 20000), await railCount(p))
  }
  await a.click(`document.querySelector('.rail-nearby')`)
  check('the panel names you and the other person', await a.waitFor(`document.querySelector('.nb-me-name')?.innerText.includes('Anuj Kaushik') && [...document.querySelectorAll('.nb-person-name')].map((e) => e.innerText).join() === 'Vishal Sharma'`),
    await a.evaluate(`document.querySelector('.nb-panel')?.innerText`))
  check('…receiving is on', await a.evaluate(`document.querySelector('.nb-switch input').checked`), null)
  check('…with an avatar of initials', await a.evaluate(`document.querySelector('.nb-person .nb-avatar')?.innerText.trim() === 'VS'`), await a.evaluate(`document.querySelector('.nb-person .nb-avatar')?.innerText`))
  await variants(a, '1-panel')
  await a.key('Escape')
  check('Esc closes the panel', await a.waitFor(`!document.querySelector('.nb-panel')`), null)

  // ----- A sends from a query tab -----
  check('A connects to Postgres', await connect(a), null)
  await a.key('t', MOD)
  check('A has a query tab with a Send button', await a.waitFor(`!!${pane}?.querySelector('.sql-send')`), null)
  check('…Send is off while the editor is empty', await a.evaluate(`${pane}.querySelector('.sql-send').disabled`), null)
  await a.click(`${pane}.querySelector('.cm-content')`)
  await a.type(SQL_TEXT)
  await a.click(`${pane}.querySelector('.sql-send')`)
  check('Send opens the dialog with the query', await a.waitFor(`document.querySelector('.nb-send .nb-code')?.innerText.includes('FROM spydb_ui_er.customers')`), await a.evaluate(`document.querySelector('.nb-send')?.innerText`))
  check('…and names the engine and the database', await a.evaluate(`document.querySelector('.nb-send .nb-engine').innerText.includes('PostgreSQL · ${pg.db}')`), await a.evaluate(`document.querySelector('.nb-send .nb-engine')?.innerText`))
  check('…the only person is picked already', await a.evaluate(`document.querySelectorAll('.nb-pick-row.on').length === 1 && document.querySelector('.nb-send-btn').innerText.trim() === 'Send to Vishal'`),
    await a.evaluate(`document.querySelector('.nb-send-btn')?.innerText`))
  await a.click(`document.querySelector('.nb-note')`)
  await a.type('The first five customers, for the report')
  await variants(a, '2-send')
  await a.click(`document.querySelector('.nb-send-btn')`)
  check('sent: A waits for an answer', await a.waitFor(`document.querySelector('.nb-result .nb-status')?.innerText.trim() === 'Waiting for an answer'`), await a.evaluate(`document.querySelector('.nb-send')?.innerText`))
  await a.shot(`${shots}/3-sent.png`)

  // ----- B gets it, and opens it -----
  const card = `document.querySelector('.nb-card')`
  check('B gets a card: who, the note, the query', await b.waitFor(`${card}?.querySelector('.nb-card-title')?.innerText === 'Anuj Kaushik sent you a query' && ${card}.querySelector('.nb-card-note')?.innerText === 'The first five customers, for the report' && ${card}.querySelector('.nb-code')?.innerText.includes('WHERE id <= 5')`, 15000),
    await b.evaluate(`${card}?.innerText`))
  await variants(b, '4-card')
  await b.click(`[...${card}.querySelectorAll('button')].find((e) => e.innerText.trim() === 'Open in new tab')`)
  check('B isn’t connected: it says to connect, and the card goes', await b.waitFor(`document.querySelector('.app-toast')?.innerText.startsWith('Connect to PostgreSQL') && !${card}`), await b.evaluate(`document.querySelector('.app-toast')?.innerText`))
  check('A sees Accepted', await a.waitFor(`document.querySelector('.nb-result .nb-status')?.innerText.trim() === 'Accepted'`, 15000), await a.evaluate(`document.querySelector('.nb-result')?.innerText`))
  await a.shot(`${shots}/5-accepted.png`)
  check('B connects: the query opens in a new tab “From Anuj”', await connect(b) && await b.waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'From Anuj'`, 15000),
    await b.evaluate(`[...document.querySelectorAll('.tabbar .tab-title')].map((t) => t.innerText)`))
  check('…with the query in its editor, as sent', await b.waitFor(`${editorText} === ${JSON.stringify(SQL_TEXT)}`), await b.evaluate(editorText))
  check('…and nothing ran', await b.evaluate(`!${pane}.querySelector('table')`), null)
  await b.shot(`${shots}/6-opened.png`)
  await a.click(`[...document.querySelectorAll('.nb-send button')].find((e) => e.innerText.trim() === 'Done')`)
  check('Done closes the dialog', await a.waitFor(`!document.querySelector('.nb-send')`), null)

  // ----- A sends the selection; B declines -----
  await a.evaluate(`(() => { const v = ${pane}.querySelector('.cm-content').cmTile.view; v.dispatch({ selection: { anchor: 0, head: 'SELECT id, email'.length } }) })()`)
  await a.click(`${pane}.querySelector('.sql-send')`)
  check('with text selected, the dialog offers Selection or Whole editor, the selection first', await a.waitFor(`document.querySelector('.nb-seg [aria-checked="true"]')?.innerText.startsWith('Selection') && document.querySelector('.nb-send .nb-code')?.innerText === 'SELECT id, email'`),
    await a.evaluate(`document.querySelector('.nb-send')?.innerText`))
  await a.click(`document.querySelector('.nb-send-btn')`)
  await a.waitFor(`document.querySelector('.nb-result .nb-status')?.innerText.trim() === 'Waiting for an answer'`)
  await a.key('Escape')
  check('Esc closes the dialog', await a.waitFor(`!document.querySelector('.nb-send')`), null)
  check('B gets the selection only', await b.waitFor(`${card}?.querySelector('.nb-code')?.innerText === 'SELECT id, email'`, 15000), await b.evaluate(`${card}?.innerText`))
  await b.click(`[...${card}.querySelectorAll('button')].find((e) => e.innerText.trim() === 'Decline')`)
  check('Decline: the card goes, no tab opens', await b.waitFor(`!${card}`) && (await b.evaluate(`document.querySelectorAll('.tabbar .tab').length`)) === 1, await b.evaluate(`[...document.querySelectorAll('.tabbar .tab-title')].map((t) => t.innerText)`))
  check('A gets a note in the corner: Vishal declined', await a.waitFor(`document.querySelector('.nb-toast')?.innerText.includes('Vishal declined your query')`, 15000), await a.evaluate(`document.querySelector('.nb-corner')?.innerText`))
  await variants(a, '7-declined')

  // ----- B turns receiving off: A no longer lists B -----
  await b.click(`document.querySelector('.rail-nearby')`)
  await b.click(`document.querySelector('.nb-switch')`)
  check('B: receiving off', await b.waitFor(`!document.querySelector('.nb-switch input').checked && document.querySelector('.nb-me-note')?.innerText.startsWith('Receiving is off')`), null)
  await b.shot(`${shots}/8-off.png`)
  check('A no longer lists B', await a.waitFor(`!document.querySelector('.nb-rail-count')`, 15000), await railCount(a))
  await a.click(`document.querySelector('.rail-nearby')`)
  check('…A’s panel looks for people', await a.waitFor(`!!document.querySelector('.nb-panel .nb-searching')`), null)
  await variants(a, '9-searching')
  await b.click(`document.querySelector('.nb-switch')`)
  check('B: receiving on again; A lists B again', await b.waitFor(`document.querySelector('.nb-switch input').checked`) && await a.waitFor(`[...document.querySelectorAll('.nb-person-name')].map((e) => e.innerText).join() === 'Vishal Sharma'`, 15000),
    await a.evaluate(`document.querySelector('.nb-panel')?.innerText`))

  for (const [p, who] of [[a, 'A'], [b, 'B']]) check(`no errors in ${who}’s page`, p.errors.length === 0, p.errors)
}
