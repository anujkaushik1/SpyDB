package clickhouse

import (
	"context"
	"strings"
	"testing"
)

// Deletes, every way they can go: the right row and only it, with every
// type in the row; every refusal, each leaving every row; many rows in one
// go; tables matched by whole rows; keys with awkward values; a row changed
// between the check and the delete; the fallback for servers without
// lightweight deletes. Against SPYDB_CLICKHOUSE.

// deleteTarget opens table for editing and gives its target and rows as
// the grid would send them: each row's key, and every value shown.
func deleteTarget(t *testing.T, s *Service, table string) (EditTarget, []RowDelete, []TableColumn) {
	t.Helper()
	page, err := s.TableData(context.Background(), TableQuery{Schema: testDatabase, Table: table, PageSize: 1000})
	if err != nil {
		t.Fatalf("%s: %v", table, err)
	}
	if page.Target == nil {
		t.Fatalf("%s is read-only: %s", table, page.ReadOnly)
	}
	rows := make([]RowDelete, len(page.Rows))
	for i, row := range page.Rows {
		rows[i] = RowDelete{Key: map[string]*string{}, Old: map[string]*string{}}
		for j, k := range page.Target.Key {
			rows[i].Key[k] = page.Keys[i][j]
		}
		for j, col := range page.Columns {
			rows[i].Old[col.Name] = row[j]
		}
	}
	return *page.Target, rows, page.Columns
}

// rowWith is the grid row whose first value is id.
func rowWith(rows []RowDelete, first, id string) RowDelete {
	for _, r := range rows {
		if text(r.Old[first]) == id {
			return r
		}
	}
	return RowDelete{}
}

func TestDeleteEveryType(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_dt (id UInt32, s String, n Nullable(Int32), f Float64, d Date, dt DateTime64(3, 'UTC'), dec Decimal(10, 2), b Bool, u UUID, e Enum8('a' = 1, 'b' = 2), arr Array(String), m Map(String, UInt8), tup Tuple(a UInt8, b String), lc LowCardinality(String), j JSON, up String MATERIALIZED upper(s), al String ALIAS concat(s, '!')) ENGINE = MergeTree ORDER BY id",
		`INSERT INTO t_dt (id, s, n, f, d, dt, dec, b, u, e, arr, m, tup, lc, j) SELECT number + 1, concat('row ', toString(number + 1)), if(number % 2 = 0, NULL, toInt32(number)), number / 4, toDate('2024-01-01') + number, toDateTime64('2024-01-02 03:04:05.678', 3, 'UTC') + number, toDecimal64(number, 2) / 3, number % 2 = 0, generateUUIDv4(), if(number % 2 = 0, 'a', 'b'), [concat('t', toString(number)), 'x'], map('k', toUInt8(number)), (toUInt8(number), 'tt'), concat('lc', toString(number % 3)), concat('{"k":', toString(number), '}') FROM numbers(5)`,
		"CREATE OR REPLACE TABLE t_dt_other (id UInt32) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_dt_other VALUES (1), (2)",
	)
	ctx := context.Background()
	target, rows, columns := deleteTarget(t, s, "t_dt")
	if len(rows) != 5 || len(columns) != 17 {
		t.Fatalf("%d rows, %d columns", len(rows), len(columns))
	}
	// Every value shown is in the row's Old: the MATERIALIZED and ALIAS ones, the JSON, the NULL.
	r2 := rowWith(rows, "id", "2")
	if text(r2.Old["up"]) != "ROW 2" || text(r2.Old["al"]) != "row 2!" || text(r2.Old["n"]) != "1" || rowWith(rows, "id", "3").Old["n"] != nil || !strings.HasPrefix(text(r2.Old["j"]), `{"k":`) {
		t.Fatalf("row 2 as shown: up=%s al=%s n=%s j=%s", text(r2.Old["up"]), text(r2.Old["al"]), text(r2.Old["n"]), text(r2.Old["j"]))
	}
	allBefore := table(t, s, "SELECT * FROM t_dt ORDER BY id")
	otherBefore := table(t, s, "SELECT * FROM t_dt_other ORDER BY id")
	n, err := s.DeleteRows(ctx, target, []RowDelete{r2})
	if err != nil || n != 1 {
		t.Fatalf("delete row 2: %d %v", n, err)
	}
	after := table(t, s, "SELECT * FROM t_dt ORDER BY id")
	if len(after) != 4 || strings.Join(after, "\n") != strings.Join(append(allBefore[:1:1], allBefore[2:]...), "\n") {
		t.Errorf("only row 2 should be gone, the others as they were:\n%v\n%v", allBefore, after)
	}
	if strings.Join(table(t, s, "SELECT * FROM t_dt_other ORDER BY id"), ",") != strings.Join(otherBefore, ",") {
		t.Error("another table changed")
	}
	// A shown value that no longer matches refuses the delete: a JSON column
	// (checked in Go), an ALIAS column, a NULL that is a value now.
	r3 := rowWith(rows, "id", "3")
	for name, bad := range map[string]*string{"j": str(`{"k":"99"}`), "al": str("row 3?"), "n": str("3"), "arr": str("['t2']"), "m": str("{'k':7}"), "dt": str("2024-01-02 03:04:05.000")} {
		changed := RowDelete{Key: r3.Key, Old: map[string]*string{}}
		for k, v := range r3.Old {
			changed.Old[k] = v
		}
		changed.Old[name] = bad
		if n, err := s.DeleteRows(ctx, target, []RowDelete{changed}); err == nil || n != 0 || !strings.Contains(err.Error(), "changed since you loaded it: "+name+" is now") {
			t.Errorf("%s changed: %d %v", name, n, err)
		}
	}
	if scalar(t, s, "SELECT count() FROM t_dt") != "4" {
		t.Error("a refused delete removed a row")
	}
	// Old can name fewer columns than the row has (the grid sends the ones it shows).
	if n, err := s.DeleteRows(ctx, target, []RowDelete{{Key: r3.Key, Old: map[string]*string{"s": str("row 3")}}}); err != nil || n != 1 || scalar(t, s, "SELECT count() FROM t_dt WHERE id = 3") != "0" {
		t.Errorf("fewer old values: %d %v", n, err)
	}
}

func TestDeleteRefusals(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_dr (id UInt32, s String, n Int32) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_dr SELECT number + 1, concat('s', toString(number + 1)), number FROM numbers(6)",
		"CREATE OR REPLACE VIEW v_dr AS SELECT id, s FROM t_dr",
		"CREATE OR REPLACE TABLE t_dr_log (id UInt32, s String) ENGINE = Log",
		"INSERT INTO t_dr_log VALUES (1, 'a')",
	)
	ctx := context.Background()
	target, rows, _ := deleteTarget(t, s, "t_dr")
	all := func() string {
		return scalar(t, s, "SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM t_dr ORDER BY id)")
	}
	r := func(id string) RowDelete { return rowWith(rows, "id", id) }
	cases := []struct {
		name   string
		target EditTarget
		rows   []RowDelete
		want   string
	}{
		{"a key value missing", target, []RowDelete{{Key: map[string]*string{}, Old: r("1").Old}}, "key is missing id"},
		{"a column that isn't there", target, []RowDelete{{Key: r("1").Key, Old: map[string]*string{"gone": str("x")}}}, "Column gone isn't in spydb_test.t_dr any more"},
		{"read over an earlier connection", func() EditTarget { x := target; x.Conn++; return x }(), []RowDelete{r("1")}, "earlier connection"},
		{"a view", func() EditTarget { x := target; x.Table = "v_dr"; return x }(), []RowDelete{r("1")}, "read-only: a view"},
		{"a Log table", func() EditTarget { x := target; x.Table = "t_dr_log"; x.UUID = ""; return x }(), []RowDelete{{Key: map[string]*string{"id": str("1")}, Old: map[string]*string{}}}, "read-only: a Log table"},
		{"a table that's gone", func() EditTarget { x := target; x.Table = "t_dr_nope"; return x }(), []RowDelete{r("1")}, "is gone"},
		{"nothing to tell rows apart", func() EditTarget { x := target; x.Key = nil; return x }(), []RowDelete{r("1")}, "Nothing can tell this table's rows apart"},
		{"the second of three is gone", target, []RowDelete{r("1"), {Key: map[string]*string{"id": str("99")}, Old: map[string]*string{}}, r("3")}, "id = '99' isn't there any more"},
		{"the third of three changed", target, []RowDelete{r("1"), r("2"), {Key: r("3").Key, Old: map[string]*string{"s": str("not s3")}}}, "id = '3' changed since you loaded it: s is now 's3'"},
		{"a key of the wrong type", target, []RowDelete{{Key: map[string]*string{"id": str("abc")}, Old: map[string]*string{}}}, "Cannot parse string 'abc' as UInt32"},
	}
	for _, c := range cases {
		n, err := s.DeleteRows(ctx, c.target, c.rows)
		if err == nil || n != 0 || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: got %d %v, want %q", c.name, n, err, c.want)
		}
	}
	if all() != "1,2,3,4,5,6" {
		t.Fatalf("a refused delete removed rows: %s", all())
	}
	if n, err := s.DeleteRows(ctx, target, nil); err != nil || n != 0 {
		t.Errorf("no rows: %d %v", n, err)
	}
	// A key several rows share: none goes.
	exec(t, s, "INSERT INTO t_dr VALUES (4, 's4 again', 0)")
	if n, err := s.DeleteRows(ctx, target, []RowDelete{r("4")}); err == nil || n != 0 || !strings.Contains(err.Error(), "Several rows share id = '4'") {
		t.Errorf("shared key: %d %v", n, err)
	}
	if scalar(t, s, "SELECT count() FROM t_dr WHERE id = 4") != "2" {
		t.Error("a shared-key delete removed a row")
	}
	// The table dropped and made again under its name, with the same rows:
	// another table, so the rows read before mean nothing.
	exec(t, s, "DROP TABLE t_dr", "CREATE TABLE t_dr (id UInt32, s String, n Int32) ENGINE = MergeTree ORDER BY id", "INSERT INTO t_dr SELECT number + 1, concat('s', toString(number + 1)), number FROM numbers(6)")
	if n, err := s.DeleteRows(ctx, target, []RowDelete{r("1")}); err == nil || n != 0 || !strings.Contains(err.Error(), "dropped and made again") {
		t.Errorf("recreated table: %d %v", n, err)
	}
	if all() != "1,2,3,4,5,6" {
		t.Errorf("the new table lost a row: %s", all())
	}
	// Read again, it works; and a save for a deleted row is refused.
	target, rows, _ = deleteTarget(t, s, "t_dr")
	if n, err := s.DeleteRows(ctx, target, []RowDelete{rowWith(rows, "id", "6")}); err != nil || n != 1 || all() != "1,2,3,4,5" {
		t.Errorf("after reading again: %d %v %s", n, err, all())
	}
	if _, err := s.SaveRows(ctx, target, []RowEdit{{Key: map[string]*string{"id": str("6")}, Old: map[string]*string{}, Values: map[string]*string{"s": str("x")}}}); err == nil || !strings.Contains(err.Error(), "isn't there any more") {
		t.Errorf("save of a deleted row: %v", err)
	}
}

func TestDeleteMany(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_dm (id UInt32, grp String, val Int32) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_dm SELECT number + 1, char(65 + number % 3), (number + 1) * 2 FROM numbers(60)",
	)
	ctx := context.Background()
	target, rows, _ := deleteTarget(t, s, "t_dm")
	var picked []RowDelete
	var keep []string
	for _, r := range rows {
		if text(r.Old["grp"]) == "A" {
			keep = append(keep, text(r.Old["id"]))
		} else {
			picked = append(picked, r)
		}
	}
	n, err := s.DeleteRows(ctx, target, picked)
	if err != nil || n != len(picked) || n != 40 {
		t.Fatalf("delete 40: %d %v", n, err)
	}
	left := scalar(t, s, "SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM (SELECT id FROM t_dm ORDER BY id)")
	if left != strings.Join(keep, ",") {
		t.Errorf("left: %s, want %s", left, strings.Join(keep, ","))
	}
	// Then every one left, one call: an empty table.
	target, rows, _ = deleteTarget(t, s, "t_dm")
	if n, err := s.DeleteRows(ctx, target, rows); err != nil || n != 20 || scalar(t, s, "SELECT count() FROM t_dm") != "0" {
		t.Errorf("delete the rest: %d %v", n, err)
	}
	page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_dm", PageSize: 10})
	if err != nil || len(page.Rows) != 0 || page.Target == nil {
		t.Errorf("empty table page: %+v %v", page, err)
	}
}

func TestDeleteWholeRowKinds(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_dw_tuple (status String, n Int32, note Nullable(String)) ENGINE = MergeTree ORDER BY tuple()",
		"INSERT INTO t_dw_tuple VALUES ('a', 1, NULL), ('a', 2, 'x'), ('b', 1, NULL)",
		"CREATE OR REPLACE TABLE t_dw_mem (status String, n Int32) ENGINE = Memory",
		"INSERT INTO t_dw_mem VALUES ('a', 1), ('a', 2), ('b', 1)",
		"CREATE OR REPLACE TABLE t_dw_dup (status String, n Int32) ENGINE = Memory",
		"INSERT INTO t_dw_dup VALUES ('a', 1), ('a', 1), ('b', 1)",
	)
	ctx := context.Background()
	for _, tb := range []string{"t_dw_tuple", "t_dw_mem"} {
		target, rows, _ := deleteTarget(t, s, tb)
		if target.Kind != "row" || strings.Join(target.Key, ",") != strings.Join(func() []string {
			if tb == "t_dw_tuple" {
				return []string{"status", "n", "note"}
			}
			return []string{"status", "n"}
		}(), ",") {
			t.Fatalf("%s: %+v", tb, target)
		}
		var a2 RowDelete
		for _, r := range rows {
			if text(r.Old["status"]) == "a" && text(r.Old["n"]) == "2" {
				a2 = r
			}
		}
		if n, err := s.DeleteRows(ctx, target, []RowDelete{a2}); err != nil || n != 1 {
			t.Fatalf("%s delete (a, 2): %d %v", tb, n, err)
		}
		if got := scalar(t, s, "SELECT arrayStringConcat(groupArray(concat(status, toString(n))), ',') FROM (SELECT status, n FROM "+tb+" ORDER BY status, n)"); got != "a1,b1" {
			t.Errorf("%s: left %s", tb, got)
		}
		// The whole row is its key: a row that changed since doesn't match.
		stale := a2
		if n, err := s.DeleteRows(ctx, target, []RowDelete{stale}); err == nil || n != 0 || !strings.Contains(err.Error(), "isn't there any more") {
			t.Errorf("%s stale whole-row key: %d %v", tb, n, err)
		}
	}
	// Two rows the same in every column: nothing can tell them apart, so the page is read-only.
	page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_dw_dup", PageSize: 10})
	if err != nil || page.Target != nil || !strings.Contains(page.ReadOnly, "rows repeat") {
		t.Errorf("duplicates: %+v %v", page, err)
	}
	// Even with a target made up for it, the shared key is refused.
	made := EditTarget{Schema: testDatabase, Table: "t_dw_dup", Engine: "Memory", Kind: "row", Key: []string{"status", "n"}, Conn: s.generation}
	if n, err := s.DeleteRows(ctx, made, []RowDelete{{Key: map[string]*string{"status": str("a"), "n": str("1")}, Old: map[string]*string{}}}); err == nil || n != 0 || !strings.Contains(err.Error(), "Several rows share") {
		t.Errorf("made-up target on duplicates: %d %v", n, err)
	}
	if scalar(t, s, "SELECT count() FROM t_dw_dup") != "3" {
		t.Error("a duplicate-row delete removed rows")
	}
}

func TestDeleteAwkwardKeys(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_dk (d Date, s String, ts DateTime('UTC'), dec Decimal(10, 2), n Int32) ENGINE = MergeTree ORDER BY (d, s, ts, dec)",
		`INSERT INTO t_dk VALUES ('2024-01-01', 'it''s "q" \\ back', '2024-01-01 10:00:00', 1.50, 1), ('2024-01-01', 'tab	here', '2024-01-01 10:00:00', 1.50, 2), ('2024-01-01', 'ünïcödé ☃ 50% _', '2024-01-01 11:30:00', -0.25, 3), ('2024-01-02', '', '2024-01-02 00:00:00', 0, 4)`,
	)
	ctx := context.Background()
	target, rows, _ := deleteTarget(t, s, "t_dk")
	if strings.Join(target.Key, ",") != "d,s,ts,dec" || len(rows) != 4 {
		t.Fatalf("target: %+v, %d rows", target, len(rows))
	}
	for _, id := range []string{"1", "3", "4"} {
		r := rowWith(rows, "n", id)
		if r.Key == nil {
			t.Fatalf("no row %s", id)
		}
		if n, err := s.DeleteRows(ctx, target, []RowDelete{r}); err != nil || n != 1 {
			t.Errorf("delete n = %s: %d %v", id, n, err)
		}
	}
	if left := table(t, s, "SELECT n, s FROM t_dk"); len(left) != 1 || left[0] != "2\ttab\there" {
		t.Errorf("left: %v", left)
	}
}

func TestDeleteReplacingMergeTree(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_drm (id UInt32, s String, v UInt8) ENGINE = ReplacingMergeTree(v) ORDER BY id",
		"INSERT INTO t_drm VALUES (1, 'old', 1), (2, 'two', 1)",
		"INSERT INTO t_drm VALUES (1, 'new', 2)",
	)
	ctx := context.Background()
	// Two versions of id 1 not merged yet: they share a key, so the page is read-only.
	page, err := s.TableData(ctx, TableQuery{Schema: testDatabase, Table: "t_drm", PageSize: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Rows) == 3 && (page.Target != nil || !strings.Contains(page.ReadOnly, "rows repeat")) {
		t.Errorf("unmerged versions: %+v", page)
	}
	exec(t, s, "OPTIMIZE TABLE t_drm FINAL")
	target, rows, _ := deleteTarget(t, s, "t_drm")
	if len(rows) != 2 {
		t.Fatalf("after OPTIMIZE: %d rows", len(rows))
	}
	if n, err := s.DeleteRows(ctx, target, []RowDelete{rowWith(rows, "id", "1")}); err != nil || n != 1 || scalar(t, s, "SELECT arrayStringConcat(groupArray(s), ',') FROM t_drm") != "two" {
		t.Errorf("delete from ReplacingMergeTree: %d %v", n, err)
	}
}

// A row changed by someone else between the check and its own DELETE:
// the delete's WHERE (every value shown) matches nothing, the row is
// found still there, and the error says so; the rows before it stay deleted.
func TestDeleteChangedMeanwhile(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		"CREATE OR REPLACE TABLE t_dc (id UInt32, s String) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t_dc VALUES (1, 'a'), (2, 'b'), (3, 'c')",
	)
	ctx := context.Background()
	target, rows, _ := deleteTarget(t, s, "t_dc")
	testHooks.beforeDelete = func(i int) {
		if i == 1 {
			exec(t, s, "ALTER TABLE t_dc UPDATE s = 'changed' WHERE id = 2 SETTINGS mutations_sync = 2")
		}
	}
	t.Cleanup(func() { testHooks.beforeDelete = nil })
	n, err := s.DeleteRows(ctx, target, []RowDelete{rowWith(rows, "id", "1"), rowWith(rows, "id", "2"), rowWith(rows, "id", "3")})
	if err == nil || n != 1 || !strings.HasPrefix(err.Error(), "Deleted 1 of 3 rows, then the next failed: the row is still there: it changed while it was being deleted") || !strings.Contains(err.Error(), "no transactions") {
		t.Fatalf("changed meanwhile: %d %v", n, err)
	}
	if got := scalar(t, s, "SELECT arrayStringConcat(groupArray(concat(toString(id), s)), ',') FROM (SELECT id, s FROM t_dc ORDER BY id)"); got != "2changed,3c" {
		t.Errorf("left: %s", got)
	}
	// Deleted between the check and the delete: the row is simply gone, which is what was asked.
	testHooks.beforeDelete = func(i int) {
		if i == 0 {
			exec(t, s, "DELETE FROM t_dc WHERE id = 3")
		}
	}
	target, rows, _ = deleteTarget(t, s, "t_dc")
	if n, err := s.DeleteRows(ctx, target, []RowDelete{rowWith(rows, "id", "3")}); err != nil || n != 1 || scalar(t, s, "SELECT count() FROM t_dc") != "1" {
		t.Errorf("gone meanwhile: %d %v", n, err)
	}
}

// Servers (or engines) without DELETE FROM get the ALTER TABLE … DELETE
// mutation instead, from the first refusal on.
func TestDeleteFallback(t *testing.T) {
	s := connectForTest(t)
	exec(t, s, "CREATE OR REPLACE TABLE t_df (id UInt32) ENGINE = Memory", "INSERT INTO t_df VALUES (1), (2), (3)")
	c, err := s.connected()
	if err != nil {
		t.Fatal(err)
	}
	lightweight := true // as for a MergeTree table: Memory refuses DELETE FROM
	for _, id := range []string{"1", "2"} {
		p := &params{}
		where := "`id` = " + typedValue("UInt32", id, p)
		if err := deleteRow(context.Background(), c, quoteTable(testDatabase, "t_df"), where, p, &lightweight); err != nil {
			t.Fatalf("delete %s: %v", id, err)
		}
		if lightweight {
			t.Error("the fallback should stick")
		}
	}
	if scalar(t, s, "SELECT arrayStringConcat(groupArray(toString(id)), ',') FROM t_df") != "3" {
		t.Error("the fallback didn't delete")
	}
	// A real failure in the mutation itself comes through as ClickHouse's words.
	p := &params{}
	if err := deleteRow(context.Background(), c, quoteTable(testDatabase, "t_df"), "`nope` = 1", p, &lightweight); err == nil || !strings.Contains(err.Error(), "nope") {
		t.Errorf("bad where: %v", err)
	}
}
