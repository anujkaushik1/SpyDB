//go:build !server

package filesdb

import (
	"path/filepath"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// The system's file dialogs. The browser build (server tag) has none: its
// screen takes a path typed in (dialogs_server.go).

// canSearch: ⌘P searches this computer's disks (search.go).
const canSearch = true

// filePattern is every kind SpyDB opens, as a dialog filter.
func filePattern() string {
	parts := make([]string, len(Extensions))
	for i, e := range Extensions {
		parts[i] = "*." + e
	}
	return strings.Join(parts, ";")
}

// ChooseQueryFile shows the Save dialog for a query result's rows: a file of
// their own (SuggestedQueryFile), CSV, Excel or Parquet. "" if cancelled.
func (s *Service) ChooseQueryFile(schema, table string) (string, error) {
	suggested := s.SuggestedQueryFile(schema, table)
	dialog := application.Get().Dialog.SaveFile().
		SetFilename(filepath.Base(suggested)).
		AddFilter("CSV", "*.csv").
		AddFilter("Excel workbook", "*.xlsx").
		AddFilter("Parquet", "*.parquet").
		CanCreateDirectories(true)
	if dir := filepath.Dir(suggested); dir != "." {
		dialog.SetDirectory(dir)
	}
	path, err := dialog.PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	if _, ok := saveFormats[strings.ToLower(filepath.Ext(path))]; !ok {
		path += filepath.Ext(suggested)
	}
	return path, nil
}

// ChooseFiles shows the Open dialog for data files and DuckDB databases;
// several can be chosen. Empty if cancelled.
func (s *Service) ChooseFiles() ([]string, error) {
	dialog := application.Get().Dialog.OpenFile().
		SetTitle("Open files in SpyDB").
		CanChooseFiles(true).
		AddFilter("Data files and DuckDB databases", filePattern()).
		AddFilter("CSV and TSV", "*.csv;*.tsv;*.tab;*.txt;*.psv;*.gz;*.zst").
		AddFilter("Excel", "*.xlsx;*.xlsm").
		AddFilter("Parquet", "*.parquet;*.pq").
		AddFilter("JSON", "*.json;*.jsonl;*.ndjson").
		AddFilter("DuckDB database", "*.duckdb;*.ddb;*.db")
	if dir := startDir(); dir != "" {
		dialog.SetDirectory(dir)
	}
	paths, err := dialog.PromptForMultipleSelection()
	if err != nil {
		return nil, err
	}
	if paths == nil {
		paths = []string{}
	}
	return paths, nil
}

// ChooseNewDatabase shows the Save dialog for a new DuckDB database file
// (title says what for); "" if cancelled. The name ends in .duckdb.
func (s *Service) ChooseNewDatabase(title string) (string, error) {
	if title == "" {
		title = "New DuckDB database"
	}
	dialog := application.Get().Dialog.SaveFile().
		SetFilename("workspace.duckdb").
		AddFilter("DuckDB database", "*.duckdb").
		CanCreateDirectories(true)
	if dir := startDir(); dir != "" {
		dialog.SetDirectory(dir)
	}
	path, err := dialog.PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	if ext := strings.ToLower(filepath.Ext(path)); ext != ".duckdb" && ext != ".ddb" {
		path += ".duckdb"
	}
	return path, nil
}

// ChooseTableFile shows the Save dialog for a table's rows (Save to file):
// Excel, CSV or Parquet, or a DuckDB database (the whole workspace). It
// starts at the table's own file; the system asks before replacing one.
// "" if cancelled. The name gets the extension of the kind chosen.
func (s *Service) ChooseTableFile(schema, table string) (string, error) {
	dir, name := s.suggestedFile(schema, table)
	dialog := application.Get().Dialog.SaveFile().
		SetFilename(name).
		AddFilter("Excel workbook", "*.xlsx").
		AddFilter("CSV", "*.csv").
		AddFilter("Parquet", "*.parquet").
		AddFilter("DuckDB database (the whole workspace)", "*.duckdb").
		CanCreateDirectories(true)
	if dir == "" {
		dir = startDir()
	}
	if dir != "" {
		dialog.SetDirectory(dir)
	}
	path, err := dialog.PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".xlsx", ".csv", ".parquet", ".duckdb", ".ddb":
	default:
		path += filepath.Ext(name) // no kind typed: the suggested one
	}
	return path, nil
}
