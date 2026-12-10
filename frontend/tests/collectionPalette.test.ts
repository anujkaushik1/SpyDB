import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectionTabId, elsewhereMatches, otherDatabases, paletteGroups, paletteNote } from '../src/mongo/collectionPalette'
import { rank } from '../src/tableRank'

const all = [
  { database: 'admin', collections: [{ name: 'system.users', kind: 'collection' }], error: '' },
  { database: 'billing', collections: [{ name: 'orders', kind: 'collection' }, { name: 'refunds', kind: 'collection' }, { name: 'big', kind: 'view' }], error: '' },
  { database: 'shop', collections: [{ name: 'orders', kind: 'collection' }], error: '' },
  { database: 'secret', collections: null, error: 'not authorized on secret' },
]
const shop = [{ name: 'orders', kind: 'collection', count: 120 }, { name: 'people', kind: 'collection', count: 2 }, { name: 'system.views', kind: 'collection' }]

test('⌘P lists the sidebar’s database first, with its counts, then every other database; system.* left out', () => {
  const groups = paletteGroups('shop', shop, all)
  assert.deepEqual(groups.map((g) => g.name), ['shop', 'admin', 'billing'])
  assert.deepEqual(groups.flatMap((g) => (g.tables ?? []).map((t) => `${t.qualifiedName}:${t.kind}:${t.estimatedRows}`)), [
    'shop.orders:table:120', 'shop.people:table:2', 'billing.orders:table:null', 'billing.refunds:table:null', 'billing.big:view:null',
  ])
})

test('before every database is listed: the sidebar’s database only, and the palette says the rest is on its way', () => {
  assert.deepEqual(paletteGroups('shop', shop, null).map((g) => g.name), ['shop'])
  assert.equal(paletteNote(null, true, null), 'Listing the other databases…')
  assert.equal(paletteNote(all, false, null), 'Couldn’t list secret')
  assert.equal(paletteNote(all.slice(0, 3), false, null), '')
  assert.equal(paletteNote(null, false, 'Not connected.'), 'Only this database: Not connected.')
  const refused = ['a', 'b', 'c', 'd', 'e'].map((d) => ({ database: d, collections: null, error: 'no' }))
  assert.equal(paletteNote(refused, false, null), 'Couldn’t list a, b, c and 2 more')
})

test('ranking: the best match first; among equal ones the sidebar’s database; "billing.ord" finds billing’s', () => {
  const tables = paletteGroups('shop', shop, all).flatMap((g) => g.tables ?? [])
  assert.deepEqual(rank(tables, 'orders', 'shop').map((t) => t.qualifiedName), ['shop.orders', 'billing.orders'])
  assert.deepEqual(rank(tables, 'ord', 'billing').map((t) => t.qualifiedName), ['billing.orders', 'shop.orders'])
  assert.deepEqual(rank(tables, 'billing.ord', 'shop').map((t) => t.qualifiedName), ['billing.orders'])
  assert.deepEqual(rank(tables, 'refu', 'shop').map((t) => t.qualifiedName), ['billing.refunds'])
  assert.equal(rank(tables, '', 'shop')[0].schema, 'shop')
})

test('a collection tab’s id has its database: orders of two databases are two tabs', () => {
  assert.notEqual(collectionTabId('w', 'shop', 'orders'), collectionTabId('w', 'billing', 'orders'))
  assert.equal(collectionTabId('w', 'shop', 'a.b'), 'w|collection:shop.a.b')
})

test('the sidebar filter’s other databases: name starts with the query first, then has it, then "database.name"; none without a query', () => {
  const others = otherDatabases('shop', all)
  assert.deepEqual(others.map((d) => d.database), ['admin', 'billing'])
  assert.deepEqual(others[0].collections, []) // admin's system.users isn't offered
  const more = [...others, { database: 'archive', collections: [{ name: 'old_orders', kind: 'collection' }, { name: 'orders', kind: 'collection' }] }]
  assert.deepEqual(elsewhereMatches(more, 'ord').map((h) => `${h.database}.${h.name}`), ['archive.orders', 'billing.orders', 'archive.old_orders'])
  assert.deepEqual(elsewhereMatches(more, 'billing.').map((h) => `${h.database}.${h.name}`), ['billing.big', 'billing.orders', 'billing.refunds'])
  assert.deepEqual(elsewhereMatches(more, '  '), [])
  assert.equal(elsewhereMatches(more, 'o', 2).length, 2)
})
