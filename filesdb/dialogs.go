//go:build !server

package filesdb

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// The system's file dialogs. The browser build (server tag) has none: its
// screen takes a path typed in (dialogs_server.go).

// filePattern is every kind SpyDB opens, as a dialog filter.
func filePattern() string {
	parts := make([]string, len(Extensions))
	for i, e := range Extensions {
		parts[i] = "*." + e
	}
	return strings.Join(parts, ";")
}

func startDir() string {
	if home, err := os.UserHomeDir(); err == nil {
		for _, d := range []string{"Downloads", "Documents", ""} {
			if st, err := os.Stat(filepath.Join(home, d)); err == nil && st.IsDir() {
				return filepath.Join(home, d)
			}
		}
	}
	return ""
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
