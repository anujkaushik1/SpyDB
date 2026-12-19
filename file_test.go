package main

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestNewWindowCommand(t *testing.T) {
	for _, c := range []struct {
		what, exe, goos, name string
		args                  []string
	}{
		{"macOS, the app bundle: open starts a new instance of it",
			"/Applications/SpyDB.app/Contents/MacOS/SpyDB", "darwin",
			"/usr/bin/open", []string{"-n", "-a", "/Applications/SpyDB.app", "--args", "--new-window"}},
		{"macOS, a bundle with a space in its path: one argument",
			"/Users/me/My Apps/SpyDB.app/Contents/MacOS/SpyDB", "darwin",
			"/usr/bin/open", []string{"-n", "-a", "/Users/me/My Apps/SpyDB.app", "--args", "--new-window"}},
		{"macOS, a dev program outside a bundle: the program again",
			"/Users/me/SpyDB/bin/SpyDB", "darwin", "/Users/me/SpyDB/bin/SpyDB", []string{"--new-window"}},
		{"macOS, MacOS and Contents but no .app: the program again",
			"/tmp/X/Contents/MacOS/SpyDB", "darwin", "/tmp/X/Contents/MacOS/SpyDB", []string{"--new-window"}},
		{"Linux: the program again",
			"/usr/bin/spydb", "linux", "/usr/bin/spydb", []string{"--new-window"}},
		{"Linux, a path that looks like a bundle: no open on Linux",
			"/opt/SpyDB.app/Contents/MacOS/SpyDB", "linux", "/opt/SpyDB.app/Contents/MacOS/SpyDB", []string{"--new-window"}},
		{"Windows: the program again",
			`C:\Users\me\AppData\Local\Programs\SpyDB\SpyDB.exe`, "windows",
			`C:\Users\me\AppData\Local\Programs\SpyDB\SpyDB.exe`, []string{"--new-window"}},
	} {
		name, args := newWindowCommand(c.exe, c.goos)
		if name != c.name || !reflect.DeepEqual(args, c.args) {
			t.Errorf("%s: got %q %q, want %q %q", c.what, name, args, c.name, c.args)
		}
	}
}

// writeFile puts data in a file of the test's own folder; it returns the path.
func writeFile(t *testing.T, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestReadSQLFile(t *testing.T) {
	// UTF-8 text: the same text, named after the file.
	text := "-- héllo ✓\nSELECT 41 + 1 AS answer;\n"
	got, err := readSQLFile(writeFile(t, "answer.sql", []byte(text)))
	if err != nil || got != (SQLFile{Name: "answer.sql", Text: text}) {
		t.Fatalf("plain UTF-8: %+v, %v", got, err)
	}

	// A byte order mark at the start is removed; one later in the text stays.
	got, err = readSQLFile(writeFile(t, "bom.sql", append([]byte{0xEF, 0xBB, 0xBF}, "SELECT '\uFEFF'"...)))
	if err != nil || got.Text != "SELECT '\uFEFF'" {
		t.Fatalf("with a BOM: %q, %v", got.Text, err)
	}

	// An empty file is an empty query.
	got, err = readSQLFile(writeFile(t, "empty.sql", nil))
	if err != nil || got != (SQLFile{Name: "empty.sql"}) {
		t.Fatalf("empty: %+v, %v", got, err)
	}

	// Latin-1 (é as one byte) is not UTF-8: refused, with the file's name.
	_, err = readSQLFile(writeFile(t, "latin1.sql", []byte("SELECT 'caf\xe9'")))
	if err == nil || err.Error() != "latin1.sql is not UTF-8 text: save it as UTF-8, then import it again." {
		t.Fatalf("Latin-1: %v", err)
	}

	// UTF-16 (from some Windows editors) is not UTF-8 either.
	_, err = readSQLFile(writeFile(t, "utf16.sql", []byte{0xFF, 0xFE, 'S', 0, 'E', 0}))
	if err == nil || !strings.Contains(err.Error(), "is not UTF-8 text") {
		t.Fatalf("UTF-16: %v", err)
	}

	// 20 MB exactly opens; one byte more is refused.
	limit := bytes.Repeat([]byte(" "), maxSQLFile)
	got, err = readSQLFile(writeFile(t, "limit.sql", limit))
	if err != nil || len(got.Text) != maxSQLFile {
		t.Fatalf("20 MB exactly: %d bytes, %v", len(got.Text), err)
	}
	_, err = readSQLFile(writeFile(t, "huge.sql", append(limit, ' ')))
	if err == nil || err.Error() != "huge.sql is larger than 20 MB: open it in an editor instead." {
		t.Fatalf("over 20 MB: %v", err)
	}

	// A file that isn't there, and a folder: refused with the name.
	_, err = readSQLFile(filepath.Join(t.TempDir(), "gone.sql"))
	if err == nil || !strings.Contains(err.Error(), "gone.sql") {
		t.Fatalf("missing file: %v", err)
	}
	dir := filepath.Join(t.TempDir(), "queries.sql")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	_, err = readSQLFile(dir)
	if err == nil || err.Error() != "queries.sql is a folder, not a file." {
		t.Fatalf("folder: %v", err)
	}
}

// The desktop build has windows and dialogs; the server build says so
// instead of trying (go test -tags server runs this side).
func TestDesktopOrServer(t *testing.T) {
	var s FileService
	if s.Desktop() != desktopBuild {
		t.Fatal("Desktop() is not desktopBuild")
	}
	if desktopBuild {
		return
	}
	if err := s.NewWindow(); err != errNoWindows || err.Error() != "New windows are for the desktop app." {
		t.Fatalf("NewWindow in the server build: %v", err)
	}
	if f, err := s.OpenSQLFile(); f != nil || err != errNoDialogs {
		t.Fatalf("OpenSQLFile in the server build: %v, %v", f, err)
	}
	if p, err := s.ChooseKeyFile("ssh"); p != "" || err != errNoDialogs {
		t.Fatalf("ChooseKeyFile in the server build: %q, %v", p, err)
	}
}

// startDetached starts a program and returns at once; a program that
// isn't there is an error that names New Window's failure.
func TestStartDetached(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the shell command below is for macOS and Linux")
	}
	started := filepath.Join(t.TempDir(), "started")
	if err := startDetached("/bin/sh", []string{"-c", `sleep 0.3; touch "$0"`, started}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(started); err == nil {
		t.Fatal("startDetached waited for the program")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the program did not run")
		}
		time.Sleep(50 * time.Millisecond)
	}
	err := startDetached(filepath.Join(t.TempDir(), "no-such-program"), nil)
	if err == nil || !strings.HasPrefix(err.Error(), "SpyDB could not open a new window: ") {
		t.Fatalf("a missing program: %v", err)
	}
}
