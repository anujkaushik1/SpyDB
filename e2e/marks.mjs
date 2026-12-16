// A server's mark (MarkPicker.tsx): a colour and Production, set in the
// connect form, shown on the app while connected (the rail's dot, the
// sidebar's badge, the line and the Production words over the tabs),
// changed from the sidebar's mark button, and shown in the saved list.
// Postgres only: the mark is the same code for every database.
import { check, MOD } from './cdp.mjs'

const BLUE = 'rgb(59, 130, 246)'
const TEAL = 'rgb(20, 184, 166)'

export default async function marksTest(p, { shots, pg }) {
  const { evaluate, click, waitFor, shot, key, type } = p
  const setField = (label, value) => evaluate(`(() => { const input = [...document.querySelectorAll('input')].find((i) => !i.closest('[hidden]') && i.closest('label, .field')?.innerText.trim().startsWith(${JSON.stringify(label)})); if (!input) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const picker = `[...document.querySelectorAll('.mark-picker')].find((e) => !e.closest('[hidden]') && e.offsetParent)`
  const swatch = (label) => `${picker}?.querySelector('.mark-swatch[aria-label=${JSON.stringify(label)}]')`
  const prodBox = `${picker}?.querySelector('.mark-prod input')`
  const app = `document.querySelector('.app')`
  const markVar = () => evaluate(`${app}.style.getPropertyValue('--mark')`)
  const railDot = () => evaluate(`getComputedStyle([...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'Pg').querySelector('.rail-engine-dot')).backgroundColor`)
  const footer = `document.querySelector('.sidebar-footer')`
  const inGroup = (schema, table) => `[...[...document.querySelectorAll('.tree-group')].find((g) => g.querySelector('.tree-schema .tree-label')?.innerText === ${JSON.stringify(schema)})?.querySelectorAll('.tree-item') ?? []].find((b) => b.querySelector('.tree-label')?.innerText === ${JSON.stringify(table)})`
  const savedItem = `[...document.querySelectorAll('.conn-item')].find((i) => i.querySelector('.conn-sub')?.innerText.startsWith('localhost:5432/'))`

  // ----- In the connect form, before connecting -----
  await waitFor(`[...document.querySelectorAll('input')].some((i) => i.closest('label, .field')?.innerText.trim().startsWith('Database'))`, 20000)
  for (const [label, value] of [['Host', 'localhost'], ['Port', '5432'], ['User', pg.user], ['Database', pg.db]]) await setField(label, value)
  if (pg.password) await setField('Password', pg.password)
  check('the form has the mark picker, with no mark yet', await waitFor(`!!(${picker}) && ${swatch('No colour')}?.getAttribute('aria-checked') === 'true' && !${prodBox}.checked`), null)
  await click(swatch('Blue'))
  check('Blue: picked', await waitFor(`${swatch('Blue')}?.getAttribute('aria-checked') === 'true'`), null)
  await click(`${picker}.querySelector('.mark-prod')`)
  check('Production: switched on', await waitFor(`${prodBox}.checked && ${picker}.querySelector('.mark-prod').classList.contains('on')`), null)
  await shot(`${shots}/1-form.png`)

  // ----- Connected: the mark on the app -----
  await click(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Connect' && !b.closest('[hidden]'))`)
  check('connected', await waitFor(`!!(${inGroup('spydb_ui_er', 'customers')})`, 15000), null)
  check('the app is marked blue and Production', await waitFor(`${app}.classList.contains('marked') && ${app}.classList.contains('production')`), await evaluate(`${app}.className`))
  check('…in blue', (await markVar()) === '#3b82f6', await markVar())
  check('the rail’s Pg dot is blue', (await railDot()) === BLUE, await railDot())
  check('the sidebar says Prod', await waitFor(`${footer}?.querySelector('.sidebar-footer-host .prod-badge')?.innerText.trim().toLowerCase() === 'prod'`), await evaluate(`${footer}?.innerText`))
  await click(inGroup('spydb_ui_er', 'customers'))
  await waitFor(`document.querySelector('.tab.active .tab-title')?.innerText === 'customers'`, 15000)
  // The tabs' pill shows where the title bar is hidden (Ubuntu, Windows); on a Mac the title bar's pill shows it.
  const mac = await evaluate(`document.documentElement.dataset.platform === 'mac'`)
  const tabPill = () => evaluate(`(() => { const e = document.querySelector('.tabbar-end .prod-badge'); return e ? { text: e.innerText.trim(), shown: !!e.offsetParent } : null })()`)
  check('the tabs say Production (where there is no title bar)', JSON.stringify(await tabPill()) === JSON.stringify({ text: 'Production', shown: !mac }), await tabPill())
  check('the title bar’s pill says Production', await evaluate(`document.querySelector('.titlebar-status .titlebar-prod')?.innerText.trim() === 'Production'`), await evaluate(`document.querySelector('.titlebar-status')?.innerText`))
  check('the database’s name is not cut short by the badge', await evaluate(`(() => { const n = ${footer}.querySelector('.sidebar-footer-name'); return n.scrollWidth <= n.clientWidth })()`), await evaluate(`${footer}.querySelector('.sidebar-footer-name').innerText`))
  await shot(`${shots}/2-production.png`)
  // How it looks without a title bar (Ubuntu, Windows), for the screenshots.
  const platform = await evaluate(`document.documentElement.dataset.platform ?? ''`)
  await evaluate(`document.documentElement.dataset.platform = 'linux'`)
  await shot(`${shots}/2b-no-titlebar.png`)
  await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)}`)

  // ----- The check before a dangerous query, on Production: type the table's name -----
  const pane = `[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)`
  const dlg = `document.querySelector('.danger-check')`
  const runBtn = `${dlg}?.querySelector('.danger-run')`
  const runSql = async (text) => { await click(`${pane}.querySelector('.cm-content')`); await key('a', MOD); await type(text); await key('Escape'); await key('Enter', MOD) }
  await click(`${pane}.querySelector('.sql-toggle')`)
  await waitFor(`!!${pane}.querySelector('.cm-content')`)
  await runSql(`UPDATE spydb_ui_er.customers SET full_name = 'x'`)
  check('an UPDATE with no WHERE asks first, the count first', await waitFor(`${dlg}?.querySelector('.danger-title')?.innerText.startsWith('This changes all ' + (500).toLocaleString() + ' rows')`, 10000),
    await evaluate(`${dlg}?.innerText`))
  check('…on Production, Run waits for the table’s name', await evaluate(`${runBtn}.disabled && !!${dlg}.querySelector('.danger-type .prod-badge') && document.activeElement === ${dlg}.querySelector('.danger-type-input')`), await evaluate(`${dlg}.innerText`))
  await type('custom')
  check('…a name half typed keeps Run off, and is not red', await waitFor(`${runBtn}.disabled && ${dlg}.querySelector('.danger-type-input').getAttribute('aria-invalid') === 'false'`), null)
  await type('x')
  check('…a wrong letter turns it red', await waitFor(`${runBtn}.disabled && ${dlg}.querySelector('.danger-type-input').getAttribute('aria-invalid') === 'true'`), null)
  await shot(`${shots}/5-danger-production.png`)
  await key('Backspace')
  await type('ers')
  check('…the right name turns Run on', await waitFor(`!${runBtn}.disabled`), null)
  await shot(`${shots}/5b-danger-typed.png`)
  const darkTheme = await evaluate(`document.documentElement.dataset.theme ?? ''`)
  await evaluate(`document.documentElement.dataset.theme = 'light'`)
  await new Promise((r) => setTimeout(r, 400)) // the buttons' colour transition
  await shot(`${shots}/5c-danger-light.png`)
  await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(darkTheme)}`)
  await evaluate(`document.documentElement.dataset.platform = 'linux'`)
  await new Promise((r) => setTimeout(r, 400))
  await shot(`${shots}/5d-danger-no-titlebar.png`)
  await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)}`)
  await key('Escape')
  check('Esc cancels: nothing ran', await waitFor(`!${dlg} && !${pane}.querySelector('.tab-notice.ok')`), await evaluate(`${pane}.querySelector('.tab-notice')?.innerText`))
  await runSql(`SELECT count(*) FROM spydb_ui_er.customers WHERE full_name = 'x'`)
  check('a query with a WHERE runs at once', await waitFor(`!${dlg} && ${pane}.querySelector('.tab-notice')?.innerText.startsWith('Query results')`, 10000), await evaluate(`${pane}.querySelector('.tab-notice')?.innerText`))
  await runSql(`DELETE FROM spydb_ui_er.lone; DROP TABLE spydb_ui_er.profiles`)
  check('two dangerous statements: a list, one line each', await waitFor(`${dlg}?.querySelectorAll('.danger-list li').length === 2 && ${dlg}.querySelector('.danger-title').innerText.startsWith('This changes 0 rows in 2 tables')`, 10000),
    await evaluate(`${dlg}?.innerText`))
  await shot(`${shots}/5e-danger-list.png`)
  await click(`[...${dlg}.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Cancel')`)
  check('Cancel closes it', await waitFor(`!${dlg}`), null)
  await click(`${pane}.querySelector('.sql-toggle')`)

  // ----- Changed from the sidebar's mark button -----
  await click(`${footer}.querySelector('.mark-button')`)
  check('the mark button opens the picker', await waitFor(`!!document.querySelector('.mark-pop') && ${swatch('Blue')}?.getAttribute('aria-checked') === 'true'`), null)
  await shot(`${shots}/3-popover.png`)
  // The same on the light theme, for the screenshots.
  const theme = await evaluate(`document.documentElement.dataset.theme ?? ''`)
  await evaluate(`document.documentElement.dataset.theme = 'light'`)
  await shot(`${shots}/3b-light.png`)
  await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
  await click(swatch('Teal'))
  await click(`${picker}.querySelector('.mark-prod')`)
  check('Teal, not Production: the app follows at once', await waitFor(`${app}.style.getPropertyValue('--mark') === '#14b8a6' && !${app}.classList.contains('production')`), [await markVar(), await evaluate(`${app}.className`)])
  check('…no Production pill in the sidebar, the tabs or the title bar', await evaluate(`!${footer}.querySelector('.prod-badge') && !document.querySelector('.tabbar-end') && !document.querySelector('.titlebar-prod')`), await tabPill())
  check('the rail’s dot is teal', (await railDot()) === TEAL, await railDot())
  await p.key('Escape')
  check('Esc closes the picker', await waitFor(`!document.querySelector('.mark-pop')`), null)

  // Not Production: the check still asks, with no name to type; Run anyway runs it.
  await click(`${pane}.querySelector('.sql-toggle')`)
  await runSql(`UPDATE spydb_ui_er.customers SET full_name = 'x'`)
  check('not Production: it asks, with no name to type', await waitFor(`!!${dlg} && !${dlg}.querySelector('.danger-type') && !${runBtn}.disabled`, 10000), await evaluate(`${dlg}?.innerText`))
  check('…and Cancel has the focus', await evaluate(`document.activeElement?.innerText.trim() === 'Cancel'`), await evaluate(`document.activeElement?.outerHTML.slice(0, 120)`))
  await shot(`${shots}/5f-danger-plain.png`)
  await click(runBtn)
  // Postgres shows the rows an UPDATE changed: all 500, each with the new name.
  check('Run anyway runs it', await waitFor(`!${dlg} && ${pane}.querySelector('.statement .grid-status')?.innerText.startsWith((500).toLocaleString() + ' rows')`, 10000),
    await evaluate(`[!!${dlg}, ${pane}.querySelector('.tab-notice')?.innerText, ${pane}.querySelector('.statement .grid-status')?.innerText]`))
  await click(`${pane}.querySelector('.sql-toggle')`)

  // ----- Disconnected: the saved connection shows its mark -----
  await click(`${footer}.querySelector('[aria-label="Disconnect"]')`)
  check('the saved connection has a teal dot', await waitFor(`!!(${savedItem}) && getComputedStyle(${savedItem}.querySelector('.conn-mark-dot')).backgroundColor === ${JSON.stringify(TEAL)}`, 15000),
    await evaluate(`${savedItem}?.outerHTML.slice(0, 400)`))
  check('…and no Prod tag', await evaluate(`!${savedItem}.querySelector('.prod-badge')`), null)
  check('the app is not marked on the connect screen', await evaluate(`!${app}.classList.contains('marked')`), null)
  await shot(`${shots}/4-saved.png`)

  // No colour, no Production: no mark at all.
  await click(swatch('No colour'))
  check('No colour: the saved connection’s mark goes', await waitFor(`!!(${savedItem}) && !${savedItem}.querySelector('.conn-mark')`), null)
  check('no errors in the page', p.errors.length === 0, p.errors)
}
