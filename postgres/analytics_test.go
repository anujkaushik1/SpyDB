package postgres

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

// waitForCounts asks again until the table's counts satisfy ok: Postgres
// sends a session's counts to the shared statistics a moment after its
// transaction ends, not at once.
func waitForCounts(t *testing.T, s *DBService, schema, name string, ok func(TableAnalytics) bool) TableAnalytics {
	t.Helper()
	var a TableAnalytics
	var err error
	for i := 0; i < 60; i++ {
		if a, err = s.TableAnalytics(t.Context(), schema, name); err != nil {
			t.Fatal(err)
		}
		if ok(a) {
			return a
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("%s.%s: the counts never came: %+v", schema, name, a)
	return a
}

// A table's reads, writes, rows, size and indexes; a partitioned table's
// partitions added up; a view (no counts); a table that has gone.
func TestTableAnalytics(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		`DROP SCHEMA IF EXISTS spydb_an CASCADE`, `CREATE SCHEMA spydb_an`,
		`CREATE TABLE spydb_an.orders (id int PRIMARY KEY, customer text, n int, code text UNIQUE)`,
		`CREATE INDEX orders_customer ON spydb_an.orders (customer)`,
		`INSERT INTO spydb_an.orders SELECT i, 'c' || (i % 10), i, 'k' || i FROM generate_series(1, 100) i`,
		`UPDATE spydb_an.orders SET n = n + 1 WHERE id <= 10`,
		`DELETE FROM spydb_an.orders WHERE id > 95`,
		`SELECT count(*) FROM spydb_an.orders`,
		`CREATE TABLE spydb_an.events (id int, at date NOT NULL) PARTITION BY RANGE (at)`,
		`CREATE TABLE spydb_an.events_a PARTITION OF spydb_an.events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`,
		`CREATE TABLE spydb_an.events_b PARTITION OF spydb_an.events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')`,
		`CREATE INDEX events_at ON spydb_an.events (at)`,
		`INSERT INTO spydb_an.events SELECT i, DATE '2024-06-01' + i FROM generate_series(1, 400) i`,
		`CREATE VIEW spydb_an.big AS SELECT * FROM spydb_an.orders WHERE n > 50`,
	)
	t.Cleanup(func() { s.pool.Exec(context.Background(), `DROP SCHEMA spydb_an CASCADE`) })
	// Index reads, on one connection with full reads turned off (put back before it goes back to the pool).
	conn, err := s.pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(t.Context(), `SET enable_seqscan = off`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if _, err := conn.Exec(t.Context(), `SELECT * FROM spydb_an.orders WHERE id = 5`); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := conn.Exec(t.Context(), `RESET enable_seqscan`); err != nil {
		t.Fatal(err)
	}
	conn.Release()

	a := waitForCounts(t, s, "spydb_an", "orders", func(a TableAnalytics) bool {
		return a.Inserted >= 100 && a.Deleted >= 5 && a.IndexScans >= 3 && a.SeqScans >= 1
	})
	if !a.Counted || a.Kind != "table" || a.Partitions != 0 || a.Updated < 10 || a.LiveRows != 95 || a.DeadRows < 1 || a.SeqRows < 95 || a.At == 0 {
		t.Fatalf("orders: %+v", a)
	}
	if a.TableBytes <= 0 || a.IndexBytes <= 0 || a.TotalBytes != a.TableBytes+a.IndexBytes {
		t.Fatalf("sizes: %d %d %d", a.TableBytes, a.IndexBytes, a.TotalBytes)
	}
	if a.HeapHit+a.HeapRead == 0 {
		t.Fatalf("no blocks counted: %+v", a)
	}
	names := []string{}
	for _, ix := range a.Indexes {
		names = append(names, ix.Name)
	}
	if !slices.Equal(names, []string{"orders_pkey", "orders_code_key", "orders_customer"}) {
		t.Fatalf("indexes: %v", names)
	}
	pk, customer := a.Indexes[0], a.Indexes[2]
	if !pk.Primary || !pk.Unique || !pk.Constraint || pk.Scans < 3 || pk.Bytes <= 0 || !pk.Valid || !strings.Contains(pk.Definition, "(id)") {
		t.Fatalf("primary key: %+v", pk)
	}
	if customer.Unique || customer.Constraint || customer.Scans != 0 {
		t.Fatalf("an index never used: %+v", customer)
	}
	if !a.Indexes[1].Unique || !a.Indexes[1].Constraint {
		t.Fatalf("the UNIQUE constraint's index: %+v", a.Indexes[1])
	}

	// A partitioned table: its partitions' numbers added up, its index's partitions' too.
	e := waitForCounts(t, s, "spydb_an", "events", func(a TableAnalytics) bool { return a.Inserted >= 400 })
	if e.Kind != "partitioned table" || e.Partitions != 2 || !e.Counted || e.LiveRows != 400 || e.TableBytes <= 0 {
		t.Fatalf("events: %+v", e)
	}
	if len(e.Indexes) != 1 || !e.Indexes[0].Partitioned || e.Indexes[0].Bytes <= 0 {
		t.Fatalf("events' index: %+v", e.Indexes)
	}

	// A view: no counts, no error.
	v, err := s.TableAnalytics(t.Context(), "spydb_an", "big")
	if err != nil {
		t.Fatal(err)
	}
	if v.Counted || v.Kind != "view" || v.Inserted != 0 || len(v.Indexes) != 0 {
		t.Fatalf("view: %+v", v)
	}

	// Gone: said in words.
	if _, err := s.TableAnalytics(t.Context(), "spydb_an", "nope"); err == nil || !strings.Contains(err.Error(), "isn’t there any more") {
		t.Fatalf("gone: %v", err)
	}
}

// The statements that name a table (pg_stat_statements), read or write; or,
// without the extension, the note on how to add it.
func TestTableAnalyticsStatements(t *testing.T) {
	s := connectForTest(t)
	var has bool
	if err := s.pool.QueryRow(t.Context(), "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements')").Scan(&has); err != nil {
		t.Fatal(err)
	}
	exec(t, s,
		`DROP SCHEMA IF EXISTS spydb_an2 CASCADE`, `CREATE SCHEMA spydb_an2`,
		`CREATE TABLE spydb_an2.items (id int PRIMARY KEY, n int)`,
		`CREATE TABLE spydb_an2.items_archive (id int PRIMARY KEY)`,
		`INSERT INTO spydb_an2.items SELECT i, i FROM generate_series(1, 10) i`,
	)
	t.Cleanup(func() { s.pool.Exec(context.Background(), `DROP SCHEMA spydb_an2 CASCADE`) })
	if !has {
		a, err := s.TableAnalytics(t.Context(), "spydb_an2", "items")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(a.StatementsNote, "CREATE EXTENSION pg_stat_statements") || len(a.Statements) != 0 {
			t.Fatalf("without the extension: %q %d", a.StatementsNote, len(a.Statements))
		}
		t.Skip("pg_stat_statements isn't installed here: only the note is tested")
	}
	for i := 0; i < 4; i++ {
		exec(t, s, `SELECT n FROM spydb_an2.items WHERE id = 3`, `UPDATE "spydb_an2"."items" SET n = n + 1 WHERE id = 4`)
	}
	exec(t, s, `SELECT count(*) FROM spydb_an2.items_archive`)
	a, err := s.TableAnalytics(t.Context(), "spydb_an2", "items")
	if err != nil {
		t.Fatal(err)
	}
	find := func(part string) *TableStatement {
		for i := range a.Statements {
			if strings.Contains(a.Statements[i].Query, part) {
				return &a.Statements[i]
			}
		}
		return nil
	}
	read, write := find("SELECT n FROM spydb_an2.items"), find(`UPDATE "spydb_an2"."items"`)
	if read == nil || write == nil {
		t.Fatalf("statements: %+v (note %q)", a.Statements, a.StatementsNote)
	}
	if read.Kind != "read" || write.Kind != "write" || read.Calls < 4 || write.Calls < 4 || read.TotalMs <= 0 {
		t.Fatalf("read %+v, write %+v", read, write)
	}
	if find("items_archive") != nil {
		t.Fatal("a statement on items_archive matched items")
	}
	for _, st := range a.Statements {
		if strings.Contains(st.Query, "spydb analytics") || strings.HasPrefix(st.Query, "SAVEPOINT spydb_") {
			t.Fatalf("SpyDB's own read is listed: %s", st.Query)
		}
	}
}

// nameMatcher, as Postgres runs it: the name as a whole word, quoted or not.
func TestNameMatcher(t *testing.T) {
	s := connectForTest(t)
	cases := []struct {
		query string
		want  bool
	}{
		{`SELECT * FROM orders`, true},
		{`select * from public.orders o`, true},
		{`SELECT * FROM "public"."orders" WHERE id = $1`, true},
		{`INSERT INTO orders(id) VALUES ($1)`, true},
		{`UPDATE ORDERS SET n = 1`, true},
		{`SELECT * FROM orders_archive`, false},
		{`SELECT * FROM old_orders`, false},
		{`SELECT * FROM orders2`, false},
		{`SELECT 1`, false},
	}
	for _, c := range cases {
		var got bool
		if err := s.pool.QueryRow(t.Context(), `SELECT $1::text ~* $2`, c.query, nameMatcher("orders")).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != c.want {
			t.Errorf("%q: got %v", c.query, got)
		}
	}
	// A name with characters that mean something in a pattern.
	var got bool
	if err := s.pool.QueryRow(t.Context(), `SELECT $1::text ~* $2`, `SELECT * FROM "a.b+c"`, nameMatcher("a.b+c")).Scan(&got); err != nil || !got {
		t.Fatalf("a.b+c: %v %v", got, err)
	}
	if err := s.pool.QueryRow(t.Context(), `SELECT $1::text ~* $2`, `SELECT * FROM axb+c`, nameMatcher("a.b+c")).Scan(&got); err != nil || got {
		t.Fatalf("a.b+c matched axb+c: %v %v", got, err)
	}
}

func TestStatementKind(t *testing.T) {
	cases := map[string]string{
		`SELECT 1`: "read",
		`  /* app */ -- note` + "\n" + `select * from t`:            "read",
		`WITH x AS (SELECT 1) SELECT * FROM x`:                      "read",
		`WITH x AS (DELETE FROM t RETURNING *) SELECT 1`:            "write",
		`INSERT INTO t VALUES ($1)`:                                 "write",
		`update t set a = 1`:                                        "write",
		`DELETE FROM t`:                                             "write",
		`MERGE INTO t USING s ON true WHEN MATCHED THEN DO NOTHING`: "write",
		`COPY t FROM STDIN`:                                         "write",
		`COPY t TO STDOUT`:                                          "read",
		`COPY (SELECT 1) TO STDOUT`:                                 "read",
		`SELECT * FROM t FOR UPDATE`:                                "read",
		`TABLE t`:                                                   "read",
		`VACUUM t`:                                                  "other",
		`ALTER TABLE t ADD COLUMN c int`:                            "other",
		`TRUNCATE t`:                                                "other",
	}
	for q, want := range cases {
		if got := statementKind(q); got != want {
			t.Errorf("%q: %s, want %s", q, got, want)
		}
	}
}

// For the index hints: the table's columns, each index's key columns (not
// its INCLUDE ones; an expression as text), a partial index, and the
// foreign keys with the table they point at.
func TestTableAnalyticsColumnsAndKeys(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		`DROP SCHEMA IF EXISTS spydb_an3 CASCADE`, `CREATE SCHEMA spydb_an3`,
		`CREATE TABLE spydb_an3.shops (id int PRIMARY KEY, region text, UNIQUE (id, region))`,
		`CREATE TABLE spydb_an3."Lines" (id int PRIMARY KEY, shop_id int REFERENCES spydb_an3.shops, region text, "Qty" int, note text,
		   FOREIGN KEY (shop_id, region) REFERENCES spydb_an3.shops (id, region))`,
		`CREATE INDEX lines_qty ON spydb_an3."Lines" ("Qty", region) INCLUDE (note)`,
		`CREATE INDEX lines_lower ON spydb_an3."Lines" (lower(note)) WHERE "Qty" > 0`,
	)
	t.Cleanup(func() { s.pool.Exec(context.Background(), `DROP SCHEMA spydb_an3 CASCADE`) })
	a, err := s.TableAnalytics(t.Context(), "spydb_an3", "Lines")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(a.Columns, []string{"id", "shop_id", "region", "Qty", "note"}) {
		t.Fatalf("columns: %v", a.Columns)
	}
	cols := map[string][]string{}
	partial := map[string]bool{}
	for _, ix := range a.Indexes {
		cols[ix.Name], partial[ix.Name] = ix.Columns, ix.Partial
	}
	if !slices.Equal(cols["Lines_pkey"], []string{"id"}) || !slices.Equal(cols["lines_qty"], []string{`"Qty"`, "region"}) || partial["lines_qty"] {
		t.Fatalf("index columns: %v %v", cols, partial)
	}
	if len(cols["lines_lower"]) != 1 || !strings.Contains(cols["lines_lower"][0], "lower(") || !partial["lines_lower"] {
		t.Fatalf("an expression, partial: %v %v", cols["lines_lower"], partial["lines_lower"])
	}
	if len(a.ForeignKeys) != 2 {
		t.Fatalf("foreign keys: %+v", a.ForeignKeys)
	}
	got := map[string]string{}
	for _, k := range a.ForeignKeys {
		got[strings.Join(k.Columns, ",")] = k.References
	}
	if got["shop_id"] != "spydb_an3.shops" || got["shop_id,region"] != "spydb_an3.shops" {
		t.Fatalf("foreign keys: %+v", a.ForeignKeys)
	}
}
