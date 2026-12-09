package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// Visual explain (ExplainQuery): a plan for one statement, on a separate
// connection in a READ ONLY transaction that is always rolled back. A
// statement that writes is only planned, never run; the editor's session
// (its SET, SET ROLE and open transaction) is read, never changed.

const explainTable = testSchema + ".ex"

func explainFixture(t *testing.T, setup ...string) *DBService {
	t.Helper()
	return editFixture(t, append([]string{
		`CREATE TABLE ` + explainTable + ` (id int PRIMARY KEY, user_id text, n int)`,
		`INSERT INTO ` + explainTable + ` SELECT g, 'u' || (g % 500), g FROM generate_series(1, 5000) g`,
		`CREATE INDEX ex_user ON ` + explainTable + ` (user_id)`,
		`CREATE SEQUENCE ` + testSchema + `.ex_seq`,
		`ANALYZE ` + explainTable,
	}, setup...)...)
}

// explainState is everything a statement could change: the table's rows,
// the sequence, and which tables the schema holds.
func explainState(t *testing.T, s *DBService) []string {
	t.Helper()
	state := table(t, s, `SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM `+explainTable+` t`)
	state = append(state, table(t, s, `SELECT last_value::text || ' ' || is_called::text FROM `+testSchema+`.ex_seq`)...)
	return append(state, table(t, s, `SELECT string_agg(relname, ',' ORDER BY relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE nspname = '`+testSchema+`'`)...)
}

// planOf is the plan's top node, as EXPLAIN's JSON has it.
func planOf(t *testing.T, e Explain) map[string]any {
	t.Helper()
	var doc []struct {
		Plan map[string]any `json:"Plan"`
	}
	if err := json.Unmarshal([]byte(e.Plan), &doc); err != nil || len(doc) != 1 {
		t.Fatalf("plan JSON: %v\n%s", err, e.Plan)
	}
	return doc[0].Plan
}

func TestExplainIndexLookup(t *testing.T) {
	s := explainFixture(t)
	e, err := s.ExplainQuery(t.Context(), "select * from "+explainTable+" where user_id = 'u42'")
	if err != nil {
		t.Fatal(err)
	}
	if !e.Analyzed || len(e.Notes) != 0 {
		t.Fatalf("analyzed %v, notes %v", e.Analyzed, e.Notes)
	}
	if !strings.Contains(e.Plan, `"Index Name": "ex_user"`) || !strings.Contains(e.Plan, `"Execution Time"`) || !strings.Contains(e.Plan, `"Shared Hit Blocks"`) {
		t.Fatalf("no index, times or pages in the plan:\n%s", e.Plan)
	}
	if rows := planOf(t, e)["Actual Rows"]; rows != float64(10) {
		t.Fatalf("actual rows %v, want 10", rows)
	}
}

// The user's own EXPLAIN, with its options, is taken off: SpyDB sets its own.
func TestExplainTakesOffExplain(t *testing.T) {
	s := explainFixture(t)
	want := "select n from " + explainTable + " where id = 7"
	for _, sql := range []string{
		want,
		"explain analyze " + want,
		"EXPLAIN ANALYSE VERBOSE " + want + ";",
		"EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) " + want + " ;\n",
		"/* a /* nested */ note */ -- a line\n  explain\n(analyze)\n" + want,
	} {
		e, err := s.ExplainQuery(t.Context(), sql)
		if err != nil {
			t.Fatalf("%q: %v", sql, err)
		}
		if e.Statement != want || !e.Analyzed {
			t.Fatalf("%q: statement %q, analyzed %v", sql, e.Statement, e.Analyzed)
		}
	}
}

// A statement that writes is refused by the READ ONLY transaction and then
// only planned: nothing it would change changes.
func TestExplainWritesRunNothing(t *testing.T) {
	s := explainFixture(t)
	before := explainState(t, s)
	for _, sql := range []string{
		"DELETE FROM " + explainTable + " WHERE id < 100",
		"UPDATE " + explainTable + " SET n = 0",
		"INSERT INTO " + explainTable + " VALUES (9999, 'new', 1)",
		"explain analyze DELETE FROM " + explainTable,
		"WITH d AS (DELETE FROM " + explainTable + " WHERE id = 1 RETURNING *) SELECT * FROM d",
		"SELECT nextval('" + testSchema + ".ex_seq')",
		"SELECT setval('" + testSchema + ".ex_seq', 500)",
		"CREATE TABLE " + testSchema + ".made AS SELECT * FROM " + explainTable,
		"CREATE UNLOGGED TABLE " + testSchema + ".made AS SELECT * FROM " + explainTable,
		"CREATE MATERIALIZED VIEW " + testSchema + ".made AS SELECT * FROM " + explainTable,
		"SELECT * INTO " + testSchema + ".made FROM " + explainTable,
		"INSERT INTO " + explainTable + " VALUES (9998, 'ret', 1) RETURNING *",
		"WITH s AS (SELECT nextval('" + testSchema + ".ex_seq')) SELECT * FROM s",
		"MERGE INTO " + explainTable + " t USING (VALUES (1)) v(id) ON t.id = v.id WHEN MATCHED THEN DELETE",
	} {
		e, err := s.ExplainQuery(t.Context(), sql)
		if err != nil {
			if strings.HasPrefix(sql, "MERGE") && strings.Contains(err.Error(), "syntax") {
				continue // Postgres before 15 has no MERGE
			}
			t.Fatalf("%q: %v", sql, err)
		}
		if e.Analyzed || len(e.Notes) != 1 || e.Notes[0] != writesNote {
			t.Fatalf("%q: analyzed %v, notes %v", sql, e.Analyzed, e.Notes)
		}
		if _, has := planOf(t, e)["Actual Rows"]; has {
			t.Fatalf("%q: an estimates-only plan has actual rows", sql)
		}
		if after := explainState(t, s); strings.Join(after, "|") != strings.Join(before, "|") {
			t.Fatalf("%q changed something:\nbefore %v\nafter  %v", sql, before, after)
		}
	}
}

// The editor's session is read, not changed: its search_path holds for the
// plan; its open transaction stays open, with its own rows, which the plan
// (on another connection) doesn't see; ROLLBACK there still works.
func TestExplainKeepsTheEditorSession(t *testing.T) {
	s := explainFixture(t)
	run(t, s, "SET search_path = "+testSchema+", public")
	run(t, s, "BEGIN")
	run(t, s, "INSERT INTO ex VALUES (77777, 'tx', 1)")
	e, err := s.ExplainQuery(t.Context(), "select * from ex where id = 77777") // unqualified: the editor's search_path
	if err != nil {
		t.Fatal(err)
	}
	if !e.Analyzed || len(e.Notes) != 1 || e.Notes[0] != openTxNote {
		t.Fatalf("analyzed %v, notes %v", e.Analyzed, e.Notes)
	}
	if rows := planOf(t, e)["Actual Rows"]; rows != float64(0) {
		t.Fatalf("the plan saw the editor's uncommitted row: %v", rows)
	}
	if got := cells(run(t, s, "SELECT count(*) FROM ex WHERE id = 77777")[0]); got[0] != "1" {
		t.Fatalf("the editor's transaction lost its row: %v", got)
	}
	run(t, s, "ROLLBACK")
	if got := table(t, s, "SELECT count(*) FROM "+explainTable+" WHERE id = 77777"); got[0] != "0" {
		t.Fatalf("after ROLLBACK: %v", got)
	}
	if got := cells(run(t, s, "SHOW search_path")[0]); got[0] != testSchema+", public" {
		t.Fatalf("the editor's search_path changed: %v", got)
	}
	run(t, s, "RESET search_path")
}

// SET ROLE in the editor holds for the plan: a table that role can't read
// can't be explained, though the connection's own user could.
func TestExplainRunsAsTheEditorsRole(t *testing.T) {
	s := explainFixture(t, `CREATE TABLE `+testSchema+`.secret (id int)`)
	const role = "spydb_adv_explain"
	advRole(t, s, role)
	exec(t, s, "GRANT USAGE ON SCHEMA "+testSchema+" TO "+role, "GRANT SELECT ON "+explainTable+" TO "+role)
	if _, err := s.ExplainQuery(t.Context(), "select * from "+testSchema+".secret"); err != nil {
		t.Fatalf("as the connection's user: %v", err)
	}
	run(t, s, "SET ROLE "+role)
	defer run(t, s, "RESET ROLE")
	if _, err := s.ExplainQuery(t.Context(), "select * from "+explainTable); err != nil {
		t.Fatalf("a table the role can read: %v", err)
	}
	_, err := s.ExplainQuery(t.Context(), "select * from "+testSchema+".secret")
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "permission denied") {
		t.Fatalf("as the role: %v", err)
	}
}

func TestExplainRefusals(t *testing.T) {
	s := explainFixture(t)
	before := explainState(t, s)
	for sql, want := range map[string]string{
		"select 1; delete from " + explainTable: "takes one statement",
		"":                                      "Write a query first",
		"explain analyze ;":                     "Write a query first",
		"drop table " + explainTable:            "can't take DROP",
		"create index x on " + explainTable + " (n)": "can't take CREATE INDEX",
		"vacuum":                    "can't take VACUUM",
		"explain (analyze select 1": "aren't closed",
	} {
		_, err := s.ExplainQuery(t.Context(), sql)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%q: %v, want %q", sql, err, want)
		}
	}
	if after := explainState(t, s); strings.Join(after, "|") != strings.Join(before, "|") {
		t.Fatalf("a refusal changed something:\nbefore %v\nafter  %v", before, after)
	}
}

// A Postgres error points into the text the editor sent, not into SpyDB's EXPLAIN.
func TestExplainErrorPosition(t *testing.T) {
	s := explainFixture(t)
	sql := "-- why\n  explain analyze select nosuchcol from " + explainTable
	_, err := s.ExplainQuery(t.Context(), sql)
	var qe *QueryError
	if !errors.As(err, &qe) || qe.Position != strings.Index(sql, "nosuchcol")+1 {
		t.Fatalf("%v at %d, want %d", err, qe.Position, strings.Index(sql, "nosuchcol")+1)
	}
}

// Cancel stops the statement on the server and leaves no transaction open.
func TestExplainCancel(t *testing.T) {
	s := explainFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err := s.ExplainQuery(ctx, "select pg_sleep(30), 'spydb explain cancel'")
	if err == nil || !strings.Contains(err.Error(), "cancelled") {
		t.Fatalf("cancel: %v", err)
	}
	if time.Since(started) > 10*time.Second {
		t.Fatalf("cancel took %v", time.Since(started))
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		left := table(t, s, `SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%spydb explain cancel%' AND pid <> pg_backend_pid() AND state <> 'idle'`)
		if left[0] == "0" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("still running or in a transaction after Cancel: %v", left)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if _, err := s.ExplainQuery(t.Context(), "select 1"); err != nil {
		t.Fatalf("after a cancel: %v", err)
	}
}

func TestExplainTarget(t *testing.T) {
	for _, c := range []struct{ sql, statement string }{
		{"select 1", "select 1"},
		{"  select 1;; ", "select 1"},
		{"EXPLAIN select 1", "select 1"},
		{"explain(costs off, analyze) select ')' ", "select ')'"},
		{"explain analyze verbose\n(select 1)", "(select 1)"},
		{"with x as (select 1) select * from x", "with x as (select 1) select * from x"},
		{"create unlogged table t as select 1", "create unlogged table t as select 1"},
		{"create materialized view v as select 1", "create materialized view v as select 1"},
		{"explainer", ""}, // a word starting with explain isn't EXPLAIN
	} {
		got, start, err := explainTarget(c.sql)
		if c.statement == "" {
			if err == nil {
				t.Errorf("%q: no error", c.sql)
			}
			continue
		}
		if err != nil || got != c.statement || !strings.HasPrefix(c.sql[start:], c.statement) {
			t.Errorf("%q: %q at %d, %v", c.sql, got, start, err)
		}
	}
}
