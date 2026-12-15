// The query history's words and sums (HistoryPanel, SqlEditor, the PartiQL
// editor) and the connection key that the history and the kept tabs
// (session.ts) share. No React or Wails imports, so the unit tests can
// load it.

export type HistoryEngine = 'postgres' | 'clickhouse' | 'dynamo' | 'duckdb'

// A connection as the history and the kept tabs know it: no password, no
// saved connection's id. So a rename changes nothing, and two saved
// connections to one server, login and database share one key.
export type ConnectionTarget = { engine: HistoryEngine; host: string; port: number; user: string; database: string }

// "postgres|app@localhost:5432/shop"
export const connectionKey = (t: ConnectionTarget) => `${t.engine}|${t.user}@${t.host}:${t.port}/${t.database}`

// DynamoDB has no host or database: its region is the host, its AWS account
// the database, and the profile signed in with the user.
export const dynamoTarget = (profile: string, region: string, account: string): ConnectionTarget =>
  ({ engine: 'dynamo', host: region, port: 0, user: profile, database: account })

// The Files workspace (DuckDB) has no server: a database file's path is its
// host and its name the database; every workspace in memory shares one key.
export const duckdbTarget = (path: string, name: string): ConnectionTarget =>
  ({ engine: 'duckdb', host: path || 'memory', port: 0, user: '', database: path ? name : 'In memory' })

// The connection as the History panel names it: "app@localhost:5432/shop",
// "demo · ap-south-1" for DynamoDB, "sales.duckdb" or "Files in memory".
export const connectionLabel = (t: ConnectionTarget) =>
  t.engine === 'dynamo' ? `${t.user} · ${t.host}`
  : t.engine === 'duckdb' ? (t.host === 'memory' ? 'Files in memory' : t.database)
  : `${t.user}@${t.host}:${t.port}/${t.database}`

// One run of an editor, as SqlEditor and the PartiQL editor report it. A run
// is one entry, however many statements it had: the text as run (the
// selection, the statement at the cursor, or the whole editor). When you
// open it again, you get exactly that text.
export type RunRecord = {
  sql: string
  durationMs: number
  rows: number // rows returned, or changed when affected; -1: not known
  affected: boolean
  error: string // the error's first line; '' when it worked
}

type StatementLike = { columns: unknown[] | null; rowCount: number; command: string }

// The rows of a SQL run: the rows its statements returned, else the rows
// its writes changed (the number in a command tag: "UPDATE 3", Postgres's
// "INSERT 0 5", ClickHouse's "INSERT 3"), else not known (CREATE TABLE).
export function sqlRunRows(results: readonly StatementLike[] | null): { rows: number; affected: boolean } {
  const list = results ?? []
  const returning = list.filter((r) => (r.columns ?? []).length > 0)
  if (returning.length > 0) return { rows: returning.reduce((n, r) => n + r.rowCount, 0), affected: false }
  let changed = -1
  for (const r of list) {
    const m = /^(INSERT|UPDATE|DELETE|MERGE|COPY|MOVE)\b.*?(\d+)\s*$/i.exec(r.command.trim())
    if (m) changed = Math.max(changed, 0) + Number(m[2])
  }
  return changed >= 0 ? { rows: changed, affected: true } : { rows: -1, affected: false }
}

// The rows of a PartiQL run: a SELECT's items (the first page of them);
// without one, the items its writes changed (one each: UPDATE and DELETE
// name one item by its whole key, INSERT adds one).
export function partiqlRunRows(runs: readonly { select: boolean; items: number }[]): { rows: number; affected: boolean } {
  const selects = runs.filter((r) => r.select)
  if (selects.length > 0) return { rows: selects.reduce((n, r) => n + r.items, 0), affected: false }
  return runs.length > 0 ? { rows: runs.length, affected: true } : { rows: -1, affected: false }
}

// An error's first line with text.
export const firstLine = (text: string) => text.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''

// The first lines of SQL with text, for a list item: comments and blank
// lines too, as written, up to `count` lines.
export const previewLines = (sql: string, count = 2) =>
  sql.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() !== '').slice(0, count)

// 840 → "840 ms", 1530 → "1.5 s", 75000 → "1 min 15 s"
export function durationText(ms: number) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)} min ${s % 60} s`
}

// 1 → "1 row", 1200 → "1,200 rows", affected → "3 rows changed"; unknown → ''
export const rowsText = (rows: number, affected: boolean) =>
  rows < 0 ? '' : `${rows.toLocaleString('en-US')} row${rows === 1 ? '' : 's'}${affected ? ' changed' : ''}`
