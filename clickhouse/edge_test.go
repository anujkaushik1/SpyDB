package clickhouse

import (
	"context"
	"strings"
	"sync"
	"testing"
)

// Awkward names and values, every type saved and read back, tables in
// another database, and queries from two tabs at once.

func TestAwkwardNamesAndValues(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE DATABASE IF NOT EXISTS `spydb test-2`",
		"CREATE OR REPLACE TABLE `spydb test-2`.`odd-table` (`my id` UInt32, `quote``d` String, `back\\\\slash` Nullable(String)) ENGINE = MergeTree ORDER BY `my id`",
		"INSERT INTO `spydb test-2`.`odd-table` VALUES (1, 'it''s \"quoted\" \\\\ back', 'a'), (2, 'plain', NULL), (3, '50% off_sale', 'ünïcödé ☃')",
	)
	t.Cleanup(func() { exec(t, s, "DROP DATABASE IF EXISTS `spydb test-2`") })
	ctx := context.Background()
	schemas, err := s.ListTables()
	if err != nil {
		t.Fatal(err)
	}
	db := find(schemas, "spydb test-2")
	if db == nil || len(db.Tables) != 1 || db.Tables[0].QualifiedName != "`spydb test-2`.`odd-table`" {
		t.Fatalf("odd names listed: %+v", db)
	}
	q := TableQuery{Schema: "spydb test-2", Table: "odd-table", PageSize: 10}
	page, err := s.TableData(ctx, q)
	if err != nil || len(page.Rows) != 3 || page.Target == nil || page.Columns[1].Name != "quote`d" || page.Columns[2].Name != `back\slash` {
		t.Fatalf("odd page: %+v %v", page.Columns, err)
	}
	if got := text(page.Rows[0][1]); got != `it's "quoted" \ back` {
		t.Errorf("value with quotes and a backslash: %q", got)
	}
	// Filters on odd names with odd values: parameters keep them literal.
	for _, c := range []struct {
		filter TableFilter
		want   string
	}{
		{TableFilter{"quote`d", "eq", `it's "quoted" \ back`}, "1"},
		{TableFilter{"quote`d", "contains", "50% off_"}, "3"},
		{TableFilter{"quote`d", "contains", "%"}, "3"},
		{TableFilter{"quote`d", "starts", "it's"}, "1"},
		{TableFilter{`back\slash`, "eq", "ünïcödé ☃"}, "3"},
		{TableFilter{`back\slash`, "is_null", ""}, "2"},
		{TableFilter{"quote`d", "eq", "'; DROP TABLE x; --"}, ""},
	} {
		got, err := s.TableData(ctx, TableQuery{Schema: q.Schema, Table: q.Table, PageSize: 10, Filters: []TableFilter{c.filter}})
		if err != nil {
			t.Fatalf("%+v: %v", c.filter, err)
		}
		var ids []string
		for _, r := range got.Rows {
			ids = append(ids, text(r[0]))
		}
		if strings.Join(ids, ",") != c.want {
			t.Errorf("%+v: got %v, want %q", c.filter, ids, c.want)
		}
	}
	page, err = s.TableData(ctx, TableQuery{Schema: q.Schema, Table: q.Table, PageSize: 10, SortBy: "quote`d", SortDesc: true})
	if err != nil || text(page.Rows[0][0]) != "2" {
		t.Errorf("sort by an odd name: %v %v", err, page.Rows)
	}
	// Save and delete through the odd names, with odd values.
	target := *page.Target
	saved, err := s.SaveRows(ctx, target, []RowEdit{{
		Key: map[string]*string{"my id": str("2")}, Old: map[string]*string{"quote`d": str("plain"), `back\slash`: nil},
		Values: map[string]*string{"quote`d": str("tab\there 'q' \\ \"dq\"\nnew line"), `back\slash`: str("now set")},
	}})
	if err != nil || len(saved) != 1 || text(saved[0].Values["quote`d"]) != "tab\there 'q' \\ \"dq\"\nnew line" {
		t.Fatalf("odd save: %v %+v", err, saved)
	}
	if got := scalar(t, s, "SELECT `quote``d` FROM `spydb test-2`.`odd-table` WHERE `my id` = 2"); got != "tab\there 'q' \\ \"dq\"\nnew line" {
		t.Errorf("odd value in ClickHouse: %q", got)
	}
	if n, err := s.DeleteRows(ctx, target, []RowDelete{{Key: map[string]*string{"my id": str("3")}, Old: map[string]*string{`back\slash`: str("ünïcödé ☃")}}}); err != nil || n != 1 || scalar(t, s, "SELECT count() FROM `spydb test-2`.`odd-table`") != "2" {
		t.Errorf("odd delete: %d %v", n, err)
	}
	// Describe and export too.
	d, err := s.DescribeTable(ctx, q.Schema, q.Table)
	if err != nil || d.SortingKey != "`my id`" || len(d.Columns) != 3 {
		t.Errorf("odd describe: %+v %v", d, err)
	}
	path := t.TempDir() + "/odd.csv"
	if n, err := s.ExportTable(ctx, TableExport{Schema: q.Schema, Table: q.Table, SortBy: "my id"}, path, "csv"); err != nil || n != 2 {
		t.Errorf("odd export: %d %v", n, err)
	}
	// The query editor reaches it with the qualified name the sidebar gives.
	r, err := s.RunQuery(ctx, "odd", "SELECT count() FROM "+db.Tables[0].QualifiedName)
	if err != nil || text(r.Results[0].Rows[0][0]) != "2" {
		t.Errorf("odd query: %v", err)
	}
}

// Every type saved as text and read back as ClickHouse prints it.
func TestSaveEveryType(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_every (id UInt32, i8 Int8, u64 UInt64, f32 Float32, dec Decimal(18, 4), b Bool, d Date, d32 Date32, dt DateTime('UTC'), dt64 DateTime64(6, 'UTC'), s String, fs FixedString(4), lc LowCardinality(String), e Enum8('x' = 1, 'y' = 2), u UUID, ip4 IPv4, ip6 IPv6, arr Array(Int32), nested Array(Array(String)), m Map(String, Int32), tup Tuple(a UInt8, b String), n Nullable(Float64), lcn LowCardinality(Nullable(String))) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_every (id) VALUES (1)",
	)
	ctx := context.Background()
	page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_every", PageSize: 1})
	if err != nil || page.Target == nil {
		t.Fatal(err)
	}
	values := map[string]string{
		"i8": "-128", "u64": "18446744073709551615", "f32": "1.5", "dec": "12345.6789", "b": "true", "d": "2024-12-31", "d32": "1900-01-01",
		"dt": "2024-01-02 03:04:05", "dt64": "2024-01-02 03:04:05.123456", "s": "hello", "fs": "abcd", "lc": "low", "e": "y",
		"u": "550e8400-e29b-41d4-a716-446655440000", "ip4": "10.1.2.3", "ip6": "2001:db8::1", "arr": "[1,-2,3]", "nested": "[['a','b'],[]]",
		"m": "{'k':1,'j':-2}", "tup": "(7,'seven')", "n": "2.5", "lcn": "lown",
	}
	edit := RowEdit{Key: map[string]*string{"id": str("1")}, Old: map[string]*string{}, Values: map[string]*string{}}
	for name, v := range values {
		edit.Values[name] = str(v)
	}
	saved, err := s.SaveRows(ctx, *page.Target, []RowEdit{edit})
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range values {
		if got := text(saved[0].Values[name]); got != want {
			t.Errorf("%s: saved as %q, want %q", name, got, want)
		}
	}
	// Then to NULL where allowed, and the printed forms stay the key to the next save.
	saved, err = s.SaveRows(ctx, *page.Target, []RowEdit{{Key: map[string]*string{"id": str("1")}, Old: map[string]*string{"n": str("2.5"), "lcn": str("lown"), "arr": str("[1,-2,3]")}, Values: map[string]*string{"n": nil, "lcn": nil, "arr": str("[]")}}})
	if err != nil || saved[0].Values["n"] != nil || saved[0].Values["lcn"] != nil || text(saved[0].Values["arr"]) != "[]" {
		t.Errorf("to NULL: %v %+v", err, saved)
	}
	// Wrong shapes get ClickHouse's own words, and nothing changes.
	for name, bad := range map[string]string{"i8": "200", "d": "yesterday", "u": "not-a-uuid", "e": "z", "fs": "toolong", "arr": "[1,'x']", "b": "maybe"} {
		_, err := s.SaveRows(ctx, *page.Target, []RowEdit{{Key: map[string]*string{"id": str("1")}, Old: map[string]*string{}, Values: map[string]*string{name: str(bad)}}})
		if err == nil {
			t.Errorf("%s = %q should be refused", name, bad)
		}
	}
	if scalar(t, s, "SELECT i8, d, e FROM t_every") != "-128\t2024-12-31\ty" {
		t.Error("a refused value changed the row")
	}
}

// Two tabs' queries at once take turns in the one session; table pages
// run beside them.
func TestQueriesTakeTurns(t *testing.T) {
	s := connectForTest(t)
	exec(t, s, "CREATE OR REPLACE TABLE t_turns (id UInt32) ENGINE = MergeTree ORDER BY id", "INSERT INTO t_turns SELECT number FROM numbers(10)")
	ctx := context.Background()
	var wg sync.WaitGroup
	errs := make(chan error, 20)
	for i := 0; i < 6; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			r, err := s.RunQuery(ctx, "tab"+string(rune('a'+i)), "SELECT sleep(0.2), count() FROM t_turns")
			if err == nil && text(r.Results[0].Rows[0][1]) != "10" {
				err = errString("wrong count")
			}
			errs <- err
		}(i)
		go func() {
			defer wg.Done()
			page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_turns", PageSize: 5})
			if err == nil && len(page.Rows) != 5 {
				err = errString("wrong page")
			}
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Error(err)
		}
	}
	// Every tab kept its own rows.
	for i := 0; i < 6; i++ {
		s.mu.Lock()
		run := s.runs["tab"+string(rune('a'+i))]
		s.mu.Unlock()
		if run == nil {
			t.Errorf("tab %d lost its rows", i)
		}
	}
}
