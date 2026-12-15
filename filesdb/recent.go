package filesdb

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// The connections sidebar lists files opened lately, newest first, to open
// again with one click. They are kept in files-recent.json in SpyDB's
// settings folder (paths only: never the data).

const (
	recentFile = "files-recent.json"
	maxRecent  = 30
)

// RecentFile is a file opened lately.
type RecentFile struct {
	Path     string `json:"path"`
	Name     string `json:"name"`     // the file's name, shown
	Kind     string `json:"kind"`     // csv, parquet, json, excel or duckdb
	OpenedAt int64  `json:"openedAt"` // Unix milliseconds
	Missing  bool   `json:"missing"`  // not there now (moved or deleted); set when listed
}

// recentPath is files-recent.json; tests point it elsewhere.
var recentPath = func() (string, error) { return appdata.Path(recentFile) }

// remember puts path first in the recent files.
func (s *Service) remember(path, kind string) {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	file, err := recentPath()
	if err != nil {
		return
	}
	var list []RecentFile
	_ = appdata.ReadJSON(file, &list)
	out := []RecentFile{{Path: path, Name: filepath.Base(path), Kind: kind, OpenedAt: time.Now().UnixMilli()}}
	for _, r := range list {
		if !samePath(r.Path, path) && len(out) < maxRecent {
			out = append(out, r)
		}
	}
	_ = appdata.WritePrivateJSON(file, out)
}

// RecentFiles lists the files opened lately, newest first.
func (s *Service) RecentFiles() ([]RecentFile, error) {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	file, err := recentPath()
	if err != nil {
		return nil, err
	}
	list := []RecentFile{}
	if err := appdata.ReadJSON(file, &list); err != nil {
		return []RecentFile{}, nil // a damaged list starts again
	}
	for i := range list {
		if _, err := os.Stat(list[i].Path); err != nil {
			list[i].Missing = true
		}
	}
	return list, nil
}

// ForgetRecent takes path off the recent files.
func (s *Service) ForgetRecent(path string) error {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	file, err := recentPath()
	if err != nil {
		return err
	}
	var list []RecentFile
	if err := appdata.ReadJSON(file, &list); err != nil {
		return err
	}
	out := []RecentFile{}
	for _, r := range list {
		if !samePath(r.Path, path) {
			out = append(out, r)
		}
	}
	return appdata.WritePrivateJSON(file, out)
}

// samePath compares paths as the file system does: Windows and macOS
// ignore case (macOS by default), Linux doesn't.
func samePath(a, b string) bool {
	if a == b {
		return true
	}
	if filepath.Separator == '\\' || isDarwin {
		return strings.EqualFold(a, b)
	}
	return false
}
