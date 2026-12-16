import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { fromStored, highestNumber, storedTables, toStored, type RestoreContext, type StoredTable, type TabState } from '../src/session'
import type { Tab } from '../src/TabBar'

const ws = 'app@localhost:5432/shop'
const info = (schema: string, name: string, kind = 'table'): TableInfo =>
  ({ schema, name, kind, qualifiedName: schema ? `${schema}.${name}` : name, estimatedRows: 10 })
const orders = info('public', 'orders')
const users = info('public', 'users')
const audit = info('logs', 'audit', 'view')

// A connection whose tables are `tables`, with ids and numbers that count up.
function context(tables: TableInfo[], engine: RestoreContext['engine'] = 'postgres'): RestoreContext {
  let q = 10, seq = 100, preset = 500
  return {
    workspace: ws, engine,
    findTable: (t: StoredTable) => tables.find((x) => x.schema === t.schema && x.name === t.name) ?? null,
    config: { host: 'localhost', port: 5432, user: 'app', password: 'never kept', database: 'shop' },
    nextQueryId: () => `query-${++q}`,
    nextSeq: () => ++seq,
    nextPresetSeq: () => ++preset,
  }
}

// The stored form as it goes to disk and comes back (JSON both ways).
const roundTrip = (tabs: Tab[], activeId: string, state: Record<string, TabState>, ctx: RestoreContext) =>
  fromStored(JSON.parse(JSON.stringify(toStored(tabs, activeId, state))), ctx)

// What a tab shows, without the ids and preset numbers that are new after a restart.
const shape = (t: Tab) => {
  const { id, workspace, ...rest } = t as Tab & { preset?: { seq: number } }
  if ('preset' in rest && rest.preset) return { ...rest, preset: { ...rest.preset, seq: 0 } }
  return rest
}

test('every SQL tab kind comes back as it was', () => {
  const tabs: Tab[] = [
    { id: `${ws}|table:public.orders`, workspace: ws, kind: 'table', engine: 'postgres', title: 'orders', table: orders },
    { id: `${ws}|table:public.orders#3`, workspace: ws, kind: 'table', engine: 'postgres', title: 'orders', table: orders, preset: { filters: [{ column: 'id', operator: 'eq', value: '1' }], seq: 4 } },
    { id: 'query-2', workspace: ws, kind: 'query', engine: 'postgres', title: 'Query 2', initialSql: 'SELECT 1' },
    { id: 'query-5', workspace: ws, kind: 'query', engine: 'postgres', title: 'Monthly totals', savedQueryId: 'q1', initialSql: 'SELECT old' },
    { id: `${ws}|compare#7`, workspace: ws, kind: 'compare', engine: 'postgres', title: 'orders ⇄ audit', left: orders, right: audit },
    { id: `${ws}|connections`, workspace: ws, kind: 'connections', title: 'Connections', config: { host: 'localhost', port: 5432, user: 'app', password: '', database: 'shop' } },
  ]
  const state: Record<string, TabState> = {
    [tabs[0].id]: { filters: [{ column: 'total', operator: 'gte', value: '100' }], sort: { column: 'total', desc: true }, hidden: ['note'] },
    'query-5': { sql: 'SELECT new -- not saved yet' },
  }
  const back = roundTrip(tabs, 'query-5', state, context([orders, users, audit]))
  assert.deepEqual(back.leftOut, [])
  assert.deepEqual(back.tabs.map(shape), [
    { kind: 'table', engine: 'postgres', title: 'orders', table: orders, preset: { filters: [{ column: 'total', operator: 'gte', value: '100' }], sort: { column: 'total', desc: true }, hidden: ['note'], seq: 0 } },
    { kind: 'table', engine: 'postgres', title: 'orders', table: orders, preset: { filters: [{ column: 'id', operator: 'eq', value: '1' }], sort: null, hidden: [], seq: 0 } },
    { kind: 'query', engine: 'postgres', title: 'Query 2', initialSql: 'SELECT 1' },
    { kind: 'query', engine: 'postgres', title: 'Monthly totals', savedQueryId: 'q1', initialSql: 'SELECT new -- not saved yet' },
    { kind: 'compare', engine: 'postgres', title: 'orders ⇄ audit', left: orders, right: audit },
    { kind: 'connections', title: 'Connections', config: { host: 'localhost', port: 5432, user: 'app', password: '', database: 'shop' } },
  ])
  assert.equal(back.activeId, back.tabs[3].id, 'the active tab is active again')
  assert.deepEqual(back.tabs.map((t) => t.id), [`${ws}|table:public.orders`, `${ws}|table:public.orders#101`, 'query-11', 'query-12', `${ws}|compare#102`, `${ws}|connections`], 'ids of their own; the second orders tab apart from the first')
  assert.ok(back.tabs.every((t) => t.workspace === ws))
  assert.deepEqual(back.state['query-12'], { sql: 'SELECT new -- not saved yet' }, 'the text, for Duplicate and the next save')
  assert.deepEqual(back.state[`${ws}|table:public.orders`]?.sort, { column: 'total', desc: true })
  // The stored form again is the same: a second restart changes nothing.
  assert.deepEqual(toStored(back.tabs, back.activeId, back.state), toStored(tabs, 'query-5', state))
})

test('every DynamoDB tab kind comes back as it was', () => {
  const dy = (name: string) => info('', name)
  const tabs: Tab[] = [
    { id: `${ws}|dynamo:orders`, workspace: ws, kind: 'dynamo-table', title: 'orders', table: 'orders' },
    { id: 'query-1', workspace: ws, kind: 'dynamo-query', title: 'PartiQL 1', initialStatement: 'SELECT * FROM "orders"' },
    { id: `${ws}|compare#2`, workspace: ws, kind: 'compare', engine: 'dynamo', title: 'orders ⇄ events', left: dy('orders'), right: dy('events') },
  ]
  const back = roundTrip(tabs, `${ws}|dynamo:orders`, { 'query-1': { sql: 'SELECT 2' } }, context([dy('orders'), dy('events')], 'dynamo'))
  assert.deepEqual(back.tabs.map(shape), [
    { kind: 'dynamo-table', title: 'orders', table: 'orders' },
    { kind: 'dynamo-query', title: 'PartiQL 1', initialStatement: 'SELECT 2' },
    { kind: 'compare', engine: 'dynamo', title: 'orders ⇄ events', left: dy('orders'), right: dy('events') },
  ])
  assert.equal(back.activeId, `${ws}|dynamo:orders`)
})

test('a ClickHouse tab keeps its engine', () => {
  const tabs: Tab[] = [{ id: 'query-1', workspace: ws, kind: 'query', engine: 'clickhouse', title: 'Query 1', initialSql: 'SELECT 1' }]
  const back = roundTrip(tabs, 'query-1', {}, context([], 'clickhouse'))
  assert.equal(back.tabs[0].kind === 'query' && back.tabs[0].engine, 'clickhouse')
})

test('a table gone since is left out and named; the others come back', () => {
  const tabs: Tab[] = [
    { id: 'a', workspace: ws, kind: 'table', engine: 'postgres', title: 'orders', table: orders },
    { id: 'b', workspace: ws, kind: 'table', engine: 'postgres', title: 'users', table: users },
    { id: 'c', workspace: ws, kind: 'compare', engine: 'postgres', title: 'users ⇄ orders', left: users, right: orders },
    { id: 'd', workspace: ws, kind: 'query', engine: 'postgres', title: 'Query 1', initialSql: 'SELECT 1' },
  ]
  const back = roundTrip(tabs, 'b', {}, context([orders]))
  assert.deepEqual(back.tabs.map((t) => t.kind), ['table', 'query'])
  assert.deepEqual(back.leftOut, ['public.users'], 'named once, though two tabs showed it')
  assert.equal(back.activeId, back.tabs[0].id, 'the active tab left out: the first one shows')
  const dyBack = fromStored({ tabs: [{ kind: 'dynamo-table', table: 'gone' }], active: 0 }, context([], 'dynamo'))
  assert.deepEqual([dyBack.tabs.length, dyBack.leftOut], [0, ['gone']])
})

test('storedTables lists the tables to look for', () => {
  const raw = { tabs: [
    { kind: 'table', table: { schema: 'public', name: 'orders' } },
    { kind: 'compare', left: { schema: 'public', name: 'a' }, right: { schema: 'x', name: 'b' } },
    { kind: 'dynamo-table', table: 'events' },
    { kind: 'query', sql: 'SELECT 1' },
    { kind: 'table', table: 'broken' },
  ], active: 0 }
  assert.deepEqual(storedTables(raw), [{ schema: 'public', name: 'orders' }, { schema: 'public', name: 'a' }, { schema: 'x', name: 'b' }, { schema: '', name: 'events' }])
  assert.deepEqual(storedTables('nonsense'), [])
})

test('broken files and unknown kinds are left out, never thrown', () => {
  const ctx = context([orders])
  for (const raw of [null, undefined, 42, 'text', [], {}, { tabs: 'no' }, { tabs: [null, 1, 'x', []] }]) {
    const back = fromStored(raw, ctx)
    assert.deepEqual([back.tabs, back.activeId, back.leftOut], [[], '', []], JSON.stringify(raw))
  }
  const back = fromStored({ tabs: [
    { kind: 'spreadsheet', title: 'from a later SpyDB' },
    { kind: 'table' },
    { kind: 'table', table: { schema: 'public' } },
    { kind: 'query', sql: 'SELECT 1' }, // no title
    { kind: 'query', title: 'Query 3', sql: 42 },
    { kind: 'table', table: { schema: 'public', name: 'orders' }, filters: [{ column: 'id', operator: 'eq', value: 7 }, 'bad', { operator: 'eq' }], sort: { column: '' }, hidden: ['a', 3] },
    { kind: 'dynamo-table', table: 'orders' }, // another engine's tab
    { kind: 'compare', engine: 'dynamo', left: { name: 'orders' }, right: { name: 'orders' } },
  ], active: 99 }, ctx)
  assert.deepEqual(back.tabs.map(shape), [
    { kind: 'query', engine: 'postgres', title: 'Query 3', initialSql: '' },
    { kind: 'table', engine: 'postgres', title: 'orders', table: orders, preset: { filters: [{ column: 'id', operator: 'eq', value: '' }], sort: null, hidden: ['a'], seq: 0 } },
  ])
  assert.equal(back.activeId, back.tabs[0].id, 'an active index past the end: the first tab')
  assert.deepEqual(back.leftOut, [])
})

test('a Connections tab never keeps a password, and only comes back for Postgres', () => {
  const back = fromStored({ tabs: [{ kind: 'connections' }], active: 0 }, context([]))
  assert.equal(back.tabs[0].kind === 'connections' && back.tabs[0].config.password, '')
  assert.equal(fromStored({ tabs: [{ kind: 'connections' }], active: 0 }, context([], 'clickhouse')).tabs.length, 0)
  const stored = JSON.stringify(toStored(back.tabs, '', {}))
  assert.ok(!stored.includes('never kept'), stored)
})

test('the highest query number in the titles', () => {
  const q = (title: string, kind: 'query' | 'dynamo-query' = 'query'): Tab =>
    (kind === 'query' ? { id: title, workspace: ws, kind, engine: 'postgres', title } : { id: title, workspace: ws, kind, title })
  assert.equal(highestNumber([q('Query 2'), q('PartiQL 9', 'dynamo-query'), q('Query 4 (copy)'), q('Monthly'), q('Query 12x')]), 9)
  assert.equal(highestNumber([]), 0)
})

test('an ER diagram tab comes back with its schemas, level and moved tables; bad values are dropped', () => {
  const tabs: Tab[] = [
    { id: `${ws}|diagram`, workspace: ws, kind: 'diagram', title: 'ER · public', schemas: ['public'] },
  ]
  const state: Record<string, TabState> = {
    [`${ws}|diagram`]: { diagram: { schemas: ['public', 'logs'], level: 'keys', moved: { 'public.orders': { x: 120, y: -40 } } } },
  }
  const back = roundTrip(tabs, tabs[0].id, state, context([orders]))
  assert.deepEqual(back.tabs.map(shape), [
    { kind: 'diagram', title: 'ER · public, logs', schemas: ['public', 'logs'], level: 'keys', moved: { 'public.orders': { x: 120, y: -40 } } },
  ])
  assert.deepEqual(back.state[back.tabs[0].id]?.diagram, { schemas: ['public', 'logs'], level: 'keys', moved: { 'public.orders': { x: 120, y: -40 } } })

  // Written by hand or by an older SpyDB: a level it doesn't know, a point that isn't one.
  const odd = fromStored({ tabs: [{ kind: 'diagram', schemas: ['public', 7, ''], level: 'huge', moved: { a: { x: 1, y: 2 }, b: { x: 'no', y: 1 }, c: null, d: { x: Infinity, y: 0 } } }], active: 0 }, context([]))
  assert.deepEqual(odd.tabs.map(shape), [{ kind: 'diagram', title: 'ER · public', schemas: ['public'], level: 'all', moved: { a: { x: 1, y: 2 } } }])
  // Not for other databases, and not without a schema.
  assert.equal(fromStored({ tabs: [{ kind: 'diagram', schemas: ['public'] }], active: 0 }, context([], 'dynamo')).tabs.length, 0)
  assert.equal(fromStored({ tabs: [{ kind: 'diagram', schemas: [] }], active: 0 }, context([])).tabs.length, 0)
})
