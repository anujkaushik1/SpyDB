package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestWriteImage(t *testing.T) {
	path := filepath.Join(t.TempDir(), "er.png")
	png := []byte("\x89PNG\r\n\x1a\nfake")
	if err := writeImage(path, base64.StdEncoding.EncodeToString(png)); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != string(png) {
		t.Fatalf("written: %q", got)
	}
	if err := writeImage(path, "not base64!"); err == nil {
		t.Fatal("bad data: no error")
	}
	if got, _ := os.ReadFile(path); string(got) != string(png) {
		t.Fatal("a failed write changed the file")
	}
	entries, _ := os.ReadDir(filepath.Dir(path))
	if len(entries) != 1 {
		t.Fatalf("left behind: %v", entries)
	}
	if got := safeFileName(` ER · public/sales: "x" `); got != `ER · public-sales- -x-` {
		t.Fatalf("safe name: %q", got)
	}
}
