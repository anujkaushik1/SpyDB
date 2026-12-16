// Index hints for a table's Analytics (Postgres): when most reads go
// through the whole table, which index would help, as a CREATE INDEX to
// copy. Read from the queries pg_stat_statements has for the table (the
// columns their WHERE and JOIN … ON compare), and from its foreign keys
// (Postgres makes no index for them by itself). No React or Wails imports,
// so the unit tests can load it.
import { isName, isWord, tokens, unquote, type Token } from './sqlTokens'

export type IndexLike = { columns: string[] | null; valid: boolean; partial: boolean; unique?: boolean }
export type KeyLike = { columns: string[] | null; references: string }
export type StatementLike = { query: string; calls: number; totalMs: number }
export type HintTable = {
  schema: string
  name: string
  kind: string // 'partitioned table': no CONCURRENTLY
  columns: string[] | null
  indexes: IndexLike[] | null
  foreignKeys: KeyLike[] | null
  statements: StatementLike[] | null
}

export type IndexSuggestion = {
  columns: string[] // as Postgres names them (unquoted)
  sql: string // CREATE INDEX CONCURRENTLY ON schema.table (…);
  source: 'queries' | 'foreign key'
  why: string // one line: what it is read from
}

// Postgres folds a plain name to lower case.
const fold = (t: Token) => (t.quoted ? unquote(t) : t.text.toLowerCase())

// A name as Postgres needs it in SQL: quoted unless plain lower case.
export const ident = (name: string) => (/^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`)

// An index's key column as pg_get_indexdef gives it ("Qty", region), or an
// expression (lower(note)): a plain or quoted name comes back unquoted, an
// expression as null (it serves no plain filter).
function indexColumn(text: string): string | null {
  if (/^[a-z_][a-z0-9_$]*$/.test(text)) return text
  const m = /^"((?:[^"]|"")+)"$/.exec(text)
  return m ? m[1].replace(/""/g, '"') : null
}

// Where a predicate ends: the next clause of the statement.
const CLAUSE_END = ['GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'HAVING', 'RETURNING', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FOR',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'FULL', 'CROSS', 'NATURAL', 'SET', 'VALUES', 'FROM', 'SELECT', 'USING']
// Words in a predicate that are not columns.
const PREDICATE_WORDS = ['AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'BETWEEN', 'LIKE', 'ILIKE', 'TRUE', 'FALSE', 'ANY', 'ALL', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CURRENT_DATE', 'NOW']
// Words after a table name that are not its alias.
const NOT_ALIAS = new Set([...CLAUSE_END, 'WHERE', 'ON', 'AS', 'ONLY', 'TABLESAMPLE', 'LATERAL', 'OUTER', 'WITH', 'AND', 'OR', 'NOT'])

type Use = { eq: string[]; range: string[] }

// The columns of `table` one statement compares: eq (=, IN, IS) and range
// (<, >, BETWEEN, LIKE). A column must be the table's, plain or after the
// table's name or alias. <> and != are left out: an index can't serve them.
export function columnsUsed(query: string, table: { schema: string; name: string; columns: string[] }): Use {
  const ts = tokens(query)
  const cols = new Set(table.columns)
  // The names the statement calls the table by: its name, and each alias.
  const names = new Set<string>([table.name])
  let named = false
  for (let i = 0; i < ts.length; i++) {
    if (!isName(ts[i]) || fold(ts[i]) !== table.name) continue
    // schema.table, or table alone; not a column (followed by a dot, or after one that isn't the schema).
    const qualified = ts[i - 1]?.text === '.'
    if (qualified && !(isName(ts[i - 2]) && fold(ts[i - 2]) === table.schema)) continue
    if (ts[i + 1]?.text === '.') continue
    const before = ts[qualified ? i - 3 : i - 1]
    if (!isWord(before, 'FROM', 'JOIN', 'UPDATE', 'INTO', 'ONLY') && before?.text !== ',') continue
    named = true
    let j = i + 1
    if (isWord(ts[j], 'AS')) j++
    if (isName(ts[j]) && (ts[j].quoted || !NOT_ALIAS.has(ts[j].upper))) names.add(fold(ts[j]))
  }
  const out: Use = { eq: [], range: [] }
  if (!named) return out
  const add = (list: string[], c: string) => { if (!out.eq.includes(c) && !out.range.includes(c)) list.push(c) }
  let inPredicate = false
  let depth = 0
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    if (isWord(t, 'WHERE', 'ON')) { inPredicate = true; depth = t.depth; continue }
    if (inPredicate && t.depth <= depth && isWord(t, ...CLAUSE_END)) { inPredicate = false; continue }
    if (!inPredicate || !isName(t) || isWord(t, ...PREDICATE_WORDS)) continue
    // A column: name, or qualifier.name with the qualifier the table's.
    let col: string
    let end = i
    if (ts[i + 1]?.text === '.' && isName(ts[i + 2])) {
      if (!names.has(fold(t))) { i += 2; continue }
      col = fold(ts[i + 2])
      end = i + 2
    } else if (ts[i - 1]?.text === '.') {
      continue
    } else {
      col = fold(t)
    }
    i = end
    if (!cols.has(col)) continue
    const n1 = ts[end + 1], n2 = ts[end + 2]
    const startOf = ts[end - 1]?.text === '.' ? end - 2 : end
    const prev = ts[startOf - 1], prev2 = ts[startOf - 2]
    if (n1?.text === '=') add(out.eq, col)
    else if ((n1?.text === '<' || n1?.text === '>') && n2?.text !== '>' && !(n1.text === '<' && n2?.text === '>')) add(out.range, col)
    else if (n1?.text === '!' || (n1?.text === '<' && n2?.text === '>')) continue
    else if (isWord(n1, 'IN', 'IS')) add(out.eq, col)
    else if (isWord(n1, 'BETWEEN', 'LIKE', 'ILIKE')) add(out.range, col)
    else if (prev?.text === '=' && !['<', '>', '!'].includes(prev2?.text ?? '')) add(out.eq, col) // a join's other side: a.id = b.col
    else if ((prev?.text === '<' || prev?.text === '>') && prev2?.text !== '<') add(out.range, col)
  }
  return out
}

// The columns an index should have for one statement: its equality columns
// first (up to 3), then one range column.
function wanted(use: Use): string[] {
  const eq = use.eq.slice(0, 3)
  return use.range.length > 0 && eq.length < 3 ? [...eq, use.range[0]] : eq
}

// An index serves `cols` (equality columns, then maybe one range column)
// when its first columns are those, the equality ones in any order; or when
// it is unique and the query compares all its columns with = (a primary
// key finds the one row).
function served(cols: string[], eqCount: number, indexes: IndexLike[]): boolean {
  return indexes.some((ix) => {
    if (!ix.valid || ix.partial) return false
    const lead = (ix.columns ?? []).map(indexColumn)
    if (eqCount > 0) {
      const eq = new Set(cols.slice(0, eqCount))
      if (ix.unique && lead.length > 0 && lead.every((c) => c !== null && eq.has(c))) return true
      return lead.length >= eqCount && lead.slice(0, eqCount).every((c) => c !== null && eq.has(c))
    }
    return lead[0] === cols[0]
  })
}

const createIndex = (t: HintTable, cols: string[]) =>
  `CREATE INDEX${t.kind === 'partitioned table' ? '' : ' CONCURRENTLY'} ON ${ident(t.schema)}.${ident(t.name)} (${cols.map(ident).join(', ')});`

const list = (cols: string[]) => (cols.length === 1 ? cols[0] : `${cols.slice(0, -1).join(', ')} and ${cols[cols.length - 1]}`)
const runs = (n: number) => `${n.toLocaleString()} run${n === 1 ? '' : 's'}`

// The indexes worth making, the most useful first (at most `max`): from
// the queries when pg_stat_statements has them, else from the foreign keys.
export function suggestIndexes(t: HintTable, max = 2): IndexSuggestion[] {
  const columns = t.columns ?? []
  const indexes = t.indexes ?? []
  if (columns.length === 0) return []
  const byKey = new Map<string, { cols: string[]; eq: number; weight: number; queries: number; calls: number }>()
  for (const s of t.statements ?? []) {
    const use = columnsUsed(s.query, { schema: t.schema, name: t.name, columns })
    const cols = wanted(use)
    if (cols.length === 0) continue
    const eq = Math.min(use.eq.length, 3)
    if (served(cols, eq, indexes)) continue
    const key = [...cols.slice(0, eq)].sort().join('\0') + '|' + cols.slice(eq).join('\0')
    const g = byKey.get(key) ?? { cols, eq, weight: 0, queries: 0, calls: 0 }
    g.weight += s.totalMs > 0 ? s.totalMs : s.calls
    g.queries++
    g.calls += s.calls
    byKey.set(key, g)
  }
  const fromQueries = [...byKey.values()].sort((a, b) => b.weight - a.weight).slice(0, max).map((g): IndexSuggestion => ({
    columns: g.cols, sql: createIndex(t, g.cols), source: 'queries',
    why: `${g.queries === 1 ? 'A query' : `${g.queries} queries`} (${runs(g.calls)}) ${g.queries === 1 ? 'filters' : 'filter'} by ${list(g.cols)}, and no index starts with ${g.cols.length === 1 ? 'it' : 'them'}.`,
  }))
  if (fromQueries.length > 0) return fromQueries
  const out: IndexSuggestion[] = []
  for (const k of t.foreignKeys ?? []) {
    const cols = k.columns ?? []
    if (cols.length === 0 || served(cols, cols.length, indexes)) continue
    out.push({
      columns: cols, sql: createIndex(t, cols), source: 'foreign key',
      why: `${list(cols)} ${cols.length === 1 ? 'points' : 'point'} at ${k.references} with no index: a join from ${k.references}, or a delete there, reads this whole table.`,
    })
    if (out.length >= max) break
  }
  return out
}
