// One SQL engine's calls and words, for the table and query components
// that PostgreSQL and ClickHouse share (TableTab, SqlEditor, DataGrid): each
// takes an `api` and never names an engine itself. The result shapes are
// structural ("Like"): both bindings' models fit them without casts, and a
// ClickHouse result's missing fields (a query result's target) are optional.
// The calls are the bindings' own, so their promises keep cancel() for the
// Cancel buttons and closing tabs. No React imports.
import type { CancellablePromise } from '@wailsio/runtime'
import type { ExplainLike } from './ExplainView'
import { DBService, type EditTarget as PostgresTarget, type ForeignKey, type SchemaInfo, type TableColumns } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { Service as ClickHouse, type EditTarget as ClickHouseTarget } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import { Service as DuckDB, type EditTarget as DuckDBTarget } from '../bindings/github.com/anujkaushik1/SpyDB/filesdb'
import type { GridTarget, GridWriter } from './DataGrid'

// duckdb: the Files workspace (CSV, Excel, Parquet, JSON files and DuckDB databases, filesdb/).
export type SqlEngine = 'postgres' | 'clickhouse' | 'duckdb'

type Rows = ((string | null)[] | null)[] | null

export type TableFilterLike = { column: string; operator: string; value: string }
export type TableQueryLike = { schema: string; table: string; page: number; pageSize: number; sortBy: string; sortDesc: boolean; filters: TableFilterLike[] | null }
export type TableExportLike = { schema: string; table: string; sortBy: string; sortDesc: boolean; filters: TableFilterLike[] | null }
// A table tab's column. `editable` is ClickHouse's: false for a key column
// or one the engine computes (MATERIALIZED, ALIAS); Postgres has no such thing.
export type TableColumnLike = { name: string; type: string; category: string; primaryKey: boolean; editable?: boolean; generated?: boolean; hasDefault?: boolean }
export type TablePageLike = { columns: TableColumnLike[] | null; rows: Rows; target: GridTarget | null; readOnly: string; keys: Rows; hasMore: boolean; durationMs: number }
// A query result's column. Postgres only names the type (the category is
// worked out here, tableMeta.ts); ClickHouse sends the category too.
export type ColumnLike = { name: string; type: string; category?: string; source: string; primaryKey: boolean }
export type StatementResultLike = { columns: ColumnLike[] | null; target?: GridTarget | null; readOnly: string; note: string; rows: Rows; keys: Rows; rowCount: number; storedRows: number; command: string }
export type QueryResultLike = { runId: number; pageSize: number; results: StatementResultLike[] | null; durationMs: number; reconnected: boolean }
export type ResultPageLike = { rows: Rows; keys: Rows }

export type SqlApi = {
  engine: SqlEngine
  label: string // the product's name, as shown
  cancelledMessage: string // under "Query cancelled"
  reconnectedNote: string // a run that had to open a new connection or session
  editorHint: string // what carries over between runs in the editor
  editsNote?: string // for an editable table's footer: how its edits are saved, when that's worth saying
  writer: GridWriter // how the grid saves and deletes rows
  TableData: (q: TableQueryLike) => CancellablePromise<TablePageLike>
  ExportTable: (e: TableExportLike, path: string, format: string) => Promise<number>
  ForeignKeys?: (schema: string, table: string) => CancellablePromise<ForeignKey[] | null> // Postgres only: ClickHouse has none
  RunQuery: (tab: string, sql: string) => CancellablePromise<QueryResultLike>
  explain?: (sql: string) => CancellablePromise<ExplainLike> // Visual explain: Postgres only
  FetchRows: (tab: string, runId: number, statement: number, offset: number) => Promise<ResultPageLike>
  ForgetRun: (tab: string) => Promise<void>
  ExportResult: (tab: string, runId: number, statement: number, path: string, format: string) => Promise<number>
  // The sidebar's lists. ClickHouse's databases play the part of Postgres's
  // schemas, so its SchemaInfo fits the sidebar's type.
  ListTables: () => Promise<SchemaInfo[] | null>
  ListColumns: () => Promise<TableColumns[] | null>
  ListDatabases: () => Promise<string[] | null>
  // The check before a dangerous query (dangerous.ts): each table's rows, in
  // the same order. Postgres finds a name as the query wrote it; the others
  // get its parts.
  countRows: (tables: TableRefLike[]) => Promise<RowCountLike[]>
}

export type TableRefLike = { written: string; schema: string; name: string }
export type RowCountLike = { found: boolean; rows: number; exact: boolean }

// The grid hands a target back as it got it, so each writer narrows it to
// its own binding's type: a Postgres target has its OID and session, a
// ClickHouse target its engine and connection number. Postgres's is the
// grid's default, as before there was a choice.
export const postgresWriter: GridWriter = {
  save: (target, edits) => DBService.SaveRows(target as PostgresTarget, edits),
  delete: (target, rows) => DBService.DeleteRows(target as PostgresTarget, rows),
  checksEffects: true,
  apply: (target, edits, inserts) => DBService.SaveChanges(target as PostgresTarget, edits, inserts),
}

const clickhouseWriter: GridWriter = {
  save: (target, edits) => ClickHouse.SaveRows(target as ClickHouseTarget, edits),
  delete: (target, rows) => ClickHouse.DeleteRows(target as ClickHouseTarget, rows),
  checksEffects: false, // no foreign keys or triggers to warn about
  // New rows: checked first, then the edits, then one INSERT (ClickHouse has no transactions; SaveChanges says what was written if one fails).
  apply: (target, edits, inserts) => ClickHouse.SaveChanges(target as ClickHouseTarget, edits, inserts),
  deleteNote: 'This can’t be undone. Each row is checked just before its own delete (ClickHouse has no transactions): if one fails, the rows before it stay deleted.',
}

// DuckDB finds rows by rowid and checks each one still holds what the grid
// showed; edits, new rows and deletes are each one transaction.
// A table's rows saved in the Files workspace: App writes them to the
// table's file too, when the workspace is in memory (Save to file).
type DuckDBSaved = (target: DuckDBTarget) => void
const duckdbSavedListeners = new Set<DuckDBSaved>()
export function onDuckDBSaved(fn: DuckDBSaved) {
  duckdbSavedListeners.add(fn)
  return () => { duckdbSavedListeners.delete(fn) }
}
// The promise itself is returned, so it keeps cancel().
function told<P extends Promise<unknown>>(target: DuckDBTarget, p: P): P {
  p.then(() => duckdbSavedListeners.forEach((fn) => fn(target)), () => {})
  return p
}

const duckdbWriter: GridWriter = {
  save: (target, edits) => told(target as DuckDBTarget, DuckDB.SaveRows(target as DuckDBTarget, edits)),
  delete: (target, rows) => told(target as DuckDBTarget, DuckDB.DeleteRows(target as DuckDBTarget, rows)),
  checksEffects: false, // no foreign key actions or triggers to warn about
  apply: (target, edits, inserts) => told(target as DuckDBTarget, DuckDB.SaveChanges(target as DuckDBTarget, edits, inserts)),
}

export const postgresApi: SqlApi = {
  engine: 'postgres',
  label: 'PostgreSQL',
  cancelledMessage: 'Postgres stopped the query. The connection is still open.',
  reconnectedNote: 'reconnected (the old connection was lost)',
  editorHint: 'runs on the shared connection, so SET and transactions carry over',
  writer: postgresWriter,
  TableData: DBService.TableData,
  ExportTable: DBService.ExportTable,
  ForeignKeys: DBService.ForeignKeys,
  RunQuery: DBService.RunQuery,
  explain: DBService.ExplainQuery,
  FetchRows: DBService.FetchRows,
  ForgetRun: DBService.ForgetRun,
  ExportResult: DBService.ExportResult,
  ListTables: DBService.ListTables,
  ListColumns: DBService.ListColumns,
  ListDatabases: DBService.ListDatabases,
  countRows: async (tables) => (await DBService.CountRows(tables.map((t) => t.written))) ?? [],
}

export const clickhouseApi: SqlApi = {
  engine: 'clickhouse',
  label: 'ClickHouse',
  cancelledMessage: 'ClickHouse stopped the query. The session is still open.',
  reconnectedNote: 'reconnected (the session had expired)',
  editorHint: 'runs in one session, so SET and USE carry over',
  editsNote: 'edits run as mutations (ALTER TABLE … UPDATE)',
  writer: clickhouseWriter,
  TableData: ClickHouse.TableData,
  ExportTable: ClickHouse.ExportTable,
  RunQuery: ClickHouse.RunQuery,
  FetchRows: ClickHouse.FetchRows,
  ForgetRun: ClickHouse.ForgetRun,
  ExportResult: ClickHouse.ExportResult,
  ListTables: ClickHouse.ListTables,
  ListColumns: ClickHouse.ListColumns,
  ListDatabases: ClickHouse.ListDatabases,
  countRows: async (tables) => (await ClickHouse.CountRows(tables.map((t) => ({ schema: t.schema, table: t.name })))) ?? [],
}

export const duckdbApi: SqlApi = {
  engine: 'duckdb',
  label: 'DuckDB',
  cancelledMessage: 'DuckDB stopped the query. The workspace is still open.',
  reconnectedNote: '',
  editorHint: 'runs on one connection, so SET, BEGIN … COMMIT and temporary tables carry over',
  writer: duckdbWriter,
  TableData: DuckDB.TableData,
  ExportTable: DuckDB.ExportTable,
  RunQuery: DuckDB.RunQuery,
  FetchRows: DuckDB.FetchRows,
  ForgetRun: DuckDB.ForgetRun,
  ExportResult: DuckDB.ExportResult,
  ListTables: DuckDB.ListTables,
  ListColumns: DuckDB.ListColumns,
  ListDatabases: DuckDB.ListDatabases,
  countRows: async (tables) => (await DuckDB.CountRows(tables.map((t) => ({ schema: t.schema, table: t.name })))) ?? [],
}

export const apiFor = (engine: SqlEngine): SqlApi => (engine === 'clickhouse' ? clickhouseApi : engine === 'duckdb' ? duckdbApi : postgresApi)
