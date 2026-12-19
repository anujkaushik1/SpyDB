import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listenForGestures, previewTransform, zoomAround } from '../src/diagram/viewport'

test('preview and full zoom keep the same anchor, including at the limits', () => {
  const v = { x: 10, y: 20, k: 0.5 }
  const next = zoomAround(v, 2, 70, 90)
  assert.deepEqual(next, { x: -50, y: -50, k: 1 })
  assert.equal(previewTransform(v, next), 'translate3d(-70px, -90px, 0) scale(2)')
  for (const factor of [0.001, 1000]) {
    const z = zoomAround(v, factor, 70, 90)
    assert.equal(z.k, factor < 1 ? 0.08 : 2.5)
    assert.ok(Math.abs((70 - z.x) / z.k - 120) < 1e-10)
    assert.ok(Math.abs((90 - z.y) / z.k - 140) < 1e-10)
  }
})

test('WebKit pinch ignores duplicate wheel events and returns to normal panning', (t) => {
  Object.assign(globalThis, { window: new EventTarget() })
  t.after(() => { Reflect.deleteProperty(globalThis, 'window') })
  const el = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 20, top: 30 }) })
  let view = { x: 0, y: 0, k: 1 }
  let ended = 0
  const off = listenForGestures(el as unknown as HTMLElement, (apply) => { view = apply(view) }, () => ended++)
  const fire = (name: string, props = {}) => el.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), { clientX: 120, clientY: 80 }, props))
  fire('gesturestart')
  fire('gesturechange', { scale: 1.25 })
  fire('wheel', { ctrlKey: true, deltaY: -18 })
  fire('gesturechange', { scale: 1.5 })
  fire('gesturechange', { scale: NaN })
  fire('gestureend')
  assert.deepEqual(view, { x: -50, y: -25, k: 1.5 })
  assert.equal(ended, 1)
  fire('wheel', { deltaX: 3, deltaY: 5 })
  assert.deepEqual(view, { x: -53, y: -30, k: 1.5 })
  off()
  assert.equal(fire('wheel', { ctrlKey: true, deltaY: 10 }), true)
  assert.equal(view.k, 1.5)
})
