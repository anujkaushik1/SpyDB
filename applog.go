package main

import (
	"io"
	"log"
	"os"
	"path/filepath"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// keepLog writes the app's log to spydb.log in its settings folder too, as
// well as to stderr: the Windows app has no console, so a problem (a file
// Open in SpyDB couldn't open) would otherwise be lost. The file is
// started again once it passes 1 MB.
func keepLog() {
	path, err := appdata.Path("spydb.log")
	if err != nil || os.MkdirAll(filepath.Dir(path), 0o700) != nil {
		return
	}
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if st, err := os.Stat(path); err == nil && st.Size() > 1<<20 {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return
	}
	log.SetOutput(io.MultiWriter(os.Stderr, f))
}
