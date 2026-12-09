// Find a value in every table, end to end, for each engine: ⇧⌘F / Ctrl+Shift+F
// (and the sidebar's button), the value found in exactly the tables and
// columns the database itself says, a part match, a click that opens the
// table filtered to those rows, Search anyway on a big table, Stop, and
// nothing written. Each suite (postgres.mjs, clickhouse.mjs, dynamo.mjs)
// calls its engine's check while connected; the tables here are made and
// dropped here, with a value no other table holds.
import { check, MOD, SHIFT, sleep } from './cdp.mjs'
import { CH } from './clickhouse-local.mjs'
import { ddb, scanItems, snapshot as ddbSnapshot } from './dynamo-local.mjs'

// A value made for this run: a PAN-like text no other table holds.
const madeValue = () => `QXPZE${String(Date.now()).slice(-4)}K`

// The dialog, as the page shows it.
const dialog = `document.querySelector('.value-search')`
const hitsJs = `[...document.querySelectorAll('.value-search-hit')].map((li) => li.dataset.table + '.' + li.dataset.column + ' ' + li.dataset.count).sort().join(',')`
const buttonIn = (text) => `[...document.querySelectorAll('.value-search button')].find((b) => b.innerText.trim() === '${text}')`
const skipOf = (table) => `[...document.querySelectorAll('.value-search-skip')].find((li) => li.dataset.table === '${table}')`
const idle = `!!${buttonIn('Search')} && !document.querySelector('.value-search-progress')?.innerText.includes(' of ')`

function helpers(p) {
  const { evaluate, click, key, waitFor } = p
  const setValue = (value) => evaluate(`(() => { const el = document.querySelector('.value-search input[aria-label="Value to find"]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const setPart = (on) => evaluate(`(() => { const box = [...document.querySelectorAll('.value-search label')].find((l) => l.innerText.includes('Match part of the text'))?.querySelector('input'); if (!box) return false; if (box.checked !== ${on}) box.click(); return true })()`)
  const search = async (value) => {
    await setValue(value)
    await click(buttonIn('Search'))
    return waitFor(`${idle} && document.querySelector('.value-search-progress')?.innerText.includes('tables')`, 30000)
  }
  const hits = () => evaluate(hitsJs)
  const openDialog = async () => { await key('f', MOD | SHIFT); return waitFor(`!!${dialog}`) }
  return { setValue, setPart, search, hits, openDialog }
}

// ===================================================================== Postgres
export async function findValuePostgres(p, { sql, shots }) {
  const { evaluate, click, key, waitFor, shot } = p
  const { setPart, search, hits, openDialog } = helpers(p)
  const V = madeValue()
  const part = V.slice(2, 8)
  sql(`DROP VIEW IF EXISTS spydb_find_slow; DROP TABLE IF EXISTS spydb_find_people, spydb_find_orders, spydb_find_big;
    CREATE TABLE spydb_find_people (id int PRIMARY KEY, pan text, alt_pan varchar(20), uid uuid, note text, n int);
    CREATE TABLE spydb_find_orders (id int PRIMARY KEY, customer_pan text, ref text);
    INSERT INTO spydb_find_people VALUES (1, '${V}', '${V}', gen_random_uuid(), 'x', 1), (2, '${V}', 'other', NULL, 'it says ${V} here', 2), (3, 'zz', 'zz', NULL, NULL, 3);
    INSERT INTO spydb_find_orders VALUES (1, '${V}', 'r1'), (2, 'yy', 'r2');
    CREATE TABLE spydb_find_big (id int PRIMARY KEY, code text);
    INSERT INTO spydb_find_big SELECT i, 'C' || i FROM generate_series(1, 250000) i;
    INSERT INTO spydb_find_big VALUES (250001, '${V}');
    CREATE VIEW spydb_find_slow AS SELECT p.pan FROM spydb_find_people p CROSS JOIN pg_sleep(20);
    ANALYZE spydb_find_people; ANALYZE spydb_find_orders; ANALYZE spydb_find_big`)
  // What Postgres itself says: every column of every table in public whose text is the value (or holds it).
  const truth = (op, pattern) => sql(`SELECT coalesce(string_agg(t || '.' || c || ' ' || n, ',' ORDER BY t || '.' || c || ' ' || n), '') FROM (
    SELECT c.table_name AS t, c.column_name AS c, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I WHERE %I::text ${op} %L', c.table_name, c.column_name, '${pattern}'), false, true, '')))[1]::text::int AS n
    FROM information_schema.columns c JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema = 'public' AND tb.table_type = 'BASE TABLE') x WHERE n > 0`)
  // Every row of every table in public, hashed: nothing may change.
  const fingerprint = () => sql(`SELECT string_agg(c.relname || ':' || (xpath('/row/h/text()', query_to_xml(format('SELECT md5(coalesce(string_agg(t::text, %L ORDER BY t::text), %L)) AS h FROM public.%I t', ',', '', c.relname), false, true, '')))[1]::text, ' ' ORDER BY c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'`)
  const before = fingerprint()

  // The sidebar's button opens it; Esc closes it.
  await click(`document.querySelector('.sidebar .sidebar-find-value')`)
  check('find a value: the sidebar’s button opens the dialog, its box focused', await waitFor(`!!${dialog} && document.activeElement?.getAttribute('aria-label') === 'Value to find'`), null)
  await key('Escape')
  check('find a value: Esc closes it', await waitFor(`!${dialog}`), null)
  check('find a value: ⇧⌘F / Ctrl+Shift+F opens it again', await openDialog(), null)

  // Exact: two tables, three columns, as Postgres says; the big table's column has no index.
  const exact = truth('=', V)
  check('find a value: the search ends', await search(V), await evaluate(`document.querySelector('.value-search-progress')?.innerText`))
  const bigTruth = exact.split(',').filter((h) => h.startsWith('spydb_find_big.')).join(',')
  const notBig = exact.split(',').filter((h) => !h.startsWith('spydb_find_big.')).join(',')
  check(`find a value: found in exactly ${notBig}, as Postgres says (two tables, three columns)`, (await hits()) === notBig && notBig === `spydb_find_orders.customer_pan 1,spydb_find_people.alt_pan 1,spydb_find_people.pan 2`, [await hits(), exact])
  check('find a value: the 250,000-row table is listed as skipped, with no index on code', await waitFor(`${skipOf('spydb_find_big')}?.innerText.includes('~250k rows, no index on code') && !!${skipOf('spydb_find_big')}.querySelector('button')`),
    await evaluate(`${skipOf('spydb_find_big')}?.innerText`))
  check('find a value: the view is skipped too (searching it runs its query)', await evaluate(`!!${skipOf('spydb_find_slow')}?.innerText.includes('a view')`), await evaluate(`${skipOf('spydb_find_slow')}?.innerText`))
  await click(`${skipOf('spydb_find_big')}.querySelector('button')`)
  check(`find a value: Search anyway finds it in the big table too (${bigTruth})`, await waitFor(`!${skipOf('spydb_find_big')}`, 15000) && (await hits()) === exact, [await hits(), exact])
  await shot(`${shots}/find-value.png`)

  // A click opens the table, filtered to the rows that hold the value.
  await click(`[...document.querySelectorAll('.value-search-hit')].find((li) => li.dataset.table === 'spydb_find_people' && li.dataset.column === 'pan')`)
  const shownIds = `[...([...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.rows-pane .grid-wrap tbody tr') ?? [])].map((tr) => tr.querySelector('td[data-col="0"]')?.innerText).sort().join(',')`
  const panIds = sql(`SELECT string_agg(id::text, ',' ORDER BY id::text) FROM spydb_find_people WHERE pan = '${V}'`)
  check(`find a value: a click opens spydb_find_people filtered on pan = the value: rows ${panIds}`, await waitFor(`!${dialog} && document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_find_people' && (${shownIds}) === '${panIds}'`, 15000),
    [await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`), await evaluate(shownIds)])
  check('find a value: its filter bar shows pan = the value', await evaluate(`(() => { const row = [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden).querySelector('.filter-bar .filter-row'); return row.querySelector('.field-picker-btn').dataset.value === 'pan' && row.querySelector('select[aria-label="Filter operator"]').value === 'eq' && row.querySelector('.filter-value').value === '${V}' })()`), null)

  // Opened again, the results are still there. A part match, then its click: "contains".
  await openDialog()
  check('find a value: opened again, the last results are still there', (await hits()) === exact, await hits())
  await setPart(true)
  const partTruth = truth('ILIKE', `%${part}%`).split(',').filter((h) => !h.startsWith('spydb_find_big.')).join(',')
  await search(part)
  check(`find a value: a part match (“${part}”, any case) finds ${partTruth}, as Postgres says`, (await hits()) === partTruth && partTruth.includes('spydb_find_people.note 1'), [await hits(), partTruth])
  await click(`[...document.querySelectorAll('.value-search-hit')].find((li) => li.dataset.table === 'spydb_find_people' && li.dataset.column === 'note')`)
  const noteIds = sql(`SELECT string_agg(id::text, ',' ORDER BY id::text) FROM spydb_find_people WHERE note ILIKE '%${part}%'`)
  check(`find a value: the part hit opens the tab (already open) with note contains the text: rows ${noteIds}`, await waitFor(`(${shownIds}) === '${noteIds}' && [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden).querySelector('.filter-bar select[aria-label="Filter operator"]').value === 'contains'`, 15000),
    await evaluate(shownIds))
  check('find a value: one tab for the table, not two', (await evaluate(`[...document.querySelectorAll('.tab .tab-title')].filter((t) => t.innerText === 'spydb_find_people').length`)) === 1, null)

  // Stop: Search anyway on the slow view, then Stop: Postgres stops the query.
  await openDialog()
  await setPart(false)
  await search(V)
  await click(`${skipOf('spydb_find_slow')}.querySelector('button')`)
  const slowRuns = () => sql(`SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%spydb_find_slow%' AND pid <> pg_backend_pid()`)
  let seen = false
  for (let i = 0; i < 30 && !seen; i++) { seen = slowRuns() === '1'; if (!seen) await sleep(100) }
  check('find a value: Search anyway on the slow view runs its query, and Stop shows', seen && await evaluate(`!!${buttonIn('Stop')}`), [slowRuns(), await evaluate(`!!${buttonIn('Stop')}`)])
  await click(buttonIn('Stop'))
  let gone = false
  for (let i = 0; i < 30 && !gone; i++) { gone = slowRuns() === '0'; if (!gone) await sleep(100) }
  check('find a value: Stop: the query no longer runs in Postgres, and the dialog says stopped', gone && await waitFor(`document.querySelector('.value-search-progress')?.innerText.includes('stopped') && !!${buttonIn('Search')}`), [slowRuns(), await evaluate(`document.querySelector('.value-search-progress')?.innerText`)])
  await key('Escape')

  check('find a value: nothing in Postgres changed (every table in public, hashed)', fingerprint() === before, null)
  // The tab this opened closes; the tables go.
  await click(`[...document.querySelectorAll('.tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_find_people').querySelector('.tab-close')`)
  await waitFor(`![...document.querySelectorAll('.tab .tab-title')].some((t) => t.innerText === 'spydb_find_people')`)
  sql('DROP VIEW IF EXISTS spydb_find_slow; DROP TABLE IF EXISTS spydb_find_people, spydb_find_orders, spydb_find_big')
}

// =================================================================== ClickHouse
async function chq(sql, database = 'spydb_find') {
  const r = await fetch(`${CH}/?database=${database}`, { method: 'POST', body: sql })
  const out = await r.text()
  if (!r.ok) throw new Error(`${sql}: ${out}`)
  return out.trim()
}

export async function findValueClickHouse(p, { shots }) {
  const { evaluate, click, key, waitFor, shot } = p
  const { setPart, search, hits, openDialog } = helpers(p)
  const V = madeValue()
  const part = V.slice(2, 8)
  await fetch(`${CH}/`, { method: 'POST', body: 'DROP DATABASE IF EXISTS spydb_find' })
  await fetch(`${CH}/`, { method: 'POST', body: 'CREATE DATABASE spydb_find' })
  await chq(`CREATE TABLE people (id UInt32, pan String, alt_pan Nullable(String), uid UUID, note String, n Int32) ENGINE = MergeTree ORDER BY id`)
  await chq(`INSERT INTO people VALUES (1, '${V}', '${V}', generateUUIDv4(), 'x', 1), (2, '${V}', 'other', generateUUIDv4(), 'it says ${V} here', 2), (3, 'zz', NULL, generateUUIDv4(), '', 3)`)
  await chq(`CREATE TABLE orders (id UInt32, customer_pan LowCardinality(String), ref String) ENGINE = MergeTree ORDER BY id`)
  await chq(`INSERT INTO orders VALUES (1, '${V}', 'r1'), (2, 'yy', 'r2')`)
  await chq(`CREATE TABLE big (id UInt32, code String) ENGINE = MergeTree ORDER BY id`)
  await chq(`INSERT INTO big SELECT number, concat('C', toString(number)) FROM numbers(250000)`)
  await chq(`INSERT INTO big VALUES (250001, '${V}')`)
  await chq(`CREATE VIEW slow AS SELECT toString(number) AS s FROM system.numbers`)
  // What ClickHouse itself says: every String column of spydb_find and spydb_ui, counted.
  const truth = async (condition) => {
    const cols = (await chq(`SELECT c.database, c.table, c.name FROM system.columns AS c JOIN system.tables AS t ON t.database = c.database AND t.name = c.table
      WHERE c.database IN ('spydb_find', 'spydb_ui') AND t.engine LIKE '%MergeTree%' AND c.type LIKE '%String%' AND c.type NOT LIKE '%Array%' AND c.type NOT LIKE '%Map%' ORDER BY 1, 2, 3 FORMAT TSV`))
      .split('\n').filter(Boolean).map((l) => l.split('\t'))
    const out = []
    for (const [db, table, col] of cols) {
      const n = Number(await chq(`SELECT count() FROM \`${db}\`.\`${table}\` WHERE ${condition(`toString(\`${col}\`)`)}`, db))
      if (n > 0) out.push(`${table}.${col} ${n}`)
    }
    return out.sort().join(',')
  }
  const fingerprint = async () => {
    const tables = (await chq(`SELECT database, name FROM system.tables WHERE database IN ('spydb_find', 'spydb_ui') AND engine LIKE '%MergeTree%' ORDER BY database, name FORMAT TSV`)).split('\n').filter(Boolean).map((l) => l.split('\t'))
    const parts = []
    for (const [db, t] of tables) parts.push(`${db}.${t}:${await chq(`SELECT count(), sum(cityHash64(*)) FROM \`${db}\`.\`${t}\``, db)}`)
    return parts.join(' ')
  }
  const before = await fingerprint()

  await click(`document.querySelector('.sidebar .sidebar-find-value')`)
  check('CH find a value: the sidebar’s button opens the dialog', await waitFor(`!!${dialog}`), null)
  await key('Escape'); await waitFor(`!${dialog}`)
  check('CH find a value: ⇧⌘F / Ctrl+Shift+F opens it', await openDialog(), null)
  const exact = await truth((col) => `${col} = '${V}'`)
  const notBig = exact.split(',').filter((h) => !h.startsWith('big.')).join(',')
  check('CH find a value: the search ends', await search(V), await evaluate(`document.querySelector('.value-search-progress')?.innerText`))
  check(`CH find a value: found in exactly ${notBig}, as ClickHouse says (two tables, three columns)`, (await hits()) === notBig && notBig === 'orders.customer_pan 1,people.alt_pan 1,people.pan 2', [await hits(), exact])
  check('CH find a value: the 250,000-row table is skipped (no index on code; id, its key, is no text)', await waitFor(`${skipOf('big')}?.innerText.includes('~250k rows, no index on code')`), await evaluate(`${skipOf('big')}?.innerText`))
  await click(`${skipOf('big')}.querySelector('button')`)
  check('CH find a value: Search anyway finds it there too', await waitFor(`!${skipOf('big')}`, 15000) && (await hits()) === exact, [await hits(), exact])
  await shot(`${shots}/find-value.png`)

  await click(`[...document.querySelectorAll('.value-search-hit')].find((li) => li.dataset.table === 'people' && li.dataset.column === 'pan')`)
  const shownIds = `[...([...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.rows-pane .grid-wrap tbody tr') ?? [])].map((tr) => tr.querySelector('td[data-col="0"]')?.innerText).sort().join(',')`
  const panIds = await chq(`SELECT arrayStringConcat(arraySort(groupArray(toString(id))), ',') FROM people WHERE pan = '${V}'`)
  check(`CH find a value: a click opens people filtered on pan = the value: rows ${panIds}`, await waitFor(`!${dialog} && document.querySelector('.tab.active .tab-title')?.innerText === 'people' && (${shownIds}) === '${panIds}'`, 15000),
    [await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`), await evaluate(shownIds)])

  await openDialog()
  await setPart(true)
  const partTruth = (await truth((col) => `${col} ILIKE '%${part}%'`)).split(',').filter((h) => !h.startsWith('big.')).join(',')
  await search(part)
  check(`CH find a value: a part match (“${part}”) finds ${partTruth}, as ClickHouse says`, (await hits()) === partTruth && partTruth.includes('people.note 1'), [await hits(), partTruth])
  await click(`[...document.querySelectorAll('.value-search-hit')].find((li) => li.dataset.table === 'people' && li.dataset.column === 'note')`)
  check('CH find a value: the part hit filters people on note contains the text: row 2', await waitFor(`(${shownIds}) === '2' && [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden).querySelector('.filter-bar select[aria-label="Filter operator"]').value === 'contains'`, 15000), await evaluate(shownIds))

  // Stop: Search anyway on the endless view, then Stop: ClickHouse kills the query.
  await openDialog()
  await setPart(false)
  await search(V)
  await click(`${skipOf('slow')}.querySelector('button')`)
  const slowRuns = async () => chq(`SELECT count() FROM system.processes WHERE query LIKE '%spydb_find%slow%' AND query NOT LIKE '%system.processes%'`)
  let seen = false
  for (let i = 0; i < 30 && !seen; i++) { seen = (await slowRuns()) === '1'; if (!seen) await sleep(100) }
  check('CH find a value: Search anyway on the endless view runs, and Stop shows', seen && await evaluate(`!!${buttonIn('Stop')}`), await slowRuns())
  await click(buttonIn('Stop'))
  let gone = false
  for (let i = 0; i < 30 && !gone; i++) { gone = (await slowRuns()) === '0'; if (!gone) await sleep(100) }
  check('CH find a value: Stop: ClickHouse no longer runs the query', gone && await waitFor(`document.querySelector('.value-search-progress')?.innerText.includes('stopped')`), await slowRuns())
  await key('Escape')

  check('CH find a value: nothing in ClickHouse changed', (await fingerprint()) === before, null)
  await click(`[...document.querySelectorAll('.tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'people').querySelector('.tab-close')`)
  await waitFor(`![...document.querySelectorAll('.tab .tab-title')].some((t) => t.innerText === 'people')`)
  await fetch(`${CH}/`, { method: 'POST', body: 'DROP DATABASE IF EXISTS spydb_find' })
}

// ===================================================================== DynamoDB
export async function findValueDynamo(p, { shots }) {
  const { evaluate, click, key, waitFor, shot } = p
  const { search, hits, openDialog } = helpers(p)
  const V = madeValue()
  const tables = ['spydb_find_users', 'spydb_find_orders', 'spydb_find_numbers']
  const extra = Array.from({ length: 40 }, (_, i) => `spydb_find_more_${String(i).padStart(2, '0')}`)
  for (const t of [...tables, ...extra]) { try { await ddb('DeleteTable', { TableName: t }) } catch { /* not there */ } }
  const hash = (name) => [{ AttributeName: name, KeyType: 'HASH' }]
  await ddb('CreateTable', {
    TableName: 'spydb_find_users', BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }, { AttributeName: 'pan', AttributeType: 'S' }],
    KeySchema: hash('id'), GlobalSecondaryIndexes: [{ IndexName: 'byPan', KeySchema: hash('pan'), Projection: { ProjectionType: 'ALL' } }],
  })
  await ddb('CreateTable', {
    TableName: 'spydb_find_orders', BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'orderId', AttributeType: 'S' }, { AttributeName: 'customerPan', AttributeType: 'S' }],
    KeySchema: hash('orderId'), GlobalSecondaryIndexes: [{ IndexName: 'byCustomer', KeySchema: hash('customerPan'), Projection: { ProjectionType: 'KEYS_ONLY' } }],
  })
  await ddb('CreateTable', { TableName: 'spydb_find_numbers', BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'n', AttributeType: 'N' }], KeySchema: hash('n') })
  for (const t of extra) await ddb('CreateTable', { TableName: t, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'k', AttributeType: 'S' }], KeySchema: hash('k') })
  for (const item of [
    { id: { S: V } },
    { id: { S: 'u1' }, pan: { S: V }, note: { S: 'x' } },
    { id: { S: 'u2' }, pan: { S: V } },
    { id: { S: 'u3' }, pan: { S: 'ZZ' }, note: { S: V } }, // a value in a field that is no key's: not found (by design)
  ]) await ddb('PutItem', { TableName: 'spydb_find_users', Item: item })
  for (const item of [{ orderId: { S: 'o1' }, customerPan: { S: V } }, { orderId: { S: 'o2' }, customerPan: { S: 'YY' } }]) await ddb('PutItem', { TableName: 'spydb_find_orders', Item: item })
  await ddb('PutItem', { TableName: 'spydb_find_numbers', Item: { n: { N: '42' } } })
  // What DynamoDB itself says: the key fields (table's and indexes') whose value is V, counted by a scan here.
  const keyFields = { spydb_find_users: ['id', 'pan'], spydb_find_orders: ['orderId', 'customerPan'], spydb_find_numbers: ['n'] }
  const truthParts = []
  for (const t of tables) {
    const items = await scanItems(t)
    for (const f of keyFields[t]) {
      const n = items.filter((it) => it[f]?.S === V).length
      if (n > 0) truthParts.push(`${t}.${f} ${n}`)
    }
  }
  const truth = truthParts.sort().join(',')
  const snaps = async () => JSON.stringify(await Promise.all(tables.map((t) => ddbSnapshot(t, keyFields[t].slice(0, 1)))))
  const before = await snaps()

  await click(`document.querySelector('.dynamo-sidebar .sidebar-find-value')`)
  check('Dy find a value: the sidebar’s button opens the dialog, without “Match part” (keys only)', await waitFor(`!!${dialog}`) && !(await evaluate(`[...document.querySelectorAll('.value-search label')].some((l) => l.innerText.includes('Match part'))`)) && (await evaluate(`document.querySelector('.value-search-note')?.innerText.includes('keys')`)), null)
  await key('Escape'); await waitFor(`!${dialog}`)
  check('Dy find a value: ⇧⌘F / Ctrl+Shift+F opens it', await openDialog(), null)
  check('Dy find a value: the search ends', await search(V), await evaluate(`document.querySelector('.value-search-progress')?.innerText`))
  check(`Dy find a value: found by exactly the keys ${truth}, as a scan says (two tables, three keys)`, (await hits()) === truth && truth === `spydb_find_orders.customerPan 1,spydb_find_users.id 1,spydb_find_users.pan 2`, [await hits(), truth])
  check('Dy find a value: an index hit names its index', await evaluate(`[...document.querySelectorAll('.value-search-hit')].some((li) => li.innerText.includes('byPan → pan'))`), await evaluate(`document.querySelector('.value-search-results')?.innerText`))
  await shot(`${shots}/find-value.png`)

  await click(`[...document.querySelectorAll('.value-search-hit')].find((li) => li.dataset.table === 'spydb_find_users' && li.dataset.column === 'pan')`)
  const shownKeys = `[...([...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('.rows-pane .grid-wrap tbody tr') ?? [])].map((tr) => tr.querySelector('td[data-col="0"]')?.innerText).sort().join(',')`
  const want = (await scanItems('spydb_find_users')).filter((it) => it.pan?.S === V).map((it) => it.id.S).sort().join(',')
  check(`Dy find a value: a click opens spydb_find_users filtered on pan = the value (by its index): ${want}`, await waitFor(`!${dialog} && document.querySelector('.tab.active .tab-title')?.innerText === 'spydb_find_users' && (${shownKeys}) === '${want}'`, 15000),
    [await evaluate(`document.querySelector('.tab.active .tab-title')?.innerText`), await evaluate(shownKeys)])
  check('Dy find a value: its filter bar says pan equals the value, by the index', await evaluate(`(() => { const pane = [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden); const row = pane.querySelector('.filter-bar .filter-row'); return row.querySelector('.field-picker-btn').dataset.value === 'pan' && row.querySelector('.filter-value').value === '${V}' && (pane.querySelector('.dynamo-plan')?.innerText ?? '').includes('byPan') })()`),
    await evaluate(`[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden).querySelector('.filter-bar')?.innerText`))

  // Stop: 43 tables; Stop right after Search: the rest is never searched.
  await openDialog()
  await evaluate(`(async () => { ${buttonIn('Search')}.click(); for (let i = 0; i < 50 && !${buttonIn('Stop')}; i++) await new Promise((r) => setTimeout(r, 5)); ${buttonIn('Stop')}?.click() })()`)
  await sleep(1500)
  const progress = await evaluate(`document.querySelector('.value-search-progress')?.innerText ?? ''`)
  const m = /(\d+) of (\d+) tables/.exec(progress)
  const stoppedEarly = progress.includes('stopped') && (m ? Number(m[1]) < Number(m[2]) : progress.includes('no tables listed'))
  await sleep(800)
  check('Dy find a value: Stop right after Search: stopped before the last table, and nothing goes on', stoppedEarly && (await evaluate(`document.querySelector('.value-search-progress')?.innerText ?? ''`)) === progress && !!(await evaluate(`!!${buttonIn('Search')}`)), progress)
  await key('Escape')

  check('Dy find a value: no item changed', (await snaps()) === before, null)
  await click(`[...document.querySelectorAll('.tab')].find((t) => t.querySelector('.tab-title')?.innerText === 'spydb_find_users').querySelector('.tab-close')`)
  await waitFor(`![...document.querySelectorAll('.tab .tab-title')].some((t) => t.innerText === 'spydb_find_users')`)
  for (const t of [...tables, ...extra]) { try { await ddb('DeleteTable', { TableName: t }) } catch { /* gone */ } }
}
