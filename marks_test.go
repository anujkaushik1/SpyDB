package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/appdata"
)

func marksHome(t *testing.T) string {
	t.Helper()
	zoomHome(t)
	path, err := appdata.Path(marksFile)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestMarksSetAndRead(t *testing.T) {
	path := marksHome(t)
	s := &MarkService{}
	if got := s.Marks(); len(got) != 0 || got == nil {
		t.Fatalf("no file: want an empty map, got %v", got)
	}

	prod := Mark{Colour: "red", Production: true}
	got, err := s.SetMark("postgres|db.example:5432", prod)
	if err != nil || got["postgres|db.example:5432"] != prod {
		t.Fatalf("SetMark: %v %v", got, err)
	}
	if _, err := s.SetMark("redis|cache:6379", Mark{Colour: "teal"}); err != nil {
		t.Fatal(err)
	}
	// A fresh service reads them back from the file.
	again := (&MarkService{}).Marks()
	if len(again) != 2 || again["postgres|db.example:5432"] != prod || again["redis|cache:6379"].Colour != "teal" {
		t.Fatalf("read back: %v", again)
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("marks.json should be readable only by you: %v %v", info.Mode(), err)
		}
	}

	// The zero mark takes it away.
	got, err = s.SetMark("redis|cache:6379", Mark{})
	if err != nil || len(got) != 1 {
		t.Fatalf("clear: %v %v", got, err)
	}
	// Production with no colour is still a mark.
	if got, _ = s.SetMark("clickhouse|ch:8123", Mark{Production: true}); !got["clickhouse|ch:8123"].Production {
		t.Fatalf("production without a colour: %v", got)
	}
}

func TestMarksRefuseWhatTheyCantKeep(t *testing.T) {
	marksHome(t)
	s := &MarkService{}
	for _, c := range []struct {
		key  string
		mark Mark
		want string
	}{
		{"", Mark{Colour: "red"}, "no server"},
		{strings.Repeat("k", maxMarkKey+1), Mark{Colour: "red"}, "no server"},
		{"postgres|x:1", Mark{Colour: "#ff0000"}, "colour"},
	} {
		if _, err := s.SetMark(c.key, c.mark); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("SetMark(%.20q, %v): want an error about %q, got %v", c.key, c.mark, c.want, err)
		}
	}
	if len(s.Marks()) != 0 {
		t.Fatal("a refused mark was kept")
	}
}

func TestMarksSurviveABadFile(t *testing.T) {
	path := marksHome(t)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	s := &MarkService{}

	// Damaged: no marks, and the app opens.
	os.WriteFile(path, []byte("{not json"), 0o600)
	if got := s.Marks(); len(got) != 0 {
		t.Fatalf("damaged file: %v", got)
	}
	// A newer SpyDB's file: not read (and not half understood).
	os.WriteFile(path, []byte(`{"version": 99, "marks": {"postgres|a:1": {"colour": "red", "production": true}}}`), 0o600)
	if got := s.Marks(); len(got) != 0 {
		t.Fatalf("newer version: %v", got)
	}
	// A colour this SpyDB doesn't know: the flag stays, the colour goes;
	// a mark left empty goes.
	os.WriteFile(path, []byte(`{"version": 1, "marks": {"postgres|a:1": {"colour": "mauve", "production": true}, "postgres|b:1": {"colour": "mauve"}}}`), 0o600)
	got := s.Marks()
	if len(got) != 1 || got["postgres|a:1"] != (Mark{Production: true}) {
		t.Fatalf("unknown colour: %v", got)
	}
}

func TestMarksHaveALimit(t *testing.T) {
	marksHome(t)
	s := &MarkService{}
	for i := 0; i < maxMarks; i++ {
		if _, err := s.SetMark("redis|h:"+strings.Repeat("1", 1)+string(rune('a'+i%26))+strings.Repeat("x", i/26), Mark{Colour: "blue"}); err != nil {
			t.Fatalf("mark %d: %v", i, err)
		}
	}
	if _, err := s.SetMark("redis|one-more:1", Mark{Colour: "blue"}); err == nil {
		t.Fatal("mark 501 was kept")
	}
	// Changing a kept mark still works at the limit.
	if _, err := s.SetMark("redis|h:1a", Mark{Colour: "red"}); err != nil {
		t.Fatalf("change at the limit: %v", err)
	}
}
