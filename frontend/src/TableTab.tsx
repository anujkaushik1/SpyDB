import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { DBService, type TableFilter, type TableInfo, type Trigger } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import Banner, { errorDetail, errorMessage, isCancelled } from './Banner'
import DataGrid, { type GridColumn, type GridForeignKey, type GridMarks, type GridView, type Sort } from './DataGrid'
import ExportMenu, { type ExportChoice } from './ExportMenu'
import ImportDialog from './ImportDialog'
import SqlEditor from './SqlEditor'
import FieldPicker from './FieldPicker'
import { BoltIcon, ChartIcon, ChevronIcon, ChevronLeftIcon, CodeIcon, PlusIcon, RefreshIcon, SearchIcon, Spinner, UploadIcon, XIcon } from './icons'
import TriggersDialog from './TriggersDialog'
import TableAnalytics from './TableAnalytics'
import type { SqlApi, TablePageLike } from './sqlApi'
import { LIST_OPERATORS, linesAsList } from './filterList'
import ColumnsPicker from './ColumnsPicker'
import { cleanHidden, shownCount } from './columnsView'
import { useShortcuts } from './shortcutsContext'
import { keepResultExport, setResultMode } from './resultExports'

const PAGE_SIZE = 100

// Keys match filterOperators in tabledata.go.
const OPERATORS = [
  { value: 'eq', label: 'equals' },
  { value: 'neq', label: 'not equal' },
  { value: 'in', label: 'in' },
  { value: 'not_in', label: 'not in' },
  { value: 'contains', label: 'contains' },
  { value: 'starts', label: 'starts with' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '≥' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '≤' },
  { value: 'is_null', label: 'is null' },
  { value: 'is_not_null', label: 'is not null' },
]
const NO_VALUE = new Set(['is_null', 'is_not_null'])

type DraftFilter = TableFilter & { key: number }

const emptyFilter = (key: number): DraftFilter => ({ key, column: '', operator: 'eq', value: '' })

// Filters to show the tab with, e.g. from following a foreign key; a new seq
// applies them again (the tab may already be open). A tab that comes back
// after a restart (session.ts) starts with its sort and hidden columns too.
export type FilterPreset = { filters: TableFilter[]; seq: number; sort?: Sort; hidden?: string[] }

// What a table tab shows beyond its filters: kept for the next start.
export type TableViewState = { sort: Sort; hidden: string[] }

// Where a foreign key value points: the table and the filters that find its row.
export type FollowTarget = { schema: string; table: string; qualifiedName: string; filters: TableFilter[] }

type Props = {
  api: SqlApi // the engine the table is on (Postgres or ClickHouse)
  table: TableInfo
  tabId: string
  preset?: FilterPreset
  onSchemaChange: () => void
  onDirtyChange: (dirty: boolean) => void // unsaved cell edits in this tab
  onFollow: (target: FollowTarget) => void
  onFiltersChange?: (filters: TableFilter[]) => void // the applied filters, for Duplicate
  onViewChange?: (view: TableViewState) => void // the sort and the hidden columns, for the next start
  refreshSignal?: number // ⌘R / Ctrl+R: a change reloads the rows, as ↻ does
  onView?: (view: GridView) => void // Compare: the rows loaded
  marks?: GridMarks // Compare: the differences to draw
  onOpenSql?: (sql: string) => void // Analytics: a query's text in a new query tab
  production?: boolean // the connection is marked Production (a dangerous query asks for the table's name)
}

// One table or view: rows a page at a time with sorting and filters
// (api.TableData). Clicking </> swaps the filter bar for a SQL editor;
// the rows stay below until a query returns rows of its own.
export default function TableTab({ api, table, tabId, preset, onSchemaChange, onDirtyChange, onFollow, onFiltersChange, onViewChange, refreshSignal, onView, marks, onOpenSql, production }: Props) {
  const [sqlMode, setSqlMode] = useState(false)
  // Unsaved edits in the table's rows and in query results, shown as a dot on the tab.
  const [rowsDirty, setRowsDirty] = useState(false)
  const [resultsDirty, setResultsDirty] = useState(false)
  useEffect(() => onDirtyChange(rowsDirty || resultsDirty), [rowsDirty || resultsDirty])
  // Bumped to reload the rows: after a query ran, and when leaving the editor.
  const [reloadSignal, setReloadSignal] = useState(0)
  const reload = () => setReloadSignal((n) => n + 1)
  useEffect(() => { if (refreshSignal) reload() }, [refreshSignal])

  // The Files sidebar's Save: the editor's result in SQL mode, else the rows (resultExports.ts).
  useEffect(() => setResultMode(tabId, sqlMode ? 'sql' : 'table'), [tabId, sqlMode])

  const toggleSql = () => {
    if (sqlMode) reload()
    setSqlMode((on) => !on)
  }

  return (
    <SqlEditor
      api={api}
      tabId={tabId}
      initialSql={`SELECT * FROM ${table.qualifiedName};`}
      active={sqlMode}
      production={production}
      leading={<SqlModeToggle on onToggle={toggleSql} />}
      onSchemaChange={onSchemaChange}
      onRan={reload}
      onDirtyChange={setResultsDirty}
    >
      {(sql) => (
        <TableView
          api={api}
          table={table}
          tabId={tabId}
          preset={preset}
          onFollow={onFollow}
          onFiltersChange={onFiltersChange}
          onViewChange={onViewChange}
          onImported={onSchemaChange}
          toggle={<SqlModeToggle on={false} onToggle={toggleSql} />}
          reloadSignal={reloadSignal}
          top={sqlMode ? sql.editor : null}
          notice={sqlMode ? sql.notice : null}
          results={sql.results}
          showResults={sqlMode && sql.results !== null}
          onDirtyChange={setRowsDirty}
          onView={onView}
          marks={marks}
          onOpenSql={onOpenSql}
        />
      )}
    </SqlEditor>
  )
}

type TableViewProps = {
  api: SqlApi
  table: TableInfo
  tabId: string
  preset?: FilterPreset
  onFollow: (target: FollowTarget) => void
  onFiltersChange?: (filters: TableFilter[]) => void
  onViewChange?: (view: TableViewState) => void
  onImported: () => void // rows were imported: refresh the sidebar's counts
  toggle: ReactNode // the </> button, at the start of the filter bar
  reloadSignal: number // a change reloads the rows
  top: ReactNode // replaces the filter bar (the SQL editor), or null
  notice: ReactNode // a strip above the grid, or null
  results: ReactNode // query results, or null
  showResults: boolean // results take the rows' place (both stay mounted, so edits survive)
  onDirtyChange: (dirty: boolean) => void
  onView?: (view: GridView) => void
  marks?: GridMarks
  onOpenSql?: (sql: string) => void
}

function TableView({ api, table, tabId, preset, onFollow, onFiltersChange, onViewChange, onImported, toggle, reloadSignal, top, notice, results, showResults, onDirtyChange, onView, marks, onOpenSql }: TableViewProps) {
  const { keyOf } = useShortcuts() // the keys set in Keyboard shortcuts, for the hints
  const [importOpen, setImportOpen] = useState(false)
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<Sort>(preset?.sort ?? null)
  const nextKey = useRef(1)
  const draftOf = (filters: TableFilter[]) =>
    filters.length > 0 ? filters.map((f) => ({ ...f, key: nextKey.current++ })) : [emptyFilter(nextKey.current++)]
  const [draft, setDraft] = useState<DraftFilter[]>(() => draftOf(preset?.filters ?? []))
  const [applied, setApplied] = useState<TableFilter[]>(preset?.filters ?? [])
  // The columns not drawn (Columns, or a header's right-click menu): only drawn, never read less.
  const [hiddenColumns, setHiddenColumns] = useState<string[]>(preset?.hidden ?? [])
  // Postgres: the table's triggers (their count on the Triggers button), read
  // when the tab opens; the Triggers panel shows and changes them.
  const canTrigger = api.engine === 'postgres' && table.kind !== 'materialized view'
  // Rows | Analytics (TableAnalytics.tsx): Postgres and ClickHouse keep numbers about a table; not in Compare.
  const canAnalyze = (api.engine === 'postgres' || api.engine === 'clickhouse') && !marks
  const [analytics, setAnalytics] = useState(false)
  const showAnalytics = canAnalyze && analytics && !top
  const viewSwitch = canAnalyze && (
    <span className="view-switch" role="tablist" aria-label="Show">
      <button type="button" role="tab" aria-selected={!analytics} className={!analytics ? 'active' : ''} onClick={() => setAnalytics(false)}>Rows</button>
      <button type="button" role="tab" aria-selected={analytics} className={analytics ? 'active' : ''} onClick={() => setAnalytics(true)}
              title="How much this table is read and written, its heaviest and slowest queries, its size and indexes"><ChartIcon /> Analytics</button>
    </span>
  )
  const [triggers, setTriggers] = useState<Trigger[] | null>(null)
  const [triggersOpen, setTriggersOpen] = useState(false)
  useEffect(() => {
    if (!canTrigger) return
    let live = true
    DBService.TableTriggers(table.schema, table.name).then((list) => { if (live) setTriggers(list ?? []) }, () => { if (live) setTriggers(null) })
    return () => { live = false }
  }, [canTrigger, table.schema, table.name, reloadSignal])
  useEffect(() => onFiltersChange?.(applied), [applied])
  useEffect(() => onViewChange?.({ sort, hidden: hiddenColumns }), [sort, hiddenColumns])
  const [foreignKeys, setForeignKeys] = useState<GridForeignKey[]>([])
  const [reloadToken, setReloadToken] = useState(0)
  const [data, setData] = useState<TablePageLike | null>(null)
  const [extra, setExtra] = useState<TablePageLike[]>([]) // the pages after it, loaded on as you scrolled
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const running = useRef<{ cancel: () => void }[]>([]) // the reads in flight, for Cancel
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  const [pageInput, setPageInput] = useState('1')
  const grid = useRef<HTMLDivElement>(null)

  // A foreign key followed into this tab while it was open: show its row.
  const presetSeq = useRef(preset?.seq)
  useEffect(() => {
    if (!preset || preset.seq === presetSeq.current) return
    presetSeq.current = preset.seq
    setDraft(draftOf(preset.filters))
    setApplied(preset.filters)
    setPage(0)
  }, [preset])

  // The table's foreign keys, once (and again after SQL ran here, which may
  // have changed them), not per page. Without them the grid just has no
  // links; an engine without foreign keys (ClickHouse) never has any.
  useEffect(() => {
    if (!api.ForeignKeys) return
    let current = true
    const call = api.ForeignKeys(table.schema, table.name)
    call
      .then((keys) => {
        if (current) setForeignKeys((keys ?? []).map((k) => ({ ...k, columns: k.columns ?? [], refColumns: k.refColumns ?? [] })))
      })
      .catch(() => {
        if (current) setForeignKeys([])
      })
    return () => {
      current = false
      call.cancel()
    }
  }, [table.schema, table.name, reloadSignal])

  const query = (k: number) => api.TableData({
    schema: table.schema,
    table: table.name,
    page: page + k,
    pageSize: PAGE_SIZE,
    sortBy: sort?.column ?? '',
    sortDesc: sort?.desc ?? false,
    filters: applied,
  })
  // Reload when the page, sort or applied filters change (one page again,
  // scrolled to the top), or when asked to after a save (every page loaded so
  // far, in place). Closing the tab, asking again or Cancel stops the reads
  // still running.
  const queryKey = JSON.stringify([table.schema, table.name, page, sort, applied])
  const lastKey = useRef('')
  useEffect(() => {
    let current = true
    const fresh = lastKey.current !== queryKey
    lastKey.current = queryKey
    running.current.forEach((c) => c.cancel()) // a Load more still running would add to the wrong rows
    setLoadingMore(false)
    setLoading(true)
    setCancelled(false)
    const calls = Array.from({ length: fresh ? 1 : 1 + extra.length }, (_, k) => query(k))
    running.current = calls
    Promise.all(calls)
      .then((results) => {
        if (!current) return
        setData(results[0])
        setExtra(results.slice(1))
        setError(null)
        if (fresh) grid.current?.scrollTo({ top: 0 })
      })
      .catch((err) => {
        if (!current) return
        if (isCancelled(err)) setCancelled(true)
        else setError({ message: errorMessage(err), detail: errorDetail(err) })
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
      calls.forEach((c) => c.cancel())
    }
  }, [queryKey, reloadToken, reloadSignal])

  // Scrolled near the last row (or ↓ on it): the next page goes under the rows there are.
  const lastLoaded = extra.length > 0 ? extra[extra.length - 1] : data
  const loadMore = () => {
    if (loading || loadingMore || !lastLoaded?.hasMore) return
    const key = queryKey
    setLoadingMore(true)
    const call = query(1 + extra.length)
    running.current = [call]
    call
      .then((result) => { if (lastKey.current === key) setExtra((e) => [...e, result]) })
      .catch((err) => { if (!isCancelled(err)) setError({ message: errorMessage(err), detail: errorDetail(err) }) })
      .finally(() => setLoadingMore(false))
  }
  const cancelRead = () => running.current.forEach((c) => c.cancel())

  useEffect(() => setPageInput(String(page + 1)), [page])

  const columns = data?.columns ?? []
  // The page and the ones loaded on after it, as one run of rows. New arrays
  // only when the data changes: the grid keeps its selection when rows are
  // only added, and resets it when they're replaced.
  const pages = useMemo(() => (data ? [data, ...extra] : []), [data, extra])
  const rows = useMemo(() => pages.flatMap((p) => p.rows ?? []), [pages])
  const gridRows = useMemo(() => rows.map((r) => r ?? []), [rows])
  const gridKeys = useMemo(() => pages.flatMap((p) => p.keys ?? []).map((k) => k ?? []), [pages])
  const filtered = applied.length > 0

  // Click a header: ascending → descending → back to primary-key order.
  const toggleSort = (column: string) => {
    setSort((s) => (s?.column !== column ? { column, desc: false } : !s.desc ? { column, desc: true } : null))
    setPage(0)
  }

  const updateDraft = (key: number, change: Partial<TableFilter>) =>
    setDraft((d) => d.map((f) => (f.key === key ? { ...f, ...change } : f)))

  // Filters with no value (other than "is null") are ignored. Apply always
  // reads the rows again, the same filters or not: what changed behind
  // SpyDB's back shows without a reload by hand.
  const applyFilters = () => {
    const ready = draft
      .map((f) => ({ column: f.column || columns[0]?.name || '', operator: f.operator, value: f.value }))
      .filter((f) => f.column && (NO_VALUE.has(f.operator) || f.value !== ''))
    setApplied(ready)
    setPage(0)
    setReloadToken((t) => t + 1)
  }

  const clearFilters = () => {
    setDraft([emptyFilter(nextKey.current++)])
    setApplied([])
    setPage(0)
  }

  const goToPage = () => {
    const n = Number.parseInt(pageInput, 10)
    if (Number.isFinite(n) && n >= 1) setPage(n - 1)
    else setPageInput(String(page + 1))
  }

  // Cells save by primary key, or for a table without one by row address
  // (data.target, data.keys); views and the like are read-only. A column
  // the engine says can't be changed (ClickHouse's key columns, and the
  // ones it computes) gets no source, so the grid leaves it alone.
  const target = data?.target ?? null
  const readOnlyReason = data && !target ? data.readOnly : null
  // A new row (Clone row) gives a value to every column the database doesn't compute, keys too (insertSource).
  const gridColumns: GridColumn[] = columns.map((c) => ({ ...c, source: c.editable === false ? '' : c.name, insertSource: c.generated ? '' : c.name }))

  // Export: every page, in the order shown. Full table ignores the filters.
  const exportOrder = { schema: table.schema, table: table.name, sortBy: sort?.column ?? '', sortDesc: sort?.desc ?? false }
  const exportChoices: ExportChoice[] = [
    ...(filtered ? [{
      label: `Filtered rows (${applied.length} filter${applied.length > 1 ? 's' : ''})`,
      note: 'Every row that matches, not just this page',
      fileName: `${table.name}_filtered`,
      run: (path: string, format: string) => api.ExportTable({ ...exportOrder, filters: applied }, path, format),
    }] : []),
    {
      label: 'Full table',
      note: table.estimatedRows != null ? `About ${table.estimatedRows.toLocaleString()} rows${sort ? `, sorted by ${sort.column}` : ''}` : undefined,
      fileName: table.name,
      run: (path: string, format: string) => api.ExportTable({ ...exportOrder, filters: [] }, path, format),
    },
  ]

  // The Files sidebar's Save offers what the tab shows (resultExports.ts): the filtered rows, or the whole table.
  const appliedKey = JSON.stringify(applied)
  useEffect(() => keepResultExport(tabId, 'table', {
    label: filtered ? `Filtered rows of ${table.name}` : `All rows of ${table.name}`,
    fileName: filtered ? `${table.name}_filtered` : table.name,
    run: (path, format) => api.ExportTable({ schema: table.schema, table: table.name, sortBy: sort?.column ?? '', sortDesc: sort?.desc ?? false, filters: filtered ? applied : [] }, path, format),
  }), [tabId, table.schema, table.name, filtered, appliedKey, sort?.column, sort?.desc, api])

  const estimate = !filtered ? table.estimatedRows : null
  const totalPages = estimate != null ? Math.max(1, Math.ceil(estimate / PAGE_SIZE)) : null
  const first = page * PAGE_SIZE + 1

  // Enter in any field of a filter (the column and operator lists too) applies them.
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
          <FieldPicker className="select-column" label="Filter column" placeholder="Search columns" value={f.column || columns[0]?.name || ''}
                       options={columns.map((c) => ({ name: c.name, note: c.type, key: c.primaryKey }))}
                       onChange={(column) => updateDraft(f.key, { column })} />
          <select className="select select-operator" aria-label="Filter operator" value={f.operator}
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
              // A column of lines pasted into a list (copied from a
              // spreadsheet) becomes a comma list; the input would drop
              // the line breaks and run the values together.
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
            <button type="button" className="sidebar-icon-btn" aria-label="Remove filter" title="Remove filter"
                    onClick={() => setDraft((d) => d.filter((x) => x.key !== f.key))}>
              <XIcon />
            </button>
          )}
          {i === 0 && (
            <>
              <button type="button" className="sidebar-icon-btn" aria-label="Add filter" title="Add filter (combined with AND)"
                      onClick={() => setDraft((d) => [...d, emptyFilter(nextKey.current++)])}>
                <PlusIcon />
              </button>
              {loading || loadingMore ? (
                <button type="button" className="btn btn-danger btn-sm" onClick={cancelRead} title="Stop reading the rows">
                  <Spinner /> Cancel
                </button>
              ) : (
                <button type="button" className="btn btn-primary btn-sm" onClick={applyFilters}>
                  <SearchIcon /> Apply
                </button>
              )}
              {filtered && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>Clear</button>
              )}
              {columns.length > 0 && <ColumnsPicker columns={columns} hidden={hiddenColumns} onChange={setHiddenColumns} />}
              {canTrigger && (
                <button type="button" className="btn btn-secondary btn-sm table-triggers" onClick={() => setTriggersOpen(true)}
                        title="Triggers: what runs when rows of this table change (see, edit, make)">
                  <BoltIcon /> Triggers{triggers && triggers.length > 0 && <span className="sidebar-count">{triggers.length}</span>}
                </button>
              )}
              {viewSwitch}
            </>
          )}
        </div>
      ))}
    </div>
  )

  // The table's rows and their footer; query results take their place.
  const rowsView = (
    <div className="rows-pane" hidden={showResults}>
      {error && (
        <div className="table-error">
          <Banner tone="error" title="Couldn’t load rows" message={error.message} detail={error.detail} />
        </div>
      )}

      <DataGrid
        columns={gridColumns}
        rows={gridRows}
        firstRowNumber={first}
        target={target}
        writer={api.writer}
        rowKeys={gridKeys}
        readOnlyReason={readOnlyReason ?? undefined}
        onSaved={() => setReloadToken((t) => t + 1)}
        canDelete
        onDirtyChange={onDirtyChange}
        sort={sort}
        onSort={toggleSort}
        foreignKeys={foreignKeys}
        onNearEnd={loadMore}
        leading={applied.map((f) => f.column)}
        hiddenColumns={cleanHidden(hiddenColumns, columns)}
        onView={onView}
        marks={marks}
        onHideColumns={setHiddenColumns}
        onFollow={(key, values) => onFollow({
          schema: key.refSchema,
          table: key.refTable,
          qualifiedName: key.refQualifiedName,
          filters: key.refColumns.map((column, k) => ({ column, operator: 'eq', value: values[k] })),
        })}
        wrapClass={loading && data ? 'grid-wrap loading' : 'grid-wrap'}
        wrapRef={grid}
      >
        {!loading && data && rows.length === 0 && (
          <p className="grid-empty">
            {page > 0 ? `No rows on page ${page + 1}.` : filtered ? 'No rows match these filters.' : 'This table is empty.'}
          </p>
        )}
        {loading && !data && <p className="grid-empty">Loading…</p>}
        {!loading && !data && cancelled && <p className="grid-empty">Cancelled: reload (↻) to read the rows.</p>}
      </DataGrid>

      <footer className="grid-footer">
        <span className="grid-status">
          {filtered
            ? `${applied.length} filter${applied.length > 1 ? 's' : ''}`
            : estimate != null ? `~${estimate.toLocaleString()} rows` : table.kind}
          {rows.length > 0 && ` · rows ${first.toLocaleString()}–${(first + rows.length - 1).toLocaleString()}`}
          {sort && ` · sorted by ${sort.column} ${sort.desc ? '↓' : '↑'}`}
          {cleanHidden(hiddenColumns, columns).length > 0 && ` · ${shownCount(hiddenColumns, columns)} of ${columns.length} columns`}
          {data && ` · ${data.durationMs} ms`}
          {readOnlyReason && ` · read-only: ${readOnlyReason}`}
          {target && api.editsNote && ` · ${api.editsNote}`}
          {target?.kind === 'ctid' && ' · no primary key: rows are matched by address'}
          {target?.kind === 'row' && ' · no sorting key: rows are matched by every value'}
          {rows.length > 0 && ` · ${keyOf('findRows')} finds`}
          {cancelled && ' · read cancelled'}
        </span>
        <div className="grid-pager">
          {/* Import is Postgres's (DBService.RunImport): a CSV or Excel file into this table. */}
          {api.engine === 'postgres' && (table.kind === 'table' || table.kind === 'partitioned table') && (
            <button type="button" className="btn btn-secondary btn-sm export-btn" onClick={() => setImportOpen(true)}>
              <UploadIcon /> Import
            </button>
          )}
          {columns.length > 0 && <ExportMenu choices={exportChoices} />}
          <button type="button" className="sidebar-icon-btn" onClick={() => setReloadToken((t) => t + 1)}
                  disabled={loading || loadingMore} aria-label="Reload rows" title="Reload">
            {loading || loadingMore ? <Spinner /> : <RefreshIcon />}
          </button>
          <button type="button" className="pager-btn" onClick={() => setPage((p) => p - 1)}
                  disabled={loading || page === 0} aria-label="Previous page"><ChevronLeftIcon /></button>
          <input
            className="page-input"
            aria-label="Page"
            value={pageInput}
            inputMode="numeric"
            onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
            onKeyDown={(e) => { if (e.key === 'Enter') goToPage() }}
            onBlur={goToPage}
          />
          {totalPages != null && <span className="grid-page-total">of ~{totalPages.toLocaleString()}</span>}
          <button type="button" className="pager-btn" onClick={() => setPage((p) => p + 1)}
                  disabled={loading || !data?.hasMore} aria-label="Next page"><ChevronIcon /></button>
        </div>
      </footer>
      {importOpen && (
        <ImportDialog mode="existing" schema={table.schema} table={table.name} schemas={[table.schema]}
                      onClose={() => setImportOpen(false)}
                      onImported={() => { setReloadToken((t) => t + 1); onImported() }} />
      )}
      {triggersOpen && (
        <TriggersDialog schema={table.schema} table={table.name} onChanged={setTriggers} onClose={() => setTriggersOpen(false)} />
      )}
    </div>
  )

  if (showAnalytics) {
    return (
      <div className="table-view">
        <div className="filter-bar analytics-bar"><div className="filter-row">{toggle}{viewSwitch}</div></div>
        {/* The rows stay (hidden): their filters, page and edits are there when you go back. */}
        <div hidden>{rowsView}</div>
        <TableAnalytics engine={api.engine as 'postgres' | 'clickhouse'} table={table} onOpenSql={onOpenSql} />
      </div>
    )
  }
  return (
    <div className="table-view">
      {top ?? filterBar}
      {notice}
      {rowsView}
      {results && <div className="results-pane" hidden={!showResults}>{results}</div>}
    </div>
  )
}

// The </> button: switch between the table view and the SQL editor.
function SqlModeToggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={on ? 'sql-toggle on' : 'sql-toggle'} onClick={onToggle} aria-pressed={on}
            title={on ? 'Back to the table view' : 'Write a SQL query'}>
      <CodeIcon />
    </button>
  )
}
