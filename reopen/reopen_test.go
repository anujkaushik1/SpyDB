package reopen

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// On sets a settings folder of the test's own and turns the keeping on.
func on(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	SetEnabled(true)
	t.Cleanup(func() { SetEnabled(false) })
}

type cfg struct {
	Host     string `json:"host"`
	Password string `json:"password"`
}

func TestKeepForgetEntry(t *testing.T) {
	on(t)
	if got := Engines(); len(got) != 0 || Shown() != "" {
		t.Fatalf("a new settings folder: %v %q", got, Shown())
	}
	Keep("postgres", cfg{Host: "db.local", Password: "pw"})
	Keep("clickhouse", cfg{Host: "ch.local"})
	SetShown("clickhouse")
	var c cfg
	if !Entry("postgres", &c) || c != (cfg{Host: "db.local", Password: "pw"}) {
		t.Fatalf("entry: %+v", c)
	}
	if got := Engines(); !slices.Equal(got, []string{"clickhouse", "postgres"}) || Shown() != "clickhouse" {
		t.Fatalf("engines %v, shown %q", got, Shown())
	}
	// A database switch: the entry is replaced.
	Keep("postgres", cfg{Host: "db.local", Password: "pw2"})
	if !Entry("postgres", &c) || c.Password != "pw2" {
		t.Fatalf("replaced: %+v", c)
	}
	Forget("postgres")
	if Entry("postgres", &c) || !slices.Equal(Engines(), []string{"clickhouse"}) {
		t.Fatalf("forgotten: %v", Engines())
	}
	// The file holds passwords: only this user reads it.
	path, _ := appdata.Path(file)
	if runtime.GOOS != "windows" {
		if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("open.json mode: %v %v", st, err)
		}
	}
	// A damaged file reads as empty, and the next Keep writes a good one.
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if len(Engines()) != 0 {
		t.Fatalf("damaged: %v", Engines())
	}
	Keep("redis", cfg{Host: "r"})
	if !slices.Equal(Engines(), []string{"redis"}) {
		t.Fatalf("after damage: %v", Engines())
	}
}

// Off (the tests of the services, a second window): nothing is read or written.
func TestOffTouchesNothing(t *testing.T) {
	on(t)
	Keep("postgres", cfg{Host: "kept"})
	SetEnabled(false)
	Keep("mongo", cfg{Host: "x"})
	Forget("postgres")
	SetShown("mongo")
	var c cfg
	if Entry("postgres", &c) || len(Engines()) != 0 || Shown() != "" {
		t.Fatal("off: something read")
	}
	SetEnabled(true)
	if !Entry("postgres", &c) || c.Host != "kept" || Entry("mongo", &c) || Shown() != "" {
		t.Fatalf("off: something written: %v %q", Engines(), Shown())
	}
	path, _ := appdata.Path(file)
	if filepath.Base(path) != "open.json" {
		t.Fatal(path)
	}
}
