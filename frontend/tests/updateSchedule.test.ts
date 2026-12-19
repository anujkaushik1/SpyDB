import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shouldOffer, watchUpdates } from '../src/updateSchedule'
import type { Status } from '../bindings/github.com/anujkaushik1/SpyDB/updater'

const release = { available: true, required: false, latest: '0.5.3' } as Status

test('Later skips a release only while it remains optional', () => {
  assert.equal(shouldOffer(release, null), true)
  assert.equal(shouldOffer(release, '0.5.3'), false)
  assert.equal(shouldOffer({ ...release, latest: '0.5.4' }, '0.5.3'), true)
  assert.equal(shouldOffer({ ...release, required: true }, '0.5.3'), true)
  assert.equal(shouldOffer({ ...release, available: false }, null), false)
})

test('checks on launch, a five-minute interval, foreground and reconnect without overlap', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1 })
  const win = Object.assign(new EventTarget(), { setInterval, clearInterval })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  Object.assign(globalThis, { window: win, document: doc })
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'document') })
  const calls: Array<ReturnType<typeof Promise.withResolvers<Status>>> = []
  const shown: Status[] = []
  let cancelled = 0
  const stop = watchUpdates(() => {
    const call = Promise.withResolvers<Status>()
    calls.push(call)
    return Object.assign(call.promise, { cancel: () => cancelled++ })
  }, (s) => shown.push(s))
  assert.equal(calls.length, 1)
  win.dispatchEvent(new Event('online'))
  assert.equal(calls.length, 1)
  calls[0].reject(new Error('offline'))
  await Promise.resolve()
  win.dispatchEvent(new Event('online'))
  calls[1].resolve({ ...release, available: false })
  await Promise.resolve()
  win.dispatchEvent(new Event('focus'))
  assert.equal(calls.length, 2)
  t.mock.timers.tick(300_000)
  calls[2].resolve(release)
  await Promise.resolve()
  assert.deepEqual(shown, [release])
  t.mock.timers.tick(61_000)
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls.length, 3)
  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  win.dispatchEvent(new Event('focus'))
  assert.equal(calls.length, 4)
  stop()
  assert.equal(cancelled, 1)
  calls[3].resolve(release)
  await Promise.resolve()
  t.mock.timers.tick(300_000)
  win.dispatchEvent(new Event('online'))
  assert.equal(calls.length, 4)
  assert.equal(shown.length, 1)
})
