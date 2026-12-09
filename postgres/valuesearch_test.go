package postgres

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Find a value against SPYDB_TEST_DATABASE, in a schema of its own
// (spydb_search_test), so other tests' schemas don't get in the way. Run:
//
//	SPYDB_TEST_DATABASE=anuj CC=clang go test ./postgres/ -count=1 -run 'ValueSearch|CanHold'
const searchSchema = "spydb_search_test"

func searchFixture(t *testing.T, setup ...string) *DBService {
	t.Helper()
	s := connectForTest(t)
	exec(t, s, "DROP SCHEMA IF EXISTS "+searchSchema+" CASCADE", "CREATE SCHEMA "+searchSchema)
	t.Cleanup(func() { s.pool.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+searchSchema+" CASCADE") })
	exec(t, s, setup...)
	return s
}

func TestCanHold(t *testing.T) {
	const pan, id = "ABCDE1234F", "8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11"
	cases := []struct {
		typname, value string
		part, want     bool
	}{
		{"text", pan, false, true},
		{"varchar", pan, false, true},
		{"bpchar", pan, false, true},
		{"citext", pan, false, true},
		{"name", pan, false, true},
		{"uuid", pan, false, false},
		{"int4", pan, false, false},
		{"jsonb", pan, false, false},
		{"_text", pan, false, false}, // an array
		{"bytea", pan, false, false},
		{"uuid", id, false, true},
		{"text", id, false, true},
		{"int8", id, false, false},
		{"int2", "42", false, true},
		{"int4", "-42", false, true},
		{"int8", "42", false, true},
		{"numeric", "42", false, true},
		{"float8", "42", false, true},
		{"text", "42", false, true},
		{"uuid", "42", false, false},
		{"numeric", "3.14", false, true},
		{"float4", "1e5", false, true},
		{"int4", "3.14", false, false},
		{"date", "2026-01-01", false, false},
		{"timestamptz", "42", false, false},
		{"bool", "true", false, false},
		// A part match of hex digits can be part of a uuid's text; other text can't.
		{"uuid", "ceea-467f", true, true},
		{"uuid", "ceea-467f", false, false},
		{"uuid", "ABCDE", true, true},
		{"uuid", "ABCDX", true, false},
	}
	for _, c := range cases {
		if got := canHold(c.typname, c.value, c.part); got != c.want {
			t.Errorf("canHold(%q, %q, part %v) = %v; want %v", c.typname, c.value, c.part, got, c.want)
		}
	}
}

// searchAll is every table of the test schema searched for q (force for
// all of them), as the frontend does: the plan, then one call per table.
func searchAll(t *testing.T, s *DBService, q ValueSearch, force bool) map[string]TableSearch {
	t.Helper()
	targets, err := s.PlanValueSearch(t.Context(), q)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]TableSearch{}
	for _, target := range targets {
		if target.Schema != searchSchema {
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

// hits is every table.column the value was found in, with its count: "people.pan 2".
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

const searchTables = `
CREATE DOMAIN ` + searchSchema + `.pan_code AS text;
CREATE TABLE ` + searchSchema + `.people (
  id int PRIMARY KEY, pan text, alt varchar(20), code char(12), uid uuid, n int4, big int8,
  amount numeric(10,2), f float8, tags text[], doc jsonb, raw bytea, born date);
CREATE TABLE ` + searchSchema + `.orders (id int PRIMARY KEY, customer_pan ` + searchSchema + `.pan_code, ref text, qty int2);
INSERT INTO ` + searchSchema + `.people VALUES
  (1, 'ABCDE1234F', 'ABCDE1234F', 'x', '8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11', 42, 42, 42.00, 42, '{ABCDE1234F}', '{"pan": "ABCDE1234F"}', 'ABCDE1234F', '2026-01-01'),
  (2, 'ABCDE1234F', 'other', 'ABCDE1234F', NULL, 7, 99999999999, 3.14, 3.14, NULL, NULL, NULL, NULL),
  (3, 'abcde1234f', '50% off', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO ` + searchSchema + `.orders VALUES
  (1, 'ABCDE1234F', '8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11', 42),
  (2, 'ZZZZZ9999Z', '500 units', 1);
ANALYZE ` + searchSchema + `.people; ANALYZE ` + searchSchema + `.orders;`

func TestValueSearchPlan(t *testing.T) {
	s := searchFixture(t, searchTables, `CREATE INDEX ON `+searchSchema+`.people (alt, id)`, `CREATE INDEX ON `+searchSchema+`.people (id, pan)`)
	targets, err := s.PlanValueSearch(t.Context(), ValueSearch{Value: " ABCDE1234F "})
	if err != nil {
		t.Fatal(err)
	}
	columns := map[string]string{}
	for _, target := range targets {
		if target.Schema == "pg_catalog" || target.Schema == "information_schema" {
			t.Errorf("a system schema is listed: %s", target.QualifiedName)
		}
		if target.Schema != searchSchema {
			continue
		}
		var names []string
		for _, c := range target.Columns {
			name := c.Name
			if c.Indexed {
				name += "*"
			}
			names = append(names, name)
		}
		columns[target.Table] = strings.Join(names, ",")
		if target.EstimatedRows == nil || *target.EstimatedRows < 2 {
			t.Errorf("%s: estimated rows %v", target.Table, target.EstimatedRows)
		}
	}
	// Text columns only (the domain's base type is text); * = an index starts with it (pan's index starts with id).
	want := map[string]string{"people": "pan,alt*,code", "orders": "customer_pan,ref"}
	if len(columns) != len(want) || columns["people"] != want["people"] || columns["orders"] != want["orders"] {
		t.Errorf("got %v; want %v", columns, want)
	}

	// An integer: integer, numeric, float and text columns; a UUID: uuid and text columns.
	targets, _ = s.PlanValueSearch(t.Context(), ValueSearch{Value: "42"})
	for _, target := range targets {
		if target.Table == "people" && target.Schema == searchSchema {
			var names []string
			for _, c := range target.Columns {
				names = append(names, c.Name)
			}
			if got := strings.Join(names, ","); got != "id,pan,alt,code,n,big,amount,f" {
				t.Errorf("42: people's columns %s", got)
			}
		}
	}
	if _, err := s.PlanValueSearch(t.Context(), ValueSearch{Value: "   "}); err == nil {
		t.Error("an empty value should be refused")
	}
}

func TestValueSearchExactAndPart(t *testing.T) {
	s := searchFixture(t, searchTables)

	got := hits(searchAll(t, s, ValueSearch{Value: "ABCDE1234F"}, false))
	// Exact: case and all (code is char(12): its padding doesn't count); not the array, the json or the bytes.
	want := []string{"orders.customer_pan 1", "people.alt 1", "people.code 1", "people.pan 2"}
	if !slices.Equal(got, want) {
		t.Errorf("exact: %v; want %v", got, want)
	}

	// Part, any case: pan of row 3 too, and "50% off" is not found by "CDE".
	got = hits(searchAll(t, s, ValueSearch{Value: "cde12", Part: true}, false))
	want = []string{"orders.customer_pan 1", "people.alt 1", "people.code 1", "people.pan 3"}
	if !slices.Equal(got, want) {
		t.Errorf("part: %v; want %v", got, want)
	}
	// % and _ in a part match are the characters themselves.
	if got := hits(searchAll(t, s, ValueSearch{Value: "50%", Part: true}, false)); !slices.Equal(got, []string{"people.alt 1"}) {
		t.Errorf("50%%: %v", got)
	}
	if got := hits(searchAll(t, s, ValueSearch{Value: "5_", Part: true}, false)); len(got) != 0 {
		t.Errorf("5_ should match nothing: %v", got)
	}

	// A UUID: the uuid column and the text column that holds it.
	got = hits(searchAll(t, s, ValueSearch{Value: "8F14E45F-CEEA-467F-A0E6-2C9B5C1A3F11"}, false))
	if !slices.Equal(got, []string{"people.uid 1"}) {
		t.Errorf("uuid (upper case: the uuid column only, text is exact): %v", got)
	}
	got = hits(searchAll(t, s, ValueSearch{Value: "8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11"}, false))
	if !slices.Equal(got, []string{"orders.ref 1", "people.uid 1"}) {
		t.Errorf("uuid: %v", got)
	}

	// An integer: every number column that holds it, as a number.
	got = hits(searchAll(t, s, ValueSearch{Value: "42"}, false))
	if !slices.Equal(got, []string{"orders.qty 1", "people.amount 1", "people.big 1", "people.f 1", "people.n 1"}) {
		t.Errorf("42: %v", got)
	}
	// A decimal: numeric and float columns.
	got = hits(searchAll(t, s, ValueSearch{Value: "3.14"}, false))
	if !slices.Equal(got, []string{"people.amount 1", "people.f 1"}) {
		t.Errorf("3.14: %v", got)
	}
}

// A value that doesn't parse as a column's type leaves that column out,
// and the other columns are still searched.
func TestValueSearchInvalidForColumn(t *testing.T) {
	s := searchFixture(t, searchTables)
	results := searchAll(t, s, ValueSearch{Value: "99999999999"}, false)
	people := results["people"]
	if !slices.Contains(people.Invalid, "n") || !slices.Contains(people.Invalid, "id") {
		t.Errorf("int4 columns should be left out as invalid: %+v", people)
	}
	if people.Error != "" || people.TimedOut != "" {
		t.Errorf("no error expected: %+v", people)
	}
	if got := hits(results); !slices.Equal(got, []string{"people.big 1"}) {
		t.Errorf("99999999999: %v", got)
	}
	if !slices.Contains(results["orders"].Invalid, "qty") {
		t.Errorf("int2 qty should be invalid: %+v", results["orders"])
	}
}

func TestValueSearchCountCapped(t *testing.T) {
	s := searchFixture(t,
		`CREATE TABLE `+searchSchema+`.many (id int, v text)`,
		`INSERT INTO `+searchSchema+`.many SELECT i, 'SAME' FROM generate_series(1, 1500) i`,
		`ANALYZE `+searchSchema+`.many`)
	r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "SAME"}, searchSchema, "many", false)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Found) != 1 || r.Found[0].Count != 1001 || !r.Found[0].Capped {
		t.Errorf("1500 rows should count as 1001, capped: %+v", r.Found)
	}
}

// Above the row limit only indexed columns are searched; Search anyway
// (force) searches the others too.
func TestValueSearchBigTable(t *testing.T) {
	s := searchFixture(t,
		`CREATE TABLE `+searchSchema+`.big (id int PRIMARY KEY, indexed_pan text, plain_pan text)`,
		`CREATE INDEX ON `+searchSchema+`.big (indexed_pan)`,
		`INSERT INTO `+searchSchema+`.big SELECT i, 'P' || i, 'P' || i FROM generate_series(1, 50) i`,
		`ANALYZE `+searchSchema+`.big`)
	q := ValueSearch{Value: "P7", RowLimit: 10}
	r, err := s.SearchTableForValue(t.Context(), q, searchSchema, "big", false)
	if err != nil {
		t.Fatal(err)
	}
	if r.EstimatedRows == nil || *r.EstimatedRows != 50 {
		t.Errorf("estimated rows %v; want 50", r.EstimatedRows)
	}
	if !slices.Equal(r.Searched, []string{"indexed_pan"}) || !slices.Equal(r.Unindexed, []string{"plain_pan"}) || len(r.Found) != 1 || r.Found[0].Column != "indexed_pan" {
		t.Errorf("over the limit: %+v", r)
	}
	r, err = s.SearchTableForValue(t.Context(), q, searchSchema, "big", true)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(r.Searched, []string{"indexed_pan", "plain_pan"}) || len(r.Unindexed) != 0 || len(r.Found) != 2 {
		t.Errorf("Search anyway: %+v", r)
	}
	// Under the limit: every column.
	r, _ = s.SearchTableForValue(t.Context(), ValueSearch{Value: "P7", RowLimit: 100}, searchSchema, "big", false)
	if len(r.Found) != 2 {
		t.Errorf("under the limit: %+v", r)
	}
	// A part match: a btree index doesn't help ILIKE '%…%', so above the limit nothing is searched.
	r, _ = s.SearchTableForValue(t.Context(), ValueSearch{Value: "P7", RowLimit: 10, Part: true}, searchSchema, "big", false)
	if len(r.Searched) != 0 || len(r.Unindexed) != 2 {
		t.Errorf("part over the limit: %+v", r)
	}
}

// A partitioned table is one table: its rows are its partitions' rows.
func TestValueSearchPartitioned(t *testing.T) {
	s := searchFixture(t,
		`CREATE TABLE `+searchSchema+`.events (id int, at date, pan text) PARTITION BY RANGE (at)`,
		`CREATE TABLE `+searchSchema+`.events_a PARTITION OF `+searchSchema+`.events FOR VALUES FROM ('2026-01-01') TO ('2026-07-01')`,
		`CREATE TABLE `+searchSchema+`.events_b PARTITION OF `+searchSchema+`.events FOR VALUES FROM ('2026-07-01') TO ('2027-01-01')`,
		`INSERT INTO `+searchSchema+`.events SELECT i, '2026-01-01'::date + i, 'Q' || (i % 5) FROM generate_series(1, 300) i`,
		`ANALYZE `+searchSchema+`.events`)
	results := searchAll(t, s, ValueSearch{Value: "Q3"}, false)
	if _, ok := results["events_a"]; ok {
		t.Error("a partition is listed on its own")
	}
	ev := results["events"]
	if ev.EstimatedRows == nil || *ev.EstimatedRows != 300 || len(ev.Found) != 1 || ev.Found[0].Count != 60 {
		t.Errorf("events: %+v (rows %v)", ev, ev.EstimatedRows)
	}
}

// A query that takes longer than the time limit stops that table, which
// says so; the next table is searched as usual.
func TestValueSearchTimeout(t *testing.T) {
	s := searchFixture(t, searchTables,
		`CREATE VIEW `+searchSchema+`.slow AS SELECT p.pan, p.alt FROM `+searchSchema+`.people p CROSS JOIN pg_sleep(2)`)
	q := ValueSearch{Value: "ABCDE1234F", TimeoutMs: 300}
	r, err := s.SearchTableForValue(t.Context(), q, searchSchema, "slow", false)
	if err != nil || r.Skipped == "" {
		t.Fatalf("a view is not searched unless asked: %+v, %v", r, err)
	}
	began := time.Now()
	r, err = s.SearchTableForValue(t.Context(), q, searchSchema, "slow", true)
	if err != nil {
		t.Fatal(err)
	}
	if r.TimedOut != "pan" || !slices.Equal(r.NotReached, []string{"alt"}) || r.TimeLimitMs != 300 || time.Since(began) > 1500*time.Millisecond {
		t.Errorf("timed out: %+v after %v", r, time.Since(began))
	}
	r, err = s.SearchTableForValue(t.Context(), q, searchSchema, "people", false)
	if err != nil || len(r.Found) != 3 || r.TimedOut != "" {
		t.Errorf("the next table: %+v, %v", r, err)
	}
}

// Stop: a cancelled search returns at once, and Postgres stops the query.
func TestValueSearchCancel(t *testing.T) {
	s := searchFixture(t, searchTables,
		`CREATE VIEW `+searchSchema+`.sleepy AS SELECT p.pan FROM `+searchSchema+`.people p CROSS JOIN pg_sleep(30)`)
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(400*time.Millisecond, cancel)
	began := time.Now()
	_, err := s.SearchTableForValue(ctx, ValueSearch{Value: "ABCDE1234F", TimeoutMs: 60_000}, searchSchema, "sleepy", true)
	if err == nil {
		t.Fatal("a cancelled search should fail")
	}
	if time.Since(began) > 3*time.Second {
		t.Errorf("cancel took %v", time.Since(began))
	}
	time.Sleep(300 * time.Millisecond)
	running := table(t, s, `SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%"sleepy"%' AND pid <> pg_backend_pid()`)
	if len(running) != 1 || running[0] != "0" {
		t.Errorf("the query still runs on the server: %v", running)
	}
	if !s.searchRunsWhile(t, `"sleepy"`) {
		t.Error("the check above can't see a running search")
	}
	// The pool still works.
	if r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F"}, searchSchema, "people", false); err != nil || len(r.Found) != 3 {
		t.Errorf("after a cancel: %+v, %v", r, err)
	}
}

// The search only reads: a view whose query calls a function that writes
// fails in the READ ONLY transaction, and nothing is written.
func TestValueSearchReadOnly(t *testing.T) {
	s := searchFixture(t, searchTables,
		`CREATE TABLE `+searchSchema+`.writes (v text)`,
		`CREATE SEQUENCE `+searchSchema+`.seq`,
		`CREATE FUNCTION `+searchSchema+`.spy_write(v text) RETURNS boolean LANGUAGE sql VOLATILE AS $$ INSERT INTO `+searchSchema+`.writes VALUES (v); SELECT true $$`,
		`CREATE FUNCTION `+searchSchema+`.spy_next() RETURNS boolean LANGUAGE sql VOLATILE AS $$ SELECT nextval('`+searchSchema+`.seq') > 0 $$`,
		`CREATE VIEW `+searchSchema+`.writer AS SELECT pan FROM `+searchSchema+`.people WHERE `+searchSchema+`.spy_write(pan)`,
		`CREATE VIEW `+searchSchema+`.counter AS SELECT pan FROM `+searchSchema+`.people WHERE `+searchSchema+`.spy_next()`)
	for _, view := range []string{"writer", "counter"} {
		r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "ABCDE1234F"}, searchSchema, view, true)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(r.Error, "tried to write") || len(r.Found) != 0 {
			t.Errorf("%s: %+v", view, r)
		}
	}
	if got := table(t, s, `SELECT count(*) FROM `+searchSchema+`.writes`); got[0] != "0" {
		t.Errorf("a row was written: %v", got)
	}
	if got := table(t, s, `SELECT is_called FROM `+searchSchema+`.seq`); got[0] != "false" {
		t.Errorf("the sequence moved: %v", got)
	}
}

func TestValueSearchNotConnected(t *testing.T) {
	s := &DBService{}
	if _, err := s.PlanValueSearch(t.Context(), ValueSearch{Value: "x"}); err == nil {
		t.Error("plan: expected an error when not connected")
	}
	if _, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "x"}, "public", "t", false); err == nil {
		t.Error("search: expected an error when not connected")
	}
}

// searchRunsWhile says whether pg_stat_activity shows a search of the
// view named so while it runs: the check for a stopped query must be able
// to see a running one.
func (s *DBService) searchRunsWhile(t *testing.T, view string) bool {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.SearchTableForValue(ctx, ValueSearch{Value: "ABCDE1234F", TimeoutMs: 60_000}, searchSchema, "sleepy", true)
	}()
	defer func() { cancel(); <-done }()
	for range 20 {
		time.Sleep(100 * time.Millisecond)
		if got := table(t, s, `SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%`+view+`%' AND pid <> pg_backend_pid()`); got[0] == "1" {
			return true
		}
	}
	return false
}

// A part match above the row limit uses a trigram index (pg_trgm), as a
// btree index can't help ILIKE '%…%'.
func TestValueSearchTrigramIndex(t *testing.T) {
	s := searchFixture(t,
		`CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA `+searchSchema,
		`CREATE TABLE `+searchSchema+`.big (id int PRIMARY KEY, indexed_pan text, plain_pan text)`,
		`CREATE INDEX ON `+searchSchema+`.big USING gin (indexed_pan `+searchSchema+`.gin_trgm_ops)`,
		`INSERT INTO `+searchSchema+`.big SELECT i, 'P' || i, 'P' || i FROM generate_series(1, 50) i`,
		`ANALYZE `+searchSchema+`.big`)
	r, err := s.SearchTableForValue(t.Context(), ValueSearch{Value: "p4", Part: true, RowLimit: 10}, searchSchema, "big", false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(r.Searched, []string{"indexed_pan"}) || !slices.Equal(r.Unindexed, []string{"plain_pan"}) || len(r.Found) != 1 || r.Found[0].Count != 11 {
		t.Errorf("part match with a trigram index: %+v", r)
	}
	// An exact match: a trigram index is no btree, so neither text column counts as indexed.
	r, _ = s.SearchTableForValue(t.Context(), ValueSearch{Value: "P4", RowLimit: 10}, searchSchema, "big", false)
	if len(r.Searched) != 0 || len(r.Unindexed) != 2 {
		t.Errorf("exact: %+v", r)
	}
}
