package main

import (
	"encoding/json"
	"errors"
	"os"
	"regexp"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// ThemeService keeps the theme picked (Theme… in the rail) in SpyDB's
// settings folder, so SpyDB opens with it next time. The web view's own
// storage is only a fast first guess: it can be empty after an update or
// on another web view, and the file is the record.
type ThemeService struct{}

// themeFile is theme.json in SpyDB's settings folder: {"theme": "dracula"}.
const themeFile = "theme.json"

// A theme id as the frontend's list writes them: "dark", "one-dark-pro".
var themeID = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// Theme is the id of the theme kept, or "" when there is none (or the file
// is damaged): the frontend then keeps what it has.
func (ThemeService) Theme() string {
	path, err := appdata.Path(themeFile)
	if err != nil {
		return ""
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var saved struct{ Theme string }
	if json.Unmarshal(data, &saved) != nil || len(saved.Theme) > 64 || !themeID.MatchString(saved.Theme) {
		return ""
	}
	return saved.Theme
}

// SetTheme keeps id as the theme to open with.
func (ThemeService) SetTheme(id string) error {
	if len(id) > 64 || !themeID.MatchString(id) {
		return errors.New("That isn't a theme.")
	}
	path, err := appdata.Path(themeFile)
	if err != nil {
		return err
	}
	return appdata.WritePrivateJSON(path, struct {
		Theme string `json:"theme"`
	}{id})
}
