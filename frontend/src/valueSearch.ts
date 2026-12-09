// Find a value in every table: the parts without React or the bindings,
// so the tests can load them. The Go side decides which columns can hold a
// value and how gently to search (postgres/valuesearch.go and the like);
// here a table's result becomes the lines the dialog shows, and the
// per-table calls run a few at a time.

export type FindEngine = 'postgres' | 'clickhouse' | 'dynamo'

// One place the value is: a column of a table (Postgres, ClickHouse), or a
// key of a table or of one of its indexes (DynamoDB).
export type Hit = {
  column: string // the column, or the key field
  type: string // the column's type, or the key's (S, N)
  index: string // DynamoDB: the index; '' for the table's own key or for SQL
  count: number
  capped: boolean // the count stopped at its cap: "1,000+"
}

// One table's result, the same for every engine.
export type Outcome = {
  schema: string // '' for DynamoDB
  table: string
  qualifiedName: string
  estimatedRows: number | null
  found: Hit[]
  searched: number // columns or keys searched
  unindexed: string[] // not searched: a big table, and no index starts with them
  invalid: string[] // not searched: the value can't be of their type
  skipped: string // why the table wasn't searched, or ''
  never: boolean // skipped, and Search anyway can't change that
  timedOut: string // the column (or key) whose query took longer than the time limit
  timeLimitMs: number
  notReached: string[]
  error: string
}

// A SQL table's result as Go sends it (both engines' TableSearch fit this).
export type SqlTableSearch = {
  schema: string; table: string; qualifiedName: string; estimatedRows: number | null
  found: { column: string; type: string; count: number; capped: boolean }[] | null
  searched: string[] | null; unindexed: string[] | null; invalid: string[] | null; notReached: string[] | null
  skipped: string; never?: boolean; timedOut: string; error: string; timeLimitMs: number
}

// A DynamoDB table's result as Go sends it.
export type DynamoTableSearch = {
  table: string
  found: { index: string; key: string; type: string; count: number; capped: boolean }[] | null
  searched: unknown[] | null
  skipped: string; timedOut: string; error: string
}

export const fromSql = (r: SqlTableSearch): Outcome => ({
  schema: r.schema, table: r.table, qualifiedName: r.qualifiedName, estimatedRows: r.estimatedRows ?? null,
  found: (r.found ?? []).map((f) => ({ column: f.column, type: f.type, index: '', count: f.count, capped: f.capped })),
  searched: (r.searched ?? []).length, unindexed: r.unindexed ?? [], invalid: r.invalid ?? [],
  skipped: r.skipped, never: !!r.never, timedOut: r.timedOut, timeLimitMs: r.timeLimitMs, notReached: r.notReached ?? [], error: r.error,
})

export const fromDynamo = (r: DynamoTableSearch, timeLimitMs = 5000): Outcome => ({
  schema: '', table: r.table, qualifiedName: r.table, estimatedRows: null,
  found: (r.found ?? []).map((f) => ({ column: f.key, type: f.type, index: f.index, count: f.count, capped: f.capped })),
  searched: (r.searched ?? []).length, unindexed: [], invalid: [],
  skipped: r.skipped, never: r.skipped !== '', timedOut: r.timedOut, timeLimitMs, notReached: [], error: r.error,
})

// A table whose call itself failed (not connected any more…).
export const failed = (schema: string, table: string, qualifiedName: string, error: string): Outcome => ({
  schema, table, qualifiedName, estimatedRows: null, found: [], searched: 0, unindexed: [], invalid: [],
  skipped: '', never: false, timedOut: '', timeLimitMs: 0, notReached: [], error,
})

// "1,000+" at the cap, else the count with thousands commas.
export const countLabel = (count: number, capped: boolean) =>
  capped ? `${(count - 1).toLocaleString('en-US')}+` : count.toLocaleString('en-US')

export const rowsWord = (count: number, capped: boolean, engine: FindEngine) =>
  `${countLabel(count, capped)} ${engine === 'dynamo' ? (count === 1 && !capped ? 'item' : 'items') : count === 1 && !capped ? 'row' : 'rows'}`

// About how many rows: "~2.9M rows", "~180k rows", "~950 rows".
export function aboutRows(n: number | null): string {
  if (n == null) return 'size unknown'
  const short = (value: number, unit: string) => `${value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, '')}${unit}`
  const text = n < 1000 ? String(n) : n < 1_000_000 ? short(n / 1000, 'k') : short(n / 1_000_000, 'M')
  return `~${text} rows`
}

const list = (names: string[]) => (names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`)

// Why a table (or some of its columns) wasn't searched, for the "Not
// searched" list; '' when everything that could hold the value was.
export function skipLine(o: Outcome): string {
  if (o.skipped) return o.skipped
  if (o.unindexed.length > 0) return `${aboutRows(o.estimatedRows)}, no index on ${list(o.unindexed)}`
  return ''
}

// What went wrong in a table, for the "Problems" list; '' when nothing did.
export function problemLine(o: Outcome): string {
  const rest = o.notReached.length > 0 ? ` (${list(o.notReached)} not searched)` : ''
  if (o.timedOut) return `took longer than ${seconds(o.timeLimitMs)} on ${o.timedOut}${rest}`
  if (o.error) return `${o.error}${rest}`
  return ''
}

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`

// The filter a click on a hit opens its table with: "= the value", or
// "contains" it for a part match (the filter bars' own operators).
export const sqlFilter = (hit: Hit, value: string, part: boolean) =>
  ({ column: hit.column, operator: part ? 'contains' : 'eq', value: value.trim() })

export const dynamoFilter = (hit: Hit, value: string) =>
  ({ field: hit.column, operator: 'eq', value: value.trim(), type: hit.type })

// Where a hit is, for its line: "pan", or "byPan → pan" for an index.
export const hitPlace = (hit: Hit) => (hit.index ? `${hit.index} → ${hit.column}` : hit.column)

// runPool calls work on each item, at most limit at a time, in order;
// once stopped() says so, it starts no more. It ends when the calls
// started have ended.
export async function runPool<T>(items: T[], limit: number, work: (item: T) => Promise<void>, stopped: () => boolean): Promise<void> {
  let next = 0
  const lane = async () => {
    while (next < items.length && !stopped()) {
      const item = items[next++]
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

// Results in the order the tables were listed (the calls end in any order).
export const inOrder = (outcomes: Outcome[], order: string[]) => {
  const at = new Map(order.map((key, i) => [key, i]))
  return [...outcomes].sort((a, b) => (at.get(keyOf(a)) ?? 1e9) - (at.get(keyOf(b)) ?? 1e9))
}
export const keyOf = (o: { schema: string; table: string }) => `${o.schema}\u0000${o.table}`

// "12 of 264 tables" while it runs, and after a stop; "264 tables" once done.
export function progressText(done: number, total: number | null, running: boolean, stopped = false): string {
  if (total == null) return running ? 'Listing the tables…' : 'no tables listed'
  if (running || (stopped && done < total)) return `${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} tables`
  return `${total.toLocaleString('en-US')} ${total === 1 ? 'table' : 'tables'}`
}

// After the count: what was found, or that nothing was ("so far" after a stop).
export function foundText(tablesFound: number, running: boolean, stopped: boolean): string {
  if (running) return ''
  if (tablesFound > 0) return `found in ${tablesFound} ${tablesFound === 1 ? 'table' : 'tables'}`
  return stopped ? 'not found so far' : 'not found'
}
