// The tabs that come back after a restart: each connection's open tabs in
// a stored form (session.json, kept by Go's SessionService), and back again.
// Pure functions, so the unit tests can load them: no React or Wails
// imports (the type imports go away when the code runs).
import type { DBConfig, TableFilter, TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { Sort } from './DataGrid'
import type { SqlEngine } from './sqlApi'
import type { Tab } from './TabBar'
import type { Level } from './diagram/model'
import type { Point } from './diagram/layout'

// What App knows of each open tab beyond the Tab itself: a table tab's
// applied filters, sort and hidden columns, a query or PartiQL tab's text.
export type TabState = { filters?: TableFilter[]; sql?: string; sort?: Sort; hidden?: string[]; diagram?: DiagramState }

// An ER diagram tab as kept: its schemas, its detail level, and the tables moved by hand (where to).
export type DiagramState = { schemas: string[]; level: Level; moved: Record<string, Point> }

export type StoredTable = { schema: string; name: string }

// One tab as kept. Not kept: unsaved cell edits, results, the page shown,
// a table tab's </> SQL, a compare side's own filters.
export type StoredTab =
  | { kind: 'table'; engine: SqlEngine; table: StoredTable; filters: TableFilter[]; sort: Sort; hidden: string[] }
  | { kind: 'query'; engine: SqlEngine; title: string; sql: string; savedQueryId?: string }
  | { kind: 'compare'; engine: SqlEngine | 'dynamo'; left: StoredTable; right: StoredTable }
  | { kind: 'dynamo-table'; table: string }
  | { kind: 'dynamo-query'; title: string; statement: string }
  | { kind: 'connections' }
  | { kind: 'monitor' }
  | { kind: 'diagram'; schemas: string[]; level: Level; moved: Record<string, Point> }

// A connection's tabs, in their order, and the index of the active one (-1: none).
export type StoredSession = { tabs: StoredTab[]; active: number }

const storedTable = (t: TableInfo): StoredTable => ({ schema: t.schema, name: t.name })

// toStored is the stored form of one connection's tabs (in their order).
export function toStored(tabs: readonly Tab[], activeId: string, state: Readonly<Record<string, TabState>>): StoredSession {
  const out: StoredTab[] = []
  let active = -1
  for (const tab of tabs) {
    const s = state[tab.id] ?? {}
    let stored: StoredTab
    switch (tab.kind) {
      case 'table':
        stored = {
          kind: 'table', engine: tab.engine, table: storedTable(tab.table),
          filters: s.filters ?? tab.preset?.filters ?? [], sort: s.sort ?? tab.preset?.sort ?? null, hidden: s.hidden ?? tab.preset?.hidden ?? [],
        }
        break
      case 'query':
        stored = { kind: 'query', engine: tab.engine, title: tab.title, sql: s.sql ?? tab.initialSql ?? '', ...(tab.savedQueryId ? { savedQueryId: tab.savedQueryId } : {}) }
        break
      case 'compare':
        if (tab.engine === 'mongo') continue // MongoDB's tabs aren't kept yet
        stored = { kind: 'compare', engine: tab.engine, left: storedTable(tab.left), right: storedTable(tab.right) }
        break
      case 'dynamo-table':
        stored = { kind: 'dynamo-table', table: tab.table }
        break
      case 'dynamo-query':
        stored = { kind: 'dynamo-query', title: tab.title, statement: s.sql ?? tab.initialStatement ?? '' }
        break
      case 'connections':
        stored = { kind: 'connections' }
        break
      case 'monitor':
        stored = { kind: 'monitor' }
        break
      case 'diagram': {
        const d = s.diagram
        stored = { kind: 'diagram', schemas: d?.schemas ?? tab.schemas, level: d?.level ?? tab.level ?? 'all', moved: d?.moved ?? tab.moved ?? {} }
        break
      }
      default:
        continue
    }
    if (tab.id === activeId) active = out.length
    out.push(stored)
  }
  return { tabs: out, active }
}

// What fromStored needs of the connection the tabs come back to.
export type RestoreContext = {
  workspace: string // the tabs' workspace (App's)
  engine: SqlEngine | 'dynamo' // the connection's engine: tabs of another are left alone
  findTable: (table: StoredTable) => TableInfo | null // a table that is there now (DynamoDB's: schema '')
  config?: DBConfig // the connection, for a Connections tab (Postgres; no password)
  nextQueryId: () => string // a new query or PartiQL tab's id
  nextSeq: () => number // a number for a duplicate's or a compare tab's id
  nextPresetSeq: () => number // a number for a table tab's filter preset (FilterPreset.seq)
}

// The tabs as they come back: their per-tab state (for Duplicate and the
// next save), the active one ('' for none), and the tables gone since
// ("public.orders"), whose tabs are left out.
export type Restored = { tabs: Tab[]; activeId: string; leftOut: string[]; state: Record<string, TabState> }

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const text = (x: unknown) => (typeof x === 'string' ? x : '')
const tableRef = (x: unknown): StoredTable | null =>
  isObject(x) && typeof x.name === 'string' && x.name !== '' ? { schema: text(x.schema), name: x.name } : null
const filtersOf = (x: unknown): TableFilter[] =>
  Array.isArray(x) ? x.filter(isObject).filter((f) => typeof f.column === 'string' && typeof f.operator === 'string')
    .map((f) => ({ column: f.column as string, operator: f.operator as string, value: text(f.value) })) : []
const sortOf = (x: unknown): Sort =>
  isObject(x) && typeof x.column === 'string' && x.column !== '' ? { column: x.column, desc: x.desc === true } : null
const LEVEL_IDS: readonly string[] = ['all', 'keys', 'names']
const levelOf = (x: unknown): Level => (typeof x === 'string' && LEVEL_IDS.includes(x) ? x as Level : 'all')
// Tables moved by hand: finite numbers only, at most 2000 of them.
const movedOf = (x: unknown): Record<string, Point> => {
  const out: Record<string, Point> = {}
  if (!isObject(x)) return out
  for (const [k, v] of Object.entries(x).slice(0, 2000)) {
    if (isObject(v) && Number.isFinite(v.x) && Number.isFinite(v.y)) out[k] = { x: v.x as number, y: v.y as number }
  }
  return out
}
const namesOf = (x: unknown): string[] => (Array.isArray(x) ? x.filter((n): n is string => typeof n === 'string') : [])
export const tableName = (t: StoredTable) => (t.schema ? `${t.schema}.${t.name}` : t.name)

// The stored tabs as a list of objects, or none: a damaged session is no session.
function storedTabs(raw: unknown): { tabs: Record<string, unknown>[]; active: number } {
  if (!isObject(raw) || !Array.isArray(raw.tabs)) return { tabs: [], active: -1 }
  return { tabs: raw.tabs.filter(isObject), active: typeof raw.active === 'number' ? raw.active : -1 }
}

// storedTables is every table the stored tabs show, to find out which of
// them are still there before fromStored.
export function storedTables(raw: unknown): StoredTable[] {
  const out: StoredTable[] = []
  for (const t of storedTabs(raw).tabs) {
    if (t.kind === 'table') out.push(...[tableRef(t.table)].filter((x): x is StoredTable => !!x))
    else if (t.kind === 'compare') out.push(...[tableRef(t.left), tableRef(t.right)].filter((x): x is StoredTable => !!x))
    else if (t.kind === 'dynamo-table' && typeof t.table === 'string' && t.table) out.push({ schema: '', name: t.table })
  }
  return out
}

// fromStored is the tabs back from their stored form (raw as read from
// disk, so anything): an unknown kind, a tab of another engine, or a broken
// tab is left out without a word; a tab whose table is gone is left out
// and named in leftOut.
export function fromStored(raw: unknown, ctx: RestoreContext): Restored {
  const { tabs: stored, active } = storedTabs(raw)
  const sql = ctx.engine !== 'dynamo'
  const ws = ctx.workspace
  const tabs: Tab[] = []
  const state: Record<string, TabState> = {}
  const leftOut: string[] = []
  let activeId = ''
  const used = new Set<string>()
  // A second tab of the same table (Duplicate) gets an id of its own.
  const unique = (id: string) => {
    const out = used.has(id) ? `${id}#${ctx.nextSeq()}` : id
    used.add(out)
    return out
  }
  stored.forEach((t, i) => {
    let tab: Tab | null = null
    if (t.kind === 'table' && sql) {
      const ref = tableRef(t.table)
      if (!ref) return
      const table = ctx.findTable(ref)
      if (!table) { leftOut.push(tableName(ref)); return }
      const filters = filtersOf(t.filters)
      const sort = sortOf(t.sort)
      const hidden = namesOf(t.hidden)
      tab = {
        id: unique(`${ws}|table:${table.qualifiedName}`), workspace: ws, kind: 'table', engine: ctx.engine as SqlEngine, title: table.name, table,
        preset: { filters, sort, hidden, seq: ctx.nextPresetSeq() },
      }
      state[tab.id] = { filters, sort, hidden }
    } else if (t.kind === 'query' && sql) {
      const title = text(t.title).trim()
      if (!title) return
      const savedQueryId = text(t.savedQueryId)
      tab = { id: ctx.nextQueryId(), workspace: ws, kind: 'query', engine: ctx.engine as SqlEngine, title, initialSql: text(t.sql), ...(savedQueryId ? { savedQueryId } : {}) }
      state[tab.id] = { sql: text(t.sql) }
    } else if (t.kind === 'compare' && t.engine === ctx.engine) {
      const refs = [tableRef(t.left), tableRef(t.right)]
      if (!refs[0] || !refs[1]) return
      const [left, right] = refs.map((r) => ctx.findTable(r!))
      if (!left || !right) {
        leftOut.push(...refs.filter((r, k) => !(k === 0 ? left : right)).map((r) => tableName(r!)))
        return
      }
      tab = { id: unique(`${ws}|compare#${ctx.nextSeq()}`), workspace: ws, kind: 'compare', engine: ctx.engine, title: `${left.name} ⇄ ${right.name}`, left, right }
    } else if (t.kind === 'dynamo-table' && !sql) {
      if (typeof t.table !== 'string' || !t.table) return
      if (!ctx.findTable({ schema: '', name: t.table })) { leftOut.push(t.table); return }
      tab = { id: unique(`${ws}|dynamo:${t.table}`), workspace: ws, kind: 'dynamo-table', title: t.table, table: t.table }
    } else if (t.kind === 'dynamo-query' && !sql) {
      const title = text(t.title).trim()
      if (!title) return
      tab = { id: ctx.nextQueryId(), workspace: ws, kind: 'dynamo-query', title, initialStatement: text(t.statement) }
      state[tab.id] = { sql: text(t.statement) }
    } else if (t.kind === 'connections' && ctx.engine === 'postgres' && ctx.config) {
      tab = { id: unique(`${ws}|connections`), workspace: ws, kind: 'connections', title: 'Connections', config: { ...ctx.config, password: '' } }
    } else if (t.kind === 'monitor' && ctx.engine === 'postgres') {
      tab = { id: unique(`${ws}|monitor`), workspace: ws, kind: 'monitor', title: 'Monitor' }
    } else if (t.kind === 'diagram' && ctx.engine === 'postgres') {
      const schemas = namesOf(t.schemas).filter((n) => n !== '')
      if (schemas.length === 0) return
      const diagram = { schemas, level: levelOf(t.level), moved: movedOf(t.moved) }
      tab = { id: unique(`${ws}|diagram`), workspace: ws, kind: 'diagram', title: diagramTitle(schemas), schemas, level: diagram.level, moved: diagram.moved }
      state[tab.id] = { diagram }
    }
    if (!tab) return
    if (i === active) activeId = tab.id
    tabs.push(tab)
  })
  // The active tab left out: the first one shows.
  if (!activeId && tabs.length > 0) activeId = tabs[0].id
  return { tabs, activeId, leftOut: [...new Set(leftOut)], state }
}

// The highest number in the query and PartiQL tabs' titles ("Query 7",
// "PartiQL 3"), so a new tab doesn't take a number that a tab shows already.
export function highestNumber(tabs: readonly Tab[]): number {
  let top = 0
  for (const t of tabs) {
    const m = (t.kind === 'query' || t.kind === 'dynamo-query') && /^(?:Query|PartiQL) (\d+)(?: \(copy\))?$/.exec(t.title)
    if (m) top = Math.max(top, Number(m[1]))
  }
  return top
}

// An ER diagram tab's title: "ER · public", "ER · public, sales".
export const diagramTitle = (schemas: readonly string[]) => `ER · ${schemas.join(', ')}`
