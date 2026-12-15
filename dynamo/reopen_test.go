package dynamo

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/anujkaushik1/SpyDB/reopen"
)

// What DynamoDB keeps to reopen: a profile's name, or saved keys' id; keys
// typed in and not saved, nothing.
func TestReopenEntries(t *testing.T) {
	url, _, _ := fakeTable(t, 3, "")
	awsFiles(t, tablesConfig, tablesCredentials)
	home := t.TempDir() // open.json goes in a settings folder of the test's own
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("AppData", home)
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	s := &Service{endpoint: url}
	if _, err := s.Connect(t.Context(), "orders"); err != nil {
		t.Fatal(err)
	}
	var e reopenEntry
	if !reopen.Entry(reopenName, &e) || e != (reopenEntry{Profile: "orders"}) {
		t.Fatalf("profile: %+v", e)
	}
	s.Disconnect()
	if reopen.Entry(reopenName, &e) {
		t.Fatal("a disconnect kept the profile")
	}
}

func TestReopenSavedKeys(t *testing.T) {
	url := os.Getenv("SPYDB_DYNAMO_LOCAL")
	if url == "" {
		t.Skip("set SPYDB_DYNAMO_LOCAL to a DynamoDB Local")
	}
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	reopen.SetEnabled(true)
	t.Cleanup(func() { reopen.SetEnabled(false) })
	ctx := context.Background()

	// Typed in, not saved: nothing to reopen with.
	s := &Service{endpoint: url}
	id, err := s.KeySignIn(ctx, AccessKeys{Name: "Typed", AccessKeyID: "AKIATYPEDTEST", SecretAccessKey: "secret", Region: "local"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Connect(ctx, id.Profile); err != nil {
		t.Fatal(err)
	}
	var e reopenEntry
	if reopen.Entry(reopenName, &e) {
		t.Fatalf("unsaved keys kept: %+v", e)
	}

	// Saved: their id, and the next start signs in with them.
	id, err = s.KeySignIn(ctx, AccessKeys{Name: "Local keys", AccessKeyID: "AKIALOCALTEST", SecretAccessKey: "secret", Region: "local", Save: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Connect(ctx, id.Profile); err != nil {
		t.Fatal(err)
	}
	if !reopen.Entry(reopenName, &e) || e.Keys == "" || e.Profile != "" {
		t.Fatalf("saved keys: %+v", e)
	}
	next := &Service{endpoint: url}
	r, err := next.Reopen(ctx)
	if err != nil || r == nil || r.Connection.Profile != "keys:Local keys" || r.Connection.Region != "local" || !strings.Contains(r.Identity.Arn, "AKIA…TEST") {
		t.Fatalf("reopen: %+v, %v", r, err)
	}
	if _, err := next.ListTables(ctx); err != nil {
		t.Fatalf("tables after reopening: %v", err)
	}
	// Saved keys deleted since: it says so, and keeps the entry.
	if err := next.DeleteSavedKeys(e.Keys); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Service{endpoint: url}).Reopen(ctx); err == nil || !strings.Contains(err.Error(), "aren’t there any more") {
		t.Fatalf("deleted keys: %v", err)
	}
	next.Disconnect()
	if r, err := (&Service{endpoint: url}).Reopen(ctx); r != nil || err != nil {
		t.Fatalf("after a disconnect: %+v, %v", r, err)
	}
}
