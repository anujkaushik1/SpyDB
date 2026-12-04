package postgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/anujkaushik1/SpyDB/tableexport"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// ChooseExportFile shows the Save dialog, starting in Downloads with
// suggestedName. format is "csv" or "xlsx". It returns "" if the user cancels.
func (s *DBService) ChooseExportFile(suggestedName, format string) (string, error) {
	ext, label, err := tableexport.Format(format)
	if err != nil {
		return "", err
	}
	dialog := application.Get().Dialog.SaveFile().
		SetFilename(suggestedName+ext).
		AddFilter(label, "*"+ext).
		CanCreateDirectories(true)
	if home, err := os.UserHomeDir(); err == nil {
		dialog.SetDirectory(filepath.Join(home, "Downloads"))
	}
	path, err := dialog.PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	if !strings.HasSuffix(strings.ToLower(path), ext) {
		path += ext
	}
	return path, nil
}

// RevealFile shows a file in Finder.
func (s *DBService) RevealFile(path string) error {
	return application.Get().Env.OpenFileManager(path, true)
}

// ExportResult writes one statement's result from a tab's latest run to path:
// exactly the rows the query returned. Results kept in full (up to
// maxStoredRows) are written from memory, without running anything again.
// A bigger single-statement result is run again in a READ ONLY transaction,
// so a query that changes data can never run twice, and streamed to the file.
func (s *DBService) ExportResult(ctx context.Context, tab string, runID, statement int, path, format string) (int, error) {
	s.mu.Lock()
	run := s.runs[tab]
	pool := s.pool
	s.mu.Unlock()
	if run == nil || run.id != runID {
		return 0, errors.New("These results are no longer available. Run the query again.")
	}
	if statement < 0 || statement >= len(run.rows) {
		return 0, errors.New("No such statement in this run.")
	}
	columns := run.columns[statement]
	categories := make([]string, len(columns))
	for i, c := range columns {
		categories[i] = resultCategory(c.Type)
	}

	w, err := tableexport.New(path, format, columnNames(columns), categories)
	if err != nil {
		return 0, err
	}

	// The whole result is in memory: write it as shown.
	if len(run.rows[statement]) == run.rowCounts[statement] {
		for _, row := range run.rows[statement] {
			if err := w.Write(row); err != nil {
				return 0, w.Abort(err)
			}
		}
		return w.Close()
	}

	// Too big to keep: run it again, read-only, and stream it.
	if len(run.rows) > 1 {
		return 0, w.Abort(errors.New("This result has more rows than SpyDB keeps, and it came from a run with several statements. Run that statement on its own, then export."))
	}
	if pool == nil {
		return 0, w.Abort(errors.New("Not connected."))
	}
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return 0, w.Abort(toQueryError(err))
	}
	defer tx.Rollback(ctx)
	// As the editor ran it: same role, search_path and value formats.
	if err := applySession(ctx, tx, run.session); err != nil {
		return 0, w.Abort(toQueryError(err))
	}
	rows, err := tx.Query(ctx, run.sql, pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		return 0, w.Abort(rerunError(err))
	}
	n, err := streamRows(rows, w)
	if err != nil {
		return 0, rerunError(err)
	}
	return n, nil
}

// rerunError explains a refused re-run: Postgres reports a query that writes
// (even one hidden in a WITH) as "cannot execute … in a read-only transaction".
func rerunError(err error) error {
	var pgErr *pgconn.PgError
	var qe *QueryError
	readOnly := errors.As(err, &pgErr) && pgErr.Code == "25006" || // read_only_sql_transaction
		errors.As(err, &qe) && qe.Code == "25006" // the same, already converted while reading rows
	if readOnly {
		return &QueryError{Message: "This query changes data, so SpyDB won't run it a second time to export it. " +
			"Use a read-only query (a plain SELECT) to export more than 100,000 rows."}
	}
	return toQueryError(err)
}

// TableExport is a table tab's rows to export: the sort and filters as shown,
// all pages.
type TableExport struct {
	Schema   string        `json:"schema"`
	Table    string        `json:"table"`
	SortBy   string        `json:"sortBy"`
	SortDesc bool          `json:"sortDesc"`
	Filters  []TableFilter `json:"filters"`
}

// ExportTable streams every row of a table (matching the filters, in the
// chosen order) to path, using the pool. Nothing is held in memory.
func (s *DBService) ExportTable(ctx context.Context, e TableExport, path, format string) (int, error) {
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return 0, errors.New("Not connected.")
	}
	columns, err := tableColumns(ctx, pool, e.Schema, e.Table)
	if err != nil {
		return 0, err
	}
	sql, args, err := buildTableQuery(TableQuery{
		Schema: e.Schema, Table: e.Table, SortBy: e.SortBy, SortDesc: e.SortDesc, Filters: e.Filters,
	}, columns, nil)
	if err != nil {
		return 0, err
	}

	names := make([]string, len(columns))
	categories := make([]string, len(columns))
	for i, c := range columns {
		names[i] = c.Name
		categories[i] = c.Category
	}
	w, err := tableexport.New(path, format, names, categories)
	if err != nil {
		return 0, err
	}
	rows, err := pool.Query(ctx, sql, append([]any{pgx.QueryResultFormats{pgx.TextFormatCode}}, args...)...)
	if err != nil {
		return 0, w.Abort(toQueryError(err))
	}
	return streamRows(rows, w)
}

// streamRows copies text-format rows into w, then finishes the file.
func streamRows(rows pgx.Rows, w tableexport.Writer) (int, error) {
	defer rows.Close()
	for rows.Next() {
		values := rows.RawValues()
		row := make([]*string, len(values))
		for i, v := range values {
			if v != nil {
				text := string(v)
				row[i] = &text
			}
		}
		if err := w.Write(row); err != nil {
			return 0, w.Abort(err)
		}
	}
	if err := rows.Err(); err != nil {
		return 0, w.Abort(toQueryError(err))
	}
	return w.Close()
}

func columnNames(columns []Column) []string {
	names := make([]string, len(columns))
	for i, c := range columns {
		names[i] = c.Name
	}
	return names
}

// resultCategory maps a result column's type name to a category, like the
// grid's typeCategory in the frontend.
func resultCategory(typ string) string {
	switch typ {
	case "int2", "int4", "int8", "numeric", "float4", "float8", "oid":
		return "number"
	case "bool":
		return "bool"
	}
	return "text"
}
