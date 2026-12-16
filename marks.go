package main

import (
	"errors"
	"sync"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// MarkService keeps a colour and a Production flag for each server you
// connect to: marks.json in SpyDB's settings folder. The frontend makes the
// key (marks.ts: the engine and the server, as "postgres|db.example:5432"),
// so one mark covers every database, login and saved connection on that
// server, and connections from Recent or reopened at start too. A
// production server asks before a dangerous query and colours its tabs.
type MarkService struct {
	mu sync.Mutex
}

// Mark is one server's mark. The zero Mark is no mark.
type Mark struct {
	Colour     string `json:"colour"` // one of markColours, or "" for none
	Production bool   `json:"production"`
}

const (
	marksFile    = "marks.json"
	maxMarks     = 500
	maxMarkKey   = 512
	marksVersion = 1
)

// The colours a mark can have. The frontend draws each in its own shade
// (marks.ts); names, not hex, so a theme can change the shade.
var markColours = map[string]bool{"red": true, "orange": true, "yellow": true, "green": true, "teal": true, "blue": true, "purple": true, "pink": true}

type marksDoc struct {
	Version int             `json:"version"`
	Marks   map[string]Mark `json:"marks"`
}

// Marks is every server's mark. A damaged file is no marks, so the app still opens.
func (s *MarkService) Marks() map[string]Mark {
	s.mu.Lock()
	defer s.mu.Unlock()
	return readMarks().Marks
}

// SetMark keeps mark for key; the zero Mark takes key's mark away. It
// returns every mark after the change, so each window can show them.
func (s *MarkService) SetMark(key string, mark Mark) (map[string]Mark, error) {
	if key == "" || len(key) > maxMarkKey {
		return nil, errors.New("That connection has no server to mark.")
	}
	if mark.Colour != "" && !markColours[mark.Colour] {
		return nil, errors.New("SpyDB doesn't have that colour.")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	doc := readMarks()
	if mark == (Mark{}) {
		delete(doc.Marks, key)
	} else {
		if _, had := doc.Marks[key]; !had && len(doc.Marks) >= maxMarks {
			return nil, errors.New("SpyDB keeps marks for 500 servers at most. Take the mark off a server you don't use any more.")
		}
		doc.Marks[key] = mark
	}
	path, err := appdata.Path(marksFile)
	if err != nil {
		return nil, err
	}
	if err := appdata.WritePrivateJSON(path, doc); err != nil {
		return nil, err
	}
	return doc.Marks, nil
}

// readMarks reads marks.json: no file, a damaged one or a newer version's
// is no marks. Marks with a colour SpyDB doesn't know keep their flag.
func readMarks() marksDoc {
	doc := marksDoc{Version: marksVersion, Marks: map[string]Mark{}}
	path, err := appdata.Path(marksFile)
	if err != nil {
		return doc
	}
	var read marksDoc
	if appdata.ReadJSON(path, &read) != nil || read.Version > marksVersion {
		return doc
	}
	for key, mark := range read.Marks {
		if !markColours[mark.Colour] {
			mark.Colour = ""
		}
		if key != "" && len(key) <= maxMarkKey && mark != (Mark{}) {
			doc.Marks[key] = mark
		}
	}
	return doc
}
