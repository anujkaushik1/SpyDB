package postgres

import (
	"context"
	"testing"
)

// The check before a dangerous query: a table's exact count, found as the
// query writes the name (on the search path, quoted or not); a view; a name
// that is not there; a name to_regclass can't read.
func TestCountRows(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		`DROP SCHEMA IF EXISTS spydb_rc CASCADE`, `CREATE SCHEMA spydb_rc`,
		`CREATE TABLE spydb_rc.orders (id int)`,
		`INSERT INTO spydb_rc.orders SELECT generate_series(1, 1234)`,
		`CREATE TABLE spydb_rc."Mixed Case" (id int)`,
		`INSERT INTO spydb_rc."Mixed Case" VALUES (1), (2)`,
		`CREATE VIEW spydb_rc.v AS SELECT * FROM spydb_rc.orders`,
	)
	t.Cleanup(func() { s.pool.Exec(context.Background(), `DROP SCHEMA spydb_rc CASCADE`) })

	got, err := s.CountRows(t.Context(), []string{"spydb_rc.orders", `spydb_rc."Mixed Case"`, "SPYDB_RC.ORDERS", "spydb_rc.v", "spydb_rc.nothing", `bad"name`})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 6 {
		t.Fatalf("want 6 counts, got %d", len(got))
	}
	if c := got[0]; !c.Found || !c.Exact || c.Rows != 1234 || c.Table != "spydb_rc.orders" {
		t.Errorf("orders: %+v", c)
	}
	if c := got[1]; !c.Found || c.Rows != 2 || c.Table != `spydb_rc."Mixed Case"` {
		t.Errorf("Mixed Case: %+v", c)
	}
	if c := got[2]; !c.Found || c.Rows != 1234 {
		t.Errorf("a plain name folds to lower case, as in a query: %+v", c)
	}
	if c := got[3]; !c.Found || !c.IsView || c.Rows != -1 {
		t.Errorf("view: %+v", c)
	}
	for _, c := range got[4:] {
		if c.Found || c.Rows != -1 {
			t.Errorf("not there: %+v", c)
		}
	}
}
