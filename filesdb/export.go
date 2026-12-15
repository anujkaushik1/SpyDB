package filesdb

import (
	"context"
	"errors"
	"strings"

	"github.com/anujkaushik1/SpyDB/tableexport"
)

// TableExport is a table tab's rows to export: the sort and filters as shown,
// all pages.
type TableExport struct {
	Schema   string        `json:"schema"`
	Table    string        `json:"table"`
	SortBy   string        `json:"sortBy"`
	SortDesc bool          `json:"sortDesc"`
	Filters  []TableFilter `json:"filters"`
}

// ExportTable streams every row of a table or view (matching the filters,
// in the chosen order) to path, as CSV or Excel. Nothing is held in memory.
// The Save dialog is the Postgres side's (DBService.ChooseExportFile).
func (s *Service) ExportTable(ctx context.Context, e TableExport, path, format string) (int, error) {
	db, _, err := s.connected()
	if err != nil {
		return 0, err
	}
	columns, err := tableColumns(ctx, db, e.Schema, e.Table)
	if err != nil {
		return 0, queryError(err)
	}
	rel, err := findRelation(ctx, db, e.Schema, e.Table, false)
	if err != nil {
		return 0, queryError(err)
	}
	withRowid := rel != nil && rel.kind == "table"
	text, args, err := buildTableQuery(TableQuery{Schema: e.Schema, Table: e.Table, SortBy: e.SortBy, SortDesc: e.SortDesc, Filters: e.Filters}, columns, withRowid)
	if err != nil {
		return 0, err
	}
	names := make([]string, len(columns))
	categories := make([]string, len(columns))
	for i, col := range columns {
		names[i] = col.Name
		categories[i] = col.Category
	}
	w, err := tableexport.New(path, format, names, categories)
	if err != nil {
		return 0, err
	}
	rows, err := db.QueryContext(ctx, text, args...)
	if err != nil {
		return 0, w.Abort(queryError(err))
	}
	defer rows.Close()
	for rows.Next() {
		row, _, err := scanTextRow(rows, len(columns), withRowid)
		if err != nil {
			return 0, w.Abort(queryError(err))
		}
		if err := w.Write(row); err != nil {
			return 0, w.Abort(err)
		}
	}
	if err := rows.Err(); err != nil {
		return 0, w.Abort(queryError(err))
	}
	return w.Close()
}

// ExportResult writes one statement's result from a tab's latest run to
// path: exactly the rows the query returned. Results kept in full (up to
// maxStoredRows) are written from memory, without running anything again.
// A bigger result is run again in the editor's connection inside a READ
// ONLY transaction, so a statement that changes data can never run twice.
func (s *Service) ExportResult(ctx context.Context, tab string, runID, statement int, path, format string) (int, error) {
	s.mu.Lock()
	run := s.runs[tab]
	s.mu.Unlock()
	if run == nil || run.id != runID {
		return 0, errors.New("These results are no longer available. Run the query again.")
	}
	if statement < 0 || statement >= len(run.rows) {
		return 0, errors.New("No such statement in this run.")
	}
	columns := run.columns[statement]
	names := make([]string, len(columns))
	categories := make([]string, len(columns))
	for i, col := range columns {
		names[i] = col.Name
		categories[i] = col.Category
	}
	w, err := tableexport.New(path, format, names, categories)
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

	// Too big to keep: run it again, read-only, in the editor's connection
	// (its SET, USE and temporary tables).
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	editor, generation := s.editor, s.generation
	s.mu.Unlock()
	if editor == nil || generation != run.generation {
		return 0, w.Abort(errors.New("The workspace these results came from has closed. Run the query again."))
	}
	if _, err := editor.ExecContext(ctx, "BEGIN TRANSACTION READ ONLY"); err != nil {
		if strings.Contains(err.Error(), "within a transaction") {
			return 0, w.Abort(errors.New("The query editor has a transaction open (BEGIN). COMMIT or ROLLBACK it first, then export: SpyDB runs the query again, read-only, to export more than 100,000 rows."))
		}
		return 0, w.Abort(queryError(err))
	}
	defer editor.ExecContext(context.Background(), "ROLLBACK")
	got, _, err := queryText(ctx, editor, run.statements[statement], w.Write)
	if err != nil {
		qe := queryError(err)
		if strings.Contains(err.Error(), "read-only mode") {
			qe = &QueryError{Message: "This query changes data, so SpyDB won't run it a second time to export it. " +
				"Use a read-only query (a plain SELECT) to export more than 100,000 rows."}
		}
		return 0, w.Abort(qe)
	}
	if len(got) != len(columns) {
		return 0, w.Abort(errors.New("The query's columns changed since it ran (a table changed?). Run it again, then export."))
	}
	return w.Close()
}
