package postgres

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Every filter of the table tab, against what Postgres says directly, on a
// column of every common type. The in and not in filters read their list
// as the column's own type; a value with a comma goes in quotes.
func TestFilters(t *testing.T) {
	s := editFixture(t,
		"CREATE TYPE "+testSchema+".mood AS ENUM ('sad', 'ok', 'happy')",
		"CREATE DOMAIN "+testSchema+".code AS varchar(3)",
		"CREATE TABLE "+testSchema+".f (id int PRIMARY KEY, name text, flag bool, u uuid, at timestamptz, amount numeric(12,2), tags int[], c "+testSchema+".code, m "+testSchema+".mood, d date, j jsonb)",
		"INSERT INTO "+testSchema+".f SELECT g, CASE WHEN g % 7 = 0 THEN NULL ELSE 'name ' || g END, g % 2 = 0, md5(g::text)::uuid, '2024-01-01 00:00:00+00'::timestamptz + g * interval '1 day', g * 1.5, ARRAY[g, g + 1], chr(65 + g % 3) || 'x', (ARRAY['sad', 'ok', 'happy'])[g % 3 + 1]::"+testSchema+".mood, '2024-01-01'::date + g, jsonb_build_object('k', g) FROM generate_series(1, 30) g",
	)
	ctx := context.Background()
	ids := func(where string) string {
		t.Helper()
		var out string
		if err := s.pool.QueryRow(ctx, "SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM "+testSchema+".f WHERE "+where).Scan(&out); err != nil {
			t.Fatalf("%s: %v", where, err)
		}
		return out
	}
	one := func(sql string) string {
		t.Helper()
		var out string
		if err := s.pool.QueryRow(ctx, sql).Scan(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	got := func(filters ...TableFilter) string {
		t.Helper()
		page, err := s.TableData(ctx, TableQuery{Schema: testSchema, Table: "f", PageSize: 1000, Filters: filters})
		if err != nil {
			t.Fatalf("%v: %v", filters, err)
		}
		parts := []string{}
		for _, r := range page.Rows {
			parts = append(parts, *r[0])
		}
		return strings.Join(parts, ",")
	}
	u3, u5 := one("SELECT md5('3')::uuid::text"), one("SELECT md5('5')::uuid::text")
	cases := []struct {
		name    string
		filters []TableFilter
		where   string
	}{
		{"eq", []TableFilter{{"id", "eq", "7"}}, "id = 7"},
		{"neq", []TableFilter{{"name", "neq", "name 1"}}, "name <> 'name 1'"},
		{"gt", []TableFilter{{"amount", "gt", "40"}}, "amount > 40"},
		{"gte on a timestamptz", []TableFilter{{"at", "gte", "2024-01-28 00:00:00+00"}}, "at >= '2024-01-28 00:00:00+00'"},
		{"lt on a date", []TableFilter{{"d", "lt", "2024-01-05"}}, "d < '2024-01-05'"},
		{"lte", []TableFilter{{"id", "lte", "4"}}, "id <= 4"},
		{"contains", []TableFilter{{"name", "contains", "AME 1"}}, "name ILIKE '%ame 1%'"},
		{"starts", []TableFilter{{"name", "starts", "name 2"}}, "name LIKE 'name 2%'"},
		{"is_null", []TableFilter{{"name", "is_null", ""}}, "name IS NULL"},
		{"is_not_null and gt", []TableFilter{{"name", "is_not_null", ""}, {"id", "gt", "20"}}, "name IS NOT NULL AND id > 20"},
		{"bool eq", []TableFilter{{"flag", "eq", "true"}, {"id", "lte", "10"}}, "flag AND id <= 10"},
		{"in on an int", []TableFilter{{"id", "in", " 3, 5 ,7, 999,"}}, "id IN (3, 5, 7, 999)"},
		{"in, one value", []TableFilter{{"id", "in", "7"}}, "id = 7"},
		{"in on text, quotes keep a comma", []TableFilter{{"name", "in", `"name 1", 'name 2', "no, such"`}}, "name IN ('name 1', 'name 2', 'no, such')"},
		{"not_in on text leaves NULL out, like <>", []TableFilter{{"name", "not_in", "name 1, name 2"}}, "name NOT IN ('name 1', 'name 2')"},
		{"in on a uuid", []TableFilter{{"u", "in", u3 + ", " + u5}}, "u IN ('" + u3 + "', '" + u5 + "')"},
		{"in on a timestamptz", []TableFilter{{"at", "in", "2024-01-04 00:00:00+00, 2024-01-06 00:00:00+00"}}, "at IN ('2024-01-04 00:00:00+00', '2024-01-06 00:00:00+00')"},
		{"in on a numeric", []TableFilter{{"amount", "in", "4.5, 6.00"}}, "amount IN (4.5, 6.00)"},
		{"in on an int array", []TableFilter{{"tags", "in", `"{3,4}", "{5,6}"`}}, "tags IN ('{3,4}'::int[], '{5,6}'::int[])"},
		{"not_in on an int array", []TableFilter{{"tags", "not_in", `"{3,4}"`}}, "tags <> '{3,4}'::int[]"},
		{"in on a domain", []TableFilter{{"c", "in", "Ax, Bx"}}, "c IN ('Ax', 'Bx')"},
		{"in on an enum", []TableFilter{{"m", "in", "sad, happy"}}, "m IN ('sad', 'happy')"},
		{"in on a bool", []TableFilter{{"flag", "in", "true"}}, "flag"},
		{"in on jsonb, doubled quotes", []TableFilter{{"j", "in", `"{""k"": 3}", '{"k": 5}'`}}, `j IN ('{"k": 3}'::jsonb, '{"k": 5}'::jsonb)`},
		{"not_in on an int", []TableFilter{{"id", "not_in", "1,2,3"}}, "id NOT IN (1, 2, 3)"},
		{"in and not_in together", []TableFilter{{"id", "in", "1,2,3,4,5"}, {"m", "not_in", "ok"}}, "id IN (1, 2, 3, 4, 5) AND m NOT IN ('ok')"},
		{"in matches nothing", []TableFilter{{"id", "in", "998, 999"}}, "id IN (998, 999)"},
	}
	for _, c := range cases {
		if g, w := got(c.filters...), ids(c.where); g != w {
			t.Errorf("filter %s: got %q, want %q", c.name, g, w)
		}
	}
	// A value that isn't the column's type gets Postgres's own error, naming it.
	if _, err := s.TableData(ctx, TableQuery{Schema: testSchema, Table: "f", PageSize: 10, Filters: []TableFilter{{"id", "in", "3, abc"}}}); err == nil || !strings.Contains(err.Error(), `input syntax for type integer: "abc"`) {
		t.Errorf("bad value in a list: %v", err)
	}
	if _, err := s.TableData(ctx, TableQuery{Schema: testSchema, Table: "f", PageSize: 10, Filters: []TableFilter{{"id", "in", ", ,"}}}); err == nil || err.Error() != "Give the in filter on id at least one value, separated by commas." {
		t.Errorf("empty list: %v", err)
	}
	if _, err := s.TableData(ctx, TableQuery{Schema: testSchema, Table: "f", PageSize: 10, Filters: []TableFilter{{"id", "not_in", ""}}}); err == nil || err.Error() != "Give the not in filter on id at least one value, separated by commas." {
		t.Errorf("empty not in list: %v", err)
	}
	// An export with the filter: the same rows.
	path := filepath.Join(t.TempDir(), "in.csv")
	n, err := s.ExportTable(ctx, TableExport{Schema: testSchema, Table: "f", Filters: []TableFilter{{"id", "in", "1, 3"}}}, path, "csv")
	if err != nil || n != 2 {
		t.Fatalf("export: %d %v", n, err)
	}
	if data, _ := os.ReadFile(path); strings.Count(string(data), "\n") != 3 || !strings.Contains(string(data), "\n3,name 3,") {
		t.Errorf("exported:\n%s", data)
	}
}
