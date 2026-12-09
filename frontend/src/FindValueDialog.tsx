import type { CancellablePromise } from '@wailsio/runtime'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { DBService } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { Service as ClickHouse } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import { Service as Dynamo } from '../bindings/github.com/anujkaushik1/SpyDB/dynamo'
import { errorMessage, isCancelled } from './Banner'
import { Spinner, TableIcon } from './icons'
import { isMac } from './platform'
import {
  failed, foundText, fromDynamo, fromSql, hitPlace, inOrder, keyOf, problemLine, progressText, rowsWord, runPool, skipLine,
  type FindEngine, type Hit, type Outcome,
} from './valueSearch'

// ⇧⌘F / Ctrl+Shift+F, for the tooltips.
export const findValueKeys = isMac ? '⇧⌘F' : 'Ctrl+Shift+F'

// Rows of text with a magnifier (Lucide's text-search): a value in the rows.
export const FindValueIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 6H3" /><path d="M10 12H3" /><path d="M10 18H3" /><circle cx="17" cy="15" r="3" /><path d="m21 19-1.9-1.9" />
  </svg>
)

type Query = { value: string; part: boolean; rowLimit: number; timeoutMs: number }
type TableRef = { schema: string; table: string; qualifiedName: string }

// Each engine's two calls: the tables to search (Postgres and ClickHouse
// list only those with a column that can hold the value), and one table's
// search. The search's promise keeps cancel(), for Stop.
const apis: Record<FindEngine, {
  plan: (q: Query) => Promise<TableRef[]>
  search: (q: Query, t: TableRef, force: boolean) => { call: CancellablePromise<unknown>; outcome: Promise<Outcome> }
}> = {
  postgres: {
    plan: async (q) => (await DBService.PlanValueSearch(q)) ?? [],
    search: (q, t, force) => { const call = DBService.SearchTableForValue(q, t.schema, t.table, force); return { call, outcome: call.then(fromSql) } },
  },
  clickhouse: {
    plan: async (q) => (await ClickHouse.PlanValueSearch(q)) ?? [],
    search: (q, t, force) => { const call = ClickHouse.SearchTableForValue(q, t.schema, t.table, force); return { call, outcome: call.then(fromSql) } },
  },
  dynamo: {
    plan: async () => ((await Dynamo.ListTables()) ?? []).map((name) => ({ schema: '', table: name, qualifiedName: name })),
    search: (q, t) => { const call = Dynamo.SearchTableForValue(q.value, t.table); return { call, outcome: call.then((r) => fromDynamo(r)) } },
  },
}

const PARALLEL = 3 // tables searched at once (Go also lets at most 3 of its queries run at once)

type Props = {
  engine: FindEngine
  shown: boolean // closed, it keeps its results for next time
  onClose: () => void
  onOpen: (outcome: Outcome, hit: Hit, value: string, part: boolean) => void // a hit clicked: its table, filtered
}

// Find a value in every table: type a PAN or a UUID, and see each table
// and column that holds it. The tables are searched a few at a time, the
// results listed as they come; Stop cancels the calls still running (Go
// stops their queries on the server). Big tables are searched only in
// their indexed columns, views not at all: "Search anyway" does those.
export default function FindValueDialog({ engine, shown, onClose, onOpen }: Props) {
  const [value, setValue] = useState('')
  const [part, setPart] = useState(false)
  const [outcomes, setOutcomes] = useState<Outcome[]>([])
  const [order, setOrder] = useState<string[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [done, setDone] = useState(0)
  const [running, setRunning] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [searched, setSearched] = useState<Query | null>(null) // the last search, for Search anyway and Enter
  const [forcing, setForcing] = useState<Set<string>>(new Set())
  const [active, setActive] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const runSeq = useRef(0)
  const calls = useRef(new Set<CancellablePromise<unknown>>())
  const api = apis[engine]
  const canPart = engine !== 'dynamo' // DynamoDB finds items by a whole key value only

  useEffect(() => {
    if (shown) {
      input.current?.focus()
      input.current?.select()
    }
  }, [shown])
  useEffect(() => () => cancelAll(), []) // gone (another connection shown): its calls stop
  useEffect(() => { list.current?.querySelector('.value-search-hit.active')?.scrollIntoView({ block: 'nearest' }) }, [active])

  const cancelAll = () => {
    for (const call of calls.current) call.cancel()
    calls.current.clear()
  }

  const stop = () => {
    runSeq.current++
    cancelAll()
    if (running || forcing.size > 0) setStopped(true)
    setForcing(new Set())
    setRunning(false)
  }

  const search = async () => {
    const q: Query = { value: value.trim(), part: canPart && part, rowLimit: 0, timeoutMs: 0 }
    if (!q.value) return
    stop()
    const seq = ++runSeq.current
    const current = () => seq === runSeq.current
    setSearched(q)
    setOutcomes([]); setOrder([]); setTotal(null); setDone(0); setError(null); setStopped(false); setActive(-1)
    setRunning(true)
    let tables: TableRef[]
    try {
      tables = await api.plan(q)
    } catch (err) {
      if (current()) { setError(errorMessage(err)); setRunning(false) }
      return
    }
    if (!current()) return
    setOrder(tables.map(keyOf))
    setTotal(tables.length)
    await runPool(tables, PARALLEL, async (t) => {
      const { call, outcome } = api.search(q, t, false)
      calls.current.add(call)
      try {
        const o = await outcome
        if (current()) setOutcomes((list) => [...list, o])
      } catch (err) {
        if (current() && !isCancelled(err)) setOutcomes((list) => [...list, failed(t.schema, t.table, t.qualifiedName, errorMessage(err))])
      } finally {
        calls.current.delete(call)
        if (current()) setDone((n) => n + 1)
      }
    }, () => !current())
    if (current()) setRunning(false)
  }

  // Search anyway: the table's every column, big or a view.
  const searchAnyway = async (o: Outcome) => {
    if (!searched) return
    const key = keyOf(o)
    const seq = runSeq.current
    setForcing((s) => new Set(s).add(key))
    const { call, outcome } = api.search(searched, o, true)
    calls.current.add(call)
    try {
      const next = await outcome
      if (seq === runSeq.current) setOutcomes((list) => list.map((x) => (keyOf(x) === key ? next : x)))
    } catch (err) {
      if (seq === runSeq.current && !isCancelled(err)) setOutcomes((list) => list.map((x) => (keyOf(x) === key ? failed(o.schema, o.table, o.qualifiedName, errorMessage(err)) : x)))
    } finally {
      calls.current.delete(call)
      setForcing((s) => { const n = new Set(s); n.delete(key); return n })
    }
  }

  const close = () => {
    stop()
    onClose()
  }

  const sorted = inOrder(outcomes, order)
  const hits = sorted.flatMap((o) => o.found.map((hit) => ({ o, hit })))
  const skips = sorted.filter((o) => skipLine(o) !== '' && !(o.never && engine === 'dynamo'))
  const problems = sorted.filter((o) => problemLine(o) !== '')
  const tablesFound = new Set(hits.map((h) => keyOf(h.o))).size
  const changed = !searched || searched.value !== value.trim() || searched.part !== (canPart && part)

  const open = (o: Outcome, hit: Hit) => {
    if (searched) onOpen(o, hit, searched.value, searched.part)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (hits.length > 0) setActive((i) => Math.min(Math.max(i + (e.key === 'ArrowDown' ? 1 : -1), 0), hits.length - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (!changed && active >= 0 && hits[active]) open(hits[active].o, hits[active].hit)
      else search()
    }
  }

  if (!shown) return null
  const what = engine === 'dynamo' ? 'items' : 'rows'
  return (
    <div className="palette-backdrop" onMouseDown={close} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }}>
      <div className="palette value-search" role="dialog" aria-label="Find a value in every table" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-search">
          <FindValueIcon />
          <input
            ref={input}
            value={value}
            onChange={(e) => { setValue(e.target.value); setActive(-1) }}
            onKeyDown={onKeyDown}
            placeholder="Find a value in every table: a PAN, a UUID, an id…"
            aria-label="Value to find"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
          />
          {running || forcing.size > 0 ? (
            <button type="button" className="btn btn-danger btn-sm" onClick={stop} title="Stop: cancel the queries still running">
              <Spinner /> Stop
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={search} disabled={!value.trim()}>Search</button>
          )}
        </div>
        <div className="value-search-options">
          {canPart ? (
            <label className="checkbox-label">
              <input type="checkbox" checked={part} onChange={(e) => setPart(e.target.checked)} /> Match part of the text
            </label>
          ) : (
            <span className="value-search-note" title="A Scan reads (and AWS charges for) every item, so the search never scans">
              By keys only: each table’s partition key and its global indexes’
            </span>
          )}
          {(running || total != null || stopped) && (
            <span className="value-search-progress" aria-live="polite">
              {running && <Spinner />}
              {[progressText(done, total, running, stopped), stopped ? 'stopped' : '', foundText(tablesFound, running, stopped)].filter(Boolean).join(' · ')}
            </span>
          )}
        </div>
        {error && <p className="value-search-error">{error}</p>}

        {(hits.length > 0 || skips.length > 0 || problems.length > 0) && (
          <ul className="palette-list value-search-results" ref={list} role="listbox" aria-label="Where the value is">
            {hits.map(({ o, hit }, i) => (
              <li key={`${keyOf(o)}\u0000${hit.index}\u0000${hit.column}`} role="option" aria-selected={i === active}
                  className={i === active ? 'palette-item value-search-hit active' : 'palette-item value-search-hit'}
                  data-table={o.table} data-column={hit.column} data-count={hit.capped ? `${hit.count}+` : String(hit.count)}
                  onMouseMove={() => setActive(i)} onClick={() => open(o, hit)}
                  title={`Open ${o.qualifiedName} with ${hit.column} ${searched?.part ? 'containing' : '='} “${searched?.value}”`}>
                <span className="tree-icon kind-table"><TableIcon /></span>
                <span className="palette-name">
                  {o.schema && <span className="palette-schema">{o.schema}.</span>}{o.table}
                </span>
                <span className="value-search-column">{hitPlace(hit)}</span>
                <span className="value-search-type">{hit.type}</span>
                <span className="value-search-count">{rowsWord(hit.count, hit.capped, engine)}</span>
              </li>
            ))}
            {skips.length > 0 && <li className="palette-group" role="presentation">Not searched ({skips.length})</li>}
            {skips.map((o) => (
              <li key={`skip\u0000${keyOf(o)}`} className="value-search-skip" data-table={o.table}>
                <span className="palette-name"><span className="palette-schema">{o.schema && `${o.schema}.`}</span>{o.table}</span>
                <span className="value-search-why">skipped: {skipLine(o)}</span>
                {!o.never && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={forcing.has(keyOf(o))} onClick={() => searchAnyway(o)}
                          title={`Search every column of it that can hold the value, ${what} with no index too`}>
                    {forcing.has(keyOf(o)) ? <Spinner /> : null} Search anyway
                  </button>
                )}
              </li>
            ))}
            {problems.length > 0 && <li className="palette-group" role="presentation">Problems ({problems.length})</li>}
            {problems.map((o) => (
              <li key={`problem\u0000${keyOf(o)}`} className="value-search-problem" data-table={o.table}>
                <span className="palette-name"><span className="palette-schema">{o.schema && `${o.schema}.`}</span>{o.table}</span>
                <span className="value-search-why">{problemLine(o)}</span>
              </li>
            ))}
          </ul>
        )}

        <div className="palette-footer">
          <span><kbd>↵</kbd> search</span>
          <span><kbd>↑</kbd> <kbd>↓</kbd> pick, <kbd>↵</kbd> open</span>
          <span><kbd>esc</kbd> close</span>
          <span className="value-search-limits">{engine === 'dynamo' ? 'Query only, never Scan' : 'read-only · 5 s a query · over 200k rows: indexed columns only'}</span>
        </div>
      </div>
    </div>
  )
}
