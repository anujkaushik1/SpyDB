package clickhouse

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Against a real ClickHouse named by SPYDB_CLICKHOUSE (its HTTP address,
// e.g. http://127.0.0.1:8123; SPYDB_CLICKHOUSE_USER and _PASSWORD if it
// needs them), in a database spydb_test made here. Nothing else is touched.

const testDatabase = "spydb_test"

// testConfig is the server to test against, or skips the test.
func testConfig(t *testing.T) Config {
	t.Helper()
	addr := os.Getenv("SPYDB_CLICKHOUSE")
	if addr == "" {
		t.Skip("set SPYDB_CLICKHOUSE (e.g. http://127.0.0.1:8123) to run tests against ClickHouse")
	}
	u, err := url.Parse(addr)
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{Host: u.Hostname(), User: os.Getenv("SPYDB_CLICKHOUSE_USER"), Password: os.Getenv("SPYDB_CLICKHOUSE_PASSWORD"), Secure: u.Scheme == "https", Database: testDatabase}
	cfg.Port, _ = strconv.Atoi(u.Port())
	if cfg.Port == 0 {
		cfg.Port = 8123
		if cfg.Secure {
			cfg.Port = 8443
		}
	}
	return cfg
}

// connectForTest connects to spydb_test (made if need be), with the
// settings folder pointed at a temporary one so Recent isn't written to
// the real file.
func connectForTest(t *testing.T) *Service {
	t.Helper()
	cfg := testConfig(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("AppData", home)
	setup := cfg
	setup.Database = ""
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	if _, err := newClient(setup).run(ctx, request{sql: "CREATE DATABASE IF NOT EXISTS " + quoteIdent(testDatabase)}, nil); err != nil {
		t.Fatalf("making %s: %v", testDatabase, err)
	}
	s := &Service{}
	if _, err := s.Connect(cfg); err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(s.Disconnect)
	return s
}

// exec runs statements outside the editor's session.
func exec(t *testing.T, s *Service, statements ...string) {
	t.Helper()
	c, err := s.connected()
	if err != nil {
		t.Fatal(err)
	}
	for _, sql := range statements {
		ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
		_, err := c.run(ctx, request{sql: sql, settings: map[string]string{"mutations_sync": "2"}}, nil)
		cancel()
		if err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
}

// table is a query's rows, each row's values joined by tabs (NULL as \N).
func table(t *testing.T, s *Service, sql string) []string {
	t.Helper()
	c, err := s.connected()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	rows, _, err := c.rows(ctx, request{sql: sql})
	if err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	out := make([]string, len(rows))
	for i, row := range rows {
		parts := make([]string, len(row))
		for j, v := range row {
			if v == nil {
				parts[j] = `\N`
			} else {
				parts[j] = *v
			}
		}
		out[i] = strings.Join(parts, "\t")
	}
	return out
}

func scalar(t *testing.T, s *Service, sql string) string {
	t.Helper()
	rows := table(t, s, sql)
	if len(rows) != 1 {
		t.Fatalf("%s: %d rows", sql, len(rows))
	}
	return rows[0]
}

func str(s string) *string { return &s }

func TestConnect(t *testing.T) {
	cfg := testConfig(t)
	s := connectForTest(t)
	msg, err := s.TestConnection(cfg)
	if err != nil || !strings.Contains(msg, "Connected to spydb_test on") || !strings.Contains(msg, "(ClickHouse ") {
		t.Fatalf("TestConnection: %q %v", msg, err)
	}
	info := s.ActiveConnection()
	if info == nil || info.Database != testDatabase || info.ServerVersion == "" || info.Host != cfg.Host || info.Port != cfg.Port {
		t.Fatalf("active: %+v", info)
	}
	if cfg.User == "" && info.User != "default" {
		t.Errorf("the default user should be named: %+v", info)
	}
	dbs, err := s.ListDatabases()
	if err != nil || !contains(dbs, testDatabase) || !contains(dbs, "system") || contains(dbs, "INFORMATION_SCHEMA") {
		t.Errorf("databases: %v %v", dbs, err)
	}
	// Another database on the same server, and back.
	switched, err := s.SwitchDatabase("system")
	if err != nil || switched.Database != "system" || s.ActiveConnection().Database != "system" {
		t.Fatalf("switch: %+v %v", switched, err)
	}
	if _, err := s.SwitchDatabase(testDatabase); err != nil {
		t.Fatal(err)
	}
	// A failed switch keeps the connection.
	if _, err := s.SwitchDatabase("no_such_database_here"); err == nil || !strings.Contains(err.Error(), "no database") {
		t.Errorf("bad switch: %v", err)
	}
	if s.ActiveConnection() == nil || s.ActiveConnection().Database != testDatabase {
		t.Error("a failed switch should keep the connection")
	}
	// Recent was written, in the temporary settings folder.
	lists, err := s.SavedConnections()
	if err != nil || len(lists.Recent) == 0 || lists.Recent[0].Config.Database != testDatabase || lists.Recent[0].Config.Password != cfg.Password {
		t.Errorf("recent: %+v %v", lists, err)
	}

	s.Disconnect()
	if s.ActiveConnection() != nil {
		t.Error("still connected after Disconnect")
	}
	if _, err := s.TableData(context.Background(), TableQuery{Schema: testDatabase, Table: "x", PageSize: 10}); err == nil || err.Error() != "Not connected." {
		t.Errorf("after disconnect: %v", err)
	}
	if _, err := s.RunQuery(context.Background(), "t", "SELECT 1"); err == nil || !strings.Contains(err.Error(), "Not connected") {
		t.Errorf("query after disconnect: %v", err)
	}
}

func TestConnectErrors(t *testing.T) {
	cfg := testConfig(t)
	s := &Service{}
	var ce *ConnectionError
	bad := cfg
	bad.Password = cfg.Password + "-wrong"
	if _, err := s.Connect(bad); !errors.As(err, &ce) || !strings.Contains(ce.Summary, "didn't accept the user and password") || !strings.Contains(ce.Detail, "Authentication failed") {
		t.Errorf("wrong password: %v", err)
	}
	bad = cfg
	bad.Database = "no_such_database_here"
	if _, err := s.Connect(bad); !errors.As(err, &ce) || !strings.Contains(ce.Summary, `no database "no_such_database_here"`) {
		t.Errorf("unknown database: %v", err)
	}
	bad = cfg
	bad.Port = 1
	if _, err := s.Connect(bad); !errors.As(err, &ce) || !strings.Contains(ce.Summary, "Nothing is accepting connections") {
		t.Errorf("closed port: %v", err)
	}
	bad = cfg
	bad.Host = "no.such.host.invalid"
	if _, err := s.Connect(bad); !errors.As(err, &ce) || !strings.Contains(ce.Summary, "Can't find host") {
		t.Errorf("bad host: %v", err)
	}
	if _, err := s.Connect(Config{Host: "", Port: 8123}); err == nil || !strings.Contains(err.Error(), "Host is required") {
		t.Errorf("no host: %v", err)
	}
	if _, err := s.Connect(Config{Host: "x", Port: 70000}); err == nil || !strings.Contains(err.Error(), "Port must be") {
		t.Errorf("bad port: %v", err)
	}
	if s.ActiveConnection() != nil {
		t.Error("a failed connect left a connection")
	}
}

func TestListTables(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_list_mt (id UInt32, s String) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_list_mt VALUES (1, 'a'), (2, 'b'), (3, 'c')",
		"CREATE OR REPLACE TABLE t_list_mem (id UInt32) ENGINE = Memory",
		"CREATE OR REPLACE TABLE t_list_log (id UInt32) ENGINE = Log",
		"CREATE OR REPLACE VIEW v_list AS SELECT id FROM t_list_mt",
		"DROP TABLE IF EXISTS mv_list",
		"CREATE MATERIALIZED VIEW mv_list ENGINE = MergeTree ORDER BY id AS SELECT id FROM t_list_mt",
		"CREATE DATABASE IF NOT EXISTS spydb_test_empty",
	)
	t.Cleanup(func() { exec(t, s, "DROP DATABASE IF EXISTS spydb_test_empty") })
	schemas, err := s.ListTables()
	if err != nil {
		t.Fatal(err)
	}
	if len(schemas) == 0 || schemas[0].Name != testDatabase {
		t.Fatalf("the connection's database comes first: %+v", names(schemas))
	}
	for _, sch := range schemas {
		if sch.Name == "system" || sch.Name == "INFORMATION_SCHEMA" || sch.Name == "information_schema" {
			t.Errorf("%s shouldn't be listed", sch.Name)
		}
	}
	empty := find(schemas, "spydb_test_empty")
	if empty == nil || len(empty.Tables) != 0 {
		t.Errorf("an empty database is listed with no tables: %+v", empty)
	}
	byName := map[string]TableInfo{}
	var order []string
	for _, tb := range schemas[0].Tables {
		byName[tb.Name] = tb
		if strings.HasPrefix(tb.Name, "t_list") || tb.Name == "v_list" || tb.Name == "mv_list" {
			order = append(order, tb.Name)
		}
	}
	want := map[string][3]string{ // kind, engine, rows
		"t_list_mt": {"table", "MergeTree", "3"}, "t_list_mem": {"table", "Memory", "0"}, "t_list_log": {"table", "Log", "0"},
		"v_list": {"view", "View", ""}, "mv_list": {"materialized view", "MaterializedView", ""},
	}
	for name, w := range want {
		tb, ok := byName[name]
		if !ok {
			t.Errorf("%s not listed", name)
			continue
		}
		rows := ""
		if tb.EstimatedRows != nil {
			rows = strconv.FormatInt(*tb.EstimatedRows, 10)
		}
		if tb.Kind != w[0] || tb.Engine != w[1] || (w[2] != "" && rows != w[2]) || tb.Schema != testDatabase || tb.QualifiedName != testDatabase+"."+name {
			t.Errorf("%s: %+v (rows %q), want %v", name, tb, rows, w)
		}
	}
	// Tables before views, each group by name.
	if strings.Join(order, ",") != "t_list_log,t_list_mem,t_list_mt,mv_list,v_list" {
		t.Errorf("order: %v", order)
	}
	columns, err := s.ListColumns()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, tc := range columns {
		if tc.Schema == testDatabase && tc.Table == "t_list_mt" {
			found = true
			if strings.Join(tc.Columns, ",") != "id,s" {
				t.Errorf("columns: %v", tc.Columns)
			}
		}
		if tc.Schema == "system" {
			t.Error("system columns listed")
		}
	}
	if !found {
		t.Error("t_list_mt's columns not listed")
	}
}

func names(schemas []SchemaInfo) []string {
	out := make([]string, len(schemas))
	for i, s := range schemas {
		out[i] = s.Name
	}
	return out
}

func find(schemas []SchemaInfo, name string) *SchemaInfo {
	for i := range schemas {
		if schemas[i].Name == name {
			return &schemas[i]
		}
	}
	return nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Every type a column is likely to have, as the grid gets it: the text
// clickhouse-client prints, NULL as nil, and a category per type.
func TestTableDataTypes(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_types (id UInt32, s String, n Nullable(Int32), f Float64, d Date, dt DateTime64(3, 'UTC'), dec Decimal(10,2), b Bool, u UUID, e Enum8('a'=1,'b'=2), arr Array(String), lc LowCardinality(String), m Map(String, UInt8), tup Tuple(a UInt8, b String), fs FixedString(3), ip IPv4, `with space` String, j JSON) ENGINE = MergeTree ORDER BY (id, s)",
		`INSERT INTO t_types VALUES (1, 'one', NULL, 1.5, '2024-01-02', '2024-01-02 03:04:05.678', 12.34, true, '550e8400-e29b-41d4-a716-446655440000', 'a', ['x','y'], 'lc', {'k':1}, (1,'t'), 'abc', '1.2.3.4', 'sp', '{"k": 1}'), (2, 'tab\there\nnl \\ back ''q'' \\N', 7, 2.25, '2024-02-02', '2024-02-02 03:04:05', -0.5, false, '550e8400-e29b-41d4-a716-446655440001', 'b', [], 'lc2', {}, (2,'u'), 'xyz', '10.0.0.1', '', '{"k": "v"}')`,
	)
	page, err := s.TableData(context.Background(), TableQuery{Schema: testDatabase, Table: "t_types", PageSize: 10})
	if err != nil {
		t.Fatal(err)
	}
	if page.ReadOnly != "" || page.Target == nil || strings.Join(page.Target.Key, ",") != "id,s" || page.Target.Kind != "key" || page.Target.Engine != "MergeTree" || page.HasMore {
		t.Fatalf("page: %+v", page)
	}
	wantCols := map[string][3]string{ // type, category, editable
		"id": {"UInt32", "number", "no"}, "s": {"String", "text", "no"}, "n": {"Nullable(Int32)", "number", "yes"},
		"f": {"Float64", "number", "yes"}, "d": {"Date", "time", "yes"}, "dt": {"DateTime64(3, 'UTC')", "time", "yes"},
		"dec": {"Decimal(10, 2)", "number", "yes"}, "b": {"Bool", "bool", "yes"}, "u": {"UUID", "text", "yes"},
		"e": {"Enum8('a' = 1, 'b' = 2)", "text", "yes"}, "arr": {"Array(String)", "other", "yes"}, "lc": {"LowCardinality(String)", "text", "yes"},
		"m": {"Map(String, UInt8)", "other", "yes"}, "tup": {"Tuple(a UInt8, b String)", "other", "yes"}, "fs": {"FixedString(3)", "text", "yes"},
		"ip": {"IPv4", "text", "yes"}, "with space": {"String", "text", "yes"}, "j": {"JSON", "json", "no"},
	}
	for _, c := range page.Columns {
		w, ok := wantCols[c.Name]
		if !ok {
			t.Errorf("unexpected column %s", c.Name)
			continue
		}
		if c.Type != w[0] || c.Category != w[1] || c.Editable != (w[2] == "yes") || c.PrimaryKey != (c.Name == "id" || c.Name == "s") {
			t.Errorf("%s: %+v, want %v", c.Name, c, w)
		}
	}
	if len(page.Columns) != len(wantCols) || len(page.Rows) != 2 || len(page.Keys) != 2 {
		t.Fatalf("%d columns, %d rows, %d keys", len(page.Columns), len(page.Rows), len(page.Keys))
	}
	row := map[string]*string{}
	for i, c := range page.Columns {
		row[c.Name] = page.Rows[0][i]
	}
	wantValues := map[string]string{
		"id": "1", "s": "one", "f": "1.5", "d": "2024-01-02", "dt": "2024-01-02 03:04:05.678", "dec": "12.34", "b": "true",
		"u": "550e8400-e29b-41d4-a716-446655440000", "e": "a", "arr": "['x','y']", "lc": "lc", "m": "{'k':1}", "tup": "(1,'t')",
		"fs": "abc", "ip": "1.2.3.4", "with space": "sp", "j": `{"k":"1"}`,
	}
	for name, want := range wantValues {
		if name == "j" && text(row[name]) == `{"k":1}` {
			continue // newer ClickHouse prints the JSON number as a number, 25.3 as a string
		}
		if row[name] == nil || *row[name] != want {
			t.Errorf("%s: got %v, want %q", name, text(row[name]), want)
		}
	}
	if row["n"] != nil {
		t.Errorf("NULL should be nil, got %q", *row["n"])
	}
	// The second row's string with every escape, read back exactly.
	second := map[string]*string{}
	for i, c := range page.Columns {
		second[c.Name] = page.Rows[1][i]
	}
	if got := text(second["s"]); got != "tab\there\nnl \\ back 'q' \\N" {
		t.Errorf("escaped string: %q", got)
	}
	if text(second["n"]) != "7" || text(second["arr"]) != "[]" || text(second["m"]) != "{}" || text(second["b"]) != "false" {
		t.Errorf("second row: n=%q arr=%q m=%q b=%q", text(second["n"]), text(second["arr"]), text(second["m"]), text(second["b"]))
	}
	// Keys are the id and s of each row.
	if text(page.Keys[0][0]) != "1" || text(page.Keys[0][1]) != "one" || text(page.Keys[1][0]) != "2" {
		t.Errorf("keys: %v", page.Keys)
	}
}

func TestTableDataPagesSortFilters(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_pages (id UInt32, grp String, val Int32, note Nullable(String), flag Bool) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_pages SELECT number + 1, char(65 + number % 3), (number + 1) * 2, if(number % 7 = 0, NULL, concat('note 50%', toString(number))), number % 2 = 0 FROM numbers(250)",
	)
	ctx := context.Background()
	q := TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 100}
	page, err := s.TableData(ctx, q)
	if err != nil || len(page.Rows) != 100 || !page.HasMore || text(page.Rows[0][0]) != "1" || text(page.Rows[99][0]) != "100" {
		t.Fatalf("page 0: %d rows, more %v, %v", len(page.Rows), page.HasMore, err)
	}
	q.Page = 2
	page, err = s.TableData(ctx, q)
	if err != nil || len(page.Rows) != 50 || page.HasMore || text(page.Rows[0][0]) != "201" {
		t.Fatalf("page 2: %d rows, more %v, %v", len(page.Rows), page.HasMore, err)
	}
	q.Page = 5
	if page, err = s.TableData(ctx, q); err != nil || len(page.Rows) != 0 || page.HasMore {
		t.Fatalf("page past the end: %d rows, %v", len(page.Rows), err)
	}
	q.Page, q.SortBy, q.SortDesc = 0, "val", true
	if page, err = s.TableData(ctx, q); err != nil || text(page.Rows[0][0]) != "250" || text(page.Rows[1][0]) != "249" {
		t.Fatalf("sort desc: %v %v", page.Rows[:2], err)
	}
	q.SortBy, q.SortDesc = "grp", false
	if page, err = s.TableData(ctx, q); err != nil || text(page.Rows[0][1]) != "A" || text(page.Rows[99][1]) != "B" {
		t.Fatalf("sort by grp: %v", err)
	}
	q.SortBy = ""
	if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 0}); err == nil || err.Error() != "Invalid page." {
		t.Errorf("page size 0 from the UI: %v", err)
	}

	// Every operator, against what ClickHouse says directly.
	ids := func(where string) string {
		return scalar(t, s, "SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM t_pages WHERE "+where+" ORDER BY id)")
	}
	got := func(filters ...TableFilter) string {
		page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 1000, Filters: filters})
		if err != nil {
			t.Fatalf("%v: %v", filters, err)
		}
		parts := []string{}
		for _, r := range page.Rows {
			parts = append(parts, text(r[0]))
		}
		return strings.Join(parts, ",")
	}
	cases := []struct {
		name    string
		filters []TableFilter
		where   string
	}{
		{"eq", []TableFilter{{"id", "eq", "7"}}, "id = 7"},
		{"neq", []TableFilter{{"grp", "neq", "A"}}, "grp <> 'A'"},
		{"gt", []TableFilter{{"val", "gt", "490"}}, "val > 490"},
		{"gte", []TableFilter{{"val", "gte", "490"}}, "val >= 490"},
		{"lt", []TableFilter{{"id", "lt", "4"}}, "id < 4"},
		{"lte", []TableFilter{{"id", "lte", "4"}}, "id <= 4"},
		{"contains", []TableFilter{{"note", "contains", "NOTE 50%1"}}, "note ILIKE '%note 50\\%1%'"},
		{"contains a number as text", []TableFilter{{"val", "contains", "49"}}, "toString(val) LIKE '%49%'"},
		{"starts", []TableFilter{{"note", "starts", "note 50%2"}}, "note LIKE 'note 50\\%2%'"},
		{"is_null", []TableFilter{{"note", "is_null", ""}}, "note IS NULL"},
		{"is_not_null and gt", []TableFilter{{"note", "is_not_null", ""}, {"id", "gt", "240"}}, "note IS NOT NULL AND id > 240"},
		{"bool eq", []TableFilter{{"flag", "eq", "true"}, {"id", "lte", "10"}}, "flag AND id <= 10"},
		{"nothing matches", []TableFilter{{"id", "eq", "999"}}, "id = 999"},
		{"in", []TableFilter{{"id", "in", " 3, 5 ,7, 999,"}}, "id IN (3, 5, 7, 999)"},
		{"in, one value", []TableFilter{{"id", "in", "7"}}, "id IN (7)"},
		{"in on text, quotes keep a comma", []TableFilter{{"note", "in", `"note 50%1", 'note 50%2', "no, such"`}}, "note IN ('note 50%1', 'note 50%2', 'no, such')"},
		{"not_in", []TableFilter{{"grp", "not_in", "A,C"}}, "grp NOT IN ('A', 'C')"},
		{"not_in leaves NULL out, like <>", []TableFilter{{"note", "not_in", "note 50%1"}}, "note NOT IN ('note 50%1')"},
		{"in on a bool", []TableFilter{{"flag", "in", "true"}, {"id", "lte", "10"}}, "flag IN (true) AND id <= 10"},
		{"in and not_in together", []TableFilter{{"id", "in", "1,2,3,4,5"}, {"grp", "not_in", "B"}}, "id IN (1,2,3,4,5) AND grp NOT IN ('B')"},
		{"in matches nothing", []TableFilter{{"id", "in", "998, 999"}}, "id IN (998, 999)"},
	}
	for _, c := range cases {
		if g, w := got(c.filters...), ids(c.where); g != w {
			t.Errorf("filter %s: got %q, want %q", c.name, g, w)
		}
	}
	// Bad input gets ClickHouse's own error, as a QueryError with its code.
	_, err = s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 10, Filters: []TableFilter{{"id", "gte", "abc"}}})
	var qe *QueryError
	if !errors.As(err, &qe) || qe.number != errCannotParseText || !strings.Contains(qe.Message, "Cannot parse string 'abc' as UInt32") {
		t.Errorf("bad value: %v", err)
	}
	_, err = s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 10, Filters: []TableFilter{{"id", "in", "3, abc"}}})
	if !errors.As(err, &qe) || qe.number != errCannotParseText || !strings.Contains(qe.Message, "Cannot parse string 'abc' as UInt32") {
		t.Errorf("bad value in a list: %v", err)
	}
	if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 10, Filters: []TableFilter{{"id", "in", ", ,"}}}); err == nil || err.Error() != "Give the in filter on id at least one value, separated by commas." {
		t.Errorf("empty list: %v", err)
	}
	if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_pages", PageSize: 10, Filters: []TableFilter{{"nope", "eq", "1"}}}); err == nil || !strings.Contains(err.Error(), "Unknown column") {
		t.Errorf("unknown column: %v", err)
	}
	if _, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_nope", PageSize: 10}); err == nil || !strings.Contains(err.Error(), "was not found") {
		t.Errorf("unknown table: %v", err)
	}
	// Cancelled while reading: the error says so.
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.TableData(cctx, q); err == nil || !strings.Contains(err.Error(), "cancelled") {
		t.Errorf("cancelled: %v", err)
	}
}

func TestReadOnlyReasons(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_ro_base (id UInt32, s String) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_ro_base VALUES (1, 'a'), (2, 'b')",
		"CREATE OR REPLACE VIEW v_ro AS SELECT id, s FROM t_ro_base",
		"CREATE OR REPLACE TABLE t_ro_log (id UInt32, s String) ENGINE = Log",
		"INSERT INTO t_ro_log VALUES (1, 'a')",
		"CREATE OR REPLACE TABLE t_ro_nokey (id UInt32, s String) ENGINE = MergeTree ORDER BY tuple()",
		"INSERT INTO t_ro_nokey VALUES (1, 'a')",
		"CREATE OR REPLACE TABLE t_ro_dup (id UInt32, s String) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_ro_dup VALUES (1, 'a'), (1, 'b'), (2, 'c')",
		"CREATE OR REPLACE TABLE t_ro_mem (id UInt32, s String) ENGINE = Memory",
		"INSERT INTO t_ro_mem VALUES (1, 'a')",
		"CREATE OR REPLACE TABLE t_ro_mat (id UInt32, s String, up String MATERIALIZED upper(s), al String ALIAS concat(s, '!'), dflt String DEFAULT 'd') ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_ro_mat (id, s) VALUES (1, 'a')",
	)
	ctx := context.Background()
	read := func(table string) TablePage {
		page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: table, PageSize: 10})
		if err != nil {
			t.Fatalf("%s: %v", table, err)
		}
		return page
	}
	cases := map[string]string{
		"v_ro":     "a view",
		"t_ro_log": "a Log table: ClickHouse can't change its rows in place",
		"t_ro_dup": "rows repeat: several rows share a sorting key",
	}
	for table, want := range cases {
		page := read(table)
		if page.ReadOnly != want || page.Target != nil || len(page.Keys) != 0 || len(page.Rows) == 0 {
			t.Errorf("%s: read-only %q (target %v, %d keys), want %q", table, page.ReadOnly, page.Target, len(page.Keys), want)
		}
	}
	// No sorting key: rows are matched by every value, unless two are the same.
	if page := read("t_ro_mem"); page.ReadOnly != "" || page.Target == nil || page.Target.Engine != "Memory" || page.Target.Kind != "row" || strings.Join(page.Target.Key, ",") != "id,s" || len(page.Keys) != 1 {
		t.Errorf("Memory is editable by whole row: %+v", page)
	}
	if page := read("t_ro_nokey"); page.ReadOnly != "" || page.Target == nil || page.Target.Kind != "row" || !page.Columns[0].Editable {
		t.Errorf("ORDER BY tuple() is editable by whole row: %+v", page)
	}
	exec(t, s, "INSERT INTO t_ro_nokey VALUES (1, 'a')")
	if page := read("t_ro_nokey"); page.ReadOnly != "rows repeat: no sorting key, and some rows are the same in every column" || page.Target != nil {
		t.Errorf("two whole rows the same: %+v", page)
	}
	page := read("t_ro_mat")
	editable := map[string]bool{}
	for _, c := range page.Columns {
		editable[c.Name] = c.Editable
	}
	if editable["id"] || !editable["s"] || editable["up"] || editable["al"] || !editable["dflt"] || len(page.Columns) != 5 {
		t.Errorf("materialized/alias/default: %v", editable)
	}
	if page.Rows[0][2] == nil || *page.Rows[0][2] != "A" || *page.Rows[0][3] != "a!" || *page.Rows[0][4] != "d" {
		t.Errorf("computed columns show their values: %v", page.Rows[0])
	}
}

func TestSaveRows(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_save (id UInt32, s String, n Nullable(Int32), f Float64, d Date, arr Array(String), j JSON) ENGINE = MergeTree ORDER BY id",
		`INSERT INTO t_save VALUES (1, 'one', 1, 1.5, '2024-01-01', ['a'], '{"k":1}'), (2, 'two', 2, 2.5, '2024-01-02', ['b'], '{"k":2}'), (3, 'three', NULL, 3.5, '2024-01-03', [], '{}')`,
	)
	ctx := context.Background()
	page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_save", PageSize: 10})
	if err != nil || page.Target == nil {
		t.Fatalf("%+v %v", page, err)
	}
	target := *page.Target
	key := func(id string) map[string]*string { return map[string]*string{"id": str(id)} }

	// Text, a number to NULL, a float that ClickHouse writes back shorter, a date, an array.
	saved, err := s.SaveRows(ctx, target, []RowEdit{{
		Key: key("2"), Old: map[string]*string{"s": str("two"), "n": str("2"), "f": str("2.5"), "d": str("2024-01-02"), "arr": str("['b']")},
		Values: map[string]*string{"s": str("TWO"), "n": nil, "f": str("7.50"), "d": str("2025-02-03"), "arr": str("['p','q']")},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) != 1 || text(saved[0].Values["s"]) != "TWO" || saved[0].Values["n"] != nil || text(saved[0].Values["f"]) != "7.5" || text(saved[0].Values["d"]) != "2025-02-03" || text(saved[0].Values["arr"]) != "['p','q']" {
		t.Errorf("saved: %+v", saved)
	}
	if got := table(t, s, "SELECT s, n, f, d, arr FROM t_save WHERE id = 2"); len(got) != 1 || got[0] != "TWO\t\\N\t7.5\t2025-02-03\t['p','q']" {
		t.Errorf("in ClickHouse: %v", got)
	}
	if got := table(t, s, "SELECT s FROM t_save WHERE id <> 2 ORDER BY id"); strings.Join(got, ",") != "one,three" {
		t.Errorf("other rows touched: %v", got)
	}
	// A JSON column can't be updated in place (ClickHouse's rule), but its
	// shown value still guards a save of the row, checked in Go since
	// ClickHouse can't compare JSON.
	jNow := scalar(t, s, "SELECT j FROM t_save WHERE id = 1") // {"k":"1"} on 25.3, {"k":1} on newer ClickHouse
	if _, err := s.SaveRows(ctx, target, []RowEdit{{Key: key("1"), Old: map[string]*string{"j": str(jNow)}, Values: map[string]*string{"j": str(`{}`)}}}); err == nil || !strings.Contains(err.Error(), "j can't be changed: ClickHouse can't update a JSON column in place") {
		t.Errorf("json: %v", err)
	}
	if _, err := s.SaveRows(ctx, target, []RowEdit{{Key: key("1"), Old: map[string]*string{"j": str(`{"k":"2"}`)}, Values: map[string]*string{"s": str("x")}}}); err == nil || !strings.Contains(err.Error(), "changed since you loaded it: j is now '"+jNow+"'") {
		t.Errorf("json old mismatch: %v", err)
	}
	if _, err := s.SaveRows(ctx, target, []RowEdit{{Key: key("1"), Old: map[string]*string{"j": str(jNow)}, Values: map[string]*string{"s": str("one")}}}); err != nil {
		t.Errorf("json old matches: %v", err)
	}

	// Refusals, each leaving the table as it is.
	before := table(t, s, "SELECT * FROM t_save ORDER BY id")
	refusals := []struct {
		name string
		edit RowEdit
		want string
	}{
		{"old value changed", RowEdit{Key: key("1"), Old: map[string]*string{"s": str("not one")}, Values: map[string]*string{"s": str("x")}}, "changed since you loaded it: s is now 'one'"},
		{"old NULL changed", RowEdit{Key: key("1"), Old: map[string]*string{"n": nil}, Values: map[string]*string{"n": str("5")}}, "n is now '1'"},
		{"a key column", RowEdit{Key: key("1"), Old: map[string]*string{"id": str("1")}, Values: map[string]*string{"id": str("9")}}, "in the sorting key"},
		{"NULL where not allowed", RowEdit{Key: key("1"), Old: map[string]*string{"f": str("1.5")}, Values: map[string]*string{"f": nil}}, "f can't be NULL: its type is Float64"},
		{"a column that isn't there", RowEdit{Key: key("1"), Old: map[string]*string{}, Values: map[string]*string{"nope": str("1")}}, "nope isn't a column"},
		{"a row that's gone", RowEdit{Key: key("99"), Old: map[string]*string{}, Values: map[string]*string{"s": str("x")}}, "The row with id = '99' isn't there any more"},
		{"a value of the wrong type", RowEdit{Key: key("1"), Old: map[string]*string{"f": str("1.5")}, Values: map[string]*string{"f": str("abc")}}, "Cannot parse"},
		{"nothing changed", RowEdit{Key: key("1"), Old: map[string]*string{}, Values: map[string]*string{}}, "no changed cells"},
		{"a missing key", RowEdit{Key: map[string]*string{}, Old: map[string]*string{}, Values: map[string]*string{"s": str("x")}}, "key is missing id"},
	}
	for _, r := range refusals {
		_, err := s.SaveRows(ctx, target, []RowEdit{r.edit})
		if err == nil || !strings.Contains(err.Error(), r.want) {
			t.Errorf("%s: got %v, want %q", r.name, err, r.want)
		}
	}
	if after := table(t, s, "SELECT * FROM t_save ORDER BY id"); strings.Join(after, "\n") != strings.Join(before, "\n") {
		t.Errorf("a refused save changed rows:\n%v\n%v", before, after)
	}
	// Rows read over an earlier connection are refused.
	stale := target
	stale.Conn = target.Conn + 1
	if _, err := s.SaveRows(ctx, stale, []RowEdit{{Key: key("1"), Old: map[string]*string{}, Values: map[string]*string{"s": str("x")}}}); err == nil || !strings.Contains(err.Error(), "earlier connection") {
		t.Errorf("stale: %v", err)
	}

	// A key that several rows share: nothing is changed.
	exec(t, s, "INSERT INTO t_save (id, s, f) VALUES (3, 'three again', 0)")
	if _, err := s.SaveRows(ctx, target, []RowEdit{{Key: key("3"), Old: map[string]*string{}, Values: map[string]*string{"s": str("x")}}}); err == nil || !strings.Contains(err.Error(), "Several rows share id = '3'") {
		t.Errorf("shared key: %v", err)
	}
	if got := table(t, s, "SELECT s FROM t_save WHERE id = 3 ORDER BY s"); strings.Join(got, ",") != "three,three again" {
		t.Errorf("shared key rows changed: %v", got)
	}
	exec(t, s, "DELETE FROM t_save WHERE id = 3 AND s = 'three again'")

	// Several rows: the first saved, then one fails in ClickHouse itself: the
	// first stays saved (no transactions) and the error says so.
	_, err = s.SaveRows(ctx, target, []RowEdit{
		{Key: key("1"), Old: map[string]*string{"s": str("one")}, Values: map[string]*string{"s": str("one saved")}},
		{Key: key("2"), Old: map[string]*string{"f": str("7.5")}, Values: map[string]*string{"f": str("not a number")}},
	})
	// ClickHouse's own words for the bad value differ between versions ("Cannot parse…", "Cannot read floating point value…").
	if err == nil || !strings.HasPrefix(err.Error(), "Saved 1 of 2 rows, then the next failed: Cannot ") || !strings.Contains(err.Error(), "ClickHouse has no transactions, so the 1 stay saved") {
		t.Errorf("part way: %v", err)
	}
	if scalar(t, s, "SELECT s FROM t_save WHERE id = 1") != "one saved" || scalar(t, s, "SELECT f FROM t_save WHERE id = 2") != "7.5" {
		t.Error("part way: the first row should be saved, the second not")
	}

	// Two rows in one save, both fine.
	saved, err = s.SaveRows(ctx, target, []RowEdit{
		{Key: key("1"), Old: map[string]*string{"s": str("one saved")}, Values: map[string]*string{"s": str("1")}},
		{Key: key("3"), Old: map[string]*string{"s": str("three")}, Values: map[string]*string{"s": str("3")}},
	})
	if err != nil || len(saved) != 2 || scalar(t, s, "SELECT arrayStringConcat(groupArray(s), ',') FROM (SELECT s FROM t_save ORDER BY id)") != "1,TWO,3" {
		t.Errorf("two rows: %v %+v", err, saved)
	}

	// A Memory table edits through a mutation too.
	exec(t, s, "CREATE OR REPLACE TABLE t_save_mem (id UInt32, s String) ENGINE = Memory", "INSERT INTO t_save_mem VALUES (1, 'a')")
	mem, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_save_mem", PageSize: 10})
	if err != nil || mem.Target == nil {
		t.Fatalf("memory: %+v %v", mem, err)
	}
	if mem.Target.Kind != "row" || strings.Join(mem.Target.Key, ",") != "id,s" {
		t.Fatalf("memory target: %+v", mem.Target)
	}
	memKey := map[string]*string{"id": str("1"), "s": str("a")}
	memSaved, err := s.SaveRows(ctx, *mem.Target, []RowEdit{{Key: memKey, Old: map[string]*string{"s": str("a")}, Values: map[string]*string{"s": str("b")}}})
	if err != nil || scalar(t, s, "SELECT s FROM t_save_mem") != "b" || len(memSaved) != 1 || text(memSaved[0].Key["s"]) != "b" || text(memSaved[0].Key["id"]) != "1" {
		t.Errorf("memory save: %v %+v", err, memSaved)
	}
	// The key is the old row: the same key again finds nothing now.
	if _, err := s.SaveRows(ctx, *mem.Target, []RowEdit{{Key: memKey, Old: map[string]*string{}, Values: map[string]*string{"s": str("c")}}}); err == nil || !strings.Contains(err.Error(), "isn't there any more") {
		t.Errorf("memory stale key: %v", err)
	}
	// A view can't be saved to, even with a made-up target.
	exec(t, s, "CREATE OR REPLACE VIEW v_save AS SELECT id, s FROM t_save")
	view := target
	view.Table = "v_save"
	if _, err := s.SaveRows(ctx, view, []RowEdit{{Key: key("1"), Old: map[string]*string{}, Values: map[string]*string{"s": str("x")}}}); err == nil || !strings.Contains(err.Error(), "read-only: a view") {
		t.Errorf("view: %v", err)
	}
}

func TestDeleteRows(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_del (id UInt32, s String, n Nullable(Int32)) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_del VALUES (1, 'a', 1), (2, 'b', NULL), (3, 'c', 3), (4, 'd', 4), (5, 'e', 5)",
	)
	ctx := context.Background()
	page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_del", PageSize: 10})
	if err != nil || page.Target == nil {
		t.Fatalf("%+v %v", page, err)
	}
	target := *page.Target
	row := func(id, s string, n *string) RowDelete {
		return RowDelete{Key: map[string]*string{"id": str(id)}, Old: map[string]*string{"id": str(id), "s": str(s), "n": n}}
	}
	n, err := s.DeleteRows(ctx, target, []RowDelete{row("2", "b", nil), row("4", "d", str("4"))})
	if err != nil || n != 2 || scalar(t, s, "SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM t_del ORDER BY id)") != "1,3,5" {
		t.Fatalf("delete two: %d %v", n, err)
	}
	// Refusals leave every row.
	for name, c := range map[string]struct {
		rows []RowDelete
		want string
	}{
		"changed since loaded": {[]RowDelete{row("1", "not a", str("1"))}, "changed since you loaded it: s is now 'a'"},
		"gone":                 {[]RowDelete{row("9", "x", nil)}, "isn't there any more"},
		"one of two changed":   {[]RowDelete{row("1", "a", str("1")), row("3", "changed", str("3"))}, "id = '3' changed"},
	} {
		if n, err := s.DeleteRows(ctx, target, c.rows); err == nil || n != 0 || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %d %v", name, n, err)
		}
	}
	if scalar(t, s, "SELECT count() FROM t_del") != "3" {
		t.Error("a refused delete removed rows")
	}
	exec(t, s, "INSERT INTO t_del VALUES (5, 'e again', 5)")
	if _, err := s.DeleteRows(ctx, target, []RowDelete{row("5", "e", str("5"))}); err == nil || !strings.Contains(err.Error(), "Several rows share id = '5'") {
		t.Errorf("shared key: %v", err)
	}
	if scalar(t, s, "SELECT count() FROM t_del WHERE id = 5") != "2" {
		t.Error("shared key delete removed rows")
	}
	// Memory: a mutation does the deleting.
	exec(t, s, "CREATE OR REPLACE TABLE t_del_mem (id UInt32, s String) ENGINE = Memory", "INSERT INTO t_del_mem VALUES (1, 'a'), (2, 'b')")
	mem, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_del_mem", PageSize: 10})
	if err != nil || mem.Target == nil || mem.Target.Kind != "row" {
		t.Fatalf("%+v %v", mem.Target, err)
	}
	if n, err := s.DeleteRows(ctx, *mem.Target, []RowDelete{{Key: map[string]*string{"id": str("2"), "s": str("b")}, Old: map[string]*string{"id": str("2"), "s": str("b")}}}); err != nil || n != 1 || scalar(t, s, "SELECT count() FROM t_del_mem") != "1" {
		t.Errorf("memory delete: %d %v", n, err)
	}
	if n, err := s.DeleteRows(ctx, target, nil); err != nil || n != 0 {
		t.Errorf("nothing to delete: %d %v", n, err)
	}
}

func TestRunQuery(t *testing.T) {
	s := connectForTest(t)
	ctx := context.Background()
	exec(t, s, "DROP TABLE IF EXISTS t_q")

	// Several statements in one session: SET carries over to the next.
	r, err := s.RunQuery(ctx, "tab1", "SET max_threads = 1; SELECT getSetting('max_threads') AS mt;")
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Results) != 2 || r.Results[0].Command != "SET" || len(r.Results[0].Columns) != 0 || r.Results[1].Command != "SELECT" ||
		len(r.Results[1].Rows) != 1 || text(r.Results[1].Rows[0][0]) != "1" || r.Results[1].Columns[0].Name != "mt" || r.Results[1].Columns[0].Type == "" || r.Results[1].Columns[0].Category != "number" || r.Results[1].ReadOnly != "query results" {
		t.Fatalf("two statements: %+v", r.Results)
	}
	if r.RunID == 0 || r.PageSize != pageSize || r.Reconnected {
		t.Errorf("run: %+v", r)
	}
	// SET from an earlier run still holds; USE carries too, and comes back.
	r, err = s.RunQuery(ctx, "tab1", "SELECT getSetting('max_threads')")
	if err != nil || text(r.Results[0].Rows[0][0]) != "1" {
		t.Errorf("SET kept: %v %v", err, r.Results)
	}
	if r, err = s.RunQuery(ctx, "tab1", "USE system; SELECT currentDatabase()"); err != nil || text(r.Results[1].Rows[0][0]) != "system" {
		t.Errorf("USE: %v", err)
	}
	if r, err = s.RunQuery(ctx, "tab1", "SELECT currentDatabase()"); err != nil || text(r.Results[0].Rows[0][0]) != "system" {
		t.Errorf("USE kept: %v", err)
	}
	if _, err = s.RunQuery(ctx, "tab1", "USE "+testDatabase); err != nil {
		t.Fatal(err)
	}

	// DDL and INSERT: command tags, rows written.
	r, err = s.RunQuery(ctx, "tab1", "CREATE TABLE t_q (id UInt32, s String) ENGINE = Memory;\nINSERT INTO t_q VALUES (1, 'a'), (2, 'b');\nSELECT * FROM t_q ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Results) != 3 || r.Results[0].Command != "CREATE TABLE" || r.Results[1].Command != "INSERT 2" || r.Results[2].RowCount != 2 || r.Results[2].StoredRows != 2 {
		t.Errorf("ddl + insert: %+v", r.Results)
	}

	// An error in the second statement: its position counts from the start of the text.
	_, err = s.RunQuery(ctx, "tab1", "SELECT 1;\nSELECT * FROMM t_q")
	var qe *QueryError
	if !errors.As(err, &qe) || qe.number != 62 || qe.Position != 10+16 || !strings.HasPrefix(qe.Message, "Syntax error") {
		t.Errorf("error position: %+v", qe)
	}
	_, err = s.RunQuery(ctx, "tab1", "SELECT * FROM t_nope")
	if !errors.As(err, &qe) || qe.number != 60 || !strings.Contains(qe.Message, "t_nope") {
		t.Errorf("unknown table: %+v", qe)
	}
	if _, err := s.RunQuery(ctx, "tab1", "  \n "); err == nil || err.Error() != "Write a query first." {
		t.Errorf("empty: %v", err)
	}
	// After an error, the next query is fine (and the failed one left no rows).
	if _, err := s.FetchRows("tab1", r.RunID, 2, 0); err == nil {
		t.Error("a failed run should replace the tab's rows")
	}

	// The query names its own FORMAT: the reply as lines of text.
	r, err = s.RunQuery(ctx, "tab1", "SELECT 1 AS a FORMAT JSON")
	if err != nil || len(r.Results) != 1 || len(r.Results[0].Columns) != 1 || r.Results[0].Columns[0].Name != "output" || r.Results[0].RowCount < 5 || text(r.Results[0].Rows[0][0]) != "{" || !strings.Contains(r.Results[0].Note, "FORMAT") {
		t.Errorf("own format: %v %+v", err, r.Results)
	}

	// More rows than are kept: counted, and paged from memory.
	r, err = s.RunQuery(ctx, "tab2", "SELECT number FROM numbers(150000)")
	if err != nil || r.Results[0].RowCount != 150000 || r.Results[0].StoredRows != maxStoredRows || len(r.Results[0].Rows) != pageSize {
		t.Fatalf("big: %v %d %d", err, r.Results[0].RowCount, r.Results[0].StoredRows)
	}
	page, err := s.FetchRows("tab2", r.RunID, 0, 99000)
	if err != nil || len(page.Rows) != 1000 || text(page.Rows[0][0]) != "99000" {
		t.Errorf("fetch: %v %d", err, len(page.Rows))
	}
	if page, err = s.FetchRows("tab2", r.RunID, 0, 100000); err != nil || len(page.Rows) != 0 {
		t.Errorf("fetch past the end: %v %d", err, len(page.Rows))
	}
	if _, err = s.FetchRows("tab2", r.RunID+1, 0, 0); err == nil {
		t.Error("a wrong run id should fail")
	}
	if _, err = s.FetchRows("tab2", r.RunID, 1, 0); err == nil {
		t.Error("a wrong statement should fail")
	}
	s.ForgetRun("tab2")
	if _, err = s.FetchRows("tab2", r.RunID, 0, 0); err == nil {
		t.Error("forgotten rows should be gone")
	}
	// tab1's rows are still there.
	if _, err = s.FetchRows("tab1", r.RunID-1, 0, 0); err != nil {
		t.Errorf("another tab's rows: %v", err)
	}

	// The session expired on the server (idle an hour): a new one, in the
	// connection's database, and the result says so.
	s.mu.Lock()
	s.session, s.sessionUsed = "gone-"+newID(), true
	s.mu.Unlock()
	r, err = s.RunQuery(ctx, "tab1", "SELECT currentDatabase(), getSetting('max_threads')")
	if err != nil || !r.Reconnected || text(r.Results[0].Rows[0][0]) != testDatabase {
		t.Errorf("expired session: %v %+v", err, r)
	}
}

func TestRunQueryCancel(t *testing.T) {
	s := connectForTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	started := time.Now()
	go func() {
		time.Sleep(700 * time.Millisecond)
		cancel()
	}()
	_, err := s.RunQuery(ctx, "slow", "SELECT sum(number) FROM numbers(300000000000)")
	if err == nil || err.Error() != "Query cancelled." || time.Since(started) > 10*time.Second {
		t.Fatalf("cancel: %v after %s", err, time.Since(started))
	}
	// Killed on the server too, not just abandoned.
	gone := false
	for i := 0; i < 50 && !gone; i++ {
		gone = scalar(t, s, "SELECT count() FROM system.processes WHERE query LIKE '%numbers(300000000000)%' AND query NOT LIKE '%system.processes%'") == "0"
		if !gone {
			time.Sleep(100 * time.Millisecond)
		}
	}
	if !gone {
		t.Error("the cancelled query is still running on the server")
	}
	// The session is free again for the next query.
	r, err := s.RunQuery(context.Background(), "slow", "SELECT 2")
	if err != nil || text(r.Results[0].Rows[0][0]) != "2" {
		t.Errorf("after cancel: %v", err)
	}
	// Disconnect while a query runs: it stops, and Disconnect returns.
	done := make(chan error, 1)
	go func() {
		_, err := s.RunQuery(context.Background(), "slow", "SELECT sum(number) FROM numbers(300000000000)")
		done <- err
	}()
	time.Sleep(500 * time.Millisecond)
	s.Disconnect()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "cancelled") {
			t.Errorf("stopped by Disconnect: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the query didn't stop on Disconnect")
	}
}

func TestExport(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_exp (id UInt32, s String, n Nullable(Int32), b Bool) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_exp VALUES (1, 'a,b', 1, true), (2, 'two \"quoted\"', NULL, false), (3, 'c', 3, true)",
	)
	ctx := context.Background()
	dir := t.TempDir()
	path := dir + "/table.csv"
	n, err := s.ExportTable(ctx, TableExport{Schema: testDatabase, Table: "t_exp", SortBy: "id", SortDesc: true, Filters: []TableFilter{{"b", "eq", "true"}}}, path, "csv")
	if err != nil || n != 2 {
		t.Fatalf("csv: %d %v", n, err)
	}
	data, _ := os.ReadFile(path)
	if string(data) != "id,s,n,b\n3,c,3,true\n1,\"a,b\",1,true\n" {
		t.Errorf("csv contents:\n%s", data)
	}
	n, err = s.ExportTable(ctx, TableExport{Schema: testDatabase, Table: "t_exp"}, dir+"/table.xlsx", "xlsx")
	if err != nil || n != 3 {
		t.Errorf("xlsx: %d %v", n, err)
	}
	if _, err := s.ExportTable(ctx, TableExport{Schema: testDatabase, Table: "t_exp"}, dir+"/x.txt", "txt"); err == nil {
		t.Error("an unknown format should fail")
	}
	// A result from memory: NULL as an empty field.
	r, err := s.RunQuery(ctx, "tab", "SELECT id, n FROM t_exp ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	path = dir + "/result.csv"
	if n, err := s.ExportResult(ctx, "tab", r.RunID, 0, path, "csv"); err != nil || n != 3 {
		t.Fatalf("result: %d %v", n, err)
	}
	data, _ = os.ReadFile(path)
	if string(data) != "id,n\n1,1\n2,\n3,3\n" {
		t.Errorf("result csv:\n%s", data)
	}
	// Too big to keep: run again, read-only, and streamed.
	r, err = s.RunQuery(ctx, "tab", "SELECT number FROM numbers(120000)")
	if err != nil {
		t.Fatal(err)
	}
	path = dir + "/big.csv"
	if n, err := s.ExportResult(ctx, "tab", r.RunID, 0, path, "csv"); err != nil || n != 120000 {
		t.Fatalf("big result: %d %v", n, err)
	}
	if info, _ := os.Stat(path); info == nil || info.Size() < 120000*2 {
		t.Error("big csv too small")
	}
	if _, err := s.ExportResult(ctx, "tab", r.RunID+1, 0, dir+"/old.csv", "csv"); err == nil || !strings.Contains(err.Error(), "no longer available") {
		t.Errorf("old run: %v", err)
	}
	if _, err := os.Stat(dir + "/old.csv"); err == nil {
		t.Error("a refused export left a file")
	}
}

func TestDescribeTable(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_desc (d Date, id UInt32, s String DEFAULT 'none' COMMENT 'a name', up String MATERIALIZED upper(s)) ENGINE = MergeTree PARTITION BY toYYYYMM(d) ORDER BY (d, id) PRIMARY KEY d COMMENT 'described'",
		"INSERT INTO t_desc (d, id, s) VALUES ('2024-01-01', 1, 'a'), ('2024-02-01', 2, 'b')",
	)
	d, err := s.DescribeTable(context.Background(), testDatabase, "t_desc")
	if err != nil {
		t.Fatal(err)
	}
	if d.Engine != "MergeTree" || d.Kind != "table" || d.Comment != "described" || d.SortingKey != "d, id" || d.PrimaryKey != "d" || d.PartitionKey != "toYYYYMM(d)" ||
		d.EstimatedRows == nil || *d.EstimatedRows != 2 || d.SizeBytes == nil || *d.SizeBytes <= 0 {
		t.Errorf("facts: %+v", d)
	}
	if !strings.HasPrefix(d.Create, "CREATE TABLE "+testDatabase+".t_desc\n(") || !strings.Contains(d.Create, "ORDER BY (d, id)") {
		t.Errorf("create:\n%s", d.Create)
	}
	if len(d.Columns) != 4 {
		t.Fatalf("columns: %+v", d.Columns)
	}
	if c := d.Columns[0]; c.Name != "d" || !c.InSortingKey || !c.InPrimaryKey || !c.InPartitionKey {
		t.Errorf("d: %+v", c)
	}
	if c := d.Columns[1]; c.Name != "id" || !c.InSortingKey || c.InPrimaryKey || c.InPartitionKey {
		t.Errorf("id: %+v", c)
	}
	if c := d.Columns[2]; c.Name != "s" || c.DefaultKind != "DEFAULT" || c.Default != "'none'" || c.Comment != "a name" || c.InSortingKey {
		t.Errorf("s: %+v", c)
	}
	if c := d.Columns[3]; c.Name != "up" || c.DefaultKind != "MATERIALIZED" || c.Default != "upper(s)" {
		t.Errorf("up: %+v", c)
	}
	if _, err := s.DescribeTable(context.Background(), testDatabase, "t_nope"); err == nil || !strings.Contains(err.Error(), "was not found") {
		t.Errorf("missing: %v", err)
	}
}

func TestSavedConnections(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("AppData", home)
	s := &Service{}
	lists, err := s.SavedConnections()
	if err != nil || len(lists.Saved) != 0 || len(lists.Recent) != 0 {
		t.Fatalf("empty: %+v %v", lists, err)
	}
	cfg := Config{Host: "h", Port: 8443, User: "u", Password: "p", Database: "d", Secure: true}
	if _, err := s.SaveConnection(SavedConnection{Name: "x", Config: Config{Host: "", Port: 1}}); err == nil {
		t.Error("an invalid config should not save")
	}
	// No name (a connect that worked): named after the database and host.
	auto, err := s.SaveConnection(SavedConnection{Name: "  ", Config: cfg})
	if err != nil || auto.ID == "" || auto.Name != "d @ h" {
		t.Fatalf("no name: %+v %v", auto, err)
	}
	if named, _ := s.SaveConnection(SavedConnection{Config: Config{Host: "h2", Port: 1, User: "u2"}}); named.Name != "u2 @ h2" {
		t.Errorf("no database: named after the user: %+v", named)
	}
	// The same target again without an id: the same entry, its name kept, its password updated; not a second one.
	cfg.Password = "p2"
	again, err := s.SaveConnection(SavedConnection{Config: cfg})
	if err != nil || again.ID != auto.ID || again.Name != "d @ h" || again.Config.Password != "p2" {
		t.Errorf("same target: %+v %v", again, err)
	}
	// With a name: renamed.
	saved, err := s.SaveConnection(SavedConnection{Name: " Prod ", Config: cfg})
	if err != nil || saved.ID != auto.ID || saved.Name != "Prod" || !saved.Config.Secure {
		t.Fatalf("save: %+v %v", saved, err)
	}
	saved.Name = "Prod 2"
	if again, err := s.SaveConnection(saved); err != nil || again.ID != saved.ID || again.Name != "Prod 2" {
		t.Errorf("update: %+v %v", again, err)
	}
	// By id with no name: the name stays.
	if again, err := s.SaveConnection(SavedConnection{ID: saved.ID, Config: cfg}); err != nil || again.Name != "Prod 2" {
		t.Errorf("update without a name: %+v %v", again, err)
	}
	if _, err := s.SaveConnection(SavedConnection{ID: "nope", Name: "x", Config: cfg}); err == nil {
		t.Error("updating a missing id should fail")
	}
	lists, _ = s.SavedConnections()
	if len(lists.Saved) != 2 || lists.Saved[0].Name != "Prod 2" || lists.Saved[0].Config.Password != "p2" || lists.Saved[1].Name != "u2 @ h2" {
		t.Errorf("saved: %+v", lists.Saved)
	}
	if err := s.DeleteConnection(lists.Saved[1].ID); err != nil {
		t.Fatal(err)
	}
	s.recordRecent(cfg)
	lists, _ = s.SavedConnections()
	if len(lists.Recent) != 1 || lists.Saved[0].LastUsed == 0 || lists.Recent[0].LastUsed == 0 {
		t.Errorf("recent: %+v", lists)
	}
	if err := s.DeleteConnection(saved.ID); err != nil {
		t.Fatal(err)
	}
	if lists, _ = s.SavedConnections(); len(lists.Saved) != 0 || len(lists.Recent) != 1 {
		t.Errorf("after delete: %+v", lists)
	}
	if defaultName(Config{}) != "clickhouse @ localhost" {
		t.Errorf("defaultName of nothing: %s", defaultName(Config{}))
	}
}
