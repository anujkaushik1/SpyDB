package clickhouse

import (
	"context"
	"testing"
)

// The check before a dangerous query: total_rows for a MergeTree table, a
// count() for a Memory table, a view, a missing table.
func TestCountRows(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"DROP TABLE IF EXISTS spydb_test.rc_view", "DROP TABLE IF EXISTS spydb_test.rc_tree", "DROP TABLE IF EXISTS spydb_test.rc_log",
		"CREATE TABLE spydb_test.rc_tree (id UInt32) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO spydb_test.rc_tree SELECT number FROM numbers(1234)",
		"CREATE TABLE spydb_test.rc_log (id UInt32) ENGINE = Log",
		"INSERT INTO spydb_test.rc_log VALUES (1), (2)",
		"CREATE VIEW spydb_test.rc_view AS SELECT * FROM spydb_test.rc_tree",
	)
	t.Cleanup(func() {
		exec(t, s, "DROP TABLE IF EXISTS spydb_test.rc_view", "DROP TABLE IF EXISTS spydb_test.rc_tree", "DROP TABLE IF EXISTS spydb_test.rc_log")
	})
	got, err := s.CountRows(context.Background(), []TableName{
		{Schema: testDatabase, Table: "rc_tree"}, {Schema: testDatabase, Table: "rc_log"}, {Schema: testDatabase, Table: "rc_view"}, {Schema: testDatabase, Table: "nothing"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if c := got[0]; !c.Found || !c.Exact || c.Rows != 1234 {
		t.Errorf("MergeTree: %+v", c)
	}
	if c := got[1]; !c.Found || c.Rows != 2 {
		t.Errorf("Log: %+v", c)
	}
	if c := got[2]; !c.Found || !c.IsView || c.Rows != -1 {
		t.Errorf("view: %+v", c)
	}
	if c := got[3]; c.Found || c.Rows != -1 {
		t.Errorf("missing: %+v", c)
	}
}
