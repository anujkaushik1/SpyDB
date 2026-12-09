package clickhouse

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The in and not in filters on a column of every type: each value of the
// list is read as the column's own type, as the grid shows it, and a value
// with a comma (an array, a map, a tuple) goes in quotes.
func TestFilterInEveryType(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_in (id UInt32, s String, n Nullable(Int32), f Float64, d Date, dt DateTime64(3, 'UTC'), dec Decimal(10,2), b Bool, u UUID, e Enum8('a'=1,'b'=2), arr Array(String), lc LowCardinality(String), m Map(String, UInt8), tup Tuple(a UInt8, b String), fs FixedString(3), ip IPv4, `with space` String) ENGINE = MergeTree ORDER BY id",
		`INSERT INTO t_in VALUES
		  (1, 'one', NULL, 1.5, '2024-01-02', '2024-01-02 03:04:05.678', 12.34, true, '550e8400-e29b-41d4-a716-446655440000', 'a', ['x','y'], 'lc', {'k':1}, (1,'t'), 'abc', '1.2.3.4', 'sp'),
		  (2, 'tab\there\nnl \\ back ''q'' \\N', 7, 2.25, '2024-02-02', '2024-02-02 03:04:05', -0.5, false, '550e8400-e29b-41d4-a716-446655440001', 'b', [], 'lc2', {}, (2,'u'), 'xyz', '10.0.0.1', ''),
		  (3, 'three', -3, 3, '2024-03-03', '2024-03-03 00:00:00', 0, true, '550e8400-e29b-41d4-a716-446655440002', 'a', ['z'], 'lc3', {'k':3}, (3,'v'), 'pqr', '192.168.0.1', 'three')`,
	)
	ctx := context.Background()
	got := func(f TableFilter) string {
		t.Helper()
		page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_in", PageSize: 100, Filters: []TableFilter{f}})
		if err != nil {
			t.Fatalf("%v: %v", f, err)
		}
		parts := []string{}
		for _, r := range page.Rows {
			parts = append(parts, text(r[0]))
		}
		return strings.Join(parts, ",")
	}
	cases := []struct {
		column, operator, value, want string
	}{
		{"id", "in", "2, 3, 99", "2,3"},
		{"s", "in", "one, nope", "1"},
		{"s", "in", "one, tab\there\nnl \\ back 'q' \\N", "1,2"}, // the awkward value, as the grid shows it
		{"n", "in", "7, -3", "2,3"},
		{"n", "not_in", "7", "3"}, // NULL is never "not in", as in SQL
		{"f", "in", "1.5, 2.25", "1,2"},
		{"d", "in", "2024-01-02, 2024-03-03", "1,3"},
		{"dt", "in", "2024-01-02 03:04:05.678, 2024-02-02 03:04:05.000", "1,2"},
		{"dec", "in", "12.34, -0.5", "1,2"},
		{"b", "in", "true", "1,3"},
		{"b", "not_in", "true", "2"},
		{"u", "in", "550e8400-e29b-41d4-a716-446655440001, 550e8400-e29b-41d4-a716-446655440002", "2,3"},
		{"e", "in", "b", "2"},
		{"e", "not_in", "b", "1,3"},
		{"arr", "in", `"['x','y']", "[]"`, "1,2"},
		{"arr", "not_in", `"['x','y']"`, "2,3"},
		{"lc", "in", "lc, lc3", "1,3"},
		{"m", "in", `"{'k':1}", "{}"`, "1,2"},
		{"tup", "in", `"(1,'t')", "(3,'v')"`, "1,3"},
		{"fs", "in", "abc, xyz", "1,2"},
		{"ip", "in", "1.2.3.4, 10.0.0.1", "1,2"},
		{"with space", "in", `sp, ""`, "1,2"},
		{"with space", "not_in", `sp, ""`, "3"},
		{"id", "in", "99", ""},
	}
	for _, c := range cases {
		if g := got(TableFilter{Column: c.column, Operator: c.operator, Value: c.value}); g != c.want {
			t.Errorf("%s %s %q: got %q, want %q", c.column, c.operator, c.value, g, c.want)
		}
	}
	// A value that isn't the column's type: ClickHouse's own error.
	for _, bad := range []struct {
		filter TableFilter
		text   string
	}{
		{TableFilter{"dec", "in", "12.34, abc"}, "abc"},
		{TableFilter{"u", "in", "550e8400-e29b-41d4-a716-446655440001, nope"}, "nope"},
		{TableFilter{"d", "not_in", "2024-01-02, soon"}, "Cannot parse Date"},
	} {
		if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_in", PageSize: 100, Filters: []TableFilter{bad.filter}}); err == nil || !strings.Contains(err.Error(), bad.text) {
			t.Errorf("%v: %v", bad.filter, err)
		}
	}
	// An export with the filter: the same rows.
	path := filepath.Join(t.TempDir(), "in.csv")
	n, err := s.ExportTable(ctx, TableExport{Schema: testDatabase, Table: "t_in", Filters: []TableFilter{{"id", "in", "1, 3"}}}, path, "csv")
	if err != nil || n != 2 {
		t.Fatalf("export: %d %v", n, err)
	}
	if data, _ := os.ReadFile(path); strings.Count(string(data), "\n") != 3 || !strings.Contains(string(data), "\n3,three,") {
		t.Errorf("exported:\n%s", data)
	}
}
