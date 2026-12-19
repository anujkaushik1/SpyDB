// The ER diagram of a Postgres schema (spydb_ui_er, made by run.mjs): its
// tables and keys, a lane for a line that jumps a column, the lit links of a
// table, the three detail levels, search, the notation, Export as PNG and
// SVG (a download in the browser build), a table moved by hand, double-click
// to open a table, the tab kept over a reload, and Show in ER diagram.
import { check, sleep } from './cdp.mjs'

const S = 'spydb_ui_er'

export default async function diagramTest(p, { shots, pg }) {
  const { evaluate, click, rightClick, waitFor, shot, send, type, key } = p
  const setField = (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const box = (name) => `document.querySelector('.er-svg [data-table="${S}.${name}"]')`
  const tabs = () => evaluate(`[...document.querySelectorAll('.tabbar .tab .tab-title')].map((t) => t.innerText)`)
  const active = () => evaluate(`document.querySelector('.tab.active .tab-title')?.innerText ?? null`)
  const title = `ER · ${S}`
  // The diagram's own mouse: no scrolling into view (that would move the canvas), real events at a point.
  const pointOf = (js, fx = 0.5, fy = 0.3) => evaluate(`(() => { const el = (${js}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width * ${fx}, y: r.y + r.height * ${fy} } })()`)
  const mouse = (type, at, extra = {}) => send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', buttons: type === 'mouseMoved' ? 0 : 1, clickCount: 1, ...extra })
  // A spot of bare canvas: no table, no line, no floating bar over it.
  const emptySpot = () => evaluate(`(() => { const c = document.querySelector('.er-canvas'); const r = c.getBoundingClientRect(); for (let y = r.y + 80; y < r.bottom - 80; y += 20) for (let x = r.x + 20; x < r.right - 20; x += 20) { const el = document.elementFromPoint(x, y); if (el && c.contains(el) && !el.closest('[data-table], [data-line]')) return { x, y } } return null })()`)
  const level = (name) => click(`[...document.querySelectorAll('.er-levels button')].find((b) => b.innerText === ${JSON.stringify(name)})`)

  // ----- Connect, then the schema's menu: ER diagram -----
  await waitFor(`[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000)
  for (const [label, value] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(label, value)
  if (pg.password) await setField('Password', pg.password)
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  check('connected: the sidebar has the ER diagram button', await waitFor(`!!document.querySelector('.sidebar-diagram-btn')`, 15000), null)
  await rightClick(`[...document.querySelectorAll('.tree-schema')].find((b) => b.innerText.includes(${JSON.stringify(S)}))`)
  await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'ER diagram')`)
  const drawn = await waitFor(`document.querySelectorAll('.er-svg [data-table]').length === 7`, 15000)
  check('the schema’s menu opens its diagram in a tab: 7 boxes (6 tables, 1 view)', drawn && (await active()) === title,
    [await active(), await evaluate(`[...document.querySelectorAll('.er-svg [data-table]')].map((b) => b.dataset.table)`)])
  check('the toolbar counts tables, views and keys', await waitFor(`document.querySelector('.er-stats')?.innerText === '7 tables · 1 view · 5 keys'`), await evaluate(`document.querySelector('.er-stats')?.innerText`))
  check('a line for each foreign key', (await evaluate(`document.querySelectorAll('.er-svg [data-line]').length`)) === 5, await evaluate(`[...document.querySelectorAll('.er-svg [data-line]')].map((l) => l.dataset.line)`))
  // order_lines → customers jumps over the column of orders: it runs level through a lane there.
  const lane = await evaluate(`document.querySelector('.er-svg [data-line="${S}.order_lines|order_lines_customer_id_fkey"] path')?.getAttribute('d') ?? ''`)
  check('a line over a column runs through a lane (a level stretch), not behind the tables', / H -?\d/.test(lane), lane)
  check('parents to the left: customers, then orders, then order_lines', await evaluate(`(() => { const at = (n) => document.querySelector('.er-svg [data-table="${S}.' + n + '"]').getBoundingClientRect().x; return at('customers') < at('orders') && at('orders') < at('order_lines') })()`), null)
  check('the view is drawn dashed; customers shows its rows estimate', await evaluate(`${box('v_orders')}.querySelector('rect[stroke-dasharray]') !== null && ${box('customers')}.textContent.includes('~')`), null)
  await shot(`${shots}/1-diagram.png`)

  // Both sources of trackpad pinches. Keep the point under the cursor
  // fixed and use every delta, including many delivered in one frame.
  const zoom = () => evaluate(`parseInt(document.querySelector('.er-zoom').textContent)`)
  const beforeZoom = await zoom()
  const anchor = await pointOf(box('customers'))
  const gesture = (type, scale) => evaluate(`document.querySelector('.er-canvas').dispatchEvent(Object.assign(new Event('${type}', {cancelable:true}), {scale:${scale},clientX:${anchor.x},clientY:${anchor.y}}))`)
  await gesture('gesturestart', 1)
  await gesture('gesturechange', 1.1)
  await gesture('gesturechange', 1.3)
  await gesture('gestureend', 1.3)
  check('native pinch uses cumulative scale once', await waitFor(`Math.abs(parseInt(document.querySelector('.er-zoom').textContent) - ${beforeZoom * 1.3}) < 1.5`), await zoom())
  const pinned = await pointOf(box('customers'))
  check('pinch keeps the same point under the cursor', Math.hypot(pinned.x - anchor.x, pinned.y - anchor.y) < 1, [anchor, pinned])
  await evaluate(`(() => {
    const el = document.querySelector('.er-canvas')
    for(let i=0; i<30; i++) el.dispatchEvent(new WheelEvent('wheel', {ctrlKey:true, deltaY:Math.log(1.3)*100/30, clientX:${anchor.x},clientY:${anchor.y},cancelable:true}))
  })()`)
  await sleep(300)
  check('wheel pinch uses all deltas and settles back to sharp SVG', (await zoom()) === beforeZoom && await evaluate(`!document.querySelector('.er-svg').style.transform`), await zoom())

  // ----- Full view: the diagram opens over the whole window (the sidebar's and the tabs' room too) -----
  const fullNow = () => evaluate(`(() => { const e = document.querySelector('.er'); const r = e.getBoundingClientRect(); return { full: e.classList.contains('er-full'), left: Math.round(r.left), sidebarCovered: document.elementFromPoint(150, 300)?.closest('.er') !== null } })()`)
  check('the diagram opens in full view, over the sidebar', await waitFor(`document.querySelector('.er')?.classList.contains('er-full')`) && (await fullNow()).left === 0 && (await fullNow()).sidebarCovered, await fullNow())
  for (const [theme, name] of [['light', '1b-full-light'], ['', '1c-full-no-titlebar']]) {
    const was = await evaluate(`[document.documentElement.dataset.theme ?? '', document.documentElement.dataset.platform ?? '']`)
    if (theme) await evaluate(`document.documentElement.dataset.theme = 'light'`)
    else await evaluate(`document.documentElement.dataset.platform = 'linux'`)
    await sleep(450)
    await shot(`${shots}/${name}.png`)
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(was[0])}; document.documentElement.dataset.platform = ${JSON.stringify(was[1])}`)
  }
  // The icon's hover label says what it does.
  await mouse('mouseMoved', await pointOf(`document.querySelector('.er-full-btn')`, 0.5, 0.5))
  check('pointing at the full view icon shows its label', await waitFor(`document.querySelector('.tip.on')?.innerText.startsWith('Exit full view')`, 3000), await evaluate(`document.querySelector('.tip')?.innerText ?? null`))
  await shot(`${shots}/1d-tooltip.png`)
  await click(`document.querySelector('.er-full-btn')`)
  check('the full view button goes back to the normal view: the sidebar shows', await waitFor(`!document.querySelector('.er').classList.contains('er-full')`) && !(await fullNow()).sidebarCovered, await fullNow())
  await click(`document.querySelector('.er-full-btn')`)
  check('…and to full view again', await waitFor(`document.querySelector('.er').classList.contains('er-full')`), null)
  const spot = await emptySpot() // the canvas, off any table (a click on a table picks it, and Esc would clear that first)
  await mouse('mousePressed', spot); await mouse('mouseReleased', spot)
  await key('Escape')
  check('Esc on the diagram, with nothing to clear, leaves full view', await waitFor(`!document.querySelector('.er').classList.contains('er-full')`), null)
  await click(`document.querySelector('.er-full-btn')`)
  await waitFor(`document.querySelector('.er').classList.contains('er-full')`)

  // ----- Point at a table: its links light up -----
  await mouse('mouseMoved', await pointOf(box('customers'), 0.5, 0.1))
  check('pointing at customers lights its 3 links', await waitFor(`document.querySelectorAll('.er-svg .er-line-hot').length === 3`), await evaluate(`document.querySelectorAll('.er-svg .er-line-hot').length`))
  check('…and the other tables stay as they are (none faded)', (await evaluate(`document.querySelectorAll('.er-svg .er-veil').length`)) === 0, await evaluate(`document.querySelectorAll('.er-svg .er-veil').length`))
  await mouse('mouseMoved', await emptySpot())
  check('…and they go out when the pointer leaves', await waitFor(`document.querySelectorAll('.er-svg .er-line-hot').length === 0`), null)

  // ----- Levels -----
  await level('Keys')
  check('Keys: only key columns, the rest counted', await waitFor(`${box('customers')}.textContent.includes('+ 1 more column') && !${box('customers')}.textContent.includes('full_name')`), await evaluate(`${box('customers')}.textContent`))
  await level('Names')
  check('Names: the titles alone', await waitFor(`!${box('customers')}.textContent.includes('bigint') && ${box('customers')}.textContent.includes('customers')`), await evaluate(`${box('customers')}.textContent`))
  await level('Columns')
  check('Columns: every column with its type', await waitFor(`${box('customers')}.textContent.includes('full_name') && ${box('customers')}.textContent.includes('bigint')`), null)

  // ----- Search -----
  await click(`document.querySelector('.er-search input')`)
  await type('lines')
  check('search finds order_lines; the others are dimmed', await waitFor(`document.querySelector('.er-search-count')?.innerText === '1' && !!${box('customers')}.querySelector('.er-veil') && !${box('order_lines')}.querySelector('.er-veil')`), await evaluate(`document.querySelector('.er-search-count')?.innerText`))
  await shot(`${shots}/1e-search.png`)
  await key('Escape')
  check('Esc clears the search (full view stays)', await waitFor(`!document.querySelector('.er-search-count') && !${box('customers')}.querySelector('.er-veil')`) && await evaluate(`document.querySelector('.er').classList.contains('er-full')`), null)

  // ----- The notation -----
  await click(`document.querySelector('.er-legend-btn')`)
  check('Notation shows what the line ends mean', await waitFor(`document.querySelector('.er-legend')?.innerText.includes('zero or one')`), null)
  await click(`document.querySelector('.er-legend-btn')`)

  // ----- Export: in the browser build, a download (caught here) -----
  await evaluate(`(() => { window.__downloads = []; const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push({ name: this.download, href: this.href }); return } return click.call(this) } })()`)
  const exportAs = async (label) => {
    await click(`document.querySelector('.er-export')`)
    await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.includes(${JSON.stringify(label)}))`)
  }
  await exportAs('PNG image')
  const png = await waitFor(`window.__downloads.length === 1`, 15000) && await evaluate(`(async () => { const d = window.__downloads[0]; const b = new Uint8Array(await (await fetch(d.href)).arrayBuffer()); const w = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]; return { name: d.name, png: b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47, size: b.length, width: w } })()`)
  check('Export as PNG: a real PNG, at twice the size', png && png.name === `${S}-er-diagram.png` && png.png && png.size > 20000 && png.width > 1000, png)
  check('…and SpyDB says where it went', await waitFor(`document.querySelector('.er-notice')?.innerText === 'Saved ${S}-er-diagram.png'`), await evaluate(`document.querySelector('.er-notice')?.innerText`))
  await exportAs('SVG image')
  const svg = await waitFor(`window.__downloads.length === 2`, 15000) && await evaluate(`(async () => { const d = window.__downloads[1]; return { name: d.name, text: await (await fetch(d.href)).text() } })()`)
  check('Export as SVG: every table, at full detail, with its colours written in', svg && svg.name === `${S}-er-diagram.svg` && svg.text.startsWith('<?xml') && ['customers', 'order_lines', 'v_orders', 'lone', 'full_name', 'numeric(10,2)'].every((s) => svg.text.includes(s)) && !svg.text.includes('var(--'), svg && { name: svg.name, missing: ['customers', 'order_lines', 'v_orders', 'lone', 'full_name', 'numeric(10,2)'].filter((s) => !svg.text.includes(s)), vars: (svg.text.match(/.{40}var\(--.{40}/g) ?? []).slice(0, 3) })

  // ----- Move a table by hand -----
  const from = await pointOf(box('lone'), 0.5, 0.1)
  const moveBy = async (dx, dy) => {
    await mouse('mousePressed', from)
    for (let i = 1; i <= 10; i++) { await mouse('mouseMoved', { x: from.x + dx * i / 10, y: from.y + dy * i / 10 }, { buttons: 1 }); await sleep(20) }
    await mouse('mouseReleased', { x: from.x + dx, y: from.y + dy })
    await sleep(200)
  }
  await moveBy(-60, 90)
  const after = await pointOf(box('lone'), 0.5, 0.1)
  check('a table dragged moves with the pointer', Math.abs(after.x - from.x + 60) < 3 && Math.abs(after.y - from.y - 90) < 3, [from, after])
  check('…and Arrange again can put it back', await evaluate(`!document.querySelector('[aria-label="Arrange again"]').disabled`), null)

  // ----- Kept over a reload: the tab, its level, the table moved -----
  await level('Keys')
  await sleep(1300) // the kept tabs are written half a second after a change
  await evaluate(`setTimeout(() => location.reload(), 50)`)
  await sleep(2500)
  const back = await waitFor(`[...document.querySelectorAll('.tabbar .tab .tab-title')].some((t) => t.innerText === ${JSON.stringify(title)})`, 20000)
  if (back && (await active()) !== title) await click(`[...document.querySelectorAll('.tabbar .tab')].find((t) => t.querySelector('.tab-title')?.innerText === ${JSON.stringify(title)})`)
  const kept = back && await waitFor(`document.querySelectorAll('.er-svg [data-table]').length === 7`, 15000)
  check('a reload: the diagram tab is back, with Keys and the table moved', kept && await waitFor(`document.querySelector('.er-levels [aria-checked="true"]')?.innerText === 'Keys' && !document.querySelector('[aria-label="Arrange again"]').disabled`),
    [await tabs(), await evaluate(`document.querySelector('.er-levels [aria-checked="true"]')?.innerText`)])
  await click(`document.querySelector('[aria-label="Arrange again"]')`)
  check('Arrange again: nothing moved any more', await waitFor(`document.querySelector('[aria-label="Arrange again"]').disabled`), null)

  // ----- Double-click a table: it opens -----
  const prod = await pointOf(box('products'), 0.5, 0.1)
  await mouse('mousePressed', prod); await mouse('mouseReleased', prod)
  await mouse('mousePressed', prod, { clickCount: 2 }); await mouse('mouseReleased', prod, { clickCount: 2 })
  check('double-clicking products opens it in its own tab', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'products'`, 15000), [await active(), await tabs()])

  // Stub the update check only, with a release that arrives after startup.
  // The browser build has no installed version and never installs anything.
  const update = (required) => evaluate(`(() => {
    const original = window.fetch
    window.fetch = (url, init) => {
      if (typeof init?.body === 'string' && init.body.includes('"methodID":3347533315')) {
        window.fetch = original
        return Promise.resolve(Response.json({available:true, latest:'1.2.4', current:'1.2.3', platform:'mac', canInstall:true, required:${required}}))
      }
      return original(url, init)
    }
    window.dispatchEvent(new Event('online'))
  })()`)
  await update(false)
  const prompt = `document.querySelector('.update-backdrop[open]')`
  check('a new release shows over an open table', await waitFor(`${prompt}?.innerText.includes('Later')`, 3000), await active())
  await key('Escape')
  check('Later leaves the table open', !(await evaluate(prompt)) && await active() === 'products', await active())

  // ----- Show in ER diagram from the sidebar: the same tab, the table picked -----
  await rightClick(`[...document.querySelectorAll('.tree-group')].find((g) => g.querySelector('.tree-schema .tree-label')?.innerText === ${JSON.stringify(S)})?.querySelector('.tree-items') && [...[...document.querySelectorAll('.tree-group')].find((g) => g.querySelector('.tree-schema .tree-label')?.innerText === ${JSON.stringify(S)}).querySelectorAll('.tree-item')].find((b) => b.querySelector('.tree-label')?.innerText === 'orders')`)
  await click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.innerText.trim() === 'Show in ER diagram')`)
  check('Show in ER diagram: back to the one diagram tab, orders’ 2 links lit', await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === ${JSON.stringify(title)} && document.querySelectorAll('.er-svg .er-line-hot').length === 2`, 10000)
    && (await tabs()).filter((t) => t.startsWith('ER ·')).length === 1, [await active(), await tabs(), await evaluate(`document.querySelectorAll('.er-svg .er-line-hot').length`)])
  await shot(`${shots}/2-picked.png`)
  await update(true)
  check('the same release can become mandatory over the full diagram', await waitFor(`${prompt}?.innerText.includes('Quit SpyDB') && !!document.querySelector('.er-full')`, 3000), await evaluate(`${prompt}?.innerText`))
  await key('Escape')
  check('Esc cannot dismiss a required update or reach the diagram underneath', await evaluate(`!!${prompt} && !!document.querySelector('.er-full')`), null)
  await shot(`${shots}/3-required.png`)
  check('no errors in the page', p.errors.length === 0, p.errors)
}
