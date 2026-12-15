package filesdb

import (
	"context"
	"database/sql"
	"encoding/csv"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
)

// Every test runs on temporary files and DuckDB workspaces of its own.

func init() {
	// Keep the recent files list out of the real settings folder.
	dir, _ := os.MkdirTemp("", "spydb-recent-*")
	recentPath = func() (string, error) { return filepath.Join(dir, recentFile), nil }
}

func str(s string) *string { return &s }

func show(v *string) string {
	if v == nil {
		return "NULL"
	}
	return *v
}

func rowsText(rows [][]*string) string {
	var lines []string
	for _, r := range rows {
		parts := make([]string, len(r))
		for i, v := range r {
			parts[i] = show(v)
		}
		lines = append(lines, strings.Join(parts, "|"))
	}
	return strings.Join(lines, "\n")
}

func writeFile(t *testing.T, dir, name, text string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func newService(t *testing.T) *Service {
	t.Helper()
	s := &Service{}
	if _, err := s.OpenMemory(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

func run(t *testing.T, s *Service, tab, q string) QueryResult {
	t.Helper()
	r, err := s.RunQuery(context.Background(), tab, q)
	if err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	return r
}

func page0(t *testing.T, s *Service, schema, table string) TablePage {
	t.Helper()
	p, err := s.TableData(context.Background(), TableQuery{Schema: schema, Table: table, PageSize: 100})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// textOf must write every type as DuckDB's own CAST(… AS VARCHAR) does, so
// a query result and a table tab show the same text.
func TestValuesMatchDuckDBText(t *testing.T) {
	s := newService(t)
	exprs := []string{
		"1::TINYINT", "-2::SMALLINT", "3::INTEGER", "9223372036854775807::BIGINT", "170141183460469231731687303715884105727::HUGEINT",
		"255::UTINYINT", "18446744073709551615::UBIGINT",
		"1.5::DOUBLE", "100.0::DOUBLE", "1e20::DOUBLE", "1e-7::DOUBLE", "0.1::FLOAT", "-0.0::DOUBLE", "'inf'::DOUBLE", "'nan'::DOUBLE", "123456789.125::DOUBLE",
		"12.30::DECIMAL(10,2)", "0::DECIMAL(5,2)", "-0.05::DECIMAL(5,2)", "123456789012345678.123::DECIMAL(38,3)", "7::DECIMAL(4,0)",
		"true", "false",
		"'text with ''quote'''", "''",
		"DATE '2024-01-02'", "TIME '10:11:12'", "TIME '10:11:12.5'", "TIMESTAMP '2024-01-02 03:04:05'", "TIMESTAMP '2024-01-02 03:04:05.123456'",
		"TIMESTAMPTZ '2024-01-02 03:04:05+00'", "TIMESTAMPTZ '2024-06-30 23:59:59.5+02'",
		"INTERVAL '1 year 2 months 3 days 04:05:06.5'", "INTERVAL '3 days'", "INTERVAL '-3 hours'", "INTERVAL '0 seconds'", "INTERVAL '14 months'",
		"'\\xAA\\x00ab'::BLOB", "'plain'::BLOB",
		"'5b2c8e1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c'::UUID",
		"[1, 2, NULL]::INTEGER[]", "['a', 'b c']", "[[1], [2, 3]]", "[1.5, 2.25]::DOUBLE[]", "[]::INTEGER[]",
		"{'a': 1, 'b': 'x'}", "{'z': 1, 'a': {'n': NULL}}",
		"MAP {'k': 1, 'j': 2}",
		"'{\"a\": 1, \"b\": [true, null]}'::JSON",
		"[1, 2, 3]::INTEGER[3]",
		"union_value(num := 2)",
		"[DATE '2024-01-02']", "{'t': TIMESTAMP '2024-01-02 03:04:05'}",
	}
	nested := []string{"plain", "a b", "a,b", "a:b", "a=b", "[x]", "{x}", "it''s", "q\"q", " lead", "trail ", "", "NULL", "null", "back\\slash", "(p)", "ünï", "a;b", "a|b", "#x", "a\tb"}
	for _, n := range nested {
		lit := "'" + n + "'"
		exprs = append(exprs, "["+lit+"]", "{'k': "+lit+"}", "MAP {"+lit+": "+lit+"}")
		if n != "" {
			exprs = append(exprs, "{"+lit+": 1}")
		}
	}
	exprs = append(exprs, "1e15::DOUBLE", "1e16::DOUBLE", "0.0001::DOUBLE", "0.00001::DOUBLE", "1.5e300::DOUBLE", "3.4e38::FLOAT", "16777216::FLOAT", "1e7::FLOAT", "-2.5e-10::DOUBLE")
	// The fallback (values.go): the driver's Go values, written as DuckDB would.
	db := s.db
	for _, e := range exprs {
		rows, err := db.Query("SELECT " + e + " AS v, CAST(" + e + " AS VARCHAR) AS want")
		if err != nil {
			t.Errorf("%s: %v", e, err)
			continue
		}
		types, _ := rows.ColumnTypes()
		var v any
		var want sql.NullString
		rows.Next()
		if err := rows.Scan(&v, &want); err != nil {
			t.Errorf("%s: %v", e, err)
		}
		rows.Close()
		got := textOf(v, types[0].DatabaseTypeName())
		if show(got) != want.String {
			if strings.HasPrefix(types[0].DatabaseTypeName(), "JSON") {
				continue // the driver parses JSON: its spacing and key order are lost (query results don't use this path)
			}
			t.Errorf("fallback %s (%s): got %q, DuckDB writes %q", e, types[0].DatabaseTypeName(), show(got), want.String)
		}
	}
	// Query results: DuckDB writes the text itself.
	for _, e := range exprs {
		r, err := s.RunQuery(context.Background(), "t", "SELECT "+e+" AS v, CAST("+e+" AS VARCHAR) AS want")
		if err != nil {
			t.Errorf("%s: %v", e, err)
			continue
		}
		row := r.Results[0].Rows[0]
		if show(row[0]) != show(row[1]) {
			t.Errorf("%s (%s): got %q, DuckDB writes %q", e, r.Results[0].Columns[0].Type, show(row[0]), show(row[1]))
		}
	}
	// Types as DuckDB names them, in query results too.
	r := run(t, s, "t", "SELECT 1::INTEGER AS i, {'a': 1} AS s, [1.5]::DOUBLE[] AS l, '{}'::JSON AS j")
	var types []string
	for _, c := range r.Results[0].Columns {
		types = append(types, c.Type+"/"+c.Category)
	}
	if strings.Join(types, ",") != `INTEGER/number,STRUCT(a INTEGER)/json,DOUBLE[]/json,JSON/json` {
		t.Errorf("types %v", types)
	}
	// NULL of any type is NULL.
	r = run(t, s, "t", "SELECT NULL::INTEGER AS a, NULL AS b")
	if r.Results[0].Rows[0][0] != nil || r.Results[0].Rows[0][1] != nil {
		t.Errorf("NULL: %v", rowsText(r.Results[0].Rows))
	}
}

func TestRunQueryStatementsAndTags(t *testing.T) {
	s := newService(t)
	r := run(t, s, "t", `CREATE TABLE p (id INTEGER PRIMARY KEY, v VARCHAR);
		INSERT INTO p VALUES (1, 'a'), (2, 'b'), (3, 'c');
		UPDATE p SET v = 'z' WHERE id > 1;
		SELECT * FROM p ORDER BY id;
		DELETE FROM p WHERE id = 3;
		SET threads = 2;
		CREATE OR REPLACE TEMP TABLE q AS SELECT 1 AS a;
		SELECT count(*) AS "Count" FROM p`)
	var tags []string
	for _, st := range r.Results {
		tags = append(tags, st.Command)
	}
	want := []string{"CREATE TABLE", "INSERT 3", "UPDATE 2", "SELECT", "DELETE 1", "SET", "CREATE TABLE", "SELECT"}
	if strings.Join(tags, ",") != strings.Join(want, ",") {
		t.Fatalf("tags %v, want %v", tags, want)
	}
	if len(r.Results[0].Columns) != 0 || len(r.Results[1].Columns) != 0 || len(r.Results[5].Columns) != 0 {
		t.Errorf("a command has columns: %+v", r.Results[1])
	}
	if got := rowsText(r.Results[3].Rows); got != "1|a\n2|z\n3|z" {
		t.Errorf("select rows %q", got)
	}
	if got := rowsText(r.Results[7].Rows); got != "2" || r.Results[7].Columns[0].Name != "Count" {
		t.Errorf("a SELECT of a column named Count lost it: %q %+v", got, r.Results[7].Columns)
	}
	// The temporary table and SET carry over to the next run (one connection).
	r = run(t, s, "t2", "SELECT a FROM q; SELECT current_setting('threads')")
	if rowsText(r.Results[0].Rows) != "1" || rowsText(r.Results[1].Rows) != "2" {
		t.Errorf("carry over: %q %q", rowsText(r.Results[0].Rows), rowsText(r.Results[1].Rows))
	}
	// Semicolons in strings, identifiers, comments and dollar strings don't split.
	r = run(t, s, "t", `SELECT 'a;b' AS "x;y" -- c;d
		; /* e; /* nested; */ f; */ SELECT $$g;h$$`)
	if len(r.Results) != 2 || rowsText(r.Results[0].Rows) != "a;b" || r.Results[0].Columns[0].Name != "x;y" || rowsText(r.Results[1].Rows) != "g;h" {
		t.Errorf("split: %+v", r.Results)
	}
}

func TestRunQueryErrors(t *testing.T) {
	s := newService(t)
	sql := "SELECT 1;\nSELECT *\nFROM nope"
	_, err := s.RunQuery(context.Background(), "t", sql)
	var qe *QueryError
	if !errors.As(err, &qe) {
		t.Fatalf("not a QueryError: %v", err)
	}
	if !strings.Contains(qe.Message, "nope") || qe.Code != "Catalog" {
		t.Errorf("message %q code %q", qe.Message, qe.Code)
	}
	if qe.Position == 0 || !strings.HasPrefix(sql[qe.Position-1:], "nope") {
		t.Errorf("position %d points at %q", qe.Position, sql[max(qe.Position-1, 0):])
	}
	if !strings.Contains(qe.Detail, "The statement before it ran.") {
		t.Errorf("detail %q", qe.Detail)
	}
	_, err = s.RunQuery(context.Background(), "t", "  SELEC 1")
	if !errors.As(err, &qe) || qe.Code != "Parser" || qe.Position != 3 {
		t.Errorf("parser error: %+v", qe)
	}
	// Positions count characters, not bytes.
	sql = "SELECT 'ünï', x FROM nope2"
	_, err = s.RunQuery(context.Background(), "t", sql)
	if errors.As(err, &qe) && qe.Position > 0 {
		if got := string([]rune(sql)[qe.Position-1:]); !strings.HasPrefix(got, "nope2") {
			t.Errorf("rune position %d → %q", qe.Position, got)
		}
	}
	if _, err := s.RunQuery(context.Background(), "t", "  ;  "); err == nil {
		t.Error("an empty query ran")
	}
}

func TestRunQueryCancel(t *testing.T) {
	s := newService(t)
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(300 * time.Millisecond); cancel() }()
	started := time.Now()
	_, err := s.RunQuery(ctx, "t", "SELECT count(*) FROM range(10000000000) a, range(1000) b WHERE a.range * b.range = -1")
	if err == nil || !strings.Contains(err.Error(), "cancelled") {
		t.Fatalf("err %v", err)
	}
	if time.Since(started) > 10*time.Second {
		t.Errorf("cancel took %v", time.Since(started))
	}
	// The editor's connection still works.
	if r := run(t, s, "t", "SELECT 42"); rowsText(r.Results[0].Rows) != "42" {
		t.Errorf("after cancel: %q", rowsText(r.Results[0].Rows))
	}
}

func TestBigResultPagingAndExport(t *testing.T) {
	s := newService(t)
	r := run(t, s, "big", "SELECT range AS n, 'row ' || range AS label FROM range(150000)")
	st := r.Results[0]
	if st.RowCount != 150000 || st.StoredRows != maxStoredRows || len(st.Rows) != pageSize {
		t.Fatalf("count %d stored %d page %d", st.RowCount, st.StoredRows, len(st.Rows))
	}
	p, err := s.FetchRows("big", r.RunID, 0, 99_500)
	if err != nil || len(p.Rows) != 500 || show(p.Rows[0][0]) != "99500" {
		t.Fatalf("page: %v %d", err, len(p.Rows))
	}
	if _, err := s.FetchRows("big", r.RunID+1, 0, 0); err == nil {
		t.Error("a stale run id was taken")
	}
	// Export runs the query again, read-only, for all 150,000 rows.
	out := filepath.Join(t.TempDir(), "big.csv")
	n, err := s.ExportResult(context.Background(), "big", r.RunID, 0, out, "csv")
	if err != nil || n != 150000 {
		t.Fatalf("export %d %v", n, err)
	}
	data, _ := os.ReadFile(out)
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 150001 || lines[150000] != "149999,row 149999" {
		t.Errorf("export lines %d, last %q", len(lines), lines[len(lines)-1])
	}
	// A big result of a statement that writes is refused, not run twice.
	run(t, s, "w", "CREATE TABLE t AS SELECT range AS n FROM range(0)")
	r = run(t, s, "w", "INSERT INTO t SELECT range FROM range(120000) RETURNING n")
	if _, err := s.ExportResult(context.Background(), "w", r.RunID, 0, filepath.Join(t.TempDir(), "w.csv"), "csv"); err == nil || !strings.Contains(err.Error(), "won't run it a second time") {
		t.Errorf("write export: %v", err)
	}
	if r := run(t, s, "x", "SELECT count(*) FROM t"); rowsText(r.Results[0].Rows) != "120000" {
		t.Errorf("rows after the refused export: %s", rowsText(r.Results[0].Rows))
	}
	// A small result exports from memory, as shown.
	r = run(t, s, "small", "SELECT 1.50::DECIMAL(4,2) AS d, NULL AS n, 'a,b' AS s")
	out = filepath.Join(t.TempDir(), "small.csv")
	if n, err := s.ExportResult(context.Background(), "small", r.RunID, 0, out, "csv"); err != nil || n != 1 {
		t.Fatalf("small export %d %v", n, err)
	}
	data, _ = os.ReadFile(out)
	if got := strings.TrimSpace(string(data)); got != "d,n,s\n1.50,,\"a,b\"" {
		t.Errorf("small export %q", got)
	}
	s.ForgetRun("small")
	if _, err := s.FetchRows("small", r.RunID, 0, 0); err == nil {
		t.Error("a forgotten run is still there")
	}
}

func TestOpenCSVViewThenImportAndEdit(t *testing.T) {
	t.Setenv("SPYDB_FILES_COPY_LIMIT", "0") // files open as views, read from disk
	dir := t.TempDir()
	path := writeFile(t, dir, "Sales 2024.csv", "id,name,amount,day\n1,Ann,10.5,2024-01-02\n2,Bob,,2024-01-03\n3,\"Cy, Jr\",7,2024-01-04\n")
	s := &Service{}
	t.Cleanup(s.Close)
	o, err := s.OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if o.Info.Database != memoryName || len(o.Tables) != 1 || o.Tables[0].Name != "sales_2024" {
		t.Fatalf("opened %+v", o)
	}
	schemas, err := s.ListTables()
	if err != nil || len(schemas) == 0 || schemas[0].Name != "main" {
		t.Fatalf("schemas %+v %v", schemas, err)
	}
	ti := schemas[0].Tables[0]
	if ti.Kind != "file" || ti.Engine != "CSV file" || ti.File != path {
		t.Errorf("table info %+v", ti)
	}
	if o.Tables[0].QualifiedName != ti.QualifiedName || o.Tables[0].Kind != ti.Kind {
		t.Errorf("OpenFile's ref %+v isn't the sidebar's %+v", o.Tables[0], ti)
	}
	p := page0(t, s, "main", "sales_2024")
	if p.Target != nil || !strings.Contains(p.ReadOnly, "Import as table") {
		t.Errorf("a file view is editable: %+v", p.ReadOnly)
	}
	if got := rowsText(p.Rows); got != "1|Ann|10.5|2024-01-02\n2|Bob|NULL|2024-01-03\n3|Cy, Jr|7.0|2024-01-04" {
		t.Errorf("rows %q", got)
	}
	types := []string{}
	for _, c := range p.Columns {
		types = append(types, c.Type)
	}
	if strings.Join(types, ",") != "BIGINT,VARCHAR,DOUBLE,DATE" {
		t.Errorf("types %v", types)
	}
	// A second file with the same name gets another name.
	o2, err := s.OpenFile(path)
	if err != nil || o2.Tables[0].Name != "sales_2024_2" {
		t.Errorf("second open %+v %v", o2, err)
	}

	// Import as table: now editable, the file untouched.
	if _, err := s.ImportAsTable("main", "sales_2024"); err != nil {
		t.Fatal(err)
	}
	p = page0(t, s, "main", "sales_2024")
	if p.Target == nil || len(p.Keys) != 3 {
		t.Fatalf("imported table not editable: %q", p.ReadOnly)
	}
	edits := []RowEdit{{Key: map[string]*string{"rowid": p.Keys[1][0]}, Old: map[string]*string{"amount": nil, "name": str("Bob")}, Values: map[string]*string{"amount": str("99.25"), "name": str("Robert")}}}
	saved, err := s.SaveRows(context.Background(), *p.Target, edits)
	if err != nil || len(saved) != 1 || show(saved[0].Values["amount"]) != "99.25" || show(saved[0].Values["name"]) != "Robert" {
		t.Fatalf("save %+v %v", saved, err)
	}
	// The same edit again: the old values no longer match, nothing is saved.
	if _, err := s.SaveRows(context.Background(), *p.Target, edits); err == nil || !strings.Contains(err.Error(), "changed since it was loaded") || !strings.Contains(err.Error(), nothingSaved) {
		t.Errorf("stale save: %v", err)
	}
	// A bad value for the type is DuckDB's error, and nothing of the batch is saved.
	p = page0(t, s, "main", "sales_2024")
	bad := []RowEdit{
		{Key: map[string]*string{"rowid": p.Keys[0][0]}, Old: map[string]*string{"name": str("Ann")}, Values: map[string]*string{"name": str("Annie")}},
		{Key: map[string]*string{"rowid": p.Keys[2][0]}, Old: map[string]*string{"day": str("2024-01-04")}, Values: map[string]*string{"day": str("not a date")}},
	}
	if _, err := s.SaveRows(context.Background(), *p.Target, bad); err == nil || !strings.Contains(err.Error(), "Row 2 of 2") {
		t.Errorf("bad value: %v", err)
	}
	if got := show(page0(t, s, "main", "sales_2024").Rows[0][1]); got != "Ann" {
		t.Errorf("a failed batch saved row 1: %q", got)
	}
	// New rows (Clone row) and an edit in one go.
	p = page0(t, s, "main", "sales_2024")
	ch, err := s.SaveChanges(context.Background(), *p.Target,
		[]RowEdit{{Key: map[string]*string{"rowid": p.Keys[0][0]}, Old: map[string]*string{"name": str("Ann")}, Values: map[string]*string{"name": str("Anne")}}},
		[]RowInsert{{Values: map[string]*string{"id": str("4"), "name": str("Dee"), "amount": nil, "day": str("2024-02-01")}}, {Values: map[string]*string{}}})
	if err != nil || len(ch.Saved) != 1 || len(ch.Added) != 2 || show(ch.Added[0].Values["name"]) != "Dee" {
		t.Fatalf("changes %+v %v", ch, err)
	}
	p = page0(t, s, "main", "sales_2024")
	if got := rowsText(p.Rows); got != "1|Anne|10.5|2024-01-02\n2|Robert|99.25|2024-01-03\n3|Cy, Jr|7.0|2024-01-04\n4|Dee|NULL|2024-02-01\nNULL|NULL|NULL|NULL" {
		t.Errorf("after changes %q", got)
	}
	// Delete two rows: both or none.
	rows := []RowDelete{
		{Key: map[string]*string{"rowid": p.Keys[3][0]}, Old: map[string]*string{"id": str("4"), "name": str("Dee")}},
		{Key: map[string]*string{"rowid": p.Keys[4][0]}, Old: map[string]*string{"id": nil}},
	}
	staleRows := []RowDelete{rows[0], {Key: map[string]*string{"rowid": p.Keys[4][0]}, Old: map[string]*string{"id": str("77")}}}
	if _, err := s.DeleteRows(context.Background(), *p.Target, staleRows); err == nil || !strings.Contains(err.Error(), "Nothing was deleted") {
		t.Errorf("stale delete: %v", err)
	}
	if n, err := s.DeleteRows(context.Background(), *p.Target, rows); err != nil || n != 2 {
		t.Fatalf("delete %d %v", n, err)
	}
	if got := len(page0(t, s, "main", "sales_2024").Rows); got != 3 {
		t.Errorf("rows after delete: %d", got)
	}
	// The file itself never changed.
	data, _ := os.ReadFile(path)
	if !strings.Contains(string(data), "2,Bob,,") {
		t.Error("the CSV file changed")
	}
	// A table dropped and made again under the same name is another table.
	run(t, s, "t", "CREATE OR REPLACE TABLE sales_2024 AS SELECT * FROM sales_2024")
	if _, err := s.SaveRows(context.Background(), *p.Target, edits); err == nil || !strings.Contains(err.Error(), "dropped and made again") {
		t.Errorf("replaced table: %v", err)
	}
	// Rows read in a workspace that closed can't be saved in the next one.
	target := page0(t, s, "main", "sales_2024").Target
	if _, err := s.OpenMemory(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveRows(context.Background(), *target, edits); err == nil || !strings.Contains(err.Error(), "workspace that has closed") {
		t.Errorf("old workspace: %v", err)
	}
}

func TestEditGuards(t *testing.T) {
	s := newService(t)
	run(t, s, "t", `CREATE TABLE g (id INTEGER PRIMARY KEY, a INTEGER NOT NULL, b INTEGER GENERATED ALWAYS AS (a * 2), c VARCHAR DEFAULT 'x', l INTEGER[], st STRUCT(k VARCHAR, n INTEGER));
		INSERT INTO g (id, a, l, st) VALUES (1, 1, [1, 2], {'k': 'v', 'n': 3}), (2, 2, NULL, NULL)`)
	p := page0(t, s, "main", "g")
	byName := map[string]TableColumn{}
	for _, c := range p.Columns {
		byName[c.Name] = c
	}
	if !byName["id"].PrimaryKey || byName["b"].Editable || !byName["b"].Generated || !byName["c"].HasDefault || !byName["a"].Editable {
		t.Errorf("columns %+v", p.Columns)
	}
	key := func(i int) map[string]*string { return map[string]*string{"rowid": p.Keys[i][0]} }
	if _, err := s.SaveRows(context.Background(), *p.Target, []RowEdit{{Key: key(0), Old: map[string]*string{"b": str("2")}, Values: map[string]*string{"b": str("5")}}}); err == nil || !strings.Contains(err.Error(), "GENERATED") {
		t.Errorf("generated: %v", err)
	}
	if _, err := s.SaveRows(context.Background(), *p.Target, []RowEdit{{Key: key(0), Old: map[string]*string{"a": str("1")}, Values: map[string]*string{"a": nil}}}); err == nil || !strings.Contains(err.Error(), "NOT NULL") {
		t.Errorf("not null: %v", err)
	}
	// Lists and structs take DuckDB's own text back.
	saved, err := s.SaveRows(context.Background(), *p.Target, []RowEdit{{Key: key(0), Old: map[string]*string{"l": str("[1, 2]"), "st": str("{'k': v, 'n': 3}")},
		Values: map[string]*string{"l": str("[3, 4, 5]"), "st": str("{'k': 'w z', 'n': 9}")}}})
	if err != nil || show(saved[0].Values["l"]) != "[3, 4, 5]" || show(saved[0].Values["st"]) != "{'k': w z, 'n': 9}" {
		t.Fatalf("compound save %+v %v", saved, err)
	}
	// Changing the primary key (DuckDB moves the row: a new rowid) works.
	if _, err := s.SaveRows(context.Background(), *p.Target, []RowEdit{{Key: key(1), Old: map[string]*string{"id": str("2")}, Values: map[string]*string{"id": str("20")}}}); err != nil {
		t.Fatalf("key change: %v", err)
	}
	// A duplicate key is DuckDB's error.
	p = page0(t, s, "main", "g")
	if _, err := s.SaveChanges(context.Background(), *p.Target, nil, []RowInsert{{Values: map[string]*string{"id": str("1"), "a": str("1")}}}); err == nil || !strings.Contains(err.Error(), "uplicate key") {
		t.Errorf("duplicate: %v", err)
	}
	// An edit and a new row swapping a key value in one transaction.
	ch, err := s.SaveChanges(context.Background(), *p.Target,
		[]RowEdit{{Key: map[string]*string{"rowid": p.Keys[0][0]}, Old: map[string]*string{"id": str("1")}, Values: map[string]*string{"id": str("10")}}},
		[]RowInsert{{Values: map[string]*string{"id": str("1"), "a": str("7")}}})
	if err != nil || len(ch.Added) != 1 || show(ch.Added[0].Values["c"]) != "x" || show(ch.Added[0].Values["b"]) != "14" {
		t.Errorf("swap: %+v %v", ch, err)
	}
	// Filters and sort.
	pg, err := s.TableData(context.Background(), TableQuery{Schema: "main", Table: "g", PageSize: 10, SortBy: "id", SortDesc: true, Filters: []TableFilter{{Column: "a", Operator: "in", Value: "1, 2, 7"}}})
	if err != nil || rowsText(pg.Rows) == "" {
		t.Fatalf("filter: %v", err)
	}
	var ids []string
	for _, r := range pg.Rows {
		ids = append(ids, show(r[0]))
	}
	if strings.Join(ids, ",") != "20,10,1" {
		t.Errorf("sorted ids %v", ids)
	}
	pg, err = s.TableData(context.Background(), TableQuery{Schema: "main", Table: "g", PageSize: 10, Filters: []TableFilter{{Column: "st", Operator: "contains", Value: "w z"}}})
	if err != nil || len(pg.Rows) != 1 {
		t.Errorf("contains on a struct: %d %v", len(pg.Rows), err)
	}
	if _, err := s.TableData(context.Background(), TableQuery{Schema: "main", Table: "g", PageSize: 10, Filters: []TableFilter{{Column: "a", Operator: "eq", Value: "abc"}}}); err == nil {
		t.Error("a text value for an INTEGER filter was taken")
	}
	pg, _ = s.TableData(context.Background(), TableQuery{Schema: "main", Table: "g", PageSize: 1})
	if !pg.HasMore || len(pg.Rows) != 1 {
		t.Errorf("paging: more %v rows %d", pg.HasMore, len(pg.Rows))
	}
	// LIKE wildcards in a filter value match themselves.
	run(t, s, "t", "CREATE TABLE w (s VARCHAR); INSERT INTO w VALUES ('50%'), ('500'), ('a_b'), ('axb')")
	pg, _ = s.TableData(context.Background(), TableQuery{Schema: "main", Table: "w", PageSize: 10, Filters: []TableFilter{{Column: "s", Operator: "contains", Value: "0%"}}})
	if rowsText(pg.Rows) != "50%" {
		t.Errorf("escaped %%: %q", rowsText(pg.Rows))
	}
	pg, _ = s.TableData(context.Background(), TableQuery{Schema: "main", Table: "w", PageSize: 10, Filters: []TableFilter{{Column: "s", Operator: "starts", Value: "a_"}}})
	if rowsText(pg.Rows) != "a_b" {
		t.Errorf("escaped _: %q", rowsText(pg.Rows))
	}
}

func TestOtherFileKinds(t *testing.T) {
	t.Setenv("SPYDB_FILES_COPY_LIMIT", "0") // files open as views, read from disk
	dir := t.TempDir()
	s := newService(t)
	// Parquet and compressed CSV, written by DuckDB itself.
	pq := filepath.Join(dir, "events.parquet")
	gz := filepath.Join(dir, "events.csv.gz")
	run(t, s, "t", fmt.Sprintf("COPY (SELECT range AS id, 'e' || range AS name FROM range(5)) TO %s (FORMAT parquet); COPY (SELECT 1 AS a) TO %s (FORMAT csv, COMPRESSION gzip)", quoteLiteral(pq), quoteLiteral(gz)))
	// JSON lines, TSV, Latin-1 CSV.
	js := writeFile(t, dir, "people.jsonl", "{\"id\": 1, \"tags\": [\"a\"], \"addr\": {\"city\": \"Pune\"}}\n{\"id\": 2, \"tags\": [], \"addr\": null}\n")
	tsv := writeFile(t, dir, "data.tsv", "a\tb\n1\tx y\n")
	latin := filepath.Join(dir, "latin.csv")
	os.WriteFile(latin, []byte("name,city\nJos\xe9,M\xfcnchen\n"), 0o644)

	want := map[string]string{
		pq:    "0|e0\n1|e1\n2|e2\n3|e3\n4|e4",
		gz:    "1",
		js:    "1|[a]|{'city': Pune}\n2|[]|NULL",
		tsv:   "1|x y",
		latin: "José|München",
	}
	for path, rows := range want {
		o, err := s.OpenFile(path)
		if err != nil {
			t.Errorf("%s: %v", filepath.Base(path), err)
			continue
		}
		p := page0(t, s, "main", o.Tables[0].Name)
		if got := rowsText(p.Rows); got != rows {
			t.Errorf("%s rows %q, want %q", filepath.Base(path), got, rows)
		}
		label := map[string]string{pq: "a Parquet file", gz: "a CSV file", js: "a JSON Lines file", tsv: "a TSV file", latin: "a CSV file"}[path]
		if !strings.HasPrefix(p.ReadOnly, label+", read as it is on disk") {
			t.Errorf("%s read-only %q, want %q", filepath.Base(path), p.ReadOnly, label)
		}
		if path == latin && (len(o.Notes) != 1 || !strings.Contains(o.Notes[0], "Latin-1")) {
			t.Errorf("latin notes %v", o.Notes)
		}
	}
	// Not a kind SpyDB opens; a broken Parquet file; a folder; a missing file.
	bad := writeFile(t, dir, "notes.docx", "x")
	if _, err := s.OpenFile(bad); err == nil || !strings.Contains(err.Error(), "doesn't open .docx") {
		t.Errorf("docx: %v", err)
	}
	broken := writeFile(t, dir, "broken.parquet", "not parquet")
	if _, err := s.OpenFile(broken); err == nil || !strings.Contains(err.Error(), "can't read broken.parquet") {
		t.Errorf("broken: %v", err)
	}
	if _, err := s.OpenFile(dir); err == nil || !strings.Contains(err.Error(), "folder") {
		t.Errorf("folder: %v", err)
	}
	if _, err := s.OpenFile(filepath.Join(dir, "gone.csv")); err == nil || !strings.Contains(err.Error(), "isn't there") {
		t.Errorf("missing: %v", err)
	}
	// AddFiles goes on past a file that fails.
	o, err := s.AddFiles([]string{bad, tsv})
	if err != nil || len(o.Tables) != 1 || len(o.Notes) != 0 || len(o.Problems) != 1 || !strings.Contains(o.Problems[0], filepath.Base(bad)) {
		t.Errorf("AddFiles %+v %v", o, err)
	}
}

func TestExcelSheetsBecomeTables(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "Report Q1.xlsx")
	f := excelize.NewFile()
	f.SetSheetName("Sheet1", "Sales")
	f.SetSheetRow("Sales", "A1", &[]any{"id", "item", "price", "sold on"})
	f.SetSheetRow("Sales", "A2", &[]any{1, "pen", 2.5, time.Date(2024, 3, 1, 0, 0, 0, 0, time.UTC)})
	f.SetSheetRow("Sales", "A3", &[]any{2, "ink, blue", 10})
	dateStyle, _ := f.NewStyle(&excelize.Style{NumFmt: 14})
	f.SetCellStyle("Sales", "D2", "D2", dateStyle)
	f.NewSheet("Empty")
	f.NewSheet("Notes")
	f.SetSheetRow("Notes", "A1", &[]any{"note"})
	f.SetSheetRow("Notes", "A2", &[]any{"hello"})
	if err := f.SaveAs(path); err != nil {
		t.Fatal(err)
	}
	s := newService(t)
	o, err := s.OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tr := range o.Tables {
		names = append(names, tr.Name)
	}
	if strings.Join(names, ",") != "report_q1_sales,report_q1_notes" || len(o.Notes) != 2 ||
		o.Notes[0] != "Report Q1.xlsx, sheet Sales: columns renamed to need no quotes in SQL (sold on → sold_on). The file is unchanged." {
		t.Fatalf("tables %v notes %v", names, o.Notes)
	}
	p := page0(t, s, "main", "report_q1_sales")
	if p.Target == nil {
		t.Error("an Excel sheet's table isn't editable")
	}
	if got := rowsText(p.Rows); got != "1|pen|2.5|2024-03-01\n2|ink, blue|10.0|NULL" {
		t.Errorf("sales rows %q", got)
	}
	if names := strings.Join(columnNames(p.Columns), ","); !strings.HasSuffix(names, "sold_on") {
		t.Errorf("sales columns %s", names)
	}
}

func TestDuckDBDatabaseFiles(t *testing.T) {
	t.Setenv("SPYDB_FILES_COPY_LIMIT", "0") // files open as views, read from disk
	dir := t.TempDir()
	csvPath := writeFile(t, dir, "it's.csv", "a\n1\n")
	s := newService(t)
	o, err := s.OpenFile(csvPath)
	if err != nil {
		t.Fatal(err)
	}
	if o.Tables[0].Name != "it_s" {
		t.Errorf("name %q", o.Tables[0].Name)
	}
	run(t, s, "t", "CREATE SCHEMA sales; CREATE TABLE sales.orders AS SELECT 1 AS id; CREATE TABLE kept AS SELECT 'x' AS v")

	// Save the workspace in memory as a database file, and it opens as the workspace.
	info, err := s.SaveAs(filepath.Join(dir, "work"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Database != "work.duckdb" || info.Path != filepath.Join(dir, "work.duckdb") || info.ReadOnly {
		t.Fatalf("saved %+v", info)
	}
	schemas, _ := s.ListTables()
	var all []string
	for _, sc := range schemas {
		for _, tb := range sc.Tables {
			all = append(all, sc.Name+"."+tb.Name+":"+tb.Kind)
		}
	}
	if strings.Join(all, ",") != "main.it_s:file,main.kept:table,sales.orders:table" {
		t.Errorf("saved tables %v", all)
	}
	// The view still reads the CSV.
	if got := rowsText(page0(t, s, "main", "it_s").Rows); got != "1" {
		t.Errorf("view after save %q", got)
	}
	// Never overwrites.
	if _, err := s.SaveAs(filepath.Join(dir, "work.duckdb")); err == nil || !strings.Contains(err.Error(), "doesn't overwrite") {
		t.Errorf("overwrite: %v", err)
	}
	// Changes persist across close and open; recent files list it.
	run(t, s, "t", "INSERT INTO kept VALUES ('y')")
	s.Close()
	o, err = s.OpenFile(filepath.Join(dir, "work.duckdb"))
	if err != nil {
		t.Fatal(err)
	}
	if got := rowsText(page0(t, s, "main", "kept").Rows); got != "x\ny" {
		t.Errorf("after reopen %q", got)
	}
	recent, _ := s.RecentFiles()
	if len(recent) < 2 || recent[0].Path != filepath.Join(dir, "work.duckdb") || recent[0].Kind != "duckdb" {
		t.Errorf("recent %+v", recent)
	}
	// Another open of the same file in this process is refused plainly by
	// DuckDB's lock, or shares it: either way no crash and no corruption.
	other := &Service{}
	if _, err := other.OpenDatabase(filepath.Join(dir, "work.duckdb"), false); err == nil {
		other.Close()
	}
	s.Close()

	// A file that isn't a DuckDB database.
	notDB := writeFile(t, dir, "fake.duckdb", strings.Repeat("x", 100))
	if _, err := s.OpenDatabase(notDB, false); err == nil || !strings.Contains(err.Error(), "isn't a DuckDB database") {
		t.Errorf("fake: %v", err)
	}
	// A .db of another program isn't a kind SpyDB opens; a DuckDB .db is.
	sqlite := writeFile(t, dir, "app.db", "SQLite format 3\x00"+strings.Repeat("\x00", 100))
	if FileKind(sqlite) != "" {
		t.Error("a SQLite .db is taken as DuckDB")
	}
	// New database: created when asked, never replacing a file.
	created := filepath.Join(dir, "new.duckdb")
	if _, err := s.OpenDatabase(created, true); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if !isDuckDBFile(created) {
		t.Error("the new database file isn't one")
	}
	copyDB := filepath.Join(dir, "copy.db")
	data, _ := os.ReadFile(created)
	os.WriteFile(copyDB, data, 0o644)
	if FileKind(copyDB) != kindDuckDB {
		t.Error("a DuckDB .db isn't taken as DuckDB")
	}

	// A read-only file opens read-only: no edits, no files added.
	if runtime.GOOS != "windows" && os.Getuid() != 0 {
		ro := filepath.Join(dir, "ro")
		os.Mkdir(ro, 0o755)
		roPath := filepath.Join(ro, "ro.duckdb")
		w := &Service{}
		if _, err := w.OpenDatabase(roPath, true); err != nil {
			t.Fatal(err)
		}
		run(t, w, "t", "CREATE TABLE r AS SELECT 1 AS a")
		w.Close()
		os.Chmod(roPath, 0o444)
		os.Chmod(ro, 0o555)
		t.Cleanup(func() { os.Chmod(ro, 0o755); os.Chmod(roPath, 0o644) })
		info, err := s.OpenDatabase(roPath, false)
		if err != nil {
			t.Fatal(err)
		}
		if !info.ReadOnly {
			t.Fatal("not read-only")
		}
		p := page0(t, s, "main", "r")
		if p.Target != nil || !strings.Contains(p.ReadOnly, "read-only") {
			t.Errorf("read-only file is editable: %q", p.ReadOnly)
		}
		if _, err := s.OpenFile(csvPath); err == nil || !strings.Contains(err.Error(), "read-only") {
			t.Errorf("add to read-only: %v", err)
		}
		s.Close()
	}
}

func TestExportTable(t *testing.T) {
	s := newService(t)
	run(t, s, "t", "CREATE TABLE e AS SELECT range AS n, CASE WHEN range % 2 = 0 THEN 'even' END AS kind, range * 1.5 AS f FROM range(2500)")
	out := filepath.Join(t.TempDir(), "e.csv")
	n, err := s.ExportTable(context.Background(), TableExport{Schema: "main", Table: "e", SortBy: "n", SortDesc: true, Filters: []TableFilter{{Column: "kind", Operator: "is_not_null"}}}, out, "csv")
	if err != nil || n != 1250 {
		t.Fatalf("export %d %v", n, err)
	}
	f, _ := os.Open(out)
	defer f.Close()
	recs, err := csv.NewReader(f).ReadAll()
	if err != nil || len(recs) != 1251 || strings.Join(recs[1], "|") != "2498|even|3747.0" {
		t.Errorf("csv %d %v %v", len(recs), recs[1], err)
	}
	xl := filepath.Join(t.TempDir(), "e.xlsx")
	if n, err := s.ExportTable(context.Background(), TableExport{Schema: "main", Table: "e"}, xl, "xlsx"); err != nil || n != 2500 {
		t.Errorf("xlsx %d %v", n, err)
	}
}

func TestPendingAndRecent(t *testing.T) {
	dir := t.TempDir()
	a := writeFile(t, dir, "a.csv", "x\n1\n")
	s := &Service{}
	s.AddPending(a, filepath.Join(dir, "ignore.docx"))
	if got := s.PendingFiles(); len(got) != 1 || got[0] != a {
		t.Errorf("pending %v", got)
	}
	if got := s.PendingFiles(); len(got) != 0 {
		t.Errorf("pending twice %v", got)
	}
	s.remember(a, kindCSV)
	s.remember(a, kindCSV)
	list, _ := s.RecentFiles()
	count := 0
	for _, r := range list {
		if r.Path == a {
			count++
		}
	}
	if count != 1 {
		t.Errorf("a file listed %d times", count)
	}
	os.Remove(a)
	list, _ = s.RecentFiles()
	if list[0].Path != a || !list[0].Missing {
		t.Errorf("missing not marked: %+v", list[0])
	}
	s.ForgetRecent(a)
	list, _ = s.RecentFiles()
	for _, r := range list {
		if r.Path == a {
			t.Error("forgotten file still listed")
		}
	}
}

func TestNotOpen(t *testing.T) {
	s := &Service{}
	if _, err := s.RunQuery(context.Background(), "t", "SELECT 1"); err == nil {
		t.Error("query with nothing open")
	}
	if _, err := s.TableData(context.Background(), TableQuery{Schema: "main", Table: "x", PageSize: 10}); err == nil {
		t.Error("table data with nothing open")
	}
	if s.ActiveConnection() != nil {
		t.Error("active connection with nothing open")
	}
	s.Close() // no panic
}

func TestSplitAndNames(t *testing.T) {
	cases := map[string][]string{
		"SELECT 1; SELECT 2":            {"SELECT 1", "SELECT 2"},
		"SELECT E'a\\';b'; SELECT 3":    {"SELECT E'a\\';b'", "SELECT 3"},
		"SELECT $t$;$t$; SELECT $1":     {"SELECT $t$;$t$", "SELECT $1"},
		"-- only a comment;\n":          {"-- only a comment;"},
		"SELECT 'it''s; fine';;":        {"SELECT 'it''s; fine'"},
		"/* a /* b */ ; */ SELECT 1; x": {"/* a /* b */ ; */ SELECT 1", "x"},
	}
	for in, want := range cases {
		var got []string
		for _, st := range splitStatements(in) {
			got = append(got, st.text)
		}
		if strings.Join(got, "‖") != strings.Join(want, "‖") {
			t.Errorf("%q → %q, want %q", in, got, want)
		}
	}
	for in, want := range map[string]string{
		"Sales 2024.csv.gz": "sales_2024", "2024.csv": "t_2024", "...csv": "file", "Ünïcode Name.parquet": "n_code_name", "a.b.c.json": "a",
	} {
		if got := baseName(in); got != want {
			t.Errorf("baseName(%q) = %q, want %q", in, got, want)
		}
	}
	if qualifiedName("main", "orders") != "orders" || qualifiedName("Sales", "order") != `"Sales"."order"` {
		t.Errorf("qualified %q %q", qualifiedName("main", "orders"), qualifiedName("Sales", "order"))
	}
}

// Writing the same database from two places: a table tab's save while the
// query editor holds an open transaction on the same rows is refused with
// DuckDB's conflict, and nothing is half-written.
func TestEditorTransactionConflict(t *testing.T) {
	s := newService(t)
	run(t, s, "t", "CREATE TABLE c (id INTEGER, v VARCHAR); INSERT INTO c VALUES (1, 'a')")
	p := page0(t, s, "main", "c")
	run(t, s, "t", "BEGIN; UPDATE c SET v = 'editor' WHERE id = 1")
	_, err := s.SaveRows(context.Background(), *p.Target, []RowEdit{{Key: map[string]*string{"rowid": p.Keys[0][0]}, Old: map[string]*string{"v": str("a")}, Values: map[string]*string{"v": str("grid")}}})
	if err == nil {
		t.Error("a save over the editor's open transaction went through")
	}
	run(t, s, "t", "ROLLBACK")
	if got := rowsText(page0(t, s, "main", "c").Rows); got != "1|a" {
		t.Errorf("after conflict %q", got)
	}
}

var _ = sql.ErrNoRows

// A DuckDB database opened over a workspace in memory replaces it: refused
// while the workspace has tables of its own (they'd be lost); fine with only
// views on files. The database open already isn't opened again.
func TestOpenDatabaseOverMemory(t *testing.T) {
	dir := t.TempDir()
	s := newService(t)
	dbPath := filepath.Join(dir, "shop.duckdb")
	if _, err := s.OpenDatabase(dbPath, true); err != nil {
		t.Fatal(err)
	}
	run(t, s, "t", "CREATE TABLE items AS SELECT 1 AS id")
	first := s.ActiveConnection()
	again, err := s.OpenFile(dbPath)
	if err != nil || again.Info.Conn != first.Conn {
		t.Fatalf("same file again: %+v %v (was conn %d)", again.Info, err, first.Conn)
	}
	s.Close()

	csvPath := writeFile(t, dir, "a.csv", "x\n1\n")
	if _, err := s.OpenFile(csvPath); err != nil {
		t.Fatal(err)
	}
	run(t, s, "t", "CREATE TABLE mine AS SELECT 2 AS y; CREATE TEMP TABLE scratch AS SELECT 3 AS z")
	memory := s.ActiveConnection()
	if _, err := s.OpenFile(dbPath); err == nil || !strings.Contains(err.Error(), "1 table in memory would be lost") {
		t.Fatalf("over tables in memory: %v", err)
	}
	if cur := s.ActiveConnection(); cur == nil || cur.Conn != memory.Conn {
		t.Fatalf("the workspace changed: %+v", cur)
	}
	run(t, s, "t", "DROP TABLE mine")
	o, err := s.OpenFile(dbPath) // only the CSV's view (and a temp table) left: replaced
	if err != nil || o.Info.Path != dbPath {
		t.Fatalf("over views only: %+v %v", o.Info, err)
	}
	if got := rowsText(page0(t, s, "main", "items").Rows); got != "1" {
		t.Errorf("items %q", got)
	}
}

// Headers with spaces or symbols get names SQL takes without quotes, as the
// Postgres importer names columns; a column written in single quotes in a
// failed query gets a hint saying how to write it.
func TestFriendlyColumnNames(t *testing.T) {
	dir := t.TempDir()
	path := writeFile(t, dir, "bajaj fd.csv", "CUSTOMER ID,Customer Name,DEPOSIT_ID,Amount (₹),order,2024 total,customer_id\n7,Ann,70,1.5,1,9,x\n12,Bob,120,2.5,2,8,y\n")
	s := newService(t)
	o, err := s.OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	cols, _ := s.ListColumns()
	var names []string
	for _, tb := range cols {
		names = append(names, tb.Columns...)
	}
	if got := strings.Join(names, ","); got != "customer_id_2,customer_name,DEPOSIT_ID,amount,order_,c_2024_total,customer_id" {
		t.Errorf("names %s", got)
	}
	if len(o.Notes) != 1 || !strings.Contains(o.Notes[0], "CUSTOMER ID → customer_id_2") || !strings.Contains(o.Notes[0], "and 1 more") || !strings.Contains(o.Notes[0], "The file is unchanged") {
		t.Errorf("notes %v", o.Notes)
	}
	// As in Postgres: no quotes needed.
	r := run(t, s, "t", "SELECT customer_name FROM bajaj_fd WHERE customer_id_2 > 10 ORDER BY deposit_id")
	if got := rowsText(r.Results[0].Rows); got != "Bob" {
		t.Errorf("query %q", got)
	}
	// A column in single quotes: the hint names it as it is here.
	_, err = s.RunQuery(context.Background(), "t", "SELECT * FROM bajaj_fd WHERE customer_name > 10 ORDER BY 'DEPOSIT_ID'")
	var qe *QueryError
	if !errors.As(err, &qe) || !strings.Contains(qe.Hint, "'DEPOSIT_ID' in single quotes is text, not a column") || !strings.Contains(qe.Hint, "DEPOSIT_ID.") {
		t.Errorf("hint for a column: %v / %q", err, hintOf(err))
	}
	_, err = s.RunQuery(context.Background(), "t", "SELECT * FROM bajaj_fd ORDER BY 'CUSTOMER ID'")
	if !strings.Contains(hintOf(err), "Here that column is customer_id_2") {
		t.Errorf("hint for a renamed header: %v / %q", err, hintOf(err))
	}
	_, err = s.RunQuery(context.Background(), "t", "SELECT nope FROM bajaj_fd WHERE customer_name = 'Ann'")
	if hintOf(err) != "" {
		t.Errorf("no hint for a plain value: %q", hintOf(err))
	}
	if got := strings.Join(singleQuoted(`SELECT 'a''b', "x'y", 'c' -- 'd'`+"\n/* 'e' */ 'f'"), "|"); got != "a'b|c|f" {
		t.Errorf("singleQuoted %q", got)
	}
}

func hintOf(err error) string {
	var qe *QueryError
	if errors.As(err, &qe) {
		return qe.Hint
	}
	return ""
}

func columnNames(cols []TableColumn) []string {
	out := []string{}
	for _, c := range cols {
		out = append(out, c.Name)
	}
	return out
}

// Save to file: a table's rows written to CSV, Excel or Parquet; the file it
// came from is where the Save dialog starts; it can replace that file; the
// next save goes to the same file.
func TestSaveTableFile(t *testing.T) {
	t.Setenv("SPYDB_FILES_COPY_LIMIT", "0") // files open as views, read from disk
	dir := t.TempDir()
	path := writeFile(t, dir, "fd list.csv", "CUSTOMER ID,name\n1,Ann\n2,Bob\n")
	s := newService(t)
	if _, err := s.OpenFile(path); err != nil {
		t.Fatal(err)
	}
	if got := s.SuggestedTableFile("main", "fd_list"); got != path {
		t.Errorf("a view's suggested file %q", got)
	}
	if _, err := s.ImportAsTable("main", "fd_list"); err != nil {
		t.Fatal(err)
	}
	if got := s.SuggestedTableFile("main", "fd_list"); got != path {
		t.Errorf("an imported table's suggested file %q", got)
	}
	if s.TableFile("main", "fd_list") != "" {
		t.Error("a table not saved yet has a file")
	}
	run(t, s, "t", "UPDATE fd_list SET name = 'Ann Lee' WHERE customer_id = 1")

	// Replacing its own CSV: the file holds the edit, nothing left beside it.
	saved, err := s.SaveTableFile("main", "fd_list", path)
	if err != nil || saved.Rows != 2 || saved.Path != path {
		t.Fatalf("save over the CSV: %+v %v", saved, err)
	}
	if b, _ := os.ReadFile(path); string(b) != "customer_id,name\n1,Ann Lee\n2,Bob\n" {
		t.Errorf("csv %q", b)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".*spydb-saving*")); len(left) != 0 {
		t.Errorf("left beside it: %v", left)
	}
	if s.TableFile("main", "fd_list") != path {
		t.Errorf("linked file %q", s.TableFile("main", "fd_list"))
	}

	// Excel and Parquet, read back.
	xlsx := filepath.Join(dir, "out.xlsx")
	if _, err := s.SaveTableFile("main", "fd_list", xlsx); err != nil {
		t.Fatal(err)
	}
	pq := filepath.Join(dir, "out.parquet")
	if saved, err := s.SaveTableFile("main", "fd_list", pq); err != nil || saved.Rows != 2 {
		t.Fatalf("parquet %+v %v", saved, err)
	}
	if s.TableFile("main", "fd_list") != pq {
		t.Error("the last file saved to is the table's file")
	}
	for _, f := range []string{xlsx, pq} {
		o, err := s.OpenFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if got := rowsText(page0(t, s, "main", o.Tables[0].Name).Rows); !strings.HasPrefix(got, "1|Ann Lee\n2|Bob") {
			t.Errorf("%s read back %q", filepath.Base(f), got)
		}
	}
	// Refused: another kind, a DuckDB database, a missing folder.
	for p, want := range map[string]string{
		filepath.Join(dir, "x.json"):        "not .json",
		filepath.Join(dir, "x.duckdb"):      "Save as DuckDB database",
		filepath.Join(dir, "nope", "x.csv"): "no folder",
	} {
		if _, err := s.SaveTableFile("main", "fd_list", p); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", filepath.Base(p), err)
		}
	}
	// A new workspace forgets the files.
	s.Close()
	if _, err := s.OpenMemory(); err != nil {
		t.Fatal(err)
	}
	if s.TableFile("main", "fd_list") != "" {
		t.Error("a new workspace kept the old one's files")
	}
}

// The index (Linux, Windows, a Mac without Spotlight): data files found
// at any depth; hidden folders, node_modules and a disk's system folders
// left out; a project's own "lib" folder kept; words in any order.
func TestFileIndex(t *testing.T) {
	root := t.TempDir()
	put := func(rel string) string {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("a\n1\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	sales := put("work/reports/Sales 2024.csv")
	put("work/reports/notes.txt")
	put("work/.git/sales_old.csv")
	put("work/app/node_modules/pkg/sales.json")
	put("usr/share/sales.csv")                   // a system folder at the top: skipped
	lib := put("work/app/lib/sales_lib.parquet") // a project's lib: kept
	put("work/reports/q1.xlsx")

	var x fileIndex
	x.building = true
	x.build(true, []string{root})
	if x.building || x.built.IsZero() {
		t.Fatal("the build didn't finish")
	}
	search := func(q string) []string {
		words := strings.Fields(strings.ToLower(q))
		var got []string
		for _, f := range rank(matchIndex(x.files, words), words) {
			got = append(got, f.Path)
		}
		return got
	}
	if got := search("sales"); len(got) != 2 || !slices.Contains(got, sales) || !slices.Contains(got, lib) {
		t.Fatalf("sales: %v", got)
	}
	if got := search("2024 SALES"); len(got) != 1 || got[0] != sales {
		t.Fatalf("words in any order: %v", got)
	}
	if got := search("reports"); len(got) != 2 { // the folder's name matches too
		t.Fatalf("reports: %v", got)
	}
	if got := search("notes"); len(got) != 0 {
		t.Fatalf(".txt is not listed: %v", got)
	}
	if x.count.Load() != 3 {
		t.Fatalf("indexed %d, want 3", x.count.Load())
	}
	// A name hit ranks over a folder hit.
	put("sales/x.csv")
	x.building = true
	x.build(false, []string{root})
	if got := search("sales"); len(got) != 3 || filepath.Base(got[2]) != "x.csv" {
		t.Fatalf("rank: %v", got)
	}
}

// Spotlight (macOS only): a file just written is found by its name.
func TestSpotlightSearch(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("Spotlight is macOS only")
	}
	if _, err := exec.LookPath("mdfind"); err != nil {
		t.Skip("no mdfind")
	}
	if _, err := spotlight([]string{"zz-no-such-spydb-file-name"}); err != nil {
		t.Fatalf("mdfind: %v", err)
	}
	if !hiddenPath("/Users/a/Library/x/y.csv") || !hiddenPath("/a/.cache/y.csv") || hiddenPath("/Users/a/Downloads/y.csv") {
		t.Fatal("hiddenPath")
	}
}

// A small file opens as a table, copied in: editable at once, in a table
// tab and in a plain SELECT's results; unchanged, it isn't "unsaved" (the
// file has its rows); edited, it is, until saved to a file.
func TestFilesOpenEditable(t *testing.T) {
	dir := t.TempDir()
	path := writeFile(t, dir, "clients.csv", "id,client name,code\n1,Ann,5\n2,Bob,0\n3,Cy,9\n")
	s := &Service{}
	t.Cleanup(s.Close)
	o, err := s.OpenFile(path)
	if err != nil || len(o.Tables) != 1 || o.Tables[0].Kind != "table" {
		t.Fatalf("opened %+v %v", o, err)
	}
	if p := page0(t, s, "main", "clients"); p.Target == nil || p.ReadOnly != "" {
		t.Fatalf("the table tab: target %v, read-only %q", p.Target, p.ReadOnly)
	}
	if n := s.UnsavedTables(); n != 0 {
		t.Fatalf("unchanged copy counted unsaved: %d", n)
	}
	if got := s.SuggestedTableFile("main", "clients"); got != path {
		t.Fatalf("Save to file starts at %q, want %q", got, path)
	}
	if got := s.SameFile("main", "clients"); got != path {
		t.Fatalf("a table tab's edits save to %q, want the file it came from %q", got, path)
	}
	if got := s.SuggestedQueryFile("main", "clients"); got != filepath.Join(dir, "clients-query.csv") {
		t.Fatalf("a query result's file: %q", got)
	}

	// A plain SELECT's rows: editable, each with its rowid; the column list maps to the table's columns.
	r := run(t, s, "q", "SELECT client_name, code FROM Clients WHERE code > 1 ORDER BY id;").Results[0]
	if r.Target == nil || r.Target.Table != "clients" || r.ReadOnly != "" || len(r.Keys) != 2 || r.RowCount != 2 {
		t.Fatalf("plain SELECT: %+v", r)
	}
	if r.Columns[0].Source != "client_name" || r.Columns[1].Source != "code" || len(r.Rows[0]) != 2 || *r.Rows[0][0] != "Ann" {
		t.Fatalf("columns %+v rows %v", r.Columns, r.Rows)
	}
	if r.Target.Query != "SELECT client_name, code FROM Clients WHERE code > 1 ORDER BY id" {
		t.Fatalf("the target's query: %q", r.Target.Query)
	}
	saved, err := s.SaveRows(context.Background(), *r.Target, []RowEdit{{
		Key: map[string]*string{"rowid": r.Keys[1][0]}, Old: map[string]*string{"client_name": r.Rows[1][0]}, Values: map[string]*string{"client_name": str("Cyra")},
	}})
	if err != nil || len(saved) != 1 {
		t.Fatalf("save from a result: %v %v", saved, err)
	}
	if got := run(t, s, "q", "SELECT string_agg(client_name, ',' ORDER BY id) FROM clients").Results[0].Rows[0][0]; *got != "Ann,Bob,Cyra" {
		t.Fatalf("after the save: %s", *got)
	}
	if n := s.UnsavedTables(); n != 1 {
		t.Fatalf("edited copy not unsaved: %d", n)
	}
	// The query's rows, as they are now, to a file of their own; CSV and Parquet.
	for _, name := range []string{"clients-query.csv", "clients-query.parquet"} {
		got, err := s.SaveQueryFile(r.Target.Query, filepath.Join(dir, name))
		if err != nil || got.Rows != 2 {
			t.Fatalf("%s: %+v %v", name, got, err)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "clients-query.csv")); string(b) != "client_name,code\nAnn,5\nCyra,9\n" {
		t.Fatalf("clients-query.csv: %q", b)
	}
	if b, _ := os.ReadFile(path); !strings.Contains(string(b), "3,Cy,9") {
		t.Fatalf("the file it came from changed: %q", b)
	}
	if _, err := s.SaveQueryFile("DELETE FROM clients", filepath.Join(dir, "x.csv")); err == nil {
		t.Fatal("SaveQueryFile ran a DELETE")
	}
	if _, err := s.SaveTableFile("main", "clients", filepath.Join(dir, "clients-out.csv")); err != nil {
		t.Fatal(err)
	}
	if n := s.UnsavedTables(); n != 0 {
		t.Fatalf("saved to a file, still unsaved: %d", n)
	}
	run(t, s, "q", "UPDATE clients SET code = 1")
	if n := s.UnsavedTables(); n != 1 {
		t.Fatalf("an UPDATE in SQL: unsaved %d", n)
	}

	// Not one table's rows: read-only.
	for _, q := range []string{
		"SELECT code + 1 FROM clients",
		"SELECT count(*) FROM clients",
		"SELECT DISTINCT code FROM clients",
		"SELECT a.id FROM clients a JOIN clients b ON a.id = b.id",
		"SELECT * FROM clients, clients c2",
		"SELECT * FROM (SELECT * FROM clients)",
		"SELECT * FROM clients UNION ALL SELECT * FROM clients",
		"WITH x AS (SELECT * FROM clients) SELECT * FROM x",
	} {
		if r := run(t, s, "q", q).Results[0]; r.Target != nil || len(r.Keys) != 0 {
			t.Errorf("%s: editable %+v", q, r.Target)
		}
	}
	// An alias, a schema, quotes, LIMIT: still one table.
	for _, q := range []string{`SELECT * FROM main.clients c WHERE c.code >= 0 LIMIT 2`, `select "client_name" from "clients" order by 1 desc`} {
		if r := run(t, s, "q", q).Results[0]; r.Target == nil || len(r.Keys) != len(r.Rows) {
			t.Errorf("%s: not editable (%q)", q, r.ReadOnly)
		}
	}
	// Later pages bring their keys too.
	run(t, s, "q", "CREATE TABLE big AS SELECT range AS n FROM range(2500)")
	big := run(t, s, "q", "SELECT * FROM big")
	pg, err := s.FetchRows("q", big.RunID, 0, 1000)
	if err != nil || len(pg.Keys) != 1000 || *pg.Keys[0][0] != *pg.Rows[0][0] {
		t.Fatalf("page 2 keys: %d %v", len(pg.Keys), err)
	}
}

// A file view's query results: read-only, saying why.
func TestFileViewResultsSayWhy(t *testing.T) {
	t.Setenv("SPYDB_FILES_COPY_LIMIT", "10") // bytes: this file is bigger, so a view
	dir := t.TempDir()
	path := writeFile(t, dir, "client_1.csv", "id,code\n1,5\n2,7\n")
	s := &Service{}
	t.Cleanup(s.Close)
	o, err := s.OpenFile(path)
	if err != nil || o.Tables[0].Kind != "file" {
		t.Fatalf("opened %+v %v", o, err)
	}
	r := run(t, s, "q", "SELECT * FROM client_1 WHERE code > 1").Results[0]
	if r.Target != nil || !strings.Contains(r.ReadOnly, "client_1 is a CSV file") || !strings.Contains(r.ReadOnly, "Import as table") {
		t.Fatalf("read-only %q", r.ReadOnly)
	}
}

// A CSV with line ends of both kinds (\n, then \r\n: a file written in
// parts on Windows) is read, its values clean.
func TestCSVMixedLineEnds(t *testing.T) {
	dir := t.TempDir()
	path := writeFile(t, dir, "sales 2024.csv", "id,name\n1,Ann\r\n2,Bob\r\n")
	s := &Service{}
	t.Cleanup(s.Close)
	if _, err := s.OpenFile(path); err != nil {
		t.Fatal(err)
	}
	got := run(t, s, "q", "SELECT string_agg(id || ':' || name || '.', ',' ORDER BY id) FROM sales_2024").Results[0].Rows[0][0]
	if got == nil || *got != "1:Ann.,2:Bob." {
		t.Fatalf("rows: %v", got)
	}
}
