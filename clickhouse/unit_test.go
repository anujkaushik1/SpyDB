package clickhouse

import (
	"strings"
	"testing"
)

// The pieces that need no server: splitting statements, reading ClickHouse's
// exception text and TabSeparated escaping, naming commands and types.

func TestSplitStatements(t *testing.T) {
	cases := []struct {
		sql  string
		want []string
	}{
		{"SELECT 1", []string{"SELECT 1"}},
		{"SELECT 1;", []string{"SELECT 1"}},
		{"SELECT 1; SELECT 2", []string{"SELECT 1", "SELECT 2"}},
		{"  ;; SELECT 1 ;\n\n SELECT 2;;", []string{"SELECT 1", "SELECT 2"}},
		{"SELECT 'a;b'; SELECT \"c;d\"; SELECT `e;f`", []string{"SELECT 'a;b'", "SELECT \"c;d\"", "SELECT `e;f`"}},
		{`SELECT 'it''s; here'; SELECT 'back\'slash; too'; SELECT 'end\\'; SELECT 3`, []string{`SELECT 'it''s; here'`, `SELECT 'back\'slash; too'`, `SELECT 'end\\'`, "SELECT 3"}},
		{"SELECT 1 -- a; comment\n; SELECT 2 # another; one\n; SELECT /* in; block */ 3", []string{"SELECT 1 -- a; comment", "SELECT 2 # another; one", "SELECT /* in; block */ 3"}},
		{"SELECT 1 /* never closed; ", []string{"SELECT 1 /* never closed;"}},
		{"", nil},
		{" ; ; ", nil},
	}
	for _, c := range cases {
		got := splitStatements(c.sql)
		var texts []string
		for _, s := range got {
			texts = append(texts, s.text)
		}
		if strings.Join(texts, "|") != strings.Join(c.want, "|") {
			t.Errorf("%q: got %q, want %q", c.sql, texts, c.want)
		}
	}
	// Where each statement starts, for error positions.
	got := splitStatements("SELECT 1;\n  SELECT 2")
	if len(got) != 2 || got[0].from != 0 || got[1].from != 12 {
		t.Errorf("offsets: %+v", got)
	}
}

func TestNamesFormat(t *testing.T) {
	yes := []string{"SELECT 1 FORMAT JSON", "select * from t format Pretty ", "SELECT 1\nFORMAT TSVWithNames;"}
	no := []string{"SELECT 1", "SELECT format('{}', 1)", "SELECT 'FORMAT JSON'", "INSERT INTO t FORMAT Values (1)"}
	for _, s := range yes {
		if !namesFormat(strings.TrimSuffix(s, ";")) {
			t.Errorf("%q should name a format", s)
		}
	}
	for _, s := range no {
		if namesFormat(s) {
			t.Errorf("%q shouldn't name a format", s)
		}
	}
}

func TestCommandTag(t *testing.T) {
	cases := []struct {
		sql     string
		written int64
		rows    bool
		want    string
	}{
		{"INSERT INTO t VALUES (1), (2)", 2, false, "INSERT 2"},
		{"insert into t select 1", 1, false, "INSERT 1"},
		{"CREATE TABLE t (id UInt8) ENGINE = Memory", 0, false, "CREATE TABLE"},
		{"create or replace table t (id UInt8)", 0, false, "CREATE"},
		{"DROP TABLE IF EXISTS t", 0, false, "DROP TABLE"},
		{"ALTER TABLE t UPDATE s = 'x' WHERE 1", 0, false, "ALTER TABLE"},
		{"SET max_threads = 2", 0, false, "SET"},
		{"USE probe", 0, false, "USE"},
		{"KILL QUERY WHERE 1", 0, false, "KILL QUERY"},
		{"SELECT 1", 0, true, "SELECT"},
		{"select(1)", 0, true, "SELECT"},
		{"OPTIMIZE TABLE t FINAL", 0, false, "OPTIMIZE TABLE"},
	}
	for _, c := range cases {
		if got := commandTag(c.sql, summary{WrittenRows: c.written}, c.rows); got != c.want {
			t.Errorf("%q: got %q, want %q", c.sql, got, c.want)
		}
	}
}

func TestParseException(t *testing.T) {
	e := parseException("Code: 62. DB::Exception: Syntax error: failed at position 16 (probe): probe.t. Expected alias cannot be here. (SYNTAX_ERROR) (version 25.3.14.14 (official build))")
	if e.number != 62 || e.Code != "62 SYNTAX_ERROR" || e.Position != 16 || !strings.HasPrefix(e.Message, "Syntax error: failed at position 16") || strings.Contains(e.Message, "version") {
		t.Errorf("syntax: %+v", e)
	}
	e = parseException("Code: 6. DB::Exception: Cannot parse string 'abc' as UInt32: syntax error at begin of string. Note: there are toUInt32OrZero and toUInt32OrNull functions, which returns zero/NULL instead of throwing exception.: In scope SELECT id FROM probe.t WHERE id = CAST('abc', 'UInt32'). (CANNOT_PARSE_TEXT) (version 25.3.14.14 (official build))")
	if e.number != 6 || e.Message != "Cannot parse string 'abc' as UInt32: syntax error at begin of string." || !strings.HasPrefix(e.Hint, "Note: there are") || !strings.HasPrefix(e.Detail, "In scope SELECT") {
		t.Errorf("parse text: %+v", e)
	}
	e = parseException("Code: 394. DB::Exception: Query was cancelled. (QUERY_WAS_CANCELLED) (version 25.3.14.14 (official build))")
	if e.Message != "Query cancelled." || e.number != errQueryCancelled {
		t.Errorf("cancelled: %+v", e)
	}
	e = parseException("Code: 516. DB::Exception: nobody: Authentication failed: password is incorrect, or there is no user with such name. (AUTHENTICATION_FAILED) (version 25.3.14.14 (official build))")
	if e.number != errAuthentication || e.Message != "Nobody: Authentication failed: password is incorrect, or there is no user with such name." {
		t.Errorf("auth: %+v", e)
	}
	// The default user's refusal runs over several lines of advice.
	e = parseException("Code: 194. DB::Exception: default: Authentication failed: password is incorrect, or there is no user with such name.\n\nIf you use ClickHouse Cloud, the password can be reset at https://clickhouse.cloud/\n\n. (REQUIRED_PASSWORD) (version 25.3.14.14 (official build))")
	if e.number != errRequiredPassword || e.Code != "194 REQUIRED_PASSWORD" || !strings.HasPrefix(e.Message, "Default: Authentication failed") || strings.Contains(e.Message, "version") {
		t.Errorf("default user: %+v", e)
	}
	// Not an exception at all (a proxy's page, say): the text stays the message.
	e = parseException("502 Bad Gateway")
	if e.Message != "502 Bad Gateway." || e.Code != "" || e.number != 0 {
		t.Errorf("plain: %+v", e)
	}
}

func TestDescribeConnectError(t *testing.T) {
	cfg := Config{Host: "db.example", Port: 8123, Database: "shop"}
	cases := []struct {
		err  error
		want string
	}{
		{&QueryError{number: errAuthentication, Message: "x"}, "didn't accept the user and password"},
		{&QueryError{number: errUnknownDatabase, Message: "x"}, `no database "shop" on db.example:8123`},
		{&QueryError{Message: "Something else."}, "Something else."},
		{errString("dial tcp 127.0.0.1:8123: connect: connection refused"), "Nothing is accepting connections on db.example:8123"},
		{errString("Get \"http://x\": net/http: TLS handshake timeout"), "Timed out"},
		{errString("malformed HTTP response"), "didn't answer like ClickHouse's HTTP port"},
	}
	for _, c := range cases {
		if got := describeConnectError(c.err, cfg); !strings.Contains(got, c.want) {
			t.Errorf("%v: got %q, want it to mention %q", c.err, got, c.want)
		}
	}
	cfg.Secure = true
	if got := describeConnectError(errString("x509: certificate signed by unknown authority"), cfg); !strings.Contains(got, "secure (HTTPS)") {
		t.Errorf("tls: %q", got)
	}
}

type errString string

func (e errString) Error() string { return string(e) }

func TestUnescapeTSV(t *testing.T) {
	cases := map[string]string{
		`plain`:        "plain",
		`tab\there`:    "tab\there",
		`new\nline`:    "new\nline",
		`back\\slash`:  `back\slash`,
		`quote\'s`:     "quote's",
		`\\N`:          `\N`,
		`\x41\x42`:     "AB",
		`\q`:           "q",
		`ends with\`:   `ends with\`,
		`\0\b\f\r\a\v`: "\x00\b\f\r\a\v",
		`['a','b\'c']`: `['a','b'c']`,
		`\xZZ`:         "xZZ",
	}
	for in, want := range cases {
		if got := unescapeTSV(in); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestParseTSV(t *testing.T) {
	body := "id\ts\n" + "UInt32\tNullable(String)\n" + "1\tone\n" + "2\t\\N\n" + "3\ttab\\there\n"
	var r reply
	var rows [][]*string
	if err := parseTSV(strings.NewReader(body), &r, func(row []*string) error { rows = append(rows, row); return nil }); err != nil {
		t.Fatal(err)
	}
	if strings.Join(r.columns, ",") != "id,s" || strings.Join(r.types, ",") != "UInt32,Nullable(String)" || r.rowCount != 3 {
		t.Errorf("header: %+v", r)
	}
	if *rows[0][1] != "one" || rows[1][1] != nil || *rows[2][1] != "tab\there" {
		t.Errorf("rows: %v %v %v", *rows[0][1], rows[1][1], *rows[2][1])
	}
	// An error after rows started: the __exception__ marker, then the text.
	body = "n\nUInt8\n1\n__exception__\nCode: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 25.3.14.14 (official build))\n"
	r = reply{}
	err := parseTSV(strings.NewReader(body), &r, nil)
	if qe, ok := err.(*QueryError); !ok || qe.number != 395 || qe.Message != "Boom." {
		t.Errorf("mid-stream exception: %v", err)
	}
	// A string that happens to be "__exception__" is just a value.
	body = "s\nString\n__exception__\nmore\n"
	r = reply{}
	rows = nil
	if err := parseTSV(strings.NewReader(body), &r, func(row []*string) error { rows = append(rows, row); return nil }); err != nil || len(rows) != 2 || *rows[0][0] != "__exception__" {
		t.Errorf("a value named like the marker: %v %v", err, rows)
	}
	// An error with no rows at all, sent with status 200 by an old proxy, say.
	body = "Code: 60. DB::Exception: Unknown table. (UNKNOWN_TABLE)"
	r = reply{}
	if err := parseTSV(strings.NewReader(body), &r, nil); err == nil || !strings.Contains(err.Error(), "Unknown table") {
		t.Errorf("exception alone: %v", err)
	}
	// Empty: a statement without rows.
	r = reply{}
	if err := parseTSV(strings.NewReader(""), &r, nil); err != nil || len(r.columns) != 0 {
		t.Errorf("empty: %v %+v", err, r)
	}
	// A short row is a broken reply, not silently a row.
	r = reply{}
	if err := parseTSV(strings.NewReader("a\tb\nUInt8\tUInt8\n1\n"), &r, nil); err == nil || !strings.Contains(err.Error(), "1 values for 2 columns") {
		t.Errorf("short row: %v", err)
	}
}

func TestParseSummary(t *testing.T) {
	s := parseSummary(`{"read_rows":"1","read_bytes":"18","written_rows":"3","written_bytes":"18","total_rows_to_read":"0","result_rows":"1","result_bytes":"18","elapsed_ns":"1602291"}`)
	if s.ReadRows != 1 || s.WrittenRows != 3 || s.ResultRows != 1 {
		t.Errorf("%+v", s)
	}
	if s := parseSummary(""); s != (summary{}) {
		t.Errorf("empty: %+v", s)
	}
	if s := parseSummary("not json"); s != (summary{}) {
		t.Errorf("bad: %+v", s)
	}
}

func TestParseArray(t *testing.T) {
	cases := map[string][]string{
		`['a','b']`:        {"a", "b"},
		`[]`:               {},
		`['it\'s','x\\y']`: {"it's", `x\y`},
		`['a,b','c']`:      {"a,b", "c"},
		`nonsense`:         {},
	}
	for in, want := range cases {
		got := parseArray(in)
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestTypes(t *testing.T) {
	categories := map[string]string{
		"UInt32": "number", "Int8": "number", "Float64": "number", "Decimal(10, 2)": "number", "Nullable(Int32)": "number",
		"LowCardinality(Nullable(UInt8))": "number", "Bool": "bool", "Date": "time", "Date32": "time", "DateTime": "time",
		"DateTime64(3, 'UTC')": "time", "String": "text", "FixedString(3)": "text", "UUID": "text", "Enum8('a' = 1)": "text",
		"LowCardinality(String)": "text", "IPv4": "text", "JSON": "json", "Array(String)": "other", "Map(String, UInt8)": "other",
		"Tuple(a UInt8, b String)": "other", "Nullable(Date)": "time",
	}
	for typ, want := range categories {
		if got := categoryOf(typ); got != want {
			t.Errorf("%s: got %s, want %s", typ, got, want)
		}
	}
	if baseType("LowCardinality(Nullable(String))") != "String" || baseType("Array(Nullable(UInt8))") != "Array(Nullable(UInt8))" {
		t.Error("baseType")
	}
	for _, typ := range []string{"JSON", "Nullable(JSON)", "Variant(UInt8, String)", "Dynamic", "AggregateFunction(sum, UInt8)"} {
		if comparable(typ) {
			t.Errorf("%s should not be comparable", typ)
		}
	}
	for _, typ := range []string{"UInt8", "Array(String)", "Map(String, UInt8)", "Tuple(UInt8, String)", "DateTime64(3)"} {
		if !comparable(typ) {
			t.Errorf("%s should be comparable", typ)
		}
	}
	for engine, want := range map[string]string{"MergeTree": "table", "ReplacingMergeTree": "table", "View": "view", "MaterializedView": "materialized view", "Dictionary": "dictionary", "Memory": "table", "Log": "table", "Distributed": "table"} {
		if got := kindOf(engine); got != want {
			t.Errorf("%s: %s", engine, got)
		}
	}
	for engine, want := range map[string]bool{"MergeTree": true, "ReplicatedReplacingMergeTree": true, "SharedMergeTree": true, "Memory": true, "Log": false, "View": false, "Distributed": false, "Buffer": false} {
		if got := mutable(engine); got != want {
			t.Errorf("mutable %s: %v", engine, got)
		}
	}
}

func TestQuoting(t *testing.T) {
	if quoteIdent("plain") != "`plain`" || quoteIdent("a`b") != "`a\\`b`" || quoteIdent(`a\b`) != "`a\\\\b`" {
		t.Error("quoteIdent")
	}
	if quoteTable("d", "t") != "`d`.`t`" {
		t.Error("quoteTable")
	}
	if qualifiedName("db", "t") != "db.t" || qualifiedName("my db", "t-1") != "`my db`.`t-1`" {
		t.Errorf("qualifiedName: %s %s", qualifiedName("db", "t"), qualifiedName("my db", "t-1"))
	}
	if escapeLike(`50%_\`) != `50\%\_\\` {
		t.Errorf("escapeLike: %s", escapeLike(`50%_\`))
	}
}

func TestBuildTableQuery(t *testing.T) {
	columns := []column{
		{TableColumn: TableColumn{Name: "id", Type: "UInt32", PrimaryKey: true}},
		{TableColumn: TableColumn{Name: "name", Type: "Nullable(String)"}},
		{TableColumn: TableColumn{Name: "n", Type: "Int32"}},
	}
	sql, p, err := buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 100, Page: 2, Filters: []TableFilter{
		{Column: "name", Operator: "contains", Value: "50%"},
		{Column: "n", Operator: "gte", Value: "7"},
		{Column: "name", Operator: "is_null"},
	}}, columns, []string{"id"})
	if err != nil {
		t.Fatal(err)
	}
	want := "SELECT `id`, `name`, `n` FROM `db`.`t` WHERE toString(`name`) ILIKE {p0:String} AND `n` >= accurateCast({p1:String}, 'Int32') AND `name` IS NULL ORDER BY `id` LIMIT 101 OFFSET 200"
	if sql != want {
		t.Errorf("got:\n%s\nwant:\n%s", sql, want)
	}
	// The pattern's own escapes (\%) are escaped again for the parameter.
	if p.m["p0"] != `%50\\%%` || p.m["p1"] != "7" {
		t.Errorf("params: %v", p.m)
	}
	sql, _, err = buildTableQuery(TableQuery{Schema: "db", Table: "t", SortBy: "n", SortDesc: true}, columns, []string{"id"})
	if err != nil || sql != "SELECT `id`, `name`, `n` FROM `db`.`t` ORDER BY `n` DESC" {
		t.Errorf("sort, every row: %s %v", sql, err)
	}
	sql, _, err = buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10}, columns, nil)
	if err != nil || sql != "SELECT `id`, `name`, `n` FROM `db`.`t` LIMIT 11 OFFSET 0" {
		t.Errorf("no key: %s %v", sql, err)
	}
	// in and not in: each value of the list typed like equals; quotes keep a comma.
	sql, p, err = buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10, Filters: []TableFilter{
		{Column: "n", Operator: "in", Value: " 1, 2 ,3,"},
		{Column: "name", Operator: "not_in", Value: `"a, b", c`},
	}}, columns, nil)
	if err != nil {
		t.Fatal(err)
	}
	want = "SELECT `id`, `name`, `n` FROM `db`.`t` WHERE `n` IN (accurateCast({p0:String}, 'Int32'), accurateCast({p1:String}, 'Int32'), accurateCast({p2:String}, 'Int32')) AND `name` NOT IN (accurateCast({p3:String}, 'String'), accurateCast({p4:String}, 'String')) LIMIT 11 OFFSET 0"
	if sql != want {
		t.Errorf("in:\n%s\nwant:\n%s", sql, want)
	}
	if p.m["p0"] != "1" || p.m["p1"] != "2" || p.m["p2"] != "3" || p.m["p3"] != "a, b" || p.m["p4"] != "c" || len(p.m) != 5 {
		t.Errorf("in params: %v", p.m)
	}
	if _, _, err := buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10, Filters: []TableFilter{{Column: "n", Operator: "in", Value: " , ,"}}}, columns, nil); err == nil || err.Error() != "Give the in filter on n at least one value, separated by commas." {
		t.Errorf("empty list: %v", err)
	}
	if _, _, err := buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10, Filters: []TableFilter{{Column: "n", Operator: "not_in", Value: ""}}}, columns, nil); err == nil || err.Error() != "Give the not in filter on n at least one value, separated by commas." {
		t.Errorf("empty not in list: %v", err)
	}
	if _, _, err := buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10, Filters: []TableFilter{{Column: "nope", Operator: "eq"}}}, columns, nil); err == nil || !strings.Contains(err.Error(), "Unknown column") {
		t.Errorf("unknown column: %v", err)
	}
	if _, _, err := buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10, Filters: []TableFilter{{Column: "n", Operator: "like"}}}, columns, nil); err == nil || !strings.Contains(err.Error(), "Unknown filter operator") {
		t.Errorf("unknown operator: %v", err)
	}
	if _, _, err := buildTableQuery(TableQuery{Schema: "db", Table: "t", PageSize: 10, SortBy: "nope"}, columns, nil); err == nil || !strings.Contains(err.Error(), "Unknown sort column") {
		t.Errorf("unknown sort: %v", err)
	}
}

func TestTypedValues(t *testing.T) {
	p := &params{}
	if got := typedValue("Array(String)", "['a','b']", p); got != "{p0:Array(String)}" || p.m["p0"] != "['a','b']" {
		t.Errorf("array: %s %v", got, p.m)
	}
	if got := typedValue("Enum8('a' = 1)", "a", p); got != `accurateCast({p1:String}, 'Enum8(\'a\' = 1)')` || p.m["p1"] != "a" {
		t.Errorf("enum: %s %v", got, p.m)
	}
	// The cast is to the type inside Nullable: accurateCast to Nullable(T) gives NULL for a value that doesn't fit.
	if got := typedValue("Nullable(String)", "tab\there\nnew \\ back", p); got != "accurateCast({p2:String}, 'String')" || p.m["p2"] != `tab\there\nnew \\ back` {
		t.Errorf("string escapes: %s %q", got, p.m["p2"])
	}
	if escapeParam(`\N`) != `\\N` || escapeParam("plain") != "plain" || escapeParam("\x00") != `\0` {
		t.Error("escapeParam")
	}
	for typ, want := range map[string]bool{"Array(Int32)": true, "Map(String, UInt8)": true, "Tuple(a UInt8)": true, "JSON": true, "Nullable(Array(String))": true, "String": false, "LowCardinality(String)": false, "Decimal(10, 2)": false, "DateTime64(3)": false} {
		if compound(typ) != want {
			t.Errorf("compound %s: want %v", typ, want)
		}
	}
	if quoteString(`it's \ here`) != `'it\'s \\ here'` {
		t.Errorf("quoteString: %s", quoteString(`it's \ here`))
	}
}

func TestPartWay(t *testing.T) {
	if got := partWay("Saved", 0, 3, errString("the row is gone")).Error(); got != "The row is gone (nothing was saved)." {
		t.Errorf("none: %q", got)
	}
	got := partWay("Deleted", 2, 3, errString("Boom.")).Error()
	if got != "Deleted 2 of 3 rows, then the next failed: Boom. ClickHouse has no transactions, so the 2 stay deleted; reload to see them." {
		t.Errorf("some: %q", got)
	}
}
