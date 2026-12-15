package main

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// ShortcutService keeps the keyboard shortcuts changed in the Keyboard
// shortcuts panel (shortcuts.ts has the actions and their defaults) in
// SpyDB's settings folder, and on macOS moves the menu items' keys with
// them (applyMenuShortcuts).
type ShortcutService struct{}

// shortcutsFile is shortcuts.json: {"shortcuts": {"palette": "Mod+K"}}, only
// the actions changed from their defaults ("" for an action with no key).
const shortcutsFile = "shortcuts.json"

var (
	actionID = regexp.MustCompile(`^[a-zA-Z]{1,32}$`)
	// A combination as shortcuts.ts writes it: modifiers, then one key.
	keyCombo = regexp.MustCompile("^((Mod|Ctrl|Alt|Shift)\\+){0,4}([A-Z0-9]|F[1-9]|F1[0-9]|F2[0-4]|Enter|Space|Tab|Backspace|Delete|Left|Right|Up|Down|Home|End|PageUp|PageDown|Escape|[/\\\\,.;'\\[\\]=`-])$")
)

// applyMenuShortcuts moves the macOS menu items' keys to the shortcuts
// (menu_darwin.go sets it; elsewhere there is no menu).
var applyMenuShortcuts = func(map[string]string) {}

// Shortcuts is the changes kept, or none when there are none (or the file is
// damaged: then the defaults hold).
func (ShortcutService) Shortcuts() map[string]string {
	return readShortcuts()
}

func readShortcuts() map[string]string {
	out := map[string]string{}
	path, err := appdata.Path(shortcutsFile)
	if err != nil {
		return out
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	var saved struct{ Shortcuts map[string]string }
	if json.Unmarshal(data, &saved) != nil || checkShortcuts(saved.Shortcuts) != nil {
		return out
	}
	return saved.Shortcuts
}

// SetShortcuts keeps the changes (the panel sends every action that differs
// from its default) and moves the macOS menu's keys with them.
func (ShortcutService) SetShortcuts(changed map[string]string) error {
	if changed == nil {
		changed = map[string]string{}
	}
	if err := checkShortcuts(changed); err != nil {
		return err
	}
	path, err := appdata.Path(shortcutsFile)
	if err != nil {
		return err
	}
	if err := appdata.WritePrivateJSON(path, struct {
		Shortcuts map[string]string `json:"shortcuts"`
	}{changed}); err != nil {
		return err
	}
	applyMenuShortcuts(changed)
	return nil
}

func checkShortcuts(m map[string]string) error {
	if len(m) > 64 {
		return fmt.Errorf("Too many shortcuts (%d).", len(m))
	}
	for id, combo := range m {
		if !actionID.MatchString(id) {
			return fmt.Errorf("%q isn't an action.", id)
		}
		if combo != "" && !keyCombo.MatchString(combo) {
			return fmt.Errorf("%q isn't a key combination.", combo)
		}
	}
	return nil
}

// accelerator is a combination as Wails' menu takes it: "Mod+Shift+K" →
// "CmdOrCtrl+Shift+k" (as shortcuts.ts toAccelerator).
func accelerator(combo string) string {
	parts := strings.Split(combo, "+")
	key := parts[len(parts)-1]
	out := make([]string, 0, len(parts))
	for _, m := range parts[:len(parts)-1] {
		out = append(out, map[string]string{"Mod": "CmdOrCtrl", "Ctrl": "Ctrl", "Alt": "OptionOrAlt", "Shift": "Shift"}[m])
	}
	k := map[string]string{"PageUp": "page up", "PageDown": "page down"}[key]
	if k == "" {
		k = strings.ToLower(key)
	}
	return strings.Join(append(out, k), "+")
}
