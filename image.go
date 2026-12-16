package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// maxImage is the largest picture SaveImage writes (an ER diagram's PNG at
// twice its size is some MB; 64 MB is far over that).
const maxImage = 64 << 20

// imageKinds are the pictures SaveImage writes: the extension and the Save
// dialog's filter.
var imageKinds = map[string]string{"png": "PNG image", "svg": "SVG image"}

// SaveImage shows the Save dialog for a picture the window drew (the ER
// diagram's Export) and writes it: data is the file's bytes in base64. It
// returns the path written, or "" when the dialog is cancelled. The browser
// build has no dialogs: the page downloads the picture itself.
func (FileService) SaveImage(name, kind, data string) (string, error) {
	if !desktopBuild {
		return "", errNoDialogs
	}
	label, ok := imageKinds[kind]
	if !ok {
		return "", fmt.Errorf("SpyDB doesn't save %q pictures.", kind)
	}
	dialog := application.Get().Dialog.SaveFile().
		SetFilename(safeFileName(name) + "." + kind).
		AddFilter(label, "*."+kind).
		CanCreateDirectories(true)
	if home, err := os.UserHomeDir(); err == nil {
		dialog.SetDirectory(filepath.Join(home, "Downloads"))
	}
	path, err := dialog.PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	if !strings.HasSuffix(strings.ToLower(path), "."+kind) {
		path += "." + kind
	}
	return path, writeImage(path, data)
}

// writeImage writes base64 data to path, through a file beside it renamed
// over it at the end, so a failed write leaves no half picture.
func writeImage(path, data string) error {
	if base64.StdEncoding.DecodedLen(len(data)) > maxImage {
		return errors.New("That picture is too large to save.")
	}
	bytes, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		return errors.New("The picture couldn't be read.")
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+"-*")
	if err != nil {
		return fmt.Errorf("Couldn't save %s: %w", filepath.Base(path), err)
	}
	defer os.Remove(tmp.Name()) // no-op once renamed
	if _, err := tmp.Write(bytes); err != nil {
		tmp.Close()
		return fmt.Errorf("Couldn't save %s: %w", filepath.Base(path), err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("Couldn't save %s: %w", filepath.Base(path), err)
	}
	return os.Rename(tmp.Name(), path)
}

// safeFileName is name without the characters file systems refuse.
func safeFileName(name string) string {
	name = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, r) || r < 32 {
			return '-'
		}
		return r
	}, strings.TrimSpace(name))
	if name == "" {
		return "diagram"
	}
	return name
}
