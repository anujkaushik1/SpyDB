package clickhouse

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Find a value against SPYDB_CLICKHOUSE, in a database of its own
// (spydb_search_test). Run:
//
//	SPYDB_CLICKHOUSE=http://127.0.0.1:8123 CC=clang go test ./clickhouse/ -count=1 -run 'ValueSearch|CanHold|FitsScale|EngineSkip'
const searchDatabase = "spydb_search_test"

func TestCanHold(t *testing.T) {
	const pan, id = "ABCDE1234F", "8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11"
	cases := []struct {
		typ, value string
		part, want bool
	}{
		{"String", pan, false, true},
		{"Nullable(String)", pan, false, true},
		{"LowCardinality(String)", pan, false, true},
		{"LowCardinality(Nullable(String))", pan, false, true},
		{"FixedString(10)", pan, false, true},
		{"Nullable(FixedString(3))", pan, false, true},
		{"UUID", pan, false, false},
		{"Int32", pan, false, false},
		{"Array(String)", pan, false, false},
		{"Map(String, String)", pan, false, false},
		{"JSON", pan, false, false},
		{"Enum8('a' = 1)", pan, false, false},
		{"UUID", id, false, true},
		{"Nullable(UUID)", id, false, true},
		{"String", id, false, true},
		{"UInt64", id, false, false},
		{"Int8", "42", false, true},
		{"UInt256", "42", false, true},
		{"Nullable(Int64)", "-42", false, true},
		{"Decimal(10, 2)", "42", false, true},
		{"Decimal64(4)", "42", false, true},
		{"Float32", "42", false, true},
		{"UUID", "42", false, false},
		{"Decimal(10, 2)", "3.14", false, true},
		{"Float64", "1e5", false, true},
		{"Int32", "3.14", false, false},
		{"Date", "2026-01-01", false, false},
		{"DateTime64(3)", "42", false, false},
		{"Bool", "1", false, false},
		{"IPv4", "42", false, false},
		{"UUID", "ceea-467f", true, true},
		{"UUID", "ceea-467f", false, false},
		{"UUID", "ABCDX", true, false},
	}
	for _, c := range cases {
		if got := canHold(c.typ, c.value, c.part); got != c.want {
			t.Errorf("canHold(%q, %q, part %v) = %v; want %v", c.typ, c.value, c.part, got, c.want)
		}
	}
}

func TestFitsScale(t *testing.T) {
	for _, c := range []struct {
		typ, value string
		want       bool
	}{
		{"Decimal(10, 2)", "1.55", true},
		{"Decimal(10, 2)", "1.555", false},
		{"Decimal(10, 2)", "1.5500", true},
		{"Decimal(10, 2)", "42", true},
		{"Decimal64(0)", "1.5", false},
		{"Nullable(Decimal(9,1))", "2.25", false},
		{"Decimal(10, 2)", "1e-5", true}, // left to ClickHouse
	} {
		scale, ok := decimalScale(c.typ)
		if !ok {
			t.Errorf("decimalScale(%q): not a Decimal", c.typ)
			continue
		}
		if got := fitsScale(c.value, scale); got != c.want {
			t.Errorf("fitsScale(%q, %s) = %v; want %v", c.value, c.typ, got, c.want)
		}
	}
	if _, ok := decimalScale("Float64"); ok {
		t.Error("Float64 has no scale")
	}
}

func TestEngineSkip(t *testing.T) {
	for engine, want := range map[string]string{
		"MergeTree": "", "ReplicatedReplacingMergeTree": "", "Memory": "", "Log": "", "Distributed": "", "MaterializedView": "",
		"View": "view", "Dictionary": "dictionary", "URL": "outside", "PostgreSQL": "outside",
		"Kafka": "never", "RabbitMQ": "never", "S3Queue": "never", "Executable": "never",
	} {
		reason, never := engineSkip(engine)
		switch {
		case want == "" && reason != "",
			want == "never" && !never,
			want != "" && want != "never" && (never || !strings.Contains(reason, want)):
			t.Errorf("engineSkip(%s) = %q, never %v; want %q", engine, reason, never, want)
		}
	}
}

// searchService is a Service connected to spydb_search_test, made afresh
// with the given tables.
func searchService(t *testing.T, setup ...string) *Service {
	t.Helper()
	cfg := testConfig(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("AppData", home)
	setupCfg := cfg
	setupCfg.Database = ""
	c := newClient(setupCfg)
	for _, sql := range []string{"DROP DATABASE IF EXISTS " + searchDatabase, "CREATE DATABASE " + searchDatabase} {
		if _, err := c.run(t.Context(), request{sql: sql}, nil); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { c.run(context.Background(), request{sql: "DROP DATABASE IF EXISTS " + searchDatabase}, nil) })
	cfg.Database = searchDatabase
	s := &Service{}
	if _, err := s.Connect(cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Disconnect)
	exec(t, s, setup...)
	return s
}

func searchAll(t *testing.T, s *Service, q ValueSearch, force bool) map[string]TableSearch {
	t.Helper()
	targets, err := s.PlanValueSearch(t.Context(), q)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]TableSearch{}
	for _, target := range targets {
		if target.Schema == "system" || strings.EqualFold(target.Schema, "information_schema") {
			t.Errorf("a system database is listed: %s", target.QualifiedName)
		}
		if target.Schema != searchDatabase {
			continue
		}
		r, err := s.SearchTableForValue(t.Context(), q, target.Schema, target.Table, force)
		if err != nil {
			t.Fatalf("%s: %v", target.Table, err)
		}
		out[target.Table] = r
	}
	return out
}

func hits(results map[string]TableSearch) []string {
	var out []string
	for table, r := range results {
		for _, f := range r.Found {
			out = append(out, table+"."+f.Column+" "+strconv.Itoa(f.Count))
		}
	}
	slices.Sort(out)
	return out
}

var searchTables = []string{
	`CREATE TABLE people (id UInt32, pan String, alt LowCardinality(Nullable(String)), code FixedString(10), uid UUID, n Int32, small Int8,
	  big Int64, amount Decimal(10, 2), f Float64, tags Array(String), doc Map(String, String), born Date) ENGINE = MergeTree ORDER BY id`,
	`CREATE TABLE orders (id UInt32, customer_pan Nullable(String), ref String, qty UInt16) ENGINE = MergeTree ORDER BY id`,
	`INSERT INTO people VALUES
	  (1, 'ABCDE1234F', 'ABCDE1234F', 'x', '8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11', 42, 42, 42, 42.00, 42, ['ABCDE1234F'], {'pan': 'ABCDE1234F'}, '2026-01-01'),
	  (2, 'ABCDE1234F', 'other', 'ABCDE1234F', '00000000-0000-0000-0000-000000000000', 7, 1, 99999999999, 3.14, 3.14, [], {}, '2026-01-01'),
	  (3, 'abcde1234f', '50% off', '', '00000000-0000-0000-0000-000000000000', 0, 0, 0, 1.55, 0, [], {}, '2026-01-01')`,
	`INSERT INTO orders VALUES (1, 'ABCDE1234F', '8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11', 42), (2, NULL, '500 units', 1)`,
}

func TestValueSearchPlanClickHouse(t *testing.T) {
	s := searchService(t, searchTables...)
	targets, err := s.PlanValueSearch(t.Context(), ValueSearch{Value: " ABCDE1234F "})
	if err != nil {
		t.Fatal(err)
	}
	columns := map[string]string{}
	for _, target := range targets {
		if target.Schema != searchDatabase {
			continue
		}
		var names []string
		for _, c := range target.Columns {
			names = append(names, c.Name)
		}
		columns[target.Table] = strings.Join(names, ",")
		if target.EstimatedRows == nil {
			t.Errorf("%s: no row count", target.Table)
		}
	}
	if columns["people"] != "pan,alt,code" || columns["orders"] != "customer_pan,ref" || len(columns) != 2 {
		t.Errorf("text columns only: %v", columns)
	}
	targets, _ = s.PlanValueSearch(t.Context(), ValueSearch{Value: "42"})
	for _, target := range targets {
		if target.Schema == searchDatabase && target.Table == "people" {
			var names []string
			for _, c := range target.Columns {
				if c.Indexed {
					names = append(names, c.Name+"*")
				} else {
					names = append(names, c.Name)
				}
			}
			if got := strings.Join(names, ","); got != "id*,pan,alt,code,n,small,big,amount,f" {
				t.Errorf("42: %s", got)
			}
		}
	}
}

func TestValueSearchExactAndPartClickHouse(t *testing.T) {
	s := searchService(t, searchTables...)
	got := hits(searchAll(t, s, ValueSearch{Value: "ABCDE1234F"}, false))
	want := []string{"orders.customer_pan 1", "people.alt 1", "people.code 1", "people.pan 2"}
	if !slices.Equal(got, want) {
		t.Errorf("exact: %v; want %v", got, want)
	}
	got = hits(searchAll(t, s, ValueSearch{Value: "cde12", Part: true}, false))
	want = []string{"orders.customer_pan 1", "people.alt 1", "people.code 1", "people.pan 3"}
	if !slices.Equal(got, want) {
		t.Errorf("part: %v; want %v", got, want)
	}
	if got := hits(searchAll(t, s, ValueSearch{Value: "50%", Part: true}, false)); !slices.Equal(got, []string{"people.alt 1"}) {
		t.Errorf("50%%: %v", got)
	}
	got = hits(searchAll(t, s, ValueSearch{Value: "8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11"}, false))
	if !slices.Equal(got, []string{"orders.ref 1", "people.uid 1"}) {
		t.Errorf("uuid: %v", got)
	}
	got = hits(searchAll(t, s, ValueSearch{Value: "42"}, false))
	if !slices.Equal(got, []string{"orders.qty 1", "people.amount 1", "people.big 1", "people.f 1", "people.n 1", "people.small 1"}) {
		t.Errorf("42: %v", got)
	}
	got = hits(searchAll(t, s, ValueSearch{Value: "3.14"}, false))
	if !slices.Equal(got, []string{"people.amount 1", "people.f 1"}) {
		t.Errorf("3.14: %v", got)
	}
}

// A value that a column's type can't hold leaves that column out: 300 is
// no Int8, 1.555 no Decimal(10, 2) (a cast would make it 1.55), and an
// 11-letter text no FixedString(10).
func TestValueSearchInvalidForColumnClickHouse(t *testing.T) {
	s := searchService(t, searchTables...)
	people := searchAll(t, s, ValueSearch{Value: "300"}, false)["people"]
	if !slices.Contains(people.Invalid, "small") || slices.Contains(people.Invalid, "n") || people.Error != "" {
		t.Errorf("300: %+v", people)
	}
	people = searchAll(t, s, ValueSearch{Value: "1.555"}, false)["people"]
	if !slices.Contains(people.Invalid, "amount") || len(people.Found) != 0 {
		t.Errorf("1.555: %+v", people)
	}
	people = searchAll(t, s, ValueSearch{Value: "1.55"}, false)["people"]
	if len(people.Found) != 1 || people.Found[0].Column != "amount" {
		t.Errorf("1.55: %+v", people)
	}
	people = searchAll(t, s, ValueSearch{Value: "ABCDE1234FG"}, false)["people"]
	if !slices.Equal(people.Invalid, []string{"code"}) || !slices.Equal(people.Searched, []string{"pan", "alt"}) {
		t.Errorf("11 letters: %+v", people)
	}
}

func TestValueSearchCountCappedClickHouse(t *testing.T) {
	s := searchService(t, `CREATE TABLE many (id UInt32, v String) ENGINE = MergeTree ORDER BY id`,
		`INSERT INTO many SELECT number, 'SAME' FROM numbers(1500)`)
	r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "SAME"}, searchDatabase, "many", false)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Found) != 1 || r.Found[0].Count != 1001 || !r.Found[0].Capped {
		t.Errorf("1500 rows should count as 1001, capped: %+v", r)
	}
}

// Above the row limit: only the primary key's columns and those with a
// data skipping index are searched, until Search anyway.
func TestValueSearchBigTableClickHouse(t *testing.T) {
	s := searchService(t,
		`CREATE TABLE big (key_pan String, indexed_pan String, plain_pan String, INDEX ix indexed_pan TYPE bloom_filter GRANULARITY 1)
		 ENGINE = MergeTree ORDER BY key_pan`,
		`INSERT INTO big SELECT concat('P', toString(number)), concat('P', toString(number)), concat('P', toString(number)) FROM numbers(50)`)
	q := ValueSearch{Value: "P7", RowLimit: 10}
	r, err := s.SearchTableForValue(t.Context(), q, searchDatabase, "big", false)
	if err != nil {
		t.Fatal(err)
	}
	if r.EstimatedRows == nil || *r.EstimatedRows != 50 || !slices.Equal(r.Searched, []string{"key_pan", "indexed_pan"}) || !slices.Equal(r.Unindexed, []string{"plain_pan"}) || len(r.Found) != 2 {
		t.Errorf("over the limit: %+v", r)
	}
	r, _ = s.SearchTableForValue(t.Context(), q, searchDatabase, "big", true)
	if len(r.Searched) != 3 || len(r.Unindexed) != 0 || len(r.Found) != 3 {
		t.Errorf("Search anyway: %+v", r)
	}
	// A part match: the key's order and a bloom filter don't help '%…%'.
	r, _ = s.SearchTableForValue(t.Context(), ValueSearch{Value: "P7", RowLimit: 10, Part: true}, searchDatabase, "big", false)
	if len(r.Searched) != 0 || len(r.Unindexed) != 3 {
		t.Errorf("part over the limit: %+v", r)
	}
}

// A view, a table whose rows are elsewhere, and a Kafka table (reading it
// takes its messages: never searched, Search anyway or not).
func TestValueSearchSkippedEnginesClickHouse(t *testing.T) {
	s := searchService(t, searchTables[0], searchTables[2],
		`CREATE VIEW pans AS SELECT pan FROM people`,
		`CREATE TABLE remote (pan String) ENGINE = URL('http://127.0.0.1:1/pans.csv', CSV)`,
		`CREATE TABLE queue (pan String) ENGINE = Kafka SETTINGS kafka_broker_list = '127.0.0.1:1', kafka_topic_list = 'pans', kafka_group_name = 'spydb', kafka_format = 'CSV'`)
	results := searchAll(t, s, ValueSearch{Value: "ABCDE1234F"}, false)
	for table, want := range map[string]string{"pans": "a view", "remote": "outside ClickHouse", "queue": "takes its messages"} {
		if r := results[table]; !strings.Contains(r.Skipped, want) || len(r.Searched) != 0 {
			t.Errorf("%s: %+v", table, r)
		}
	}
	r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F"}, searchDatabase, "pans", true)
	if err != nil || len(r.Found) != 1 || r.Found[0].Count != 2 {
		t.Errorf("a view, searched anyway: %+v, %v", r, err)
	}
	r, _ = s.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F"}, searchDatabase, "queue", true)
	if !r.Never || len(r.Searched) != 0 {
		t.Errorf("Kafka, searched anyway: %+v", r)
	}
}

// A query that takes longer than the time limit stops that table only.
func TestValueSearchTimeoutClickHouse(t *testing.T) {
	s := searchService(t, append(searchTables, `CREATE VIEW endless AS SELECT toString(number) AS s, toString(number) AS t FROM system.numbers`)...)
	began := time.Now()
	r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F", TimeoutMs: 400}, searchDatabase, "endless", true)
	if err != nil {
		t.Fatal(err)
	}
	if r.TimedOut != "s" || !slices.Equal(r.NotReached, []string{"t"}) || time.Since(began) > 3*time.Second {
		t.Errorf("timed out: %+v after %v", r, time.Since(began))
	}
	r, err = s.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F", TimeoutMs: 400}, searchDatabase, "people", false)
	if err != nil || len(r.Found) != 3 {
		t.Errorf("the next table: %+v, %v", r, err)
	}
}

// Stop: a cancelled search returns at once, and ClickHouse kills the query.
func TestValueSearchCancelClickHouse(t *testing.T) {
	s := searchService(t, `CREATE VIEW endless AS SELECT toString(number) AS s FROM system.numbers`)
	running := func() string {
		got := table(t, s, `SELECT count() FROM system.processes WHERE query LIKE '%endless%' AND query NOT LIKE '%system.processes%'`)
		return strings.Join(got, "")
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, err := s.SearchTableForValue(ctx, ValueSearch{Value: "ABCDE1234F", TimeoutMs: 60_000}, searchDatabase, "endless", true)
		done <- err
	}()
	seen := false
	for range 20 {
		time.Sleep(100 * time.Millisecond)
		if running() == "1" {
			seen = true
			break
		}
	}
	if !seen {
		t.Fatal("the search query doesn't show in system.processes")
	}
	began := time.Now()
	cancel()
	if err := <-done; err == nil {
		t.Fatal("a cancelled search should fail")
	}
	if time.Since(began) > 2*time.Second {
		t.Errorf("cancel took %v", time.Since(began))
	}
	stopped := false
	for range 30 {
		if running() == "0" {
			stopped = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !stopped {
		t.Error("the query still runs on the server")
	}
}

// Every search query runs with readonly=1: a write through the same path is refused.
func TestValueSearchReadOnlyClickHouse(t *testing.T) {
	s := searchService(t, searchTables...)
	c, _ := s.connected()
	_, err := s.runSearch(t.Context(), c, request{sql: "INSERT INTO people (id, pan) VALUES (9, 'WRITTEN')"}, time.Second)
	var qe *QueryError
	if !errors.As(err, &qe) || qe.number != errReadonly {
		t.Errorf("a write should be refused as read-only: %v", err)
	}
	if got := table(t, s, `SELECT count() FROM people WHERE id = 9`); strings.Join(got, "") != "0" {
		t.Errorf("a row was written: %v", got)
	}
}

// A user whose profile is read-only (readonly = 1) can't set
// max_execution_time: the search runs without its settings, and SpyDB
// stops a query itself (KILL QUERY) a second after the time limit. To
// kill its own query, the user must be able to read system.processes.
func TestValueSearchReadOnlyUserClickHouse(t *testing.T) {
	s := searchService(t, append(searchTables, `CREATE VIEW endless AS SELECT toString(number) AS s FROM system.numbers`)...)
	c, _ := s.connected()
	for _, sql := range []string{"DROP USER IF EXISTS spydb_search_ro", "CREATE USER spydb_search_ro IDENTIFIED WITH no_password SETTINGS readonly = 1",
		"GRANT SELECT ON " + searchDatabase + ".* TO spydb_search_ro", "GRANT SELECT ON system.numbers TO spydb_search_ro",
		"GRANT SELECT ON system.processes TO spydb_search_ro"} {
		if _, err := c.run(t.Context(), request{sql: sql}, nil); err != nil {
			t.Skipf("this server can't make a read-only user: %v", err)
		}
	}
	t.Cleanup(func() {
		// A query the user couldn't stop must not stay behind for the next test.
		c.run(context.Background(), request{sql: "KILL QUERY WHERE user = 'spydb_search_ro' SYNC"}, nil)
		c.run(context.Background(), request{sql: "DROP USER IF EXISTS spydb_search_ro"}, nil)
	})
	cfg := testConfig(t)
	cfg.User, cfg.Password, cfg.Database = "spydb_search_ro", "", searchDatabase
	ro := &Service{}
	if _, err := ro.Connect(cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ro.Disconnect)
	r, err := ro.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F"}, searchDatabase, "people", false)
	if err != nil || len(r.Found) != 3 || r.Error != "" {
		t.Errorf("a read-only user's search: %+v, %v", r, err)
	}
	began := time.Now()
	r, err = ro.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F", TimeoutMs: 300}, searchDatabase, "endless", true)
	if err != nil || r.TimedOut != "s" || time.Since(began) > 4*time.Second {
		t.Errorf("a read-only user's slow query: %+v, %v after %v", r, err, time.Since(began))
	}
	stopped := false
	for range 30 {
		if strings.Join(table(t, s, `SELECT count() FROM system.processes WHERE query LIKE '%endless%' AND query NOT LIKE '%system.processes%'`), "") == "0" {
			stopped = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !stopped {
		t.Error("the read-only user's query still runs on the server")
	}
}

func TestValueSearchNotConnectedClickHouse(t *testing.T) {
	s := &Service{}
	if _, err := s.PlanValueSearch(t.Context(), ValueSearch{Value: "x"}); err == nil {
		t.Error("plan: expected an error when not connected")
	}
	if _, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "x"}, "default", "t", false); err == nil {
		t.Error("search: expected an error when not connected")
	}
}
