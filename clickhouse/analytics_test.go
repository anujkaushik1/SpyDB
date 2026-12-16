package clickhouse

import (
	"context"
	"strings"
	"testing"
)

// A table's analytics: its size from its parts, its columns' sizes, and from
// the query log its reads and writes, a timeline and its queries grouped;
// a table that has gone; the kinds as read and write.
func TestTableAnalytics(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"DROP TABLE IF EXISTS spydb_test.an_events", "DROP TABLE IF EXISTS spydb_test.an_events_old",
		"CREATE TABLE spydb_test.an_events (id UInt32, kind String, at Date) ENGINE = MergeTree PARTITION BY toYYYYMM(at) ORDER BY id SETTINGS min_bytes_for_wide_part = 0", // wide parts: a compact part has no size per column
		"CREATE TABLE spydb_test.an_events_old (id UInt32) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO spydb_test.an_events SELECT number, toString(number % 7), toDate('2025-01-01') + number % 60 FROM numbers(5000)",
		"INSERT INTO spydb_test.an_events SELECT number + 5000, 'x', toDate('2025-03-01') FROM numbers(10)",
	)
	t.Cleanup(func() {
		exec(t, s, "DROP TABLE IF EXISTS spydb_test.an_events", "DROP TABLE IF EXISTS spydb_test.an_events_old")
	})
	for i := 0; i < 3; i++ {
		exec(t, s, "SELECT count() FROM spydb_test.an_events WHERE kind = '3'")
	}
	exec(t, s, "SELECT count() FROM spydb_test.an_events_old", "SYSTEM FLUSH LOGS")

	a, err := s.TableAnalytics(context.Background(), testDatabase, "an_events", 0) // 0: the default window, a day
	if err != nil {
		t.Fatal(err)
	}
	if a.Hours != 24 || a.Engine != "MergeTree" || a.At == 0 {
		t.Fatalf("facts: %+v", a)
	}
	if a.Rows == nil || *a.Rows != 5010 || a.Bytes == nil || *a.Bytes <= 0 || a.Parts < 2 || a.Partitions != 3 || a.LastModified == "" {
		t.Fatalf("size: rows %v bytes %v parts %d partitions %d modified %q", a.Rows, a.Bytes, a.Parts, a.Partitions, a.LastModified)
	}
	if len(a.Columns) != 3 || a.Columns[0].Bytes < a.Columns[2].Bytes {
		t.Fatalf("columns: %+v", a.Columns)
	}
	// A server whose settings have no query_log (ClickHouse's own Mac download, run as is): a note, no numbers.
	if scalar(t, s, "EXISTS TABLE system.query_log") != "1" {
		if !strings.Contains(a.LogNote, "keeps no query log") || len(a.Kinds) != 0 || a.Kinds == nil {
			t.Fatalf("no query_log: note %q, kinds %v", a.LogNote, a.Kinds)
		}
		t.Log("this server has no system.query_log: the query numbers weren't checked")
		return
	}
	if a.LogNote != "" {
		t.Fatalf("the log wasn't read: %s", a.LogNote)
	}
	kinds := map[string]KindTotal{}
	for _, k := range a.Kinds {
		kinds[k.Kind] = k
	}
	if sel := kinds["Select"]; sel.Queries < 3 || sel.Group != "read" || sel.RowsRead < 3*5010 {
		t.Fatalf("selects: %+v", kinds)
	}
	if ins := kinds["Insert"]; ins.Queries < 2 || ins.Group != "write" || ins.RowsWritten != 5010 {
		t.Fatalf("inserts: %+v", kinds)
	}
	var reads, writes int64
	for _, p := range a.Timeline {
		reads += p.Reads
		writes += p.Writes
	}
	if reads < 3 || writes < 2 || a.BucketS != 1800 {
		t.Fatalf("timeline: %d reads, %d writes, %d s: %+v", reads, writes, a.BucketS, a.Timeline)
	}
	var probe *TableStatement
	for i := range a.Statements {
		if strings.Contains(a.Statements[i].Query, "kind = '3'") {
			probe = &a.Statements[i]
		}
		if strings.Contains(a.Statements[i].Query, "an_events_old") {
			t.Fatalf("a query on another table: %s", a.Statements[i].Query)
		}
	}
	if probe == nil || probe.Calls < 3 || probe.Kind != "read" || probe.RowsRead < 3*5010 || probe.ID == "" || probe.Last == "" || probe.User == "" {
		t.Fatalf("the probe: %+v (of %d)", probe, len(a.Statements))
	}

	if _, err := s.TableAnalytics(context.Background(), testDatabase, "nope", 24); err == nil || !strings.Contains(err.Error(), "was not found") {
		t.Fatalf("gone: %v", err)
	}
}

func TestKindGroup(t *testing.T) {
	for kind, want := range map[string]string{"Select": "read", "Insert": "write", "Alter": "write", "Delete": "write", "Update": "write", "Create": "other", "Drop": "other", "": "other"} {
		if got := kindGroup(kind); got != want {
			t.Errorf("%q: %s", kind, got)
		}
	}
	if unixText(0) != "" || unixText(1735689600) != "2025-01-01T00:00:00Z" {
		t.Fatal(unixText(1735689600))
	}
}
