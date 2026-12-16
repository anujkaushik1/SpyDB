// The check before a dangerous query: an UPDATE or DELETE with no WHERE, a
// TRUNCATE, or a DROP. SqlEditor asks before it runs one, with the row count
// first ("This changes all 2,40,000 rows"). Read on the SQL text only, so it
// works the same for Postgres, ClickHouse and DuckDB. No React or Wails
// imports, so the unit tests can load it.
import { splitStatements } from './sqlStatements'

export type DangerKind = 'update' | 'delete' | 'truncate' | 'drop'

export type Danger = {
  kind: DangerKind
  object: string // what a DROP drops: 'table', 'schema', 'materialized view', 'index'…; 'table' for the others
  written: string // the name as the SQL wrote it: public."Orders"
  schema: string // its parts, unquoted: '' when the SQL gave none
  name: string
  statement: string // the whole statement, for the preview
  counts: boolean // the object holds rows of its own, so they can be counted (a table, a materialized view)
}

type Token = { text: string; upper: string; quoted: boolean; depth: number }

// Words, quoted names and single characters, at their parentheses depth.
// Comments and string literals are dropped (a string never names a table).
function tokens(sql: string): Token[] {
  const out: Token[] = []
  let depth = 0
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    const next = sql[i + 1]
    if (/\s/.test(c)) { i++; continue }
    if (c === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      let nest = 1
      i += 2
      while (i < sql.length && nest > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { nest++; i += 2 }
        else if (sql[i] === '*' && sql[i + 1] === '/') { nest--; i += 2 }
        else i++
      }
      continue
    }
    if (c === "'") {
      i++
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2
        else if (sql[i] === '\\' && sql[i + 1] !== undefined) i += 2 // ClickHouse escapes with a backslash
        else if (sql[i] === "'") { i++; break }
        else i++
      }
      out.push({ text: "''", upper: "''", quoted: false, depth })
      continue
    }
    if (c === '$' && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i, i + 64))) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64))![0]
      const end = sql.indexOf(tag, i + tag.length)
      i = end < 0 ? sql.length : end + tag.length
      out.push({ text: "''", upper: "''", quoted: false, depth })
      continue
    }
    if (c === '"' || c === '`') {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === c && sql[j + 1] === c) j += 2
        else if (sql[j] === c) { j++; break }
        else j++
      }
      const text = sql.slice(i, j)
      out.push({ text, upper: text, quoted: true, depth })
      i = j
      continue
    }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      let j = i + 1
      while (j < sql.length && /[A-Za-z0-9_$\u0080-￿]/.test(sql[j])) j++
      const text = sql.slice(i, j)
      out.push({ text, upper: text.toUpperCase(), quoted: false, depth })
      i = j
      continue
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1
      while (j < sql.length && /[0-9.eE]/.test(sql[j])) j++
      const text = sql.slice(i, j)
      out.push({ text, upper: text, quoted: false, depth })
      i = j
      continue
    }
    if (c === '(') { out.push({ text: c, upper: c, quoted: false, depth }); depth++; i++; continue }
    if (c === ')') { depth = Math.max(0, depth - 1); out.push({ text: c, upper: c, quoted: false, depth }); i++; continue }
    out.push({ text: c, upper: c, quoted: false, depth })
    i++
  }
  return out
}

// A quoted name without its quotes; a plain one as written. (Postgres folds
// plain names to lower case, but to_regclass gets the written name.)
const unquote = (t: Token) => (t.quoted ? t.text.slice(1, -1).replace(t.text[0] + t.text[0], t.text[0]) : t.text)

const isWord = (t: Token | undefined, ...words: string[]) => !!t && !t.quoted && words.includes(t.upper)
const isName = (t: Token | undefined) => !!t && (t.quoted || /^[A-Za-z_\u0080-￿]/.test(t.text))

type Name = { written: string; parts: string[]; end: number }

// A dotted name at tokens[at]: a, a.b, "A"."B", db.schema.t.
function readName(ts: Token[], at: number): Name | null {
  if (!isName(ts[at])) return null
  const parts = [unquote(ts[at])]
  let written = ts[at].text
  let i = at + 1
  while (ts[i]?.text === '.' && isName(ts[i + 1])) {
    parts.push(unquote(ts[i + 1]))
    written += '.' + ts[i + 1].text
    i += 2
  }
  return { written, parts, end: i }
}

const danger = (kind: DangerKind, object: string, name: Name, statement: string, counts: boolean): Danger => ({
  kind, object, written: name.written,
  schema: name.parts.length > 1 ? name.parts[name.parts.length - 2] : '',
  name: name.parts[name.parts.length - 1],
  statement, counts,
})

// WHERE true / WHERE 1 / WHERE 1 = 1: no WHERE at all, in effect. ClickHouse
// needs a WHERE in ALTER TABLE … DELETE, so "WHERE 1" is how it says "all".
function whereKeepsAll(ts: Token[], at: number): boolean {
  const tail = ts.slice(at + 1)
  const stop = tail.findIndex((t) => t.depth === 0 && isWord(t, 'RETURNING', 'SETTINGS', 'ORDER', 'LIMIT'))
  const rest = (stop < 0 ? tail : tail.slice(0, stop)).filter((t) => t.text !== ';').map((t) => t.upper).join(' ')
  return /^(TRUE|1|1 = 1|'' = '')$/.test(rest)
}

// The index of the depth-0 WHERE after `from`, or -1.
function whereAt(ts: Token[], from: number): number {
  for (let i = from; i < ts.length; i++) if (ts[i].depth === 0 && isWord(ts[i], 'WHERE')) return i
  return -1
}

const noWhere = (ts: Token[], from: number) => {
  const w = whereAt(ts, from)
  return w < 0 || whereKeepsAll(ts, w)
}

// Words that start the main statement after a WITH's queries.
const MAIN = ['UPDATE', 'DELETE', 'SELECT', 'INSERT', 'MERGE', 'VALUES', 'TABLE']

// Skips WITH a AS (…), b AS (…): the index of the main statement's first word.
function afterWith(ts: Token[]): number {
  if (!isWord(ts[0], 'WITH')) return 0
  for (let i = 1; i < ts.length; i++) {
    if (ts[i].depth === 0 && ts[i - 1].text === ')' && ts[i - 1].depth === 0 && isWord(ts[i], ...MAIN)) return i
  }
  return ts.length
}

// What DROP can drop, longest first; `counts`: it holds rows of its own.
const DROPPABLE: [string[], boolean][] = [
  [['MATERIALIZED', 'VIEW'], true],
  [['FOREIGN', 'TABLE'], false],
  [['TEMPORARY', 'TABLE'], true],
  [['TEMP', 'TABLE'], true],
  [['TABLE'], true],
  [['SCHEMA'], false],
  [['DATABASE'], false],
  [['VIEW'], false],
  [['INDEX'], false],
  [['DICTIONARY'], false],
]

function inStatement(statement: string): Danger[] {
  let ts = tokens(statement)
  if (ts.length === 0) return []
  // EXPLAIN only plans; EXPLAIN ANALYZE runs the statement too.
  if (isWord(ts[0], 'EXPLAIN')) {
    let i = 1
    let analyze = false
    if (ts[1]?.text === '(') {
      for (i = 2; i < ts.length && !(ts[i].text === ')' && ts[i].depth === 0); i++) if (isWord(ts[i], 'ANALYZE', 'ANALYSE')) analyze = true
      i++
    }
    while (isWord(ts[i], 'ANALYZE', 'ANALYSE', 'VERBOSE')) { if (!isWord(ts[i], 'VERBOSE')) analyze = true; i++ }
    if (!analyze) return []
    ts = ts.slice(i) // the options' parentheses are closed: depths stay right
  }
  const start = afterWith(ts)
  const first = ts[start]
  if (!first) return []

  if (isWord(first, 'UPDATE')) {
    let i = start + 1
    if (isWord(ts[i], 'ONLY')) i++
    const name = readName(ts, i)
    if (!name) return []
    return noWhere(ts, name.end) ? [danger('update', 'table', name, statement, true)] : []
  }

  if (isWord(first, 'DELETE')) {
    let i = start + 1
    if (!isWord(ts[i], 'FROM')) return []
    i++
    if (isWord(ts[i], 'ONLY')) i++
    const name = readName(ts, i)
    if (!name) return []
    return noWhere(ts, name.end) ? [danger('delete', 'table', name, statement, true)] : []
  }

  if (isWord(first, 'TRUNCATE')) {
    let i = start + 1
    if (isWord(ts[i], 'TEMPORARY')) i++
    if (isWord(ts[i], 'DATABASE')) {
      i++
      if (isWord(ts[i], 'IF') && isWord(ts[i + 1], 'EXISTS')) i += 2
      const name = readName(ts, i)
      return name ? [danger('truncate', 'database', name, statement, false)] : []
    }
    if (isWord(ts[i], 'TABLE')) i++
    if (isWord(ts[i], 'IF') && isWord(ts[i + 1], 'EXISTS')) i += 2
    const out: Danger[] = []
    for (;;) {
      if (isWord(ts[i], 'ONLY')) i++
      const name = readName(ts, i)
      if (!name) break
      out.push(danger('truncate', 'table', name, statement, true))
      i = name.end
      if (ts[i]?.text === '*') i++
      if (ts[i]?.text !== ',') break
      i++
    }
    return out
  }

  if (isWord(first, 'DROP')) {
    let i = start + 1
    const kind = DROPPABLE.find(([words]) => words.every((w, k) => isWord(ts[i + k], w)))
    if (!kind) return []
    const [words, counts] = kind
    i += words.length
    if (isWord(ts[i], 'CONCURRENTLY')) i++
    if (isWord(ts[i], 'IF') && isWord(ts[i + 1], 'EXISTS')) i += 2
    const object = words.filter((w) => w !== 'TEMPORARY' && w !== 'TEMP').join(' ').toLowerCase()
    const out: Danger[] = []
    for (;;) {
      const name = readName(ts, i)
      if (!name) break
      out.push(danger('drop', object, name, statement, counts))
      i = name.end
      if (ts[i]?.text !== ',') break
      i++
    }
    return out
  }

  // ClickHouse: ALTER TABLE t [ON CLUSTER c] DELETE WHERE 1, or UPDATE x = 1 WHERE 1.
  if (isWord(first, 'ALTER') && isWord(ts[start + 1], 'TABLE')) {
    const name = readName(ts, start + 2)
    if (!name) return []
    let i = name.end
    if (isWord(ts[i], 'ON') && isWord(ts[i + 1], 'CLUSTER')) i += 3
    if (isWord(ts[i], 'DELETE') && noWhere(ts, i)) return [danger('delete', 'table', name, statement, true)]
    if (isWord(ts[i], 'UPDATE') && noWhere(ts, i)) return [danger('update', 'table', name, statement, true)]
  }
  return []
}

// Every dangerous statement in `sql`, in order. [] when it is safe to run.
export function findDangers(sql: string): Danger[] {
  return splitStatements(sql).flatMap((s) => inStatement(s.text))
}

// What the user types to run it on Production: the first thing's own name.
export const nameToType = (dangers: Danger[]) => dangers[0]?.name ?? ''

// A typed name matches as written or without its schema, in any case.
export function typedMatches(typed: string, d: Danger): boolean {
  const t = typed.trim().toLowerCase()
  if (!t) return false
  return t === d.name.toLowerCase() || t === d.written.toLowerCase() || t === `${d.schema}.${d.name}`.toLowerCase()
}

// The verb of the dialog's title, for one kind.
const VERB: Record<DangerKind, string> = { update: 'changes', delete: 'deletes', truncate: 'deletes', drop: 'drops' }

export type CountLike = { rows: number; exact: boolean; found: boolean } // -1 rows: unknown

const fmt = (n: number) => n.toLocaleString()
const rowsWord = (n: number) => (n === 1 ? 'row' : 'rows')

// The dialog's title, the count first when there is one:
// "This changes all 2,40,000 rows", "This drops a table with 12 rows".
// `counts` lines up with `dangers`; undefined while counting.
export function dangerTitle(dangers: Danger[], counts: (CountLike | undefined)[] | null): string {
  if (dangers.length === 0) return ''
  const known = counts && dangers.every((d, i) => !d.counts || (counts[i]?.found && counts[i]!.rows >= 0))
  const total = known ? dangers.reduce((sum, d, i) => sum + (d.counts ? counts![i]!.rows : 0), 0) : -1
  const exact = known && dangers.every((d, i) => !d.counts || counts![i]!.exact)
  const about = exact ? '' : '~'
  if (dangers.length === 1) {
    const d = dangers[0]
    if (d.kind === 'drop' || (d.kind === 'truncate' && d.object === 'database')) {
      if (!d.counts) return d.object === 'schema' || d.object === 'database'
        ? `This ${VERB[d.kind]} the ${d.object} ${d.name} and everything in it`
        : `This drops the ${d.object} ${d.name}`
      return total >= 0 ? `This drops a ${d.object} with ${about}${fmt(total)} ${rowsWord(total)}` : `This drops the ${d.object} ${d.name}`
    }
    if (total >= 0) return total === 1 && exact ? `This ${VERB[d.kind]} the only row of ${d.name}` : `This ${VERB[d.kind]} all ${about}${fmt(total)} ${rowsWord(total)}`
    return `This ${VERB[d.kind]} every row of ${d.name}`
  }
  const kinds = new Set(dangers.map((d) => d.kind === 'truncate' ? 'delete' : d.kind))
  const verb = kinds.size === 1 ? VERB[dangers[0].kind] : 'changes'
  const things = `${dangers.length} ${dangers.every((d) => d.object === 'table') ? 'tables' : 'objects'}`
  if (total >= 0 && dangers.some((d) => d.counts)) return `This ${verb} ${exact ? '' : 'about '}${fmt(total)} ${rowsWord(total)} in ${things}`
  return `This ${verb} ${things}`
}

// One line under the title: why SpyDB asks.
export function dangerReason(d: Danger): string {
  switch (d.kind) {
    case 'update': return 'The UPDATE has no WHERE, so it sets every row.'
    case 'delete': return 'The DELETE has no WHERE, so it removes every row.'
    case 'truncate': return d.object === 'database' ? 'TRUNCATE DATABASE empties every table in it.' : 'TRUNCATE empties the whole table at once.'
    case 'drop': return d.counts ? 'DROP removes the table and all its rows.' : `DROP removes the ${d.object}.`
  }
}
