import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Service as Mongo, type DocumentPage, type Filter, type Target } from '../../bindings/github.com/anujkaushik1/SpyDB/mongodb'
import Banner, { errorMessage, isCancelled } from '../Banner'
import ColumnsPicker from '../ColumnsPicker'
import { cleanHidden, shownCount } from '../columnsView'
import DataGrid, { type GridMarks, type GridView, type Sort } from '../DataGrid'
import ExportMenu, { type ExportChoice } from '../ExportMenu'
import FieldPicker from '../FieldPicker'
import { LIST_OPERATORS, linesAsList } from '../filterList'
import { ChevronIcon, ChevronLeftIcon, CodeIcon, PlusIcon, RefreshIcon, SearchIcon, Spinner, XIcon } from '../icons'
import { addSeen, docColumns, docKeys, docRows, fieldType, toDoc, withoutRepeats, type Doc, type NewField, type SeenFields } from './docGrid'
import MongoQueryEditor from './MongoQueryEditor'
import { mongoStore, replaceDocs } from './mongoStore'
import { collectionRef } from './shellText'
import { useShortcuts } from '../shortcutsContext'

const PAGE_SIZE = 50

// Keys match filterCondition in find.go (and Postgres's, where they mean the same).
const OPERATORS = [
  { value: 'eq', label: 'equals' },
  { value: 'neq', label: 'not equal' },
  { value: 'contains', label: 'contains' },
  { value: 'starts', label: 'starts with' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '≥' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '≤' },
  { value: 'in', label: 'in' },
  { value: 'not_in', label: 'not in' },
  { value: 'exists', label: 'exists' },
  { value: 'not_exists', label: 'doesn’t exist' },
]
const NO_VALUE = new Set(['exists', 'not_exists'])

type DraftFilter = { key: number; field: string; operator: string; value: string }

// Filters to show the tab with (Duplicate, Compare); a new seq applies them again.
export type MongoPreset = { filters: Filter[]; seq: number }

// Two reads came from the same collection, over the same connection.
const sameTarget = (a: Target, b: Target) =>
  a.conn === b.conn && a.database === b.database && a.collection === b.collection && a.uuid === b.uuid

type Props = {
  database: string // the tab's database: its reads, saves and commands go there, whatever the sidebar shows
  collection: string
  tabId: string
  conn: number // the open connection (ConnectionInfo.conn): a new one makes a shown tab read its documents again
  shown: boolean // the tab is on screen
  collections: string[] // the database's, for the query editor's suggestions
  preset?: MongoPreset
  onDirtyChange: (dirty: boolean) => void // unsaved edits in this tab
  onFiltersChange?: (filters: Filter[]) => void // the applied filters, for Duplicate and Compare
  onCollectionsChange: () => void // a command may have made or emptied collections: the sidebar reloads
  refreshSignal?: number // ⌘R / Ctrl+R: a change reloads the documents, as ↻ does
  onView?: (view: GridView) => void // Compare: the documents loaded
  marks?: GridMarks // Compare: the differences to draw
}

// One MongoDB collection: its documents a page at a time (FindDocuments),
// more loaded as the grid scrolls, sorted by a header click and narrowed
// by a filter bar like Postgres's; cells, ranges, paste and the JSON view
// edit them, saved by _id and checked against exactly what was loaded.
// </> swaps the filter bar for the query editor; the documents stay below
// until a command returns documents of its own.
export default function MongoCollectionTab({ database, collection, tabId, conn, shown, collections, preset, onDirtyChange, onFiltersChange, onCollectionsChange, refreshSignal, onView, marks }: Props) {
  const [queryMode, setQueryMode] = useState(false)
  const [rowsDirty, setRowsDirty] = useState(false)
  const [resultsDirty, setResultsDirty] = useState(false)
  useEffect(() => onDirtyChange(rowsDirty || resultsDirty), [rowsDirty || resultsDirty])
  const [reloadSignal, setReloadSignal] = useState(0)
  const reload = () => setReloadSignal((n) => n + 1)
  useEffect(() => { if (refreshSignal) reload() }, [refreshSignal])
  const [fields, setFields] = useState<string[]>([])

  const toggle = (on: boolean) => (
    <button type="button" className={on ? 'sql-toggle on' : 'sql-toggle'} onClick={() => { if (queryMode) reload(); setQueryMode((q) => !q) }}
            aria-pressed={on} title={on ? 'Back to the documents' : 'Write a query (find, aggregate, updateMany…)'}>
      <CodeIcon />
    </button>
  )

  return (
    <MongoQueryEditor
      tabId={tabId}
      database={database}
      initialText={`${collectionRef(collection)}.find({})`}
      active={queryMode}
      leading={toggle(true)}
      collections={collections}
      fields={fields}
      onRan={(result) => {
        // A write may have changed these documents, or made a collection.
        if (result.documents === null) {
          reload()
          onCollectionsChange()
        }
      }}
      onDirtyChange={setResultsDirty}
    >
      {(parts) => (
        <DocumentsView
          database={database}
          collection={collection}
          conn={conn}
          shown={shown}
          preset={preset}
          onFiltersChange={onFiltersChange}
          onFields={setFields}
          toggle={toggle(false)}
          reloadSignal={reloadSignal}
          top={queryMode ? parts.editor : null}
          notice={queryMode ? parts.notice : null}
          results={parts.results}
          showResults={queryMode && parts.results !== null}
          onView={onView}
          marks={marks}
          onDirtyChange={setRowsDirty}
        />
      )}
    </MongoQueryEditor>
  )
}

type ViewProps = {
  database: string
  collection: string
  conn: number
  shown: boolean
  preset?: MongoPreset
  onFiltersChange?: (filters: Filter[]) => void
  onFields: (fields: string[]) => void
  toggle: ReactNode
  reloadSignal: number
  top: ReactNode // the query editor in place of the filter bar, or null
  notice: ReactNode
  results: ReactNode
  showResults: boolean // results take the documents' place (both stay mounted, so edits survive)
  onDirtyChange: (dirty: boolean) => void
  onView?: (view: GridView) => void
  marks?: GridMarks
}

function DocumentsView({ database, collection, conn, shown, preset, onFiltersChange, onFields, toggle, reloadSignal, top, notice, results, showResults, onDirtyChange, onView, marks }: ViewProps) {
  const { keyOf } = useShortcuts() // the keys set in Keyboard shortcuts, for the hints
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<Sort>(null)
  const nextKey = useRef(1)
  const draftOf = (filters: Filter[]): DraftFilter[] =>
    filters.length > 0 ? filters.map((f) => ({ key: nextKey.current++, field: f.field, operator: f.operator, value: f.value })) : [{ key: nextKey.current++, field: '', operator: 'eq', value: '' }]
  const [draft, setDraft] = useState<DraftFilter[]>(() => draftOf(preset?.filters ?? []))
  const [applied, setApplied] = useState<Filter[]>(preset?.filters ?? [])
  useEffect(() => onFiltersChange?.(applied), [applied])
  const [reloadToken, setReloadToken] = useState(0)
  // The first page read (its target, time) and how many pages after it were loaded on as the grid scrolled.
  const [data, setData] = useState<DocumentPage | null>(null)
  const [extraPages, setExtraPages] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [docs, setDocs] = useState<Doc[]>([])
  const [seen, setSeen] = useState<SeenFields>({})
  const [added, setAdded] = useState<NewField[]>([]) // "Add field" columns no document has yet
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]) // Columns: only not drawn
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pageInput, setPageInput] = useState('1')
  const running = useRef<{ cancel: () => void }[]>([]) // the reads in flight, for Cancel
  const grid = useRef<HTMLDivElement>(null)

  const presetSeq = useRef(preset?.seq)
  useEffect(() => {
    if (!preset || preset.seq === presetSeq.current) return
    presetSeq.current = preset.seq
    setDraft(draftOf(preset.filters))
    setApplied(preset.filters)
    setPage(0)
  }, [preset])

  const query = (k: number) => Mongo.FindDocuments({
    database, collection, filters: applied, sortBy: sort?.column ?? '', sortDesc: sort?.desc ?? false, page: page + k, pageSize: PAGE_SIZE,
  })
  // The page, sort or filters changed: one page again, scrolled to the top.
  // A reload (↻, ⌘R, after a command, a new connection) reads every page
  // loaded so far again, in place. Every page must come from the same
  // collection (one Target): saves and deletes go there.
  const queryKey = JSON.stringify([database, collection, page, sort, applied])
  const lastKey = useRef('')
  useEffect(() => {
    let current = true
    const fresh = lastKey.current !== queryKey
    lastKey.current = queryKey
    running.current.forEach((c) => c.cancel())
    setLoadingMore(false)
    setLoading(true)
    setCancelled(false)
    const calls = Array.from({ length: fresh ? 1 : 1 + extraPages }, (_, k) => query(k))
    running.current = calls
    Promise.all(calls)
      .then((pages) => {
        if (!current) return
        if (pages.some((p) => !sameTarget(p.target, pages[0].target))) {
          setError('The collection changed while it was read (dropped or made again): reload it.')
          return
        }
        const got = withoutRepeats(pages.flatMap((p) => p.documents ?? []).map(toDoc))
        setData(pages[0])
        setExtraPages(pages.length - 1)
        setHasMore(pages[pages.length - 1].hasMore)
        setDocs(got)
        setSeen((s) => addSeen(s, got))
        setError(null)
        if (fresh) grid.current?.scrollTo({ top: 0 })
      })
      .catch((err) => {
        if (!current) return
        if (isCancelled(err)) setCancelled(true)
        else setError(errorMessage(err))
      })
      .finally(() => { if (current) setLoading(false) })
    return () => {
      current = false
      calls.forEach((c) => c.cancel())
    }
  }, [queryKey, reloadToken, reloadSignal])

  // A new connection (reconnected, maybe to another server) while this tab
  // was away: its documents can't be saved any more, so it reads them again
  // when it is shown (never while hidden: the connection may be another
  // server's then).
  useEffect(() => {
    if (shown && data && conn && data.target.conn !== conn && !loading) setReloadToken((t) => t + 1)
  }, [shown, conn, data])

  // Scrolled near the last row (or ↓ on it): the next page goes under the documents there are.
  const loadMore = () => {
    if (loading || loadingMore || !hasMore || !data) return
    const key = queryKey
    setLoadingMore(true)
    const call = query(1 + extraPages)
    running.current = [call]
    call
      .then((result) => {
        if (lastKey.current !== key) return
        if (!sameTarget(result.target, data.target)) {
          setError('The collection changed while it was read (dropped or made again, or SpyDB connected again): reloaded.')
          setReloadToken((t) => t + 1)
          return
        }
        const more = (result.documents ?? []).map(toDoc)
        setDocs((current) => withoutRepeats([...current, ...more]))
        setSeen((s) => addSeen(s, more))
        setExtraPages((n) => n + 1)
        setHasMore(result.hasMore)
      })
      .catch((err) => { if (!isCancelled(err)) setError(errorMessage(err)) })
      .finally(() => setLoadingMore(false))
  }
  const cancelRead = () => running.current.forEach((c) => c.cancel())

  useEffect(() => setPageInput(String(page + 1)), [page])
  useEffect(() => onFields(Object.keys(seen)), [seen])

  const target = data?.target ?? null
  const columns = useMemo(() => docColumns(docs, added), [docs, added])
  const rows = useMemo(() => docRows(columns, docs), [columns, docs])
  const keys = useMemo(() => docKeys(docs), [docs])
  const store = useMemo(() => (target ? mongoStore({
    target, docs, columns,
    onSaved: (saved) => {
      setDocs((current) => replaceDocs(current, saved))
      setSeen((s) => addSeen(s, saved))
    },
    onDeleted: (ids) => setDocs((current) => current.filter((d) => !ids.includes(d.id))),
    onNewFields: (fields) => setAdded((current) => [...current, ...fields]),
  }) : undefined), [target, docs, columns])

  const filtered = applied.length > 0
  const fieldNames = useMemo(() => {
    const names = Object.keys(seen)
    return names.includes('_id') ? ['_id', ...names.filter((n) => n !== '_id')] : names
  }, [seen])
  const firstField = fieldNames[0] ?? '_id'

  const toggleSort = (column: string) => {
    setSort((s) => (s?.column !== column ? { column, desc: false } : !s.desc ? { column, desc: true } : null))
    setPage(0)
  }
  const updateDraft = (key: number, change: Partial<DraftFilter>) => setDraft((d) => d.map((f) => (f.key === key ? { ...f, ...change } : f)))
  // Rows with no value (other than exists / doesn't exist) are left out. The
  // type comes from what the field has held. Apply always reads again.
  const applyFilters = () => {
    const ready = draft
      .map((f) => ({ field: f.field || firstField, operator: f.operator, value: NO_VALUE.has(f.operator) ? '' : f.value }))
      .filter((f) => f.field && (NO_VALUE.has(f.operator) || f.value !== ''))
      .map((f) => ({ ...f, type: fieldType(seen, f.field) }))
    setApplied(ready)
    setPage(0)
    setReloadToken((t) => t + 1)
  }
  const clearFilters = () => {
    setDraft(draftOf([]))
    setApplied([])
    setPage(0)
  }
  const goToPage = () => {
    const n = Number.parseInt(pageInput, 10)
    if (Number.isFinite(n) && n >= 1) setPage(n - 1)
    else setPageInput(String(page + 1))
  }

  // Export: every document that matches, in the order shown; or the whole collection.
  const exportOrder = { database, collection, sortBy: sort?.column ?? '', sortDesc: sort?.desc ?? false }
  const exportChoices: ExportChoice[] = [
    ...(filtered ? [{
      label: `Filtered documents (${applied.length} filter${applied.length > 1 ? 's' : ''})`,
      note: 'Every document that matches, not just the ones loaded',
      fileName: `${collection}_filtered`,
      run: (path: string, format: string) => Mongo.ExportCollection({ ...exportOrder, filters: applied }, path, format),
    }] : []),
    {
      label: 'Whole collection',
      note: 'A column per field; objects and lists as JSON',
      fileName: collection,
      run: (path: string, format: string) => Mongo.ExportCollection({ ...exportOrder, filters: [] }, path, format),
    },
  ]

  const first = page * PAGE_SIZE + 1
  const hidden = cleanHidden(hiddenColumns, columns)
  const filterBar = (
    <div className="filter-bar" onKeyDown={(e) => {
      if (e.key === 'Enter' && (e.target as HTMLElement).matches('select, input')) {
        e.preventDefault()
        applyFilters()
      }
    }}>
      {draft.map((f, i) => (
        <div className="filter-row" key={f.key}>
          {i === 0 ? toggle : <span className="filter-indent" aria-hidden="true" />}
          <FieldPicker className="select-column" label="Filter field" placeholder="Search fields" value={f.field || firstField}
                       options={(fieldNames.length ? fieldNames : ['_id']).map((name) => ({ name, note: (seen[name] ?? []).join(' / ') || undefined, key: name === '_id' }))}
                       onChange={(field) => updateDraft(f.key, { field })} />
          <select className="select select-operator" aria-label="Filter condition" value={f.operator}
                  onChange={(e) => updateDraft(f.key, { operator: e.target.value })}>
            {OPERATORS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <input
            className="input filter-value"
            aria-label="Filter value"
            value={NO_VALUE.has(f.operator) ? '' : f.value}
            disabled={NO_VALUE.has(f.operator)}
            placeholder={NO_VALUE.has(f.operator) ? '' : LIST_OPERATORS.has(f.operator) ? 'Values, separated by commas' : 'Enter value'}
            title={LIST_OPERATORS.has(f.operator) ? 'Separate the values with commas. Put a value in double quotes when it has a comma in it. Paste a column of values: each line becomes one.' : undefined}
            onChange={(e) => updateDraft(f.key, { value: e.target.value })}
            onPaste={(e) => {
              // A column of lines pasted into a list becomes a comma list.
              if (!LIST_OPERATORS.has(f.operator)) return
              const text = e.clipboardData.getData('text/plain')
              const list = linesAsList(text)
              if (list === text) return
              e.preventDefault()
              const el = e.currentTarget
              el.setRangeText(list, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, 'end')
              updateDraft(f.key, { value: el.value })
            }}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
          />
          {draft.length > 1 && (
            <button type="button" className="sidebar-icon-btn filter-remove" aria-label="Remove filter" title="Remove filter"
                    onClick={() => setDraft((d) => d.filter((x) => x.key !== f.key))}>
              <XIcon />
            </button>
          )}
          {i === 0 && (
            <>
              <button type="button" className="sidebar-icon-btn" aria-label="Add filter" title="Add filter (combined with AND)"
                      onClick={() => setDraft((d) => [...d, { key: nextKey.current++, field: '', operator: 'eq', value: '' }])}>
                <PlusIcon />
              </button>
              {loading || loadingMore ? (
                <button type="button" className="btn btn-danger btn-sm" onClick={cancelRead} title="Stop reading the documents">
                  <Spinner /> Cancel
                </button>
              ) : (
                <button type="button" className="btn btn-primary btn-sm" onClick={applyFilters}>
                  <SearchIcon /> Apply
                </button>
              )}
              {filtered && <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>Clear</button>}
              {columns.length > 0 && <ColumnsPicker columns={columns} hidden={hiddenColumns} onChange={setHiddenColumns} />}
            </>
          )}
        </div>
      ))}
    </div>
  )

  const docsView = (
    <div className="rows-pane" hidden={showResults}>
      {error && (
        <div className="table-error">
          <Banner tone="error" title="Couldn’t load documents" message={error} />
        </div>
      )}
      <DataGrid
        onView={onView}
        marks={marks}
        columns={columns}
        rows={rows}
        firstRowNumber={first}
        target={null}
        store={store}
        rowKeys={keys}
        canDelete
        onDirtyChange={onDirtyChange}
        sort={sort}
        onSort={toggleSort}
        wrapClass={loading && data ? 'grid-wrap loading' : 'grid-wrap'}
        wrapRef={grid}
        onNearEnd={loadMore}
        leading={applied.map((f) => f.field)}
        hiddenColumns={hidden}
        onHideColumns={setHiddenColumns}
      >
        {!loading && data && docs.length === 0 && (
          <p className="grid-empty">{page > 0 ? `No documents on page ${page + 1}.` : filtered ? 'No documents match these filters.' : 'This collection is empty.'}</p>
        )}
        {loading && !data && <p className="grid-empty">Loading…</p>}
        {!loading && !data && cancelled && <p className="grid-empty">Cancelled: reload (↻) to read the documents.</p>}
      </DataGrid>

      <footer className="grid-footer">
        <span className="grid-status">
          {filtered ? `${applied.length} filter${applied.length > 1 ? 's' : ''}` : collection}
          {docs.length > 0 && ` · documents ${first.toLocaleString()}–${(first + docs.length - 1).toLocaleString()}`}
          {sort && ` · sorted by ${sort.column} ${sort.desc ? '↓' : '↑'}`}
          {hidden.length > 0 && ` · ${shownCount(hiddenColumns, columns)} of ${columns.length} fields`}
          {data && ` · ${data.durationMs} ms`}
          {docs.length > 0 && ` · ${keyOf('findRows')} finds`}
          {cancelled && ' · read cancelled'}
        </span>
        <div className="grid-pager">
          {columns.length > 0 && <ExportMenu choices={exportChoices} />}
          <button type="button" className="sidebar-icon-btn" onClick={() => setReloadToken((t) => t + 1)} disabled={loading || loadingMore}
                  aria-label="Reload documents" title="Reload">
            {loading || loadingMore ? <Spinner /> : <RefreshIcon />}
          </button>
          <button type="button" className="pager-btn" onClick={() => setPage((p) => p - 1)} disabled={loading || page === 0} aria-label="Previous page"><ChevronLeftIcon /></button>
          <input className="page-input" aria-label="Page" value={pageInput} inputMode="numeric"
                 onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
                 onKeyDown={(e) => { if (e.key === 'Enter') goToPage() }} onBlur={goToPage} />
          <button type="button" className="pager-btn" onClick={() => setPage((p) => p + 1 + extraPages)} disabled={loading || !hasMore} aria-label="Next page"><ChevronIcon /></button>
        </div>
      </footer>
    </div>
  )

  return (
    <div className="table-view">
      {top ?? filterBar}
      {notice}
      {docsView}
      {results && <div className="results-pane" hidden={!showResults}>{results}</div>}
    </div>
  )
}
