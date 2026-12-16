package filesdb

import "testing"

// The check before a dangerous query: counts on the editor's connection, so a
// temporary table counts too; names in any case; a view; a missing table.
func TestCountRows(t *testing.T) {
	s := newService(t)
	run(t, s, "q", `CREATE TABLE orders AS SELECT range AS id FROM range(1234)`)
	run(t, s, "q", `CREATE SCHEMA shop`)
	run(t, s, "q", `CREATE TABLE shop."Items" (id INT)`)
	run(t, s, "q", `INSERT INTO shop."Items" VALUES (1), (2)`)
	run(t, s, "q", `CREATE VIEW big AS SELECT * FROM orders WHERE id > 1000`)
	run(t, s, "q", `CREATE TEMP TABLE scratch AS SELECT 1 AS x`)

	got, err := s.CountRows(t.Context(), []TableName{{Table: "orders"}, {Table: "ORDERS"}, {Schema: "shop", Table: "items"}, {Table: "big"}, {Table: "scratch"}, {Table: "nothing"}})
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		found, view bool
		rows        int64
	}{{true, false, 1234}, {true, false, 1234}, {true, false, 2}, {true, true, 233}, {true, false, 1}, {false, false, -1}}
	for i, w := range want {
		c := got[i]
		if c.Found != w.found || c.IsView != w.view || c.Rows != w.rows {
			t.Errorf("%d (%s.%s): got %+v, want %+v", i, c.Schema, c.Table, c, w)
		}
	}
}
