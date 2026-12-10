package postgres

import (
	"context"
	"errors"
	"strings"
)

// Trigger is one trigger of a table (or view): when it fires, what it
// runs, and the code of the function it runs. Postgres's own triggers (a
// foreign key's checks) are left out; a constraint trigger is in.
type Trigger struct {
	OID         uint32   `json:"oid"` // the trigger, as loaded: a change is checked against it
	Name        string   `json:"name"`
	Timing      string   `json:"timing"`     // BEFORE, AFTER or INSTEAD OF
	Events      []string `json:"events"`     // INSERT, UPDATE, DELETE, TRUNCATE
	Columns     []string `json:"columns"`    // UPDATE OF these columns only; empty for any column
	ForEach     string   `json:"forEach"`    // ROW or STATEMENT
	When        string   `json:"when"`       // the WHEN condition, "" if none
	Enabled     string   `json:"enabled"`    // enabled, disabled, replica (fires only for replication) or always
	Constraint  bool     `json:"constraint"` // a CONSTRAINT TRIGGER (can be deferred)
	FunctionOID uint32   `json:"functionOid"`
	Function    string   `json:"function"`   // schema-qualified, with its arguments' types: "public.notify_status()"
	Arguments   string   `json:"arguments"`  // the trigger's arguments to the function, as in its CREATE TRIGGER; "" if none
	Language    string   `json:"language"`   // plpgsql, sql, c…
	Code        string   `json:"code"`       // the function's CREATE OR REPLACE FUNCTION, as Postgres prints it
	Definition  string   `json:"definition"` // the trigger's CREATE TRIGGER statement
	Comment     string   `json:"comment"`    // COMMENT ON TRIGGER, "" if none
	UsedBy      []string `json:"usedBy"`     // the other triggers that run the same function: "audit on public.payments"
	Inherited   string   `json:"inherited"`  // a partition's copy of its partitioned table's trigger: that table ("public.orders"), else ""
}

// tableTriggersQuery reads a table's triggers from the catalogs. tgtype is
// a bit mask: 1 FOR EACH ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE,
// 32 TRUNCATE, 64 INSTEAD OF (else AFTER).
const tableTriggersQuery = `
SELECT t.oid, t.tgname, t.tgtype::int, t.tgenabled::text, t.tgconstraint <> 0,
       ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr) ORDER BY a.attnum),
       p.oid,
       pg_catalog.quote_ident(pn.nspname) || '.' || pg_catalog.quote_ident(p.proname)
         || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')',
       l.lanname,
       pg_catalog.pg_get_functiondef(p.oid),
       pg_catalog.pg_get_triggerdef(t.oid, true),
       COALESCE(pg_catalog.obj_description(t.oid, 'pg_trigger'), ''),
       ARRAY(SELECT o.tgname::text || ' on ' || pg_catalog.quote_ident(on_.nspname) || '.' || pg_catalog.quote_ident(oc.relname)
             FROM pg_catalog.pg_trigger o
             JOIN pg_catalog.pg_class oc ON oc.oid = o.tgrelid
             JOIN pg_catalog.pg_namespace on_ ON on_.oid = oc.relnamespace
             WHERE o.tgfoid = t.tgfoid AND o.oid <> t.oid AND NOT o.tgisinternal
             ORDER BY 1),
       -- tgparentid (Postgres 13+): a partition's copy of its parent's trigger
       COALESCE((SELECT pg_catalog.quote_ident(pn2.nspname) || '.' || pg_catalog.quote_ident(pc.relname)
                 FROM pg_catalog.pg_trigger pt
                 JOIN pg_catalog.pg_class pc ON pc.oid = pt.tgrelid
                 JOIN pg_catalog.pg_namespace pn2 ON pn2.oid = pc.relnamespace
                 WHERE pt.oid = NULLIF(pg_catalog.to_jsonb(t) ->> 'tgparentid', '0')::oid), '')
FROM pg_catalog.pg_trigger t
JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
JOIN pg_catalog.pg_language l ON l.oid = p.prolang
WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
ORDER BY t.tgname`

// TableTriggers lists a table's triggers, A to Z, each with its function's
// code (one catalog query on the pool: nothing in the table is read, and
// nothing runs).
func (s *DBService) TableTriggers(ctx context.Context, schema, table string) ([]Trigger, error) {
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return nil, errors.New("Not connected.")
	}
	rows, err := pool.Query(ctx, tableTriggersQuery, schema, table)
	if err != nil {
		return nil, toQueryError(err)
	}
	defer rows.Close()
	out := []Trigger{}
	for rows.Next() {
		var t Trigger
		var mask int
		var enabled string
		if err := rows.Scan(&t.OID, &t.Name, &mask, &enabled, &t.Constraint, &t.Columns, &t.FunctionOID, &t.Function, &t.Language, &t.Code, &t.Definition, &t.Comment, &t.UsedBy, &t.Inherited); err != nil {
			return nil, err
		}
		t.Timing, t.Events, t.ForEach = triggerType(mask)
		t.Enabled = triggerEnabled(enabled)
		t.When, t.Arguments = triggerParts(t.Definition)
		if t.Columns == nil {
			t.Columns = []string{}
		}
		if t.UsedBy == nil {
			t.UsedBy = []string{}
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, toQueryError(err)
	}
	return out, nil
}

// triggerType reads pg_trigger.tgtype: 1 FOR EACH ROW, 2 BEFORE, 4 INSERT,
// 8 DELETE, 16 UPDATE, 32 TRUNCATE, 64 INSTEAD OF.
func triggerType(mask int) (timing string, events []string, forEach string) {
	timing = "AFTER"
	switch {
	case mask&64 != 0:
		timing = "INSTEAD OF"
	case mask&2 != 0:
		timing = "BEFORE"
	}
	events = []string{}
	for _, e := range []struct {
		bit  int
		name string
	}{{4, "INSERT"}, {16, "UPDATE"}, {8, "DELETE"}, {32, "TRUNCATE"}} {
		if mask&e.bit != 0 {
			events = append(events, e.name)
		}
	}
	forEach = "STATEMENT"
	if mask&1 != 0 {
		forEach = "ROW"
	}
	return timing, events, forEach
}

// triggerEnabled is pg_trigger.tgenabled in words (as ALTER TABLE … ENABLE
// … TRIGGER sets it).
func triggerEnabled(code string) string {
	switch code {
	case "D":
		return "disabled"
	case "R":
		return "replica" // ENABLE REPLICA TRIGGER: fires only when the session replicates
	case "A":
		return "always" // ENABLE ALWAYS TRIGGER: fires in replication too
	}
	return "enabled"
}

// triggerParts takes the WHEN condition and the function's arguments out of
// a CREATE TRIGGER statement as pg_get_triggerdef prints it:
// "… FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION f('a')".
// Postgres has no function for either: tgqual can't be printed with
// pg_get_expr (it names OLD and NEW), and tgargs is raw bytes.
func triggerParts(def string) (when, args string) {
	exec := strings.LastIndex(def, " EXECUTE FUNCTION ")
	if exec < 0 {
		exec = strings.LastIndex(def, " EXECUTE PROCEDURE ")
	}
	if exec < 0 {
		return "", ""
	}
	if open := strings.Index(def[exec:], "("); open >= 0 && strings.HasSuffix(def, ")") {
		args = def[exec+open+1 : len(def)-1]
	}
	head := def[:exec]
	if w := strings.Index(head, " WHEN ("); w >= 0 {
		when = strings.TrimSpace(head[w+len(" WHEN "):])
		// pg_get_triggerdef wraps the condition in one more pair of parentheses.
		if strings.HasPrefix(when, "((") && strings.HasSuffix(when, "))") {
			when = when[1 : len(when)-1]
		}
	}
	return when, args
}
