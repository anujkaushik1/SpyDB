import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Banner, { errorMessage } from './Banner'
import DataGrid, { type GridColumn } from './DataGrid'
import ExportMenu, { type ExportChoice } from './ExportMenu'
import { ChevronIcon, ChevronLeftIcon, ExplainIcon, PlayIcon, SendIcon, Spinner } from './icons'
import ExplainView, { type ExplainLike } from './ExplainView'
import { typeCategory } from './tableMeta'
import type { QueryResultLike, SqlApi, StatementResultLike } from './sqlApi'
import SqlCodeEditor, { type SqlCodeEditorHandle } from './SqlCodeEditor'
import { SqlSchemaContext } from './sqlSchema'
import { statementAt } from './sqlStatements'
import { findDangers, type Danger } from './dangerous'
import DangerDialog from './DangerDialog'
import { firstLine, sqlRunRows } from './history'
import { HistoryContext } from './historyContext'
import { useShortcuts } from './shortcutsContext'
import { keepResultExport } from './resultExports'

type QueryFailure = { message: string; hint?: string; detail?: string; line?: number; column?: number; title?: string }

type Outcome =
  | { kind: 'idle' }
  | { kind: 'running'; explaining?: boolean }
  | { kind: 'done'; result: QueryResultLike }
  | { kind: 'explained'; explain: ExplainLike; seq: number }
  | { kind: 'error'; error: QueryFailure }
  | { kind: 'cancelled'; explaining?: boolean }

// Go's QueryError arrives as err.cause.
type QueryErrorCause = Partial<{ hint: string; detail: string; position: number }>

// Postgres and ClickHouse report errors at a 1-based character position; turn it into line/column.
function lineAndColumn(sql: string, position: number) {
  const lines = sql.slice(0, position - 1).split('\n')
  return { line: lines.length, column: lines[lines.length - 1].length + 1 }
}

// CREATE / ALTER / DROP change what the sidebar should list. Checked on the SQL
// text, since CREATE TABLE AS and CREATE MATERIALIZED VIEW report "SELECT n".
// A false match (e.g. the word in a string) only costs an extra sidebar reload.
const changesSchema = (sql: string) => /\b(create|alter|drop)\b/i.test(sql)

// What the table tab places on screen: the editor replaces the filter bar,
// `notice` is a strip above the grid, and `results` (when not null) replaces
// the table's rows with the query's.
export type SqlParts = { editor: ReactNode; notice: ReactNode; results: ReactNode }

type Props = {
  api: SqlApi // the engine the SQL runs on (Postgres or ClickHouse)
  tabId: string // keeps this tab's rows apart from other tabs' in Go
  initialSql: string
  active: boolean // the editor is showing (focus it when it appears)
  leading: ReactNode // the </> toggle, at the start of the editor bar
  onSchemaChange: () => void
  onRan: () => void // a run finished without error; the table's rows may have changed
  onDirtyChange?: (dirty: boolean) => void // unsaved edits in the results
  onSqlChange?: (sql: string) => void // the text, on every change
  onSave?: (sql: string) => void // query tabs: a Save button and ⌘S / Ctrl+S in the editor
  saveState?: 'idle' | 'saving' | 'saved'
  onSend?: (sql: string, selection: string) => void // query tabs: Send to SpyDB nearby (nearby/)
  // 'bar': a compact editor in place of the table tab's filter bar.
  // 'playground': a query tab's full editor pane, Save / Run at its foot.
  layout?: 'bar' | 'playground'
  production?: boolean // the connection is marked Production: a dangerous query asks for the table's name
  children: (parts: SqlParts) => ReactNode
}

// Runs any SQL on the connection opened by Connect (api.RunQuery). It
// keeps its text and last result while the tab is open; the table tab decides
// where the pieces go.
export default function SqlEditor({ api, tabId, initialSql, active, leading, onSchemaChange, onRan, onDirtyChange, onSqlChange, onSave, saveState = 'idle', onSend, layout = 'bar', production = false, children }: Props) {
  const { keyOf } = useShortcuts() // the keys set in Keyboard shortcuts, for the hints
  const [sql, setSql] = useState(initialSql)
  const [hasSelection, setHasSelection] = useState(false)
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' })
  const code = useRef<SqlCodeEditorHandle>(null)
  const schema = useContext(SqlSchemaContext)
  // The query history of this tab's connection: every run goes there (App).
  const recordRun = useContext(HistoryContext)
  const runningCall = useRef<{ cancel: () => void } | null>(null)
  // Each run gets a number; replies for an older run are ignored.
  const runSeq = useRef(0)
  const cancelledRun = useRef(0)
  // Which result grids have unsaved edits; a new run replaces them all.
  const dirtyResults = useRef(new Set<number>())
  const setResultDirty = (index: number, dirty: boolean) => {
    if (dirty) dirtyResults.current.add(index)
    else dirtyResults.current.delete(index)
    onDirtyChange?.(dirtyResults.current.size > 0)
  }

  // Focus the editor, cursor at the end, whenever it appears.
  useEffect(() => {
    if (active) code.current?.focus(true)
  }, [active])

  // Closing the tab (or disconnecting) stops its query and frees its rows in Go.
  useEffect(() => () => {
    runningCall.current?.cancel()
    api.ForgetRun(tabId)
  }, [tabId])

  const running = outcome.kind === 'running'
  // A dangerous query waits here until the user says Run anyway (DangerDialog).
  const [asking, setAsking] = useState<{ dangers: Danger[]; text: string; offset: number; fullSql: string } | null>(null)

  // Every run goes through here: an UPDATE or DELETE with no WHERE, a
  // TRUNCATE or a DROP asks first (dangerous.ts).
  const ask = (text: string, offset: number, fullSql: string) => {
    if (!text.trim()) return
    const dangers = findDangers(text)
    if (dangers.length > 0) setAsking({ dangers, text, offset, fullSql })
    else execute(text, offset, fullSql)
  }

  // Runs `text`, which starts at `offset` within `fullSql` (for error positions).
  const execute = async (text: string, offset: number, fullSql: string) => {
    if (!text.trim()) return
    const seq = ++runSeq.current
    dirtyResults.current.clear()
    onDirtyChange?.(false)
    setOutcome({ kind: 'running' })
    const started = performance.now()
    const call = api.RunQuery(tabId, text)
    runningCall.current = call
    try {
      const result = await call
      if (seq !== runSeq.current) return
      recordRun?.({ sql: text, durationMs: result.durationMs, ...sqlRunRows(result.results), error: '' })
      setOutcome({ kind: 'done', result })
      onRan()
      if (changesSchema(text)) onSchemaChange()
    } catch (err) {
      if (seq !== runSeq.current) return
      const failed = cancelledRun.current === seq ? 'Cancelled' : firstLine(errorMessage(err))
      recordRun?.({ sql: text, durationMs: Math.round(performance.now() - started), rows: -1, affected: false, error: failed })
      if (cancelledRun.current === seq) {
        setOutcome({ kind: 'cancelled' })
        return
      }
      const cause: QueryErrorCause = (err as { cause?: QueryErrorCause }).cause ?? {}
      const failure: QueryFailure = { message: errorMessage(err), hint: cause.hint || undefined, detail: cause.detail || undefined }
      if (cause.position) {
        const position = offset + cause.position
        Object.assign(failure, lineAndColumn(fullSql, position))
        // Put the cursor where the database found the error.
        code.current?.select(position - 1)
      }
      setOutcome({ kind: 'error', error: failure })
    } finally {
      if (seq === runSeq.current) runningCall.current = null
    }
  }

  // Run / ⌘↵: with text selected, run only the selection.
  const run = () => {
    if (!code.current || running) return
    const { from, to } = code.current.selection()
    if (from !== to) ask(sql.slice(from, to), from, sql)
    else ask(sql, 0, sql)
  }

  // ⌘⇧↵: just the statement the cursor is in.
  const runCurrent = () => {
    if (!code.current || running) return
    const statement = statementAt(sql, code.current.cursor())
    if (statement) ask(statement.text, statement.from, sql)
  }

  const cancel = () => {
    cancelledRun.current = runSeq.current
    runningCall.current?.cancel() // Wails cancels the Go context; Go asks the database to stop
  }

  // Visual explain / ⌘E (Postgres): the plan of the selection, or of the
  // statement at the cursor. Go runs it on a separate connection, read-only,
  // and always rolls it back; a statement that writes is only planned.
  const explain = async () => {
    if (!api.explain || !code.current || running) return
    const { from, to } = code.current.selection()
    const statement = from !== to ? { text: sql.slice(from, to), from } : statementAt(sql, code.current.cursor())
    if (!statement || !statement.text.trim()) return
    const seq = ++runSeq.current
    setOutcome({ kind: 'running', explaining: true })
    const call = api.explain(statement.text)
    runningCall.current = call
    try {
      const result = await call
      if (seq !== runSeq.current) return
      setOutcome({ kind: 'explained', explain: result, seq })
    } catch (err) {
      if (seq !== runSeq.current) return
      if (cancelledRun.current === seq) {
        setOutcome({ kind: 'cancelled', explaining: true })
        return
      }
      const cause: QueryErrorCause = (err as { cause?: QueryErrorCause }).cause ?? {}
      const failure: QueryFailure = { title: 'Visual explain failed', message: errorMessage(err), hint: cause.hint || undefined, detail: cause.detail || undefined }
      if (cause.position) {
        const position = statement.from + cause.position
        Object.assign(failure, lineAndColumn(sql, position))
        code.current?.select(position - 1)
      }
      setOutcome({ kind: 'error', error: failure })
    } finally {
      if (seq === runSeq.current) runningCall.current = null
    }
  }

  const codeEditor = (
    <SqlCodeEditor
      ref={code}
      className={layout === 'playground' ? 'sql-code-playground' : 'sql-code-bar'}
      initialValue={initialSql}
      placeholderText={`Write SQL…   ${keyOf('run')} to run`}
      schema={schema}
      onChange={(text) => { setSql(text); onSqlChange?.(text) }}
      onSelectionChange={setHasSelection}
      onRun={run}
      onRunCurrent={runCurrent}
      onExplain={api.explain && explain}
      onSave={onSave && (() => { if (sql.trim()) onSave(sql) })}
      onEscape={() => {
        if (!running) return false
        cancel()
        return true
      }}
    />
  )
  const saveButton = onSave && (
    <button type="button" className="btn btn-secondary btn-sm sql-save" onClick={() => onSave(sql)}
            disabled={!sql.trim() || saveState === 'saving'} title={`Save query (${keyOf('saveQuery')})`}>
      {saveState === 'saving' ? <><Spinner /> Saving…</> : saveState === 'saved' ? 'Saved' : 'Save'}
    </button>
  )
  const sendButton = onSend && (
    <button type="button" className="btn btn-secondary btn-sm sql-send" disabled={!sql.trim()}
            onClick={() => {
              const range = code.current?.selection()
              onSend(sql, range && range.from !== range.to ? sql.slice(range.from, range.to) : '')
            }}
            title={hasSelection ? 'Send the selection to someone nearby' : 'Send this query to someone nearby'} aria-label="Send to someone nearby">
      <SendIcon /> Send
    </button>
  )
  const explainButton = api.explain && !running && (
    <button type="button" className="btn btn-secondary btn-sm sql-explain" onClick={explain} disabled={!sql.trim()}
            title={`Visual explain: draw how Postgres runs ${hasSelection ? 'the selected statement' : 'the statement at the cursor'} (${keyOf('explain')})`}>
      <ExplainIcon /> {layout === 'playground' ? 'Visual explain' : 'Explain'}
    </button>
  )
  const explainHint = api.explain ? ` · ${keyOf('explain')} visual explain` : ''
  const runButton = running ? (
    <button type="button" className="btn btn-danger btn-sm" onClick={cancel}><Spinner /> Cancel</button>
  ) : (
    <button type="button" className="btn btn-primary btn-sm sql-run" onClick={run} disabled={!sql.trim()}
            title={hasSelection ? `Run the selected text (${keyOf('run')})` : `Run (${keyOf('run')})`}>
      <PlayIcon /> {hasSelection ? 'Run selection' : 'Run'}
    </button>
  )

  const editor = layout === 'playground' ? (
    <div className="sql-pane">
      {codeEditor}
      <div className="sql-pane-bar">
        <p className="sql-pane-hint">
          {running ? 'Esc to cancel' : `${keyOf('run')} run · ${keyOf('runCurrent')} run the statement at the cursor${explainHint} · ${api.editorHint}`}
        </p>
        {sendButton}
        {saveButton}
        {explainButton}
        {runButton}
      </div>
    </div>
  ) : (
    <div className="sql-bar">
      {leading}
      <div className="sql-bar-main">
        {codeEditor}
        <p className="sql-bar-hint">
          {running ? 'Esc to cancel' : `${keyOf('run')} to run · ${keyOf('runCurrent')} runs the statement at the cursor${explainHint} · ${api.editorHint}`}
        </p>
      </div>
      {saveButton}
      {explainButton}
      {runButton}
    </div>
  )

  const showRows = () => setOutcome({ kind: 'idle' })
  let notice: ReactNode = null
  let results: ReactNode = null

  switch (outcome.kind) {
    case 'running':
      notice = <p className="tab-notice"><Spinner /> {outcome.explaining ? 'Explaining…' : 'Running…'}</p>
      break
    case 'cancelled':
      notice = (
        <div className="tab-notice-banner">
          <Banner tone="info" title={outcome.explaining ? 'Visual explain cancelled' : 'Query cancelled'} message={api.cancelledMessage} />
        </div>
      )
      break
    case 'error': {
      const { message, hint, detail, line, column, title } = outcome.error
      const where = line ? ` Line ${line}, column ${column}.` : ''
      notice = (
        <div className="tab-notice-banner">
          <Banner tone="error" title={title ?? 'Query failed'} message={`${message}${where}${hint ? ` Hint: ${hint}` : ''}`} detail={detail} />
        </div>
      )
      break
    }
    case 'explained':
      notice = (
        <p className="tab-notice">
          Visual explain{outcome.explain.analyzed ? '' : ' · estimates only, not run'}
          <button type="button" className="link-btn tab-notice-action" onClick={showRows}>{layout === 'playground' ? 'Close' : 'Show table rows'}</button>
        </p>
      )
      results = <ExplainView key={outcome.seq} explain={outcome.explain} />
      break
    case 'done': {
      const statements = outcome.result.results ?? []
      const { runId, pageSize, durationMs, reconnected } = outcome.result
      const withRows = statements.filter((r) => (r.columns ?? []).length > 0)
      // The old connection was cut (the Mac slept, the network changed…) or the
      // session had expired: this ran on a new one.
      const meta = <span className="tab-notice-meta"> · {durationMs} ms{reconnected && ` · ${api.reconnectedNote}`}</span>
      if (withRows.length === 0) {
        // INSERT / UPDATE / CREATE …: say what happened; the table's rows stay below.
        notice = (
          <p className="tab-notice ok">
            {statements.length === 0 ? 'Nothing to run.' : statements.map((r) => `✓ ${r.command}`).join('  ·  ')}
            {meta}
          </p>
        )
        break
      }
      notice = (
        <p className="tab-notice">
          Query results{statements.length > 1 ? ` · ${statements.length} statements` : ''}
          {meta}
          <button type="button" className="link-btn tab-notice-action" onClick={showRows}>Show table rows</button>
        </p>
      )
      // Keyed by run, so each new run starts back on page 1.
      results = statements.length === 1 ? (
        <StatementOutput key={runId} api={api} tabId={tabId} runId={runId} index={0} pageSize={pageSize} result={statements[0]} bleed
                         onDirtyChange={setResultDirty} />
      ) : (
        <div className="sql-results-stack">
          {statements.map((r, i) => (
            <StatementOutput key={`${runId}-${i}`} api={api} tabId={tabId} runId={runId} index={i} pageSize={pageSize} result={r}
                             onDirtyChange={setResultDirty} />
          ))}
        </div>
      )
      break
    }
  }

  const dialog = asking && (
    <DangerDialog api={api} dangers={asking.dangers} production={production}
                  onCancel={() => { setAsking(null); code.current?.focus() }}
                  onRun={() => { setAsking(null); execute(asking.text, asking.offset, asking.fullSql); code.current?.focus() }} />
  )

  return <>{children({ editor, notice, results })}{dialog}</>
}

type StatementProps = {
  api: SqlApi
  tabId: string
  runId: number
  index: number // which statement of the run
  pageSize: number
  result: StatementResultLike
  bleed?: boolean // the only result: fill the grid area, edge to edge, like the table's rows
  onDirtyChange: (index: number, dirty: boolean) => void
}

function StatementOutput({ api, tabId, runId, index, pageSize, result, bleed, onDirtyChange }: StatementProps) {
  const columns = result.columns ?? []
  // A plain SELECT from one table can be edited (result.target, Postgres):
  // each row comes with its key, even when the key columns aren't shown.
  // ClickHouse's results are always read-only, and name their category.
  const gridColumns: GridColumn[] = columns.map((c) => ({
    name: c.name, type: c.type, category: c.category ?? typeCategory(c.type), primaryKey: c.primaryKey, source: c.source,
  }))
  const [page, setPage] = useState(0)
  const [shown, setShown] = useState({ rows: result.rows ?? [], keys: result.keys ?? [] })
  const rows = shown.rows
  const gridRows = useMemo(() => shown.rows.map((r) => r ?? []), [shown])
  const gridKeys = useMemo(() => shown.keys.map((k) => k ?? []), [shown])
  const [loading, setLoading] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  const tableWrap = useRef<HTMLDivElement>(null)

  const pages = Math.ceil(result.storedRows / pageSize)
  const offset = page * pageSize

  // Export: exactly the rows this query returned; or the whole table they came from.
  const target = result.target ?? null
  const exportChoices: ExportChoice[] = [
    {
      label: `These ${result.rowCount.toLocaleString()} row${result.rowCount === 1 ? '' : 's'}`,
      note: result.rowCount > result.storedRows
        ? 'More rows than SpyDB keeps: the query runs again, read-only, and streams into the file'
        : 'Exactly what the query returned',
      fileName: target?.table ?? 'query',
      run: (path: string, format: string) => api.ExportResult(tabId, runId, index, path, format),
    },
    ...(target ? [{
      label: `Full table (${target.schema}.${target.table})`,
      note: 'Every row of the table the result came from',
      fileName: target.table,
      run: (path: string, format: string) =>
        api.ExportTable({ schema: target.schema, table: target.table, sortBy: '', sortDesc: false, filters: [] }, path, format),
    }] : []),
  ]

  // The Files sidebar's Save offers this result as a file (resultExports.ts).
  const hasColumns = columns.length > 0
  useEffect(() => {
    if (!hasColumns) return
    return keepResultExport(tabId, 'sql', {
      label: `Query result (${result.rowCount.toLocaleString()} row${result.rowCount === 1 ? '' : 's'})`,
      fileName: target?.table ?? 'query',
      run: (path, format) => api.ExportResult(tabId, runId, index, path, format),
    })
  }, [tabId, runId, index, hasColumns, result.rowCount, target?.table, api])

  // Later pages come from rows Go already holds (api.FetchRows).
  const goToPage = async (next: number) => {
    setLoading(true)
    setPageError(null)
    try {
      const fetched = await api.FetchRows(tabId, runId, index, next * pageSize)
      setShown({ rows: fetched.rows ?? [], keys: fetched.keys ?? [] })
      setPage(next)
      tableWrap.current?.scrollTo({ top: 0 })
    } catch (err) {
      setPageError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  // INSERT, UPDATE, CREATE TABLE, ...: no rows, just the command tag.
  if (columns.length === 0) {
    return <p className="command-tag">✓ {result.command}</p>
  }

  return (
    <div className={bleed ? 'statement bleed' : 'statement'}>
      <DataGrid
        columns={gridColumns}
        rows={gridRows}
        firstRowNumber={offset + 1}
        target={target}
        writer={api.writer}
        rowKeys={gridKeys}
        readOnlyReason={result.readOnly}
        keepSavedValues
        onDirtyChange={(dirty) => onDirtyChange(index, dirty)}
        wrapClass={bleed ? 'grid-wrap' : 'result-box'}
        wrapRef={tableWrap}
      >
        {rows.length === 0 && <p className="grid-empty">The query returned no rows.</p>}
      </DataGrid>
      <div className={bleed ? 'grid-footer' : 'result-footer'}>
        <span className={bleed ? 'grid-status' : 'result-meta'}>
          {pages > 1
            ? `Rows ${(offset + 1).toLocaleString()}–${(offset + rows.length).toLocaleString()} of ${result.rowCount.toLocaleString()}`
            : result.rowCount === 1 ? '1 row' : `${result.rowCount.toLocaleString()} rows`}
          {result.rowCount > result.storedRows && ` · only the first ${result.storedRows.toLocaleString()} can be paged`}
          {target
            ? ` · editable (${target.schema}.${target.table}${target.kind === 'ctid' ? ', no primary key' : ''})`
            : ` · read-only${result.readOnly ? `: ${result.readOnly}` : ''}`}
          {result.note && ` · ${result.note}`}
          {pageError && <span className="page-error"> · {pageError}</span>}
        </span>
        <div className="grid-pager">
          <ExportMenu choices={exportChoices} />
          {pages > 1 && (
            <>
              {loading && <Spinner />}
              <button type="button" className="pager-btn" onClick={() => goToPage(page - 1)}
                      disabled={loading || page === 0} aria-label="Previous page"><ChevronLeftIcon /></button>
              <span className="grid-page-total">{page + 1} / {pages}</span>
              <button type="button" className="pager-btn" onClick={() => goToPage(page + 1)}
                      disabled={loading || page >= pages - 1} aria-label="Next page"><ChevronIcon /></button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
