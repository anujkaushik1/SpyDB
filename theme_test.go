package main

import (
	"os"
	"testing"

	"github.com/anujkaushik1/SpyDB/appdata"
)

func TestThemeKept(t *testing.T) {
	zoomHome(t) // a settings folder of the test's own
	var s ThemeService
	if got := s.Theme(); got != "" {
		t.Fatalf("nothing kept yet: got %q", got)
	}
	for _, id := range []string{"dracula", "one-dark-pro", "light", "beekeeper-solarized-dark"} {
		if err := s.SetTheme(id); err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if got := s.Theme(); got != id {
			t.Fatalf("kept %q, read %q", id, got)
		}
	}
	// Not theme ids: refused, and the one kept stays.
	for _, bad := range []string{"", "Dracula", "a b", "../x", "-x", "x-", "x--y", string(make([]byte, 65))} {
		if err := s.SetTheme(bad); err == nil {
			t.Errorf("%q was kept", bad)
		}
	}
	if got := s.Theme(); got != "beekeeper-solarized-dark" {
		t.Fatalf("after refusals: %q", got)
	}
	// A damaged or hand-edited file reads as nothing kept.
	path, _ := appdata.Path(themeFile)
	for _, text := range []string{"not json", `{"theme": "../../etc"}`, `{"theme": 5}`, `{}`} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := s.Theme(); got != "" {
			t.Errorf("%s read as %q", text, got)
		}
	}
	// The file is only for its user.
	if err := s.SetTheme("nord"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || (info.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/') {
		t.Fatalf("mode: %v %v", info.Mode(), err)
	}
}
