package clickhouse

import (
	"context"
	"errors"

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

// ExportTable streams every row of a table (matching the filters, in the
// chosen order) to path. Nothing is held in memory. The Save dialog is the
// Postgres side's (DBService.ChooseExportFile): a file dialog belongs to no
// database.
func (s *Service) ExportTable(ctx context.Context, e TableExport, path, format string) (int, error) {
	c, err := s.connected()
	if err != nil {
		return 0, err
	}
	columns, err := tableColumns(ctx, c, e.Schema, e.Table)
	if err != nil {
		return 0, toQueryError(err)
	}
	var keyNames []string
	for _, col := range columns {
		if col.PrimaryKey {
			keyNames = append(keyNames, col.Name)
		}
	}
	sql, p, err := buildTableQuery(TableQuery{Schema: e.Schema, Table: e.Table, SortBy: e.SortBy, SortDesc: e.SortDesc, Filters: e.Filters}, columns, keyNames)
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
	_, err = c.run(ctx, request{sql: sql, params: p.m}, w.Write)
	if err != nil {
		return 0, w.Abort(toQueryError(err))
	}
	return w.Close()
}

// ExportResult writes one statement's result from a tab's latest run to
// path: exactly the rows the query returned. Results kept in full (up to
// maxStoredRows) are written from memory, without running anything again.
// A bigger result is run again in the editor's session with readonly=1, so
// a query that changes data can never run twice, and streamed to the file.
func (s *Service) ExportResult(ctx context.Context, tab string, runID, statement int, path, format string) (int, error) {
	s.mu.Lock()
	run := s.runs[tab]
	c := s.client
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

	// Too big to keep: run it again, read-only, in the editor's session.
	if c == nil {
		return 0, w.Abort(errors.New("Not connected."))
	}
	text := run.statements[statement]
	if namesFormat(text) {
		return 0, w.Abort(errors.New("This result is text in the FORMAT the query named, and has more rows than SpyDB keeps. Take the FORMAT off to export it."))
	}
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	session, used := s.session, s.sessionUsed
	s.mu.Unlock()
	// In the session as the query ran (its SET and USE); a session gone
	// meanwhile runs it fresh in the connection's database.
	_, err = c.run(ctx, request{sql: text, session: session, sessionCheck: used, keepDatabase: used, settings: map[string]string{"readonly": "1"}}, w.Write)
	if err != nil {
		qe := toQueryError(err)
		if qe.number == errReadonly {
			qe = &QueryError{Message: "This query changes data, so SpyDB won't run it a second time to export it. " +
				"Use a read-only query (a plain SELECT) to export more than 100,000 rows."}
		}
		return 0, w.Abort(qe)
	}
	return w.Close()
}
