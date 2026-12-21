package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// fileActionEvent tells the window to do one of the File actions. The macOS
// menu bar sends it (menu_darwin.go), with the action's name as its data.
// The window does the action for the database on screen, as the rail's More
// menu and the keys do (see App.tsx).
const fileActionEvent = "spydb:file-action"

// The File actions, as fileActionEvent names them.
const (
	actionNewWindow      = "new-window"
	actionImportSQL      = "import-sql"
	actionCopyConnection = "copy-connection"
	actionCopyPassword   = "copy-connection-password"
)

// FileService does the File actions that need Go: New Window and Import
// SQL File….
type FileService struct{}

// SQLFile is a SQL file that Import SQL File… read: its name and its text.
type SQLFile struct {
	Name string `json:"name"`
	Text string `json:"text"`
}

// maxSQLFile is the largest SQL file that Import SQL File… opens (20 MB).
// The query editor is not for more text than that.
const maxSQLFile = 20 << 20

// utf8BOM is the UTF-8 byte order mark.
var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

// The words of the refusals. The frontend has the same words for a file
// that the page reads itself (see frontend/src/fileActions.ts).
var (
	errNoWindows = errors.New("New windows are for the desktop app.")
	errNoDialogs = errors.New("File dialogs are for the desktop app.")
)

func tooLarge(name string) error {
	return fmt.Errorf("%s is larger than 20 MB: open it in an editor instead.", name)
}

func notUTF8(name string) error {
	return fmt.Errorf("%s is not UTF-8 text: save it as UTF-8, then import it again.", name)
}

// Desktop tells if this build has windows and native dialogs. The server
// build (served to a browser, for the end-to-end tests) has none: the page
// then picks a SQL file with its own file input.
func (FileService) Desktop() bool {
	return desktopBuild
}

// NewWindow opens another SpyDB window. Each SpyDB process holds one
// connection for each database (one Postgres pool, one ClickHouse session,
// one DynamoDB client), so the new window is a new SpyDB process with
// connections of its own. The settings files are written in one step
// (appdata.WritePrivateJSON), so two processes can share them.
func (FileService) NewWindow() error {
	if !desktopBuild {
		return errNoWindows
	}
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("SpyDB could not find its own program: %w", err)
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	name, args := newWindowCommand(exe, runtime.GOOS)
	return startDetached(name, args)
}

// newWindowArg starts SpyDB as a new window: with no connections reopened
// (main.go, reopen/).
const newWindowArg = "--new-window"

// newWindowCommand is the command that starts another SpyDB. On macOS, an
// app bundle opens again with `open -n -a X.app`, so that macOS starts a new
// instance of the app as it starts any app (--args passes the program its
// argument). Everywhere else (Linux, Windows, and a program outside a
// bundle) the program starts again. Either way it gets newWindowArg.
func newWindowCommand(exe, goos string) (name string, args []string) {
	if goos == "darwin" {
		if app := appBundle(exe); app != "" {
			return "/usr/bin/open", []string{"-n", "-a", app, "--args", newWindowArg}
		}
	}
	return exe, []string{newWindowArg}
}

// appBundle is the X.app folder that holds exe (X.app/Contents/MacOS/X),
// or "" when exe is not in an app bundle. macOS paths use "/", so the path
// package reads them the same on every OS (and in the tests).
func appBundle(exe string) string {
	macos := path.Dir(exe)
	contents := path.Dir(macos)
	app := path.Dir(contents)
	if path.Base(macos) != "MacOS" || path.Base(contents) != "Contents" || !strings.HasSuffix(app, ".app") {
		return ""
	}
	return app
}

// startDetached starts the command and does not wait for it: the new
// SpyDB gets no stdin, stdout or stderr of this one, and it does not close
// when this one closes (detachedAttrs). A goroutine collects the process's
// exit status when it ends, so no zombie process stays behind; NewWindow
// does not wait for that.
func startDetached(name string, args []string) error {
	var err error
	for _, attrs := range detachedAttrs() {
		cmd := exec.Command(name, args...)
		cmd.SysProcAttr = attrs
		if err = cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }()
			return nil
		}
	}
	return fmt.Errorf("SpyDB could not open a new window: %w", err)
}

// OpenSQLFile shows the Open dialog for a SQL file and reads the file
// picked (readSQLFile). It returns nil when the dialog is cancelled.
func (FileService) OpenSQLFile() (*SQLFile, error) {
	if !desktopBuild {
		return nil, errNoDialogs
	}
	picked, err := application.Get().Dialog.OpenFile().
		SetTitle("Import a SQL file").
		CanChooseFiles(true).
		AddFilter("SQL files", "*.sql;*.txt").
		PromptForSingleSelection()
	if err != nil || picked == "" {
		return nil, err
	}
	file, err := readSQLFile(picked)
	if err != nil {
		return nil, err
	}
	return &file, nil
}

// ChooseKeyFile shows the Open dialog for a file a connection uses: an SSH
// private key (kind "ssh", starting in ~/.ssh, hidden files shown) or a
// certificate or its key (kind "cert"). It returns the path, or "" when the
// dialog is cancelled. The file isn't read here: the connection reads it.
func (FileService) ChooseKeyFile(kind string) (string, error) {
	if !desktopBuild {
		return "", errNoDialogs
	}
	dialog := application.Get().Dialog.OpenFile().
		CanChooseFiles(true).
		ShowHiddenFiles(true).
		AllowsOtherFileTypes(true)
	if kind == "ssh" {
		dialog.SetTitle("Choose an SSH private key")
		if home, err := os.UserHomeDir(); err == nil {
			if dir := filepath.Join(home, ".ssh"); isDir(dir) {
				dialog.SetDirectory(dir)
			}
		}
	} else {
		dialog.SetTitle("Choose a certificate or key file").
			AddFilter("Certificates and keys", "*.pem;*.crt;*.cer;*.key;*.der").
			AddFilter("All files", "*")
	}
	return dialog.PromptForSingleSelection()
}

func isDir(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// readSQLFile reads a SQL file for a new query tab. It refuses a file over
// 20 MB and text that is not UTF-8. It removes a UTF-8 byte order mark
// (some Windows editors write one) from the start of the text.
func readSQLFile(file string) (SQLFile, error) {
	name := filepath.Base(file)
	f, err := os.Open(file)
	if err != nil {
		return SQLFile{}, fmt.Errorf("SpyDB could not open %s: %w", name, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return SQLFile{}, fmt.Errorf("SpyDB could not read %s: %w", name, err)
	}
	if info.IsDir() {
		return SQLFile{}, fmt.Errorf("%s is a folder, not a file.", name)
	}
	if info.Size() > maxSQLFile {
		return SQLFile{}, tooLarge(name)
	}
	// Read one byte more than the limit: a file that grew after Stat is
	// refused too.
	data, err := io.ReadAll(io.LimitReader(f, maxSQLFile+1))
	if err != nil {
		return SQLFile{}, fmt.Errorf("SpyDB could not read %s: %w", name, err)
	}
	if len(data) > maxSQLFile {
		return SQLFile{}, tooLarge(name)
	}
	data = bytes.TrimPrefix(data, utf8BOM)
	if !utf8.Valid(data) {
		return SQLFile{}, notUTF8(name)
	}
	return SQLFile{Name: name, Text: string(data)}, nil
}
