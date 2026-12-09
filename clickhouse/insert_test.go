package clickhouse

import (
	"context"
	"slices"
	"strings"
	"testing"
)

// New rows (Clone row) on ClickHouse: everything is checked before
// anything is written, every new row needs a key no row has, and all new
// rows go in with one INSERT. Every test checks the whole table after.

func insTable(t *testing.T, s *Service) {
	t.Helper()
	exec(t, s,
		"CREATE OR REPLACE TABLE t_ins (id UInt32, s String, n Nullable(Int32), small Int8, d Date, arr Array(String), m Map(String, UInt8), def String DEFAULT 'dflt', mat UInt32 MATERIALIZED id * 2) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_ins (id, s, n, small, d, arr, m) VALUES (1, 'one', NULL, 1, '2024-01-01', ['a'], {'k':1}), (2, 'two', 2, 2, '2024-01-02', [], {})",
	)
}

func insRows(t *testing.T, s *Service) []string {
	t.Helper()
	return table(t, s, "SELECT id, s, n, small, d, arr, m, def, mat FROM t_ins ORDER BY id")
}

func insTarget(t *testing.T, s *Service, name string) EditTarget {
	t.Helper()
	target, _, _ := deleteTarget(t, s, name)
	return target
}

func TestSaveChangesClone(t *testing.T) {
	s := connectForTest(t)
	insTable(t, s)
	target := insTarget(t, s, "t_ins")
	before := insRows(t, s)
	changes, err := s.SaveChanges(context.Background(), target, nil, []RowInsert{{Values: map[string]*string{
		"id": str("10"), "s": str("ten, cloned"), "n": nil, "small": str("-5"), "d": str("2024-06-01"),
		"arr": str("['x','y']"), "m": str("{'k':7}"),
	}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(changes.Added) != 1 || *changes.Added[0].Key["id"] != "10" {
		t.Fatalf("changes: %+v", changes)
	}
	want := append(slices.Clone(before), "10\tten, cloned\t\\N\t-5\t2024-06-01\t['x','y']\t{'k':7}\tdflt\t20")
	if got := insRows(t, s); !slices.Equal(got, want) {
		t.Fatalf("after:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestSaveChangesCloneRefusals(t *testing.T) {
	s := connectForTest(t)
	insTable(t, s)
	target := insTarget(t, s, "t_ins")
	ctx := context.Background()
	before := insRows(t, s)
	row := func(kv ...string) RowInsert {
		v := map[string]*string{}
		for i := 0; i+1 < len(kv); i += 2 {
			if kv[i+1] == "<null>" {
				v[kv[i]] = nil
			} else {
				v[kv[i]] = str(kv[i+1])
			}
		}
		return RowInsert{Values: v}
	}
	staleEdit := RowEdit{Key: map[string]*string{"id": str("2")}, Old: map[string]*string{"s": str("not two")}, Values: map[string]*string{"s": str("x")}}
	goodEdit := RowEdit{Key: map[string]*string{"id": str("2")}, Old: map[string]*string{"s": str("two")}, Values: map[string]*string{"s": str("edited")}}
	cases := []struct {
		name    string
		edits   []RowEdit
		inserts []RowInsert
		want    string
	}{
		{"a key held by a row", nil, []RowInsert{row("id", "1", "s", "dup")}, "a row with id = '1' is there already"},
		{"no key", nil, []RowInsert{row("s", "no key")}, "give it a value for id"},
		{"two new rows, one key", nil, []RowInsert{row("id", "20", "s", "a"), row("id", "20", "s", "b")}, "same id = '20' as new row 1"},
		{"NULL where the type has none", nil, []RowInsert{row("id", "21", "s", "<null>")}, "s can't be NULL"},
		{"a value that doesn't fit", nil, []RowInsert{row("id", "22", "small", "200")}, "Cannot parse"},
		{"text in a Nullable number (accurateCast would give NULL)", nil, []RowInsert{row("id", "23", "n", "abc")}, "Cannot parse"},
		{"300 into Int8", nil, []RowInsert{row("id", "28", "small", "300")}, "Cannot parse"},
		{"a date that isn't one", nil, []RowInsert{row("id", "29", "d", "2024-13-45")}, "isn't a date"},
		{"February 30", nil, []RowInsert{row("id", "29", "d", "2024-02-30")}, "isn't a date"},
		{"300 in an Array(String)? no: Map(String, UInt8)", nil, []RowInsert{row("id", "29", "m", "{'k':300}")}, "ClickHouse would store"},
		{"a computed column", nil, []RowInsert{row("id", "24", "mat", "5")}, "mat is computed by ClickHouse"},
		{"an unknown column", nil, []RowInsert{row("id", "25", "nope", "1")}, "nope isn't a column"},
		// The second new row is bad: neither is added, and the good edit isn't run either (all checked first).
		{"an edit and a bad second row", []RowEdit{goodEdit}, []RowInsert{row("id", "26", "s", "ok"), row("id", "1", "s", "dup")}, "New row 2: a row with id = '1'"},
		{"a stale edit with a good row", []RowEdit{staleEdit}, []RowInsert{row("id", "27", "s", "ok")}, "changed since you loaded it"},
	}
	for _, c := range cases {
		_, err := s.SaveChanges(ctx, target, c.edits, c.inserts)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", c.name, err)
		}
		if got := insRows(t, s); !slices.Equal(got, before) {
			t.Fatalf("%s wrote something:\n%s", c.name, strings.Join(got, "\n"))
		}
	}
}

func TestSaveChangesEditsAndRows(t *testing.T) {
	s := connectForTest(t)
	insTable(t, s)
	target := insTarget(t, s, "t_ins")
	changes, err := s.SaveChanges(context.Background(), target,
		[]RowEdit{{Key: map[string]*string{"id": str("1")}, Old: map[string]*string{"s": str("one")}, Values: map[string]*string{"s": str("uno")}}},
		[]RowInsert{
			{Values: map[string]*string{"id": str("30"), "s": str("thirty")}},
			{Values: map[string]*string{"id": str("31"), "s": str("thirty-one")}},
			{Values: map[string]*string{"id": str("32"), "s": str("own columns"), "def": str("given")}}, // another column set: its own INSERT
		})
	if err != nil {
		t.Fatal(err)
	}
	if len(changes.Saved) != 1 || len(changes.Added) != 3 {
		t.Fatalf("changes: %+v", changes)
	}
	got := table(t, s, "SELECT id, s, def FROM t_ins ORDER BY id")
	want := []string{"1\tuno\tdflt", "2\ttwo\tdflt", "30\tthirty\tdflt", "31\tthirty-one\tdflt", "32\town columns\tgiven"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestSaveChangesCloneWholeRowTable(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_ins_mem (a UInt8, b String) ENGINE = Memory",
		"INSERT INTO t_ins_mem VALUES (1, 'x'), (2, 'y')",
	)
	target := insTarget(t, s, "t_ins_mem")
	if target.Kind != "row" {
		t.Fatalf("kind %s", target.Kind)
	}
	ctx := context.Background()
	// The same values as row 1: two rows SpyDB couldn't tell apart.
	if _, err := s.SaveChanges(ctx, target, nil, []RowInsert{{Values: map[string]*string{"a": str("1"), "b": str("x")}}}); err == nil || !strings.Contains(err.Error(), "is there already") {
		t.Fatalf("a copy of a whole row: %v", err)
	}
	// Every value is needed to tell rows apart.
	if _, err := s.SaveChanges(ctx, target, nil, []RowInsert{{Values: map[string]*string{"a": str("3")}}}); err == nil || !strings.Contains(err.Error(), "give it a value for b") {
		t.Fatalf("a missing value: %v", err)
	}
	if _, err := s.SaveChanges(ctx, target, nil, []RowInsert{{Values: map[string]*string{"a": str("1"), "b": str("changed")}}}); err != nil {
		t.Fatal(err)
	}
	if got := table(t, s, "SELECT a, b FROM t_ins_mem ORDER BY a, b"); !slices.Equal(got, []string{"1\tchanged", "1\tx", "2\ty"}) {
		t.Fatalf("got %v", got)
	}
}

func TestRebind(t *testing.T) {
	from := &params{}
	exprs := []string{typedValue("UInt32", "5", from), typedValue("Array(String)", "['a']", from)}
	to := &params{m: map[string]string{"p0": "taken", "p1": "taken"}}
	got := rebind(exprs, from, to)
	if got[0] != "accurateCast({p2:String}, 'UInt32')" || got[1] != "{p3:Array(String)}" || to.m["p2"] != "5" || to.m["p3"] != "['a']" {
		t.Fatalf("rebind: %v %v", got, to.m)
	}
}

// The values ClickHouse reads as something else without an error are
// refused for edits too (they always were cast leniently): nothing is
// written, the whole table is the same after.
func TestSaveRowsRefusesLenientValues(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_lenient (id UInt32, n Nullable(Int32), small Int8, d Date, d32 Date32, dt DateTime('UTC'), dt3 DateTime64(3, 'UTC'), dec Decimal(10, 2), f Float32, arr Array(Int8), dates Array(Date), m Map(String, UInt8), lc LowCardinality(Nullable(String))) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_lenient VALUES (1, 5, 5, '2024-01-01', '2024-01-01', '2024-01-01 10:00:00', '2024-01-01 10:00:00.123', 1.50, 1.5, [1, 2], ['2024-01-01'], {'k':1}, 'x')",
	)
	target := insTarget(t, s, "t_lenient")
	before := table(t, s, "SELECT * FROM t_lenient")
	ctx := context.Background()
	edit := func(col, old, value string) RowEdit {
		return RowEdit{Key: map[string]*string{"id": str("1")}, Old: map[string]*string{col: str(old)}, Values: map[string]*string{col: str(value)}}
	}
	refused := []struct {
		edit RowEdit
		want string
	}{
		{edit("n", "5", "abc"), "Cannot parse"},
		{edit("n", "5", "99999999999"), "Cannot"},
		{edit("small", "5", "300"), "Cannot"},
		{edit("d", "2024-01-01", "2024-13-45"), "isn't a date"},
		{edit("d", "2024-01-01", "2024-02-30"), "isn't a date"},
		{edit("d32", "2024-01-01", "2024-13-01"), "isn't a date"},
		{edit("dt", "2024-01-01 10:00:00", "2024-01-01 25:00:00"), "isn't a date and time"},
		{edit("dt", "2024-01-01 10:00:00", "2024-01-01 10:00:00.5"), "keeps 0"},
		{edit("dt3", "2024-01-01 10:00:00.123", "2024-01-01 10:00:00.1234"), "keeps 3"},
		{edit("dec", "1.5", "12.345"), "keeps 2"},
		{edit("f", "1.5", "1e999"), "out of range"},
		{edit("arr", "[1,2]", "[1,300]"), "ClickHouse would store"},
		{edit("dates", "['2024-01-01']", "['2024-13-45']"), "ClickHouse would store"},
		{edit("m", "{'k':1}", "{'k':300}"), "ClickHouse would store"},
	}
	for _, r := range refused {
		_, err := s.SaveRows(ctx, target, []RowEdit{r.edit})
		if err == nil || !strings.Contains(err.Error(), r.want) {
			t.Errorf("%v: %v", r.edit.Values, err)
		}
		if got := table(t, s, "SELECT * FROM t_lenient"); !slices.Equal(got, before) {
			t.Fatalf("%v wrote: %v", r.edit.Values, got)
		}
	}
	// Good values in the forms the grid shows still save.
	good := []RowEdit{
		edit("n", "5", "-7"), edit("d", "2024-01-01", "2024-02-29"), edit("dt", "2024-01-01 10:00:00", "2024-03-01 23:59:59"),
		edit("dt3", "2024-01-01 10:00:00.123", "2024-03-01 23:59:59.5"), edit("dec", "1.5", "12.30"), edit("arr", "[1,2]", "[1, -128, 127]"),
		edit("dates", "['2024-01-01']", "['2024-02-29','2023-12-31']"), edit("m", "{'k':1}", "{'k': 255, 'j': 0}"), edit("lc", "x", "y"),
	}
	for _, g := range good {
		if _, err := s.SaveRows(ctx, target, []RowEdit{g}); err != nil {
			t.Errorf("%v: %v", g.Values, err)
		}
	}
	got := table(t, s, "SELECT n, d, dt, dt3, dec, arr, dates, m, lc FROM t_lenient")
	want := []string{"-7\t2024-02-29\t2024-03-01 23:59:59\t2024-03-01 23:59:59.500\t12.3\t[1,-128,127]\t['2024-02-29','2023-12-31']\t{'k':255,'j':0}\ty"}
	if !slices.Equal(got, want) {
		t.Fatalf("good values:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	// A filter with such a value is refused too, rather than matching another one.
	if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_lenient", PageSize: 10, Filters: []TableFilter{{"d", "eq", "2024-13-45"}}}); err == nil || !strings.Contains(err.Error(), "Filter on d") {
		t.Errorf("filter: %v", err)
	}
	if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_lenient", PageSize: 10, Filters: []TableFilter{{"n", "eq", "abc"}}}); err == nil {
		t.Errorf("filter abc on Nullable(Int32) matched quietly")
	}
}

func TestCheckValue(t *testing.T) {
	ok := []struct{ typ, v string }{
		{"Date", "2024-02-29"}, {"Nullable(Date)", "2024-01-01"}, {"Date32", "1950-06-01"},
		{"DateTime", "2024-01-01 00:00:00"}, {"DateTime('UTC')", "2024-01-01"}, {"DateTime64(3, 'UTC')", "2024-01-01 10:00:00.120"},
		{"DateTime64(6)", "2024-01-01 10:00:00.123456"}, {"Decimal(10, 2)", "12.30"}, {"Decimal64(4)", "-1.2345"}, {"Decimal(10,2)", "5"},
		{"Float64", "1e300"}, {"Float32", "inf"}, {"String", "anything"}, {"UInt8", "300"}, // UInt8 300: ClickHouse itself refuses it
	}
	for _, c := range ok {
		if err := checkValue(c.typ, c.v); err != nil {
			t.Errorf("%s %q: %v", c.typ, c.v, err)
		}
	}
	bad := []struct{ typ, v string }{
		{"Date", "2024-13-45"}, {"Date", "2024-02-30"}, {"LowCardinality(Nullable(Date))", "2023-02-29"}, {"Date", "01/02/2024"},
		{"DateTime", "2024-01-01 24:00:00"}, {"DateTime", "2024-01-01 10:00:00.5"}, {"DateTime64(3)", "2024-01-01 10:00:00.1234"},
		{"DateTime64(3)", "2024-01-01 10:00:00."}, {"Decimal(10, 2)", "12.345"}, {"Decimal32(2)", "0.001"}, {"Float32", "1e39"}, {"Float64", "1e999"},
	}
	for _, c := range bad {
		if err := checkValue(c.typ, c.v); err == nil {
			t.Errorf("%s %q passed", c.typ, c.v)
		}
	}
	if withoutSpaces(`[1, 'a b', "c d"]`) != `[1,'a b',"c d"]` || withoutSpaces(`['it\'s ok' ]`) != `['it\'s ok']` {
		t.Errorf("withoutSpaces: %q %q", withoutSpaces(`[1, 'a b', "c d"]`), withoutSpaces(`['it\'s ok' ]`))
	}
}
