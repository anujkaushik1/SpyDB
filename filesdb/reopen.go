package filesdb

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	"github.com/anujkaushik1/SpyDB/reopen"
)

// The workspace open when SpyDB quit opens again at its next start
// (reopen): a DuckDB database file by its path; a workspace in memory by
// the data files opened in it, read again (its tables were in memory, so
// edits not saved to a file are gone, as Close warns).

// reopenName is Files' entry in the connections SpyDB reopens.
const reopenName = "files"

type reopenEntry struct {
	Path  string   `json:"path,omitempty"`  // the DuckDB database file
	Files []string `json:"files,omitempty"` // or the data files of a workspace in memory
}

// openedFile notes a data file opened in the workspace, for the next start.
func (s *Service) openedFile(abs string) {
	s.mu.Lock()
	if s.info != nil && !slices.Contains(s.opened, abs) {
		s.opened = append(s.opened, abs)
	}
	s.mu.Unlock()
	s.keepOpen()
}

// keepOpen writes the workspace's entry: its database file, or its data
// files. A workspace in memory with no file opened has nothing to reopen.
func (s *Service) keepOpen() {
	s.mu.Lock()
	var e reopenEntry
	if s.info != nil {
		e = reopenEntry{Path: s.info.Path}
		if e.Path == "" {
			e.Files = slices.Clone(s.opened)
		}
	}
	s.mu.Unlock()
	if e.Path == "" && len(e.Files) == 0 {
		reopen.Forget(reopenName)
		return
	}
	reopen.Keep(reopenName, e)
}

// HasPending tells if the system asked SpyDB to open files (Open with
// SpyDB): that window starts with them, not with the connections of the
// last time.
func (s *Service) HasPending() bool {
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	return s.gotFiles
}

// Reopen opens the workspace that was open when SpyDB quit: nil when none
// was, or when the system asked SpyDB to open files (they make the
// workspace instead). When a workspace is open (the window reloaded), it is
// that one. A file that fails to open keeps the entry, so the next start
// tries again (a disk not plugged in).
func (s *Service) Reopen() (*Opened, error) {
	if cur := s.ActiveConnection(); cur != nil {
		return &Opened{Info: *cur, Tables: []TableRef{}, Notes: []string{}, Problems: []string{}}, nil
	}
	if s.HasPending() {
		return nil, nil
	}
	var e reopenEntry
	if !reopen.Entry(reopenName, &e) {
		return nil, nil
	}
	if e.Path != "" {
		info, err := s.OpenDatabase(e.Path, false)
		if err != nil {
			return nil, fmt.Errorf("Couldn't reopen %s: %s", filepath.Base(e.Path), err.Error())
		}
		return &Opened{Info: info, Tables: []TableRef{}, Notes: []string{}, Problems: []string{}}, nil
	}
	if len(e.Files) == 0 {
		return nil, nil
	}
	o, err := s.AddFiles(e.Files)
	if err != nil {
		s.close()                  // the empty workspace AddFiles opened
		reopen.Keep(reopenName, e) // which forgot the entry: tried again next time
		return nil, fmt.Errorf("Couldn't reopen your files: %s", err.Error())
	}
	if len(o.Problems) > 0 {
		o.Problems = []string{"Couldn't reopen " + strings.Join(o.Problems, "; ") + "."}
	}
	return &o, nil
}
