package main

import (
	"os"
	"reflect"
	"testing"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// The shortcuts changed are kept in shortcuts.json and read back; anything
// that isn't an action or a key combination is refused, and a damaged
// file reads as no changes (the defaults).
func TestShortcutsKept(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	var s ShortcutService
	if got := s.Shortcuts(); len(got) != 0 {
		t.Fatalf("before: %v", got)
	}
	var applied map[string]string
	applyMenuShortcuts = func(m map[string]string) { applied = m }
	defer func() { applyMenuShortcuts = func(map[string]string) {} }()
	want := map[string]string{"palette": "Mod+K", "closeTab": "", "explain": "Mod+Shift+E", "findRows": "Ctrl+Alt+/", "refresh": "F5"}
	if err := s.SetShortcuts(want); err != nil {
		t.Fatal(err)
	}
	if got := s.Shortcuts(); !reflect.DeepEqual(got, want) {
		t.Fatalf("read back %v, want %v", got, want)
	}
	if !reflect.DeepEqual(applied, want) {
		t.Fatalf("the menu got %v", applied)
	}
	for _, bad := range []map[string]string{{"palette": "Mod+KK"}, {"palette": "Mod+Hyper+K"}, {"../x": "Mod+K"}, {"palette": "Mod+K; rm"}} {
		if err := s.SetShortcuts(bad); err == nil {
			t.Errorf("%v accepted", bad)
		}
	}
	if got := s.Shortcuts(); !reflect.DeepEqual(got, want) {
		t.Fatalf("a refused change changed the file: %v", got)
	}
	// A damaged file: no changes, the defaults hold.
	path, err := appdata.Path(shortcutsFile)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("no shortcuts.json: %v", err)
	}
	os.WriteFile(path, []byte(`{"shortcuts": {"palette": 5}}`), 0o600)
	if got := s.Shortcuts(); len(got) != 0 {
		t.Fatalf("damaged: %v", got)
	}
}

func TestAccelerator(t *testing.T) {
	for combo, want := range map[string]string{"Mod+Shift+K": "CmdOrCtrl+Shift+k", "Ctrl+Alt+F5": "Ctrl+OptionOrAlt+f5", "Mod+/": "CmdOrCtrl+/", "Mod+PageDown": "CmdOrCtrl+page down"} {
		if got := accelerator(combo); got != want {
			t.Errorf("%s: %s, want %s", combo, got, want)
		}
	}
}
