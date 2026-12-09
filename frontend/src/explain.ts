// Visual explain: Postgres's EXPLAIN (FORMAT JSON) as a tree of steps, each
// with its time, rows, the table or index it reads, marks for what needs a
// look, and plain words. No React or Wails imports, so the unit tests can
// load it.

type Raw = Record<string, unknown>

export type Tone = 'ok' | 'bad' | 'join' | 'plain' // index read · full read that drops most rows · combines rows · other
export type Flag = { tone: 'bad' | 'warn'; text: string }

export type PlanNode = {
  id: number
  depth: number
  raw: Raw // the step's EXPLAIN fields, without its inputs
  type: string // Node Type
  title: string // as psql names it: "Parallel Seq Scan", "Hash Left Join", "HashAggregate"…
  on: string // what it reads or names: "mandates", "idx_mandates_user_id on mandates", "CTE x"
  relation?: string
  index?: string
  role?: string // Parent Relationship: Outer, Inner, InitPlan, SubPlan, Member…
  subplan?: string // "SubPlan 1", "InitPlan 1 (returns $0)", "CTE x"
  children: PlanNode[]
  parallel: boolean // under a Gather: its times are each process's average
  loops: number
  estRows: number // expected rows, per loop
  rows?: number // actual rows, per loop (analyzed)
  rowsOut?: number // actual rows, all loops
  removed?: number // rows its filter dropped, all loops
  read?: number // rows a scan read (kept + dropped), all loops
  time?: number // ms, with its inputs
  self?: number // ms in this step alone
  share?: number // self as a % of the execution time
  cost: [number, number]
  pages?: number // pages this step read itself (from memory or disk)
  tone: Tone
  flags: Flag[]
  hint?: { text: string; sql: string }
}

export type ExplainModel = {
  root: PlanNode
  nodes: PlanNode[] // every step, parents before their inputs
  analyzed: boolean
  planningMs?: number
  executionMs?: number
  rows: number // rows the statement returns (expected, when not analyzed)
  pages?: number // pages read in all
  pagesFromDisk?: number
  verdict: { tone: 'ok' | 'bad' | 'plain'; text: string }
  triggers: { name: string; relation: string; ms: number; calls: number }[]
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

const INDEX_READS = new Set(['Index Scan', 'Index Only Scan', 'Bitmap Index Scan', 'Bitmap Heap Scan'])
const COMBINES = new Set(['Nested Loop', 'Hash Join', 'Merge Join', 'Hash', 'Gather', 'Gather Merge', 'Append', 'Merge Append', 'Sort',
  'Incremental Sort', 'Aggregate', 'WindowAgg', 'Unique', 'SetOp', 'Materialize', 'Memoize', 'BitmapAnd', 'BitmapOr', 'Group', 'Recursive Union'])

// A full read that drops this share of its rows, over at least this many rows, is marked.
const DROPPED_SHARE = 0.9
const BIG_READ = 10_000
// An estimate this many times off, on at least this many rows, is marked.
const MISESTIMATE = 10
const MISESTIMATE_ROWS = 100

// parseExplain reads EXPLAIN (FORMAT JSON) output; analyzed says it ran with ANALYZE.
export function parseExplain(json: string, analyzed: boolean): ExplainModel {
  const doc = JSON.parse(json) as Raw[] | Raw
  const top = (Array.isArray(doc) ? doc[0] : doc) as Raw
  const nodes: PlanNode[] = []
  const root = build(top.Plan as Raw, 0, false, nodes, analyzed)
  const executionMs = num(top['Execution Time'])
  if (analyzed) timeShares(root, executionMs)
  const triggers = Array.isArray(top.Triggers)
    ? (top.Triggers as Raw[]).map((t) => ({ name: str(t['Trigger Name']) ?? '', relation: str(t.Relation) ?? '', ms: num(t.Time) ?? 0, calls: num(t.Calls) ?? 0 }))
    : []
  const hit = num(top.Plan && (top.Plan as Raw)['Shared Hit Blocks'])
  const read = num(top.Plan && (top.Plan as Raw)['Shared Read Blocks'])
  return {
    root, nodes, analyzed, triggers,
    planningMs: num(top['Planning Time']),
    executionMs,
    rows: analyzed ? root.rowsOut ?? 0 : root.estRows,
    pages: hit !== undefined || read !== undefined ? (hit ?? 0) + (read ?? 0) : undefined,
    pagesFromDisk: read,
    verdict: verdictOf(nodes),
  }
}

function build(raw: Raw, depth: number, parallel: boolean, nodes: PlanNode[], analyzed: boolean): PlanNode {
  const { Plans: inputs, ...fields } = raw
  const type = str(raw['Node Type']) ?? 'Step'
  const relation = str(raw['Relation Name'])
  const index = str(raw['Index Name'])
  const loops = num(raw['Actual Loops']) ?? 1
  const rows = analyzed ? num(raw['Actual Rows']) : undefined
  const node: PlanNode = {
    id: nodes.length, depth, raw: fields, type, relation, index,
    title: titleOf(raw), on: onOf(raw),
    role: str(raw['Parent Relationship']),
    subplan: str(raw['Subplan Name']),
    children: [], parallel, loops,
    estRows: num(raw['Plan Rows']) ?? 0,
    rows, rowsOut: rows !== undefined ? Math.round(rows * loops) : undefined,
    cost: [num(raw['Startup Cost']) ?? 0, num(raw['Total Cost']) ?? 0],
    tone: 'plain', flags: [],
  }
  nodes.push(node)
  const removedPerLoop = num(raw['Rows Removed by Filter'])
  if (analyzed && removedPerLoop !== undefined) node.removed = Math.round(removedPerLoop * loops)
  if (analyzed && node.rowsOut !== undefined && /Scan$/.test(type)) node.read = node.rowsOut + (node.removed ?? 0)
  const inner = parallel || type === 'Gather' || type === 'Gather Merge'
  for (const child of Array.isArray(inputs) ? (inputs as Raw[]) : []) node.children.push(build(child, depth + 1, inner, nodes, analyzed))
  const pages = (r: Raw) => (num(r['Shared Hit Blocks']) ?? 0) + (num(r['Shared Read Blocks']) ?? 0) + (num(r['Local Hit Blocks']) ?? 0) + (num(r['Local Read Blocks']) ?? 0)
  if ('Shared Hit Blocks' in raw) node.pages = Math.max(0, pages(raw) - node.children.reduce((sum, c) => sum + pages(c.raw), 0))
  mark(node, analyzed)
  return node
}

// The time a step takes with its inputs: inside a Gather, each process's
// average (they run side by side); elsewhere, every loop's.
const spent = (n: PlanNode) => {
  const total = num(n.raw['Actual Total Time'])
  return total === undefined ? undefined : n.parallel ? total : total * n.loops
}

function timeShares(node: PlanNode, executionMs?: number) {
  node.time = spent(node)
  const inputs = node.children.reduce((sum, c) => sum + (spent(c) ?? 0), 0)
  if (node.time !== undefined) {
    node.self = Math.max(0, node.time - inputs)
    if (executionMs) node.share = Math.min(100, (node.self / executionMs) * 100)
  }
  node.children.forEach((c) => timeShares(c, executionMs))
}

function mark(node: PlanNode, analyzed: boolean) {
  const { type, raw } = node
  if (INDEX_READS.has(type)) node.tone = 'ok'
  else if (COMBINES.has(type)) node.tone = 'join'
  if (type === 'Seq Scan' && node.relation) {
    const filter = str(raw.Filter)
    if (analyzed && node.read !== undefined) {
      const dropped = node.removed ?? 0
      if (node.read >= BIG_READ && dropped / node.read >= DROPPED_SHARE) {
        node.tone = 'bad'
        node.flags.push({ tone: 'bad', text: `Reads ${count(node.read)} rows to keep ${count(node.rowsOut ?? 0)} (${percent(dropped / node.read)} dropped)` })
      } else if (node.read >= 100_000) {
        node.flags.push({ tone: 'warn', text: `Reads all ${count(node.read)} rows of ${node.relation}` })
      }
    } else if (!analyzed && filter && node.cost[1] >= 10_000) {
      node.tone = 'bad'
      node.flags.push({ tone: 'bad', text: `Plans to read all of ${node.relation} to keep about ${count(node.estRows)} rows` })
    }
    if (node.tone === 'bad' && filter) {
      const columns = equalityColumns(filter)
      if (columns.length > 0) {
        node.hint = {
          text: `An index on ${columns.join(', ')} may let Postgres find these rows without a read of the whole table. CREATE INDEX CONCURRENTLY doesn't block writes; run it outside a transaction.`,
          sql: `CREATE INDEX CONCURRENTLY ON ${quoteName(node.relation)} (${columns.map(quoteName).join(', ')});`,
        }
      }
    }
  }
  if (analyzed && node.rows !== undefined) {
    const est = Math.max(node.estRows, 1)
    const got = Math.max(node.rows, 1)
    if (Math.max(est, got) >= MISESTIMATE_ROWS && Math.max(est / got, got / est) >= MISESTIMATE) {
      node.flags.push({ tone: 'warn', text: `Expected ${count(node.estRows)} rows, got ${count(node.rows)}${node.loops > 1 ? ' per loop' : ''}: an old estimate (ANALYZE ${node.relation ?? 'the table'} may help)` })
    }
  }
  const batches = num(raw['Hash Batches'])
  if (batches !== undefined && batches > 1) node.flags.push({ tone: 'warn', text: `The hash table didn't fit in work_mem: ${batches} batches, on disk` })
  if (str(raw['Sort Space Type']) === 'Disk') node.flags.push({ tone: 'warn', text: `The sort didn't fit in work_mem: ${count(num(raw['Sort Space Used']) ?? 0)} kB on disk` })
}

// equalityColumns are the columns a filter compares with = or = ANY (at
// most 3): "((status = 'ACTIVE'::text) AND ((user_id)::text = 'u42'::text))"
// → status, user_id. Text in quotes is left out first.
export function equalityColumns(filter: string): string[] {
  const out: string[] = []
  const bare = filter.replace(/'(?:[^']|'')*'/g, "''")
  for (const m of bare.matchAll(/("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\)?(?:::[A-Za-z_][A-Za-z0-9_ ]*?(?:\[\])?)?\s*=(?!=)/g)) {
    const at = m.index ?? 0
    if (bare[at - 1] === ':') continue // a type name ('x'::text = …), not a column
    if (bare[at - 1] === '(' && /[A-Za-z0-9_]/.test(bare[at - 2] ?? '')) continue // in a function call: lower(email) = …
    const name = m[1].startsWith('"') ? m[1].slice(1, -1).replace(/""/g, '"') : m[1]
    if (!out.includes(name) && !/^(true|false|null)$/i.test(name)) out.push(name)
    if (out.length === 3) break
  }
  return out
}

const quoteName = (name: string) => (/^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`)

function verdictOf(nodes: PlanNode[]): ExplainModel['verdict'] {
  const bad = nodes.find((n) => n.tone === 'bad')
  if (bad) return { tone: 'bad', text: `Full table read: ${bad.relation}` }
  const indexes = [...new Set(nodes.map((n) => n.index).filter((i): i is string => !!i))]
  if (indexes.length > 0) {
    return { tone: 'ok', text: `Index used: ${indexes.slice(0, 2).join(', ')}${indexes.length > 2 ? ` and ${indexes.length - 2} more` : ''}` }
  }
  if (nodes.some((n) => n.type === 'Seq Scan')) return { tone: 'plain', text: 'No index used' }
  return { tone: 'plain', text: 'No table read' }
}

// titleOf names a step as psql does: "Parallel Seq Scan", "Hash Left Join",
// "Partial HashAggregate", "Delete".
export function titleOf(raw: Raw): string {
  const type = str(raw['Node Type']) ?? 'Step'
  const parallel = raw['Parallel Aware'] === true ? 'Parallel ' : ''
  const join = str(raw['Join Type'])
  switch (type) {
    case 'Aggregate': {
      const name = { Sorted: 'GroupAggregate', Hashed: 'HashAggregate', Mixed: 'MixedAggregate' }[str(raw.Strategy) ?? ''] ?? 'Aggregate'
      const mode = str(raw['Partial Mode'])
      return `${mode && mode !== 'Simple' ? `${mode} ` : ''}${parallel}${name}`
    }
    case 'Nested Loop':
    case 'Hash Join':
    case 'Merge Join': {
      if (!join || join === 'Inner') return type
      return `${type === 'Nested Loop' ? type : type.replace(' Join', '')} ${join} Join`
    }
    case 'ModifyTable':
      return str(raw.Operation) ?? 'Modify'
    case 'SetOp':
      return `${str(raw.Strategy) === 'Hashed' ? 'HashSetOp' : 'SetOp'} ${str(raw.Command) ?? ''}`.trim()
    default:
      return parallel + type
  }
}

function onOf(raw: Raw): string {
  const relation = str(raw['Relation Name'])
  const alias = str(raw.Alias)
  const named = relation ? `${relation}${alias && alias !== relation ? ` ${alias}` : ''}` : ''
  const index = str(raw['Index Name'])
  if (index && relation) return `${index} on ${named}`
  if (index) return index
  if (named) return named
  if (str(raw['CTE Name'])) return `${raw['CTE Name']}${alias && alias !== raw['CTE Name'] ? ` ${alias}` : ''}`
  if (str(raw['Function Name'])) return `${raw['Function Name']}${alias && alias !== raw['Function Name'] ? ` ${alias}` : ''}`
  if (alias) return alias
  return ''
}

// ----- Plain words -----

// describe says in plain words what a step does.
export function describe(n: PlanNode): string[] {
  const r = n.raw
  const rel = n.relation ?? 'the table'
  const idx = n.index ?? 'the index'
  const parallel = n.parallel && /Scan$/.test(n.type) ? ' Several processes each read a part of it at the same time.' : ''
  switch (n.type) {
    case 'Seq Scan':
      return [`Postgres reads every row of ${rel}, page after page${str(r.Filter) ? ', and keeps only the rows that match the filter' : ''}.${parallel}`]
    case 'Index Scan':
      return [`Postgres finds the rows in the index ${idx}, then reads each of those rows from ${rel}.${str(r['Scan Direction']) === 'Backward' ? ' It reads the index from the end, for a descending order.' : ''}`]
    case 'Index Only Scan':
      return [`Postgres reads only the index ${idx}: it holds every column the query needs, so the table isn't read.`,
        ...(num(r['Heap Fetches']) ? [`${count(num(r['Heap Fetches']) ?? 0)} rows still needed a look at ${rel}, because its visibility map isn't up to date (VACUUM updates it).`] : [])]
    case 'Bitmap Index Scan':
      return [`Postgres reads the index ${idx} and makes a map (a bitmap) of the pages of the table that hold matching rows. This step doesn't read the table.`]
    case 'Bitmap Heap Scan': {
      const exact = num(r['Exact Heap Blocks'])
      const lossy = num(r['Lossy Heap Blocks'])
      return [`Postgres reads only the pages of ${rel} that the bitmap names, in page order, each one time.${parallel}`,
        ...(exact !== undefined ? [`Heap Blocks: ${count(exact)} exact${lossy ? `, ${count(lossy)} lossy (for those, every row of the page is checked again)` : ''}.`] : [])]
    }
    case 'Nested Loop':
      return ['For each row of the first input, Postgres looks up the matching rows in the second input. That is fast when the first input has few rows and the second has an index.']
    case 'Hash Join':
      return ['Postgres puts the rows of the second input into a hash table in memory, then looks up each row of the first input in it.']
    case 'Hash':
      return [`This builds the hash table for the join above${(num(r['Hash Batches']) ?? 1) > 1 ? `, in ${num(r['Hash Batches'])} batches on disk, because it didn't fit in work_mem` : ', in memory'}.`]
    case 'Merge Join':
      return ['Both inputs come sorted on the join key, so Postgres walks through them side by side.']
    case 'Sort':
    case 'Incremental Sort': {
      const keys = Array.isArray(r['Sort Key']) ? (r['Sort Key'] as string[]).join(', ') : ''
      return [`Postgres sorts the rows${keys ? ` by ${keys}` : ''}.${str(r['Sort Method']) ? ` Method: ${r['Sort Method']}, ${count(num(r['Sort Space Used']) ?? 0)} kB in ${str(r['Sort Space Type'])?.toLowerCase() ?? 'memory'}.` : ''}`]
    }
    case 'Aggregate': {
      const mode = str(r['Partial Mode'])
      const how = { Hashed: 'groups the rows with a hash table and computes the totals (count, sum…) of each group',
        Sorted: 'computes the totals (count, sum…) of each group, from rows sorted by the group key',
        Mixed: 'computes the totals (count, sum…) of several groupings' }[str(r.Strategy) ?? ''] ?? 'computes the totals (count, sum…) over all its rows'
      return [`Postgres ${how}.${mode === 'Partial' ? ' Each process computes a part; a step above finishes it.' : mode === 'Finalize' ? ' It finishes the parts that each process computed.' : ''}`]
    }
    case 'Limit':
      return [`Postgres stops after ${n.rowsOut !== undefined ? count(n.rowsOut) : 'the first'} rows: the steps below stop early too.`]
    case 'Gather':
    case 'Gather Merge':
      return [`This collects the rows of ${num(r['Workers Launched']) ?? num(r['Workers Planned']) ?? 'the'} worker processes and the main process${n.type === 'Gather Merge' ? ', and keeps them in sorted order' : ''}.`]
    case 'Append':
    case 'Merge Append':
      return ['This puts the rows of its inputs one after the other: for example the partitions of a table, or a UNION ALL.']
    case 'Materialize':
      return ['This keeps the rows of its input in memory, so the step above can read them again without a new read.']
    case 'Memoize':
      return [`This keeps the result of each lookup, so a repeated key isn't looked up again.${num(r['Cache Hits']) !== undefined ? ` Hits: ${count(num(r['Cache Hits']) ?? 0)}, misses: ${count(num(r['Cache Misses']) ?? 0)}.` : ''}`]
    case 'CTE Scan':
      return [`This reads the rows of the WITH query ${str(r['CTE Name']) ?? ''}.`]
    case 'Subquery Scan':
      return ['This reads the rows of a subquery.']
    case 'Function Scan':
      return [`Postgres calls ${str(r['Function Name']) ?? 'a function'}() and reads the rows it returns.`]
    case 'Values Scan':
      return ['This reads the rows of a VALUES list.']
    case 'Result':
      return ['This computes a result with no table, or checks a condition one time.']
    case 'ModifyTable':
      return [`Postgres would ${(str(r.Operation) ?? 'change').toLowerCase()} rows of ${rel}: the rows that the step below finds.`]
    case 'WindowAgg':
      return ['This computes window functions (… OVER (…)) over the rows.']
    case 'Unique':
      return ['This removes repeated rows from sorted input.']
    case 'LockRows':
      return ['This locks the rows it returns (FOR UPDATE / FOR SHARE).']
    case 'ProjectSet':
      return ['This computes functions in the select list that return several rows.']
    case 'BitmapAnd':
    case 'BitmapOr':
      return [`This combines the bitmaps of the index reads below (${n.type === 'BitmapAnd' ? 'rows in all of them' : 'rows in any of them'}).`]
    case 'SetOp':
      return ['This computes INTERSECT or EXCEPT.']
    case 'Foreign Scan':
      return ['This reads rows from a foreign table, on another server.']
    default:
      return [`${n.title}.`]
  }
}

// facts are a step's numbers and conditions, as label and value.
export function facts(n: PlanNode, analyzed: boolean): [string, string][] {
  const r = n.raw
  const out: [string, string][] = []
  const add = (label: string, v: unknown) => {
    if (v === undefined || v === null || v === '') return
    out.push([label, Array.isArray(v) ? v.join(', ') : typeof v === 'number' ? count(v) : String(v)])
  }
  if (analyzed && n.rows !== undefined) {
    out.push(['Rows', `expected ${count(n.estRows)} · got ${count(n.rows)}${n.loops > 1 ? ` per loop × ${count(n.loops)} loops = ${count(n.rowsOut ?? 0)}` : ''}`])
  } else {
    out.push(['Rows', `expected ${count(n.estRows)}`])
  }
  if (analyzed && n.self !== undefined) out.push(['Time', `${ms(n.self)} in this step · ${ms(n.time ?? 0)} with its inputs${n.parallel ? ' (per process)' : ''}`])
  out.push(['Cost', `${n.cost[0].toFixed(2)}..${n.cost[1].toFixed(2)}`])
  for (const key of ['Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'One-Time Filter', 'Sort Key', 'Group Key', 'Cache Key']) add(key, r[key])
  if (analyzed) {
    for (const key of ['Rows Removed by Filter', 'Rows Removed by Index Recheck', 'Rows Removed by Join Filter', 'Heap Fetches']) {
      const v = num(r[key])
      if (v !== undefined) add(key, key === 'Heap Fetches' ? v : Math.round(v * n.loops))
    }
    if (num(r['Exact Heap Blocks']) !== undefined) add('Heap blocks', `exact ${count(num(r['Exact Heap Blocks']) ?? 0)} · lossy ${count(num(r['Lossy Heap Blocks']) ?? 0)}`)
    if (str(r['Sort Method'])) add('Sort', `${r['Sort Method']} · ${count(num(r['Sort Space Used']) ?? 0)} kB in ${str(r['Sort Space Type'])?.toLowerCase()}`)
    if (num(r['Hash Batches']) !== undefined) add('Hash', `${count(num(r['Hash Buckets']) ?? 0)} buckets · ${num(r['Hash Batches'])} batch${num(r['Hash Batches']) === 1 ? '' : 'es'} · ${count(num(r['Peak Memory Usage']) ?? 0)} kB`)
    const pages = buffers(r)
    if (pages) add('Pages (with inputs)', pages)
  }
  if (num(r['Workers Planned']) !== undefined) add('Workers', `planned ${num(r['Workers Planned'])}${num(r['Workers Launched']) !== undefined ? ` · launched ${num(r['Workers Launched'])}` : ''}`)
  return out
}

function buffers(r: Raw): string {
  const part = (label: string, keys: [string, string][]) => {
    const bits = keys.map(([k, name]) => [num(r[k]) ?? 0, name] as const).filter(([v]) => v > 0).map(([v, name]) => `${name}=${v}`)
    return bits.length ? `${label} ${bits.join(' ')}` : ''
  }
  return [
    part('shared', [['Shared Hit Blocks', 'hit'], ['Shared Read Blocks', 'read'], ['Shared Dirtied Blocks', 'dirtied'], ['Shared Written Blocks', 'written']]),
    part('local', [['Local Hit Blocks', 'hit'], ['Local Read Blocks', 'read'], ['Local Dirtied Blocks', 'dirtied'], ['Local Written Blocks', 'written']]),
    part('temp', [['Temp Read Blocks', 'read'], ['Temp Written Blocks', 'written']]),
  ].filter(Boolean).join(' · ')
}

// ----- The arrow from a step to the step above -----

export function edgeLabel(n: PlanNode, analyzed: boolean): { label: string; sub: string } {
  if (!analyzed || n.rowsOut === undefined) return { label: `~${count(n.estRows)} rows`, sub: 'expected' }
  if (n.loops > 1) return { label: `${count(n.rowsOut)} rows`, sub: `${count(n.rows ?? 0)} × ${count(n.loops)} ${n.parallel ? 'processes' : 'loops'}` }
  return { label: `${count(n.rowsOut)} row${n.rowsOut === 1 ? '' : 's'}`, sub: `expected ${count(n.estRows)}` }
}

// ----- Plan text, as psql shows it -----

export type TextLine = { text: string; node?: number }

export function planText(model: ExplainModel): TextLine[] {
  const lines: TextLine[] = []
  // indent: where a step's "->" goes. A SubPlan, InitPlan or CTE is named
  // on a line of its own there, and its step goes 2 further.
  const emit = (n: PlanNode, indent: number) => {
    const r = n.raw
    if (n.subplan && n.depth > 0) {
      lines.push({ text: `${' '.repeat(indent)}${n.subplan}`, node: n.id })
      indent += 2
    }
    const pad = ' '.repeat(indent)
    const width = num(r['Plan Width']) ?? 0
    let head = `${n.title}${n.on ? `${n.index && n.relation && n.type !== 'Bitmap Index Scan' ? ' using ' : ' on '}${n.on}` : ''}  (cost=${n.cost[0].toFixed(2)}..${n.cost[1].toFixed(2)} rows=${n.estRows} width=${width})`
    if (model.analyzed && num(r['Actual Total Time']) !== undefined) {
      head += ` (actual time=${num(r['Actual Startup Time'])?.toFixed(3)}..${num(r['Actual Total Time'])?.toFixed(3)} rows=${n.rows} loops=${n.loops})`
    } else if (model.analyzed && r['Actual Loops'] === 0) {
      head += ' (never executed)'
    }
    lines.push({ text: n.depth === 0 ? head : `${pad}->  ${head}`, node: n.id })
    const detail = ' '.repeat(n.depth === 0 ? 2 : indent + 6)
    for (const [label, value] of detailLines(n, model.analyzed)) lines.push({ text: `${detail}${label}: ${value}`, node: n.id })
    for (const c of n.children) emit(c, n.depth === 0 ? 2 : indent + 6)
  }
  emit(model.root, 0)
  if (model.planningMs !== undefined) lines.push({ text: `Planning Time: ${model.planningMs.toFixed(3)} ms` })
  for (const t of model.triggers) lines.push({ text: `Trigger ${t.name}${t.relation ? ` on ${t.relation}` : ''}: time=${t.ms.toFixed(3)} calls=${t.calls}` })
  if (model.executionMs !== undefined) lines.push({ text: `Execution Time: ${model.executionMs.toFixed(3)} ms` })
  return lines
}

function detailLines(n: PlanNode, analyzed: boolean): [string, string][] {
  const r = n.raw
  const out: [string, string][] = []
  const add = (label: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '') out.push([label, Array.isArray(v) ? v.join(', ') : String(v)])
  }
  for (const key of ['Workers Planned', 'Workers Launched', 'Sort Key', 'Group Key', 'Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'One-Time Filter', 'Cache Key']) add(key, r[key])
  if (analyzed) {
    // As psql: a count of removed rows shows only when it isn't 0.
    for (const key of ['Rows Removed by Join Filter', 'Rows Removed by Filter', 'Rows Removed by Index Recheck']) add(key, num(r[key]) || undefined)
    add('Heap Fetches', num(r['Heap Fetches']))
    if (num(r['Exact Heap Blocks']) !== undefined) {
      add('Heap Blocks', `exact=${num(r['Exact Heap Blocks'])}${num(r['Lossy Heap Blocks']) ? ` lossy=${num(r['Lossy Heap Blocks'])}` : ''}`)
    }
    if (str(r['Sort Method'])) add('Sort Method', `${r['Sort Method']}  ${str(r['Sort Space Type']) === 'Disk' ? 'Disk' : 'Memory'}: ${num(r['Sort Space Used'])}kB`)
    if (num(r['Hash Buckets']) !== undefined) add('Buckets', `${num(r['Hash Buckets'])}  Batches: ${num(r['Hash Batches'])}  Memory Usage: ${num(r['Peak Memory Usage'])}kB`)
    if (num(r['Cache Hits']) !== undefined) add('Hits', `${num(r['Cache Hits'])}  Misses: ${num(r['Cache Misses'])}  Evictions: ${num(r['Cache Evictions'])}  Overflows: ${num(r['Cache Overflows'])}`)
    const b = buffers(r)
    if (b) add('Buffers', b)
  }
  return out
}

// ----- Numbers -----

export const count = (v: number) => Math.round(v).toLocaleString('en-US')
const percent = (v: number) => `${(v * 100).toFixed(v >= 0.999 && v < 1 ? 3 : 1).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}%`
export const ms = (v: number) => `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(3)} ms`
