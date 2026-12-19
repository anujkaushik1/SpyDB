import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { clearFilterHistory, matchingFilters, recentFilters, rememberFilters } from '../src/filterHistory.ts'

const a = { field: 'city', operator: 'contains', value: 'Goa' }
const b = { field: 'amount', operator: 'gt', value: '100', type: 'number' }
const c = { field: 'closed', operator: 'not_exists', value: '' }

beforeEach(() => {
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => data.get(key),
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  } })
})

test('recent conditions retain the field, operator, value and type, newest first', () => {
  rememberFilters('orders', [a, b])
  rememberFilters('orders', [c])
  rememberFilters('orders', [b])
  const rows = recentFilters('orders')
  assert.deepEqual(rows.map(({ at, scope, ...f }) => f), [b, c, a])
  assert.deepEqual(matchingFilters(rows, 'AMOU'), [rows[0]])
  assert.deepEqual(matchingFilters(rows, 'goA'), [rows[2]])
  assert.deepEqual(matchingFilters(rows, 'unknown'), [])
})

test('history and clearing stay local to one table on one connection', () => {
  rememberFilters('dev.shop.orders', [a])
  rememberFilters('prod.shop.orders', [b])
  rememberFilters('dev.shop.users', [c])
  clearFilterHistory('dev.shop.orders')
  assert.equal(recentFilters('dev.shop.orders').length, 0)
  assert.equal(recentFilters('prod.shop.orders')[0].value, '100')
  assert.equal(recentFilters('dev.shop.users')[0].field, 'closed')
})

test('limits retained data and tolerates unavailable storage', () => {
  for (let i = 0; i < 30; i++) rememberFilters('orders', [{ ...a, value: String(i) }])
  rememberFilters('orders', [{ ...a, value: 'a'.repeat(2049) }])
  assert.equal(recentFilters('orders').length, 20)
  assert.equal(recentFilters('orders')[0].value, '29')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw Error('blocked') } })
  rememberFilters('orders', [a])
  assert.deepEqual(recentFilters('orders'), [])
})

test('temporary Files workspaces keep their history out of persistent storage', () => {
  const scope = JSON.stringify(['files|memory#1', 'main', 'sales'])
  rememberFilters(scope, [b])
  assert.equal(recentFilters(scope)[0].field, 'amount')
  assert.equal(localStorage.getItem('spydb.recentFilters.v1'), undefined)
  clearFilterHistory(scope)
  assert.deepEqual(recentFilters(scope), [])
})
