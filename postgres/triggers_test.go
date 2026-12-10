package postgres

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

// Triggers: read with their code (TableTriggers); enabled, disabled,
// dropped, edited and made (ChangeTrigger), each checked against what was
// loaded, and refused, with nothing changed, when it isn't exactly that.

const trigTable = testSchema + ".orders"

func triggerFixture(t *testing.T, extra ...string) *DBService {
	t.Helper()
	return editFixture(t, append([]string{
		`CREATE TABLE ` + trigTable + ` (id int PRIMARY KEY, status text, amount numeric, touched timestamptz)`,
		`INSERT INTO ` + trigTable + ` VALUES (1, 'NEW', 10, NULL), (2, 'PAID', 20, NULL)`,
		`CREATE TABLE ` + testSchema + `.log (id serial PRIMARY KEY, what text)`,
		`CREATE TABLE ` + testSchema + `.payments (id int PRIMARY KEY, order_id int REFERENCES ` + trigTable + `(id))`,
		`CREATE FUNCTION ` + testSchema + `.notify_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('order_status', NEW.id::text);
  INSERT INTO ` + testSchema + `.log (what) VALUES ('status ' || NEW.id || ' ' || TG_ARGV[0]);
  RETURN NEW;
END $$`,
		`CREATE FUNCTION ` + testSchema + `.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.touched := now(); RETURN NEW; END $$`,
		`CREATE TRIGGER status_changed AFTER UPDATE OF status ON ` + trigTable + ` FOR EACH ROW
		   WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION ` + testSchema + `.notify_status('upi')`,
		`CREATE TRIGGER touch BEFORE INSERT OR UPDATE ON ` + trigTable + ` FOR EACH ROW EXECUTE FUNCTION ` + testSchema + `.touch()`,
		`CREATE TRIGGER paid_logged AFTER INSERT ON ` + testSchema + `.payments FOR EACH ROW EXECUTE FUNCTION ` + testSchema + `.notify_status('pay')`,
		`CREATE TRIGGER wiped AFTER TRUNCATE ON ` + trigTable + ` FOR EACH STATEMENT EXECUTE FUNCTION ` + testSchema + `.notify_status('wiped')`,
		`CREATE CONSTRAINT TRIGGER late AFTER INSERT ON ` + trigTable + ` DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ` + testSchema + `.notify_status('late')`,
		`ALTER TABLE ` + trigTable + ` DISABLE TRIGGER wiped`,
		`COMMENT ON TRIGGER status_changed ON ` + trigTable + ` IS 'tells the payment app'`,
	}, extra...)...)
}

// schemaState is everything a trigger change could alter in the test
// schema: each trigger (definition and state), each function's code, and
// the rows of the orders table.
func schemaState(t *testing.T, s *DBService) string {
	t.Helper()
	return strings.Join(append(append(
		table(t, s, `SELECT c.relname || '.' || t.tgname || ' ' || t.tgenabled::text || ' ' || pg_get_triggerdef(t.oid, true) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
			WHERE c.relnamespace = '`+testSchema+`'::regnamespace AND NOT t.tgisinternal ORDER BY 1`),
		table(t, s, `SELECT p.proname || ' ' || md5(pg_get_functiondef(p.oid)) FROM pg_proc p WHERE p.pronamespace = '`+testSchema+`'::regnamespace ORDER BY 1`)...),
		table(t, s, `SELECT id || ' ' || status || ' ' || amount FROM `+trigTable+` ORDER BY id`)...), "\n")
}

func triggerNamed(t *testing.T, list []Trigger, name string) Trigger {
	t.Helper()
	i := slices.IndexFunc(list, func(x Trigger) bool { return x.Name == name })
	if i < 0 {
		t.Fatalf("no trigger %s in %v", name, list)
	}
	return list[i]
}

func TestTableTriggers(t *testing.T) {
	s := triggerFixture(t)
	list, err := s.TableTriggers(t.Context(), testSchema, "orders")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, x := range list {
		names = append(names, x.Name)
	}
	// A to Z; the foreign key's own triggers (from payments) aren't listed.
	if strings.Join(names, ",") != "late,status_changed,touch,wiped" {
		t.Fatalf("triggers: %v", names)
	}
	sc := triggerNamed(t, list, "status_changed")
	if sc.Timing != "AFTER" || strings.Join(sc.Events, ",") != "UPDATE" || strings.Join(sc.Columns, ",") != "status" || sc.ForEach != "ROW" ||
		sc.When != "(old.status IS DISTINCT FROM new.status)" || sc.Enabled != "enabled" || sc.Constraint || sc.Arguments != "'upi'" ||
		sc.Function != testSchema+".notify_status()" || sc.Language != "plpgsql" || sc.Comment != "tells the payment app" || sc.Inherited != "" {
		t.Fatalf("status_changed: %+v", sc)
	}
	if !strings.Contains(sc.Code, "pg_notify('order_status', NEW.id::text)") || !strings.HasPrefix(sc.Code, "CREATE OR REPLACE FUNCTION "+testSchema+".notify_status()") {
		t.Fatalf("code:\n%s", sc.Code)
	}
	if !strings.HasPrefix(sc.Definition, "CREATE TRIGGER status_changed AFTER UPDATE OF status ON "+trigTable) {
		t.Fatalf("definition: %s", sc.Definition)
	}
	// The same function runs from other triggers: each is named.
	if strings.Join(sc.UsedBy, ",") != "late on "+trigTable+",paid_logged on "+testSchema+".payments,wiped on "+trigTable {
		t.Fatalf("used by: %v", sc.UsedBy)
	}
	touch := triggerNamed(t, list, "touch")
	if touch.Timing != "BEFORE" || strings.Join(touch.Events, ",") != "INSERT,UPDATE" || len(touch.Columns) != 0 || touch.When != "" || touch.Arguments != "" || len(touch.UsedBy) != 0 {
		t.Fatalf("touch: %+v", touch)
	}
	wiped := triggerNamed(t, list, "wiped")
	if wiped.Enabled != "disabled" || wiped.ForEach != "STATEMENT" || strings.Join(wiped.Events, ",") != "TRUNCATE" {
		t.Fatalf("wiped: %+v", wiped)
	}
	if late := triggerNamed(t, list, "late"); !late.Constraint {
		t.Fatalf("late: %+v", late)
	}
	// A table with no triggers of its own: an empty list, not nil.
	if none, err := s.TableTriggers(t.Context(), testSchema, "log"); err != nil || none == nil || len(none) != 0 {
		t.Fatalf("log: %v %v", none, err)
	}
}

func TestTriggerParts(t *testing.T) {
	for _, c := range []struct{ def, when, args string }{
		{"CREATE TRIGGER a AFTER UPDATE ON s.t FOR EACH ROW WHEN ((old.x IS DISTINCT FROM new.x)) EXECUTE FUNCTION f('a', 'b')", "(old.x IS DISTINCT FROM new.x)", "'a', 'b'"},
		{"CREATE TRIGGER a BEFORE INSERT ON s.t FOR EACH ROW EXECUTE FUNCTION f()", "", ""},
		{"CREATE TRIGGER a BEFORE INSERT ON s.t FOR EACH ROW EXECUTE PROCEDURE f()", "", ""},
		{"CREATE TRIGGER a AFTER UPDATE ON s.t FOR EACH ROW WHEN ((new.note = ' EXECUTE ')) EXECUTE FUNCTION f()", "(new.note = ' EXECUTE ')", ""},
	} {
		if when, args := triggerParts(c.def); when != c.when || args != c.args {
			t.Errorf("%s: %q %q", c.def, when, args)
		}
	}
}

// change runs a change on the trigger as listed now.
func change(t *testing.T, s *DBService, action, name string, edit func(*TriggerChange)) ([]Trigger, error) {
	t.Helper()
	c := TriggerChange{Schema: testSchema, Table: "orders", Action: action}
	if name != "" {
		list, err := s.TableTriggers(t.Context(), testSchema, "orders")
		if err != nil {
			t.Fatal(err)
		}
		x := triggerNamed(t, list, name)
		c.Trigger, c.Name, c.Definition, c.Function, c.Code = x.OID, x.Name, x.Definition, x.FunctionOID, x.Code
	}
	if edit != nil {
		edit(&c)
	}
	return s.ChangeTrigger(t.Context(), c)
}

func TestTriggerEnableDisableDrop(t *testing.T) {
	s := triggerFixture(t)
	list, err := change(t, s, "disable", "status_changed", nil)
	if err != nil || triggerNamed(t, list, "status_changed").Enabled != "disabled" {
		t.Fatalf("disable: %v", err)
	}
	exec(t, s, `UPDATE `+trigTable+` SET status = 'SHIPPED' WHERE id = 1`)
	if got := table(t, s, `SELECT count(*) FROM `+testSchema+`.log`); got[0] != "0" {
		t.Fatalf("a disabled trigger ran: %v", got)
	}
	if list, err = change(t, s, "enable", "status_changed", nil); err != nil || triggerNamed(t, list, "status_changed").Enabled != "enabled" {
		t.Fatalf("enable: %v", err)
	}
	exec(t, s, `UPDATE `+trigTable+` SET status = 'DONE' WHERE id = 1`)
	if got := table(t, s, `SELECT what FROM `+testSchema+`.log`); strings.Join(got, ",") != "status 1 upi" {
		t.Fatalf("the enabled trigger didn't run: %v", got)
	}

	before := schemaState(t, s)
	if list, err = change(t, s, "drop", "touch", nil); err != nil || slices.ContainsFunc(list, func(x Trigger) bool { return x.Name == "touch" }) || len(list) != 3 {
		t.Fatalf("drop: %v %v", list, err)
	}
	after := schemaState(t, s)
	// Only that trigger went; its function stays.
	if strings.Replace(before, "\norders.touch O CREATE TRIGGER touch BEFORE INSERT OR UPDATE ON "+trigTable+" FOR EACH ROW EXECUTE FUNCTION "+testSchema+".touch()", "", 1) != after {
		t.Fatalf("drop changed more:\nbefore %s\nafter  %s", before, after)
	}
	if !strings.Contains(after, "\ntouch ") {
		t.Fatal("the function went with the trigger")
	}
}

func TestTriggerEditTriggerAndFunction(t *testing.T) {
	s := triggerFixture(t)
	plan, err := s.PlanTriggerChange(t.Context(), TriggerChange{Schema: testSchema, Table: "orders", Action: "edit-trigger", Trigger: 1, Name: "status_changed", Definition: "x",
		SQL: "CREATE TRIGGER status_changed AFTER UPDATE OF status, amount ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".notify_status('upi');"})
	if err != nil || len(plan.Statements) != 2 || plan.Statements[0] != `DROP TRIGGER "status_changed" ON "`+testSchema+`"."orders"` || !strings.HasSuffix(plan.Statements[1], "notify_status('upi')") {
		t.Fatalf("plan: %+v %v", plan, err)
	}

	list, err := change(t, s, "edit-trigger", "status_changed", func(c *TriggerChange) {
		c.SQL = "CREATE TRIGGER status_changed AFTER UPDATE OF status, amount ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".notify_status('upi2')"
	})
	if err != nil {
		t.Fatal(err)
	}
	if sc := triggerNamed(t, list, "status_changed"); strings.Join(sc.Columns, ",") != "status,amount" || sc.When != "" || sc.Arguments != "'upi2'" || sc.Comment != "" {
		t.Fatalf("edited: %+v", sc)
	}

	// The function: the plan names the other triggers it runs for; the new code runs from the next change.
	old := triggerNamed(t, list, "status_changed")
	plan, err = s.PlanTriggerChange(t.Context(), TriggerChange{Schema: testSchema, Table: "orders", Action: "edit-function", Trigger: old.OID, Name: old.Name, Definition: old.Definition,
		Function: old.FunctionOID, Code: old.Code, SQL: old.Code})
	if err != nil || !strings.Contains(strings.Join(plan.Warnings, " "), "late on "+trigTable+", paid_logged on "+testSchema+".payments, wiped on "+trigTable) {
		t.Fatalf("plan: %+v %v", plan, err)
	}
	list, err = change(t, s, "edit-function", "status_changed", func(c *TriggerChange) {
		c.SQL = strings.Replace(c.Code, "'status '", "'status v2 '", 1)
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(triggerNamed(t, list, "status_changed").Code, "'status v2 '") || triggerNamed(t, list, "status_changed").FunctionOID != old.FunctionOID {
		t.Fatal("the function wasn't replaced in place")
	}
	exec(t, s, `UPDATE `+trigTable+` SET amount = 11 WHERE id = 1`)
	if got := table(t, s, `SELECT what FROM `+testSchema+`.log`); strings.Join(got, ",") != "status v2 1 upi2" {
		t.Fatalf("the new code didn't run: %v", got)
	}
}

func TestTriggerCreate(t *testing.T) {
	s := triggerFixture(t)
	fn := `CREATE FUNCTION ` + testSchema + `.audit_amount() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO ` + testSchema + `.log (what) VALUES ('amount ' || NEW.amount); RETURN NEW; END $$;`
	list, err := change(t, s, "create", "", func(c *TriggerChange) {
		c.FunctionSQL = fn
		c.SQL = "CREATE TRIGGER audit_amount AFTER UPDATE OF amount ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".audit_amount();"
	})
	if err != nil {
		t.Fatal(err)
	}
	if a := triggerNamed(t, list, "audit_amount"); a.Function != testSchema+".audit_amount()" || !strings.Contains(a.Code, "'amount '") {
		t.Fatalf("made: %+v", a)
	}
	exec(t, s, `UPDATE `+trigTable+` SET amount = 99 WHERE id = 2`)
	if got := table(t, s, `SELECT what FROM `+testSchema+`.log`); strings.Join(got, ",") != "amount 99" {
		t.Fatalf("the new trigger didn't run: %v", got)
	}
	// With a function that exists: the trigger alone.
	if list, err = change(t, s, "create", "", func(c *TriggerChange) {
		c.SQL = "CREATE TRIGGER touch_again BEFORE UPDATE ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch()"
	}); err != nil || triggerNamed(t, list, "touch_again").Function != testSchema+".touch()" {
		t.Fatalf("existing function: %v", err)
	}
}

// Every refusal: the reason, and nothing in the schema changed.
func TestTriggerChangeRefusals(t *testing.T) {
	s := triggerFixture(t, `CREATE TABLE `+testSchema+`.other (id int)`)
	refuse := func(what, want string, action, name string, edit func(*TriggerChange)) {
		t.Helper()
		before := schemaState(t, s)
		_, err := change(t, s, action, name, edit)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: %v, want %q", what, err, want)
		}
		if !strings.Contains(err.Error(), "Nothing changed") {
			t.Errorf("%s: the message doesn't say nothing changed: %v", what, err)
		}
		if after := schemaState(t, s); after != before {
			t.Fatalf("%s changed something:\nbefore %s\nafter  %s", what, before, after)
		}
	}
	// Changed since it was loaded.
	refuse("a trigger someone edited", "changed since you loaded it", "drop", "status_changed", func(c *TriggerChange) { c.Definition += " " })
	refuse("a trigger someone dropped", "isn't there any more", "disable", "status_changed", func(c *TriggerChange) { c.Trigger = 4294967 })
	refuse("a function someone edited", "function changed since you loaded it", "edit-function", "status_changed", func(c *TriggerChange) {
		c.SQL = c.Code
		c.Code = strings.Replace(c.Code, "BEGIN", "BEGIN ", 1)
	})
	// Not the statement it must be.
	refuse("not a CREATE TRIGGER", "one CREATE TRIGGER statement", "edit-trigger", "status_changed", func(c *TriggerChange) { c.SQL = "DROP TABLE " + trigTable })
	refuse("not a CREATE OR REPLACE FUNCTION", "CREATE OR REPLACE FUNCTION", "edit-function", "status_changed", func(c *TriggerChange) { c.SQL = "CREATE FUNCTION x() RETURNS int LANGUAGE sql AS 'SELECT 1'" })
	refuse("two statements in one", "Only one statement can run here", "edit-trigger", "status_changed", func(c *TriggerChange) {
		c.SQL = "CREATE TRIGGER status_changed AFTER UPDATE ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch(); DROP TABLE " + testSchema + ".log"
	})
	// Not what it says it is.
	refuse("an edit that puts the trigger on another table", "another table", "edit-trigger", "status_changed", func(c *TriggerChange) {
		c.SQL = "CREATE TRIGGER status_changed AFTER INSERT ON " + testSchema + ".other FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch()"
	})
	refuse("a new trigger on another table", "another table", "create", "", func(c *TriggerChange) {
		c.SQL = "CREATE TRIGGER sneaky AFTER INSERT ON " + testSchema + ".other FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch()"
	})
	refuse("a function edit that makes another function", "this same function", "edit-function", "status_changed", func(c *TriggerChange) {
		c.SQL = strings.Replace(c.Code, "notify_status()", "notify_status2()", 1)
	})
	refuse("a function edit that changes its arguments", "cannot have declared arguments", "edit-function", "status_changed", func(c *TriggerChange) { // Postgres's own refusal
		c.SQL = strings.Replace(c.Code, "notify_status()", "notify_status(x int)", 1)
	})
	refuse("a new trigger whose CREATE OR REPLACE FUNCTION replaces one that exists", "exists already", "create", "", func(c *TriggerChange) {
		c.FunctionSQL = `CREATE OR REPLACE FUNCTION ` + testSchema + `.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`
		c.SQL = "CREATE TRIGGER newer BEFORE UPDATE ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch()"
	})
	refuse("a trigger with a name the table has", "already exists", "create", "", func(c *TriggerChange) {
		c.SQL = "CREATE TRIGGER touch BEFORE UPDATE ON " + trigTable + " FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch()"
	})
}

// Another transaction holds the table: the change waits 3 s at most, then
// gives up; nothing changes, and that transaction goes on as it was.
func TestTriggerChangeWaitsForTheLockBriefly(t *testing.T) {
	s := triggerFixture(t)
	run(t, s, "BEGIN")
	run(t, s, "UPDATE "+trigTable+" SET amount = 5 WHERE id = 2") // the editor's open transaction locks the table
	before := table(t, s, `SELECT tgenabled FROM pg_trigger WHERE tgname = 'status_changed'`)
	started := time.Now()
	_, err := change(t, s, "disable", "status_changed", nil)
	if err == nil || !strings.Contains(err.Error(), "Another transaction holds the table") {
		t.Fatalf("got %v", err)
	}
	if d := time.Since(started); d > 8*time.Second {
		t.Fatalf("waited %v", d)
	}
	if after := table(t, s, `SELECT tgenabled FROM pg_trigger WHERE tgname = 'status_changed'`); after[0] != before[0] {
		t.Fatalf("changed: %v → %v", before, after)
	}
	run(t, s, "ROLLBACK")
	if _, err := change(t, s, "disable", "status_changed", nil); err != nil {
		t.Fatalf("after the other transaction ended: %v", err)
	}
}

// A partitioned table's trigger is copied to each partition: making and
// dropping it there is still one change to this table.
func TestTriggerChangePartitionedTable(t *testing.T) {
	s := triggerFixture(t,
		`CREATE TABLE `+testSchema+`.events (id int, day date) PARTITION BY RANGE (day)`,
		`CREATE TABLE `+testSchema+`.events_2024 PARTITION OF `+testSchema+`.events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`,
		`CREATE TABLE `+testSchema+`.events_2025 PARTITION OF `+testSchema+`.events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')`,
	)
	if major := serverMajor(s.info.ServerVersion); major < 13 {
		t.Skip("partition triggers are internal before Postgres 13")
	}
	c := TriggerChange{Schema: testSchema, Table: "events", Action: "create",
		SQL: "CREATE TRIGGER stamp BEFORE INSERT ON " + testSchema + ".events FOR EACH ROW EXECUTE FUNCTION " + testSchema + ".touch()"}
	list, err := s.ChangeTrigger(t.Context(), c)
	if err != nil || len(list) != 1 {
		t.Fatalf("create on a partitioned table: %v %v", list, err)
	}
	parts, err := s.TableTriggers(t.Context(), testSchema, "events_2024")
	if err != nil || len(parts) != 1 || parts[0].Inherited != testSchema+".events" {
		t.Fatalf("the partition's copy: %+v %v", parts, err)
	}
	stamp := list[0]
	if _, err := s.ChangeTrigger(t.Context(), TriggerChange{Schema: testSchema, Table: "events", Action: "drop", Trigger: stamp.OID, Name: stamp.Name, Definition: stamp.Definition, Function: stamp.FunctionOID}); err != nil {
		t.Fatalf("drop: %v", err)
	}
	if parts, _ := s.TableTriggers(context.Background(), testSchema, "events_2025"); len(parts) != 0 {
		t.Fatalf("the copies stayed: %+v", parts)
	}
}
