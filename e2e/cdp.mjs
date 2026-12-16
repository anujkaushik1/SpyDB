// Drives SpyDB's page in headless Chrome over CDP (Chrome's remote-control
// protocol): clicks, typing and keys as real input events, plus checks.
// Shared by the end-to-end tests (see run.mjs).
import { writeFileSync } from 'node:fs'

// fresh: a new page of its own (a second app in the same Chrome), not the first one.
export async function open(debugPort, appUrl, { width = 1280, height = 860, fresh = false } = {}) {
  // Chrome can take a while to answer on a busy machine (a GitHub runner): up to 60 s.
  let targets
  for (let i = 0; i < 200 && !targets?.some((t) => t.type === 'page'); i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json() } catch { /* not up yet */ }
    if (!targets?.some((t) => t.type === 'page')) await sleep(300)
  }
  const page = fresh ? await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
    : targets?.find((t) => t.type === 'page')
  if (!page) throw new Error(`Chrome didn't answer on its debugging port ${debugPort} within 60 s`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  let nextId = 0
  const pending = new Map()
  const errors = []
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  })
  const send = (method, params = {}) => new Promise((res) => { const id = ++nextId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.result?.exceptionDetails) throw new Error(`${expression}: ${r.result.exceptionDetails.exception?.description}`)
    return r.result?.result?.value
  }
  const center = (js) => evaluate(`(() => { const el = (${js}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  const mouse = async (js, { button = 'left', count = 1, modifiers = 0 } = {}) => {
    const r = await center(js)
    if (!r) throw new Error('not found: ' + js)
    for (let c = 1; c <= count; c++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button, buttons: button === 'right' ? 2 : 1, clickCount: c, modifiers })
      }
    }
    await sleep(250)
  }
  const KEYS = {
    Enter: ['Enter', 13, '\r'], Escape: ['Escape', 27], Tab: ['Tab', 9], Backspace: ['Backspace', 8], ArrowDown: ['ArrowDown', 40], ArrowUp: ['ArrowUp', 38],
    ',': ['Comma', 188], '/': ['Slash', 191],
  }
  // key('s', META) / key('Enter') …; modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift.
  const key = async (k, modifiers = 0) => {
    const [code, vk, text] = KEYS[k] ?? [`Key${k.toUpperCase()}`, k.toUpperCase().charCodeAt(0)]
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text && !modifiers ? { text } : {}) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers })
    await sleep(250)
  }
  const type = async (text) => { await send('Input.insertText', { text }); await sleep(150) }
  const waitFor = async (js, ms = 10000) => { for (let t = 0; t < ms; t += 150) { if (await evaluate(`!!(${js})`)) return true; await sleep(150) } return false }
  const shot = async (path) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(path, Buffer.from(r.result.data, 'base64')) }
  await send('Page.enable'); await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: appUrl })
  // The app's first paint can take a few seconds on a busy runner (a fixed 1.5 s once left
  // Windows clicking an empty page): wait for its engine rail, up to 30 s, then let it settle.
  let painted = false
  for (let i = 0; i < 200 && !painted; i++) {
    painted = await evaluate(`!!document.querySelector('.rail-engine')`).catch(() => false)
    if (!painted) await sleep(150)
  }
  if (!painted) throw new Error(`the app didn't paint within 30 s at ${appUrl}`)
  await sleep(300)
  // drag(fromJs, toJs): press on one element, move to another in steps, let go (selecting cells, moving tabs).
  // dx/dy shift the drop point from the destination's centre (a tab's left half, say). Both elements are
  // kept on screen together: scrolling the one would move the other.
  const drag = async (fromJs, toJs, { dx = 0, dy = 0 } = {}) => {
    const place = (js) => evaluate(`(() => { const el = (${js}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, on: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth } })()`)
    let a = await center(fromJs), b = await place(toJs)
    if (!a || !b) throw new Error('not found: ' + (a ? toJs : fromJs))
    if (!b.on) { b = await center(toJs); a = await place(fromJs) }
    b = { x: b.x + dx, y: b.y + dy }
    const steps = Math.max(8, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 20))
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1 })
    for (let i = 1; i <= steps; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps, button: 'left', buttons: 1 })
      await sleep(30)
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 1, clickCount: 1 })
    await sleep(250)
  }
  // setFiles(selector, paths): files picked in a file input, as a person picks them in the file dialog
  // (the input gets its change event).
  const setFiles = async (selector, files) => {
    const doc = await send('DOM.getDocument', { depth: 0 })
    const found = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector })
    if (!found.result?.nodeId) throw new Error('not found: ' + selector)
    const set = await send('DOM.setFileInputFiles', { nodeId: found.result.nodeId, files })
    if (set.error) throw new Error(`${selector}: ${set.error.message}`)
    await sleep(250)
  }
  // clickWith(js, SHIFT) / clickWith(js, MOD): a click holding a modifier, as for selecting several rows.
  return { send, evaluate, click: (js) => mouse(js), clickWith: (js, modifiers) => mouse(js, { modifiers }), drag, dblclick: (js) => mouse(js, { count: 2 }), rightClick: (js) => mouse(js, { button: 'right' }), key, type, waitFor, shot, setFiles, errors, close: () => ws.close() }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Run in the page, keeps what the app copies in window.__copied instead of the clipboard: the app copies
// through Wails (a POST to /wails/runtime, object 1 Clipboard, method 0 SetText), or the browser's
// clipboard where Wails can't; the test machine's clipboard is left alone.
export const CAPTURE_COPIES = `(() => {
  const realFetch = window.fetch
  const isCopy = (text) => { try { const b = JSON.parse(text); if (b.object === 1 && b.method === 0) { window.__copied = b.args?.text; return true } } catch {} return false }
  // A large call (a long value copied, a delete of rows with big values) comes in pieces (the runtime's
  // sendChunked): they are kept until the last one; a copy is caught whole, anything else goes on in order.
  const chunks = new Map()
  window.fetch = async (url, opts) => {
    if (opts?.method === 'POST' && String(url).endsWith('/wails/runtime')) {
      const h = opts.headers ?? {}
      const id = h['x-wails-chunk-id']
      if (id) {
        const list = chunks.get(id) ?? []
        list.push(opts)
        chunks.set(id, list)
        if (Number(h['x-wails-chunk-index']) < Number(h['x-wails-chunk-total']) - 1) return new Response('', { status: 200 })
        chunks.delete(id)
        const all = new Uint8Array(list.reduce((n, o) => n + o.body.byteLength, 0))
        let at = 0
        for (const o of list) { all.set(o.body, at); at += o.body.byteLength }
        if (isCopy(new TextDecoder().decode(all))) return new Response('', { status: 200 })
        let last
        for (const o of list) last = await realFetch(url, o)
        return last
      }
      if (typeof opts.body === 'string' && isCopy(opts.body)) return new Response('', { status: 200 })
    }
    return realFetch(url, opts)
  }
  Clipboard.prototype.writeText = async (t) => { window.__copied = t }
})()`
export const META = 4, CTRL = 2, SHIFT = 8
// ⌘ on a Mac, Ctrl elsewhere: what SpyDB's and the editors' shortcuts use.
export const MOD = process.platform === 'darwin' ? META : CTRL

let failed = 0
let lastCheck = Date.now()
export function check(name, ok, got) {
  // A step that took long (since the check before) says how long: where a test's time goes.
  const took = Date.now() - lastCheck
  lastCheck = Date.now()
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — got: ${JSON.stringify(got)}`}${took > 8000 ? `  (${Math.round(took / 1000)} s)` : ''}`)
  if (!ok) failed++
  return ok
}
export const failures = () => failed
