// A local ClickHouse for the end-to-end tests: a tiny HTTP client and the
// made-up tables the tests use, in a database of their own (spydb_ui).
// Never a real server.

export const CH = process.env.E2E_CH ?? 'http://127.0.0.1:8123'

// Runs one statement over ClickHouse's HTTP interface; the reply as text
// (TabSeparated unless the SQL names a FORMAT), trimmed.
export async function ch(sql) {
  const r = await fetch(`${CH}/?database=spydb_ui`, { method: 'POST', body: sql })
  const out = await r.text()
  if (!r.ok) throw new Error(`${sql}: ${out}`)
  return out.trim()
}

// Every row of a table as one string per key → the row's JSON, for seeing
// exactly which rows a save or delete changed.
export async function snapshot(table, key = 'id') {
  const text = await ch(`SELECT toString(${key}), toJSONString(tuple(*)) FROM ${table} ORDER BY ${key} FORMAT TSVRaw`)
  return Object.fromEntries(text.split('\n').filter(Boolean).map((l) => l.split('\t')))
}

// Which keys differ between two snapshots (changed, added or removed), sorted.
export const changedKeys = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort((a, b) => a - b)

// The tables, like the Postgres suite's: spydb_ui_test (20 rows, a few
// types), spydb_ui_big (250 rows), spydb_ui_pair (a two-column key),
// spydb_ui_nokey (a Memory table: rows matched by every value, two the
// same), spydb_ui_view (read-only).
export async function seed() {
  await fetch(`${CH}/`, { method: 'POST', body: 'CREATE DATABASE IF NOT EXISTS spydb_ui' })
  await ch('DROP TABLE IF EXISTS spydb_ui_view')
  await ch('DROP TABLE IF EXISTS spydb_ui_test')
  await ch(`CREATE TABLE spydb_ui_test (id UInt32, name String, n Int32, flag Bool, tags Array(String), note Nullable(String), wide1 String, wide2 String, wide3 String, wide4 String) ENGINE = MergeTree ORDER BY id`)
  await ch(`INSERT INTO spydb_ui_test SELECT number + 1, concat('name ', toString(number + 1)), (number + 1) * 10, number % 2 = 1, [concat('t', toString(number % 3))], if(number % 4 = 3, NULL, concat('note ', toString(number + 1))), repeat('w', 40), repeat('x', 40), repeat('y', 40), repeat('z', 40) FROM numbers(20)`)
  await ch('CREATE VIEW spydb_ui_view AS SELECT id, name FROM spydb_ui_test')
  await ch('DROP TABLE IF EXISTS spydb_ui_big')
  await ch('CREATE TABLE spydb_ui_big (id UInt32, grp String, val Int32) ENGINE = MergeTree ORDER BY id')
  await ch(`INSERT INTO spydb_ui_big SELECT number + 1, char(65 + number % 3), (number + 1) * 2 FROM numbers(250)`)
  await ch('DROP TABLE IF EXISTS spydb_ui_nokey')
  await ch('CREATE TABLE spydb_ui_nokey (status String, n Int32) ENGINE = Memory')
  await ch(`INSERT INTO spydb_ui_nokey VALUES ('a', 1), ('a', 1), ('b', 2), ('c', 3)`)
  await ch('DROP TABLE IF EXISTS spydb_ui_pair')
  await ch('CREATE TABLE spydb_ui_pair (a UInt8, b UInt8, note String) ENGINE = MergeTree ORDER BY (a, b)')
  await ch(`INSERT INTO spydb_ui_pair SELECT a + 1, b + 1, concat('n', toString(a + 1), toString(b + 1)) FROM (SELECT number AS a FROM numbers(3)) AS x CROSS JOIN (SELECT number AS b FROM numbers(3)) AS y`)
}

export async function drop() {
  await fetch(`${CH}/`, { method: 'POST', body: 'DROP DATABASE IF EXISTS spydb_ui' })
}
