package postgres

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
)

// TriggerChange is one change to a table's triggers, as the Triggers panel
// asks for it. Every action but create names the trigger as it was loaded
// (OID and CREATE TRIGGER text), and edit-function the function's code as
// loaded: if either changed since, nothing is changed.
type TriggerChange struct {
	Schema      string `json:"schema"`
	Table       string `json:"table"`
	Action      string `json:"action"` // enable, disable, drop, edit-trigger, edit-function, create
	Trigger     uint32 `json:"trigger"`
	Name        string `json:"name"`        // the trigger's name, as loaded
	Definition  string `json:"definition"`  // its CREATE TRIGGER, as loaded
	Function    uint32 `json:"function"`    // its function's OID, as loaded
	Code        string `json:"code"`        // its function's code, as loaded (edit-function)
	SQL         string `json:"sql"`         // edit-trigger, create: the CREATE TRIGGER to run; edit-function: the CREATE OR REPLACE FUNCTION
	FunctionSQL string `json:"functionSql"` // create: a CREATE FUNCTION to run first, or ""
}

// TriggerPlan is what a change runs, shown before it runs: its statements,
// in order, in one transaction, and what to know first.
type TriggerPlan struct {
	Statements []string `json:"statements"`
	Warnings   []string `json:"warnings"`
}

// The time limits of a change: how long Postgres may wait for the table's
// lock (a long transaction holding it would else make every query on the
// table queue behind the change), and how long a statement may run.
const (
	triggerLockWait  = "3s"
	triggerStatement = "60s"
)

var (
	createTriggerStart  = regexp.MustCompile(`(?is)^create\s+(or\s+replace\s+)?(constraint\s+)?trigger\s`)
	createFunctionStart = regexp.MustCompile(`(?is)^create\s+(or\s+replace\s+)?function\s`)
	replaceStart        = regexp.MustCompile(`(?is)^create\s+or\s+replace\s`)
)

// PlanTriggerChange checks a change and says what it would run, with its
// warnings (another trigger that runs the same function, the lock). It
// changes nothing.
func (s *DBService) PlanTriggerChange(ctx context.Context, c TriggerChange) (TriggerPlan, error) {
	statements, err := triggerStatements(c)
	if err != nil {
		return TriggerPlan{}, err
	}
	plan := TriggerPlan{Statements: statements, Warnings: []string{}}
	table := pgx.Identifier{c.Schema, c.Table}.Sanitize()
	switch c.Action {
	case "edit-function":
		s.mu.Lock()
		pool := s.pool
		s.mu.Unlock()
		if pool == nil {
			return TriggerPlan{}, errors.New("Not connected.")
		}
		var users []string
		if err := pool.QueryRow(ctx, `SELECT ARRAY(SELECT t.tgname::text || ' on ' || pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname)
			FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			WHERE t.tgfoid = $1 AND t.oid <> $2 AND NOT t.tgisinternal ORDER BY 1)`, c.Function, c.Trigger).Scan(&users); err != nil {
			return TriggerPlan{}, toQueryError(err)
		}
		if len(users) > 0 {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("Other triggers run this function too: %s. The new code applies to them as well.", strings.Join(users, ", ")))
		}
		plan.Warnings = append(plan.Warnings, "The new code applies from the next row change on.")
	case "drop":
		plan.Warnings = append(plan.Warnings, "The trigger's function stays: drop it on its own if nothing else uses it.")
		fallthrough
	default:
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("Postgres locks %s for a moment. If it can't get the lock within %s (another transaction holds it), nothing changes.", table, triggerLockWait))
	}
	if c.Action == "disable" {
		plan.Warnings = append(plan.Warnings, "Until it is enabled again, changes to the table don't run it.")
	}
	return plan, nil
}

// triggerStatements are the statements a change runs, after the checks of
// what the text may be: one CREATE TRIGGER, one CREATE FUNCTION.
func triggerStatements(c TriggerChange) ([]string, error) {
	if c.Schema == "" || c.Table == "" {
		return nil, errors.New("Pick a table first.")
	}
	table := pgx.Identifier{c.Schema, c.Table}.Sanitize()
	name := pgx.Identifier{c.Name}.Sanitize()
	needsTrigger := c.Action != "create"
	if needsTrigger && (c.Trigger == 0 || c.Name == "" || c.Definition == "") {
		return nil, errors.New("Pick a trigger first.")
	}
	trimmed := func(sql string) string {
		return strings.TrimRight(strings.TrimSpace(sql[skipBlank(sql, 0):]), "; \t\r\n")
	}
	triggerSQL := func() (string, error) {
		sql := trimmed(c.SQL)
		if !createTriggerStart.MatchString(sql) {
			return "", errors.New("The trigger must be one CREATE TRIGGER statement.")
		}
		return sql, nil
	}
	switch c.Action {
	case "enable":
		return []string{fmt.Sprintf("ALTER TABLE %s ENABLE TRIGGER %s", table, name)}, nil
	case "disable":
		return []string{fmt.Sprintf("ALTER TABLE %s DISABLE TRIGGER %s", table, name)}, nil
	case "drop":
		return []string{fmt.Sprintf("DROP TRIGGER %s ON %s", name, table)}, nil
	case "edit-trigger":
		sql, err := triggerSQL()
		if err != nil {
			return nil, err
		}
		// Postgres 14 has CREATE OR REPLACE TRIGGER; a DROP and a CREATE in one transaction works on every version.
		return []string{fmt.Sprintf("DROP TRIGGER %s ON %s", name, table), sql}, nil
	case "edit-function":
		sql := trimmed(c.SQL)
		if !createFunctionStart.MatchString(sql) || !replaceStart.MatchString(sql) {
			return nil, errors.New("The function must be one CREATE OR REPLACE FUNCTION statement, for the same function.")
		}
		if c.Function == 0 || c.Code == "" {
			return nil, errors.New("Pick a trigger first.")
		}
		return []string{sql}, nil
	case "create":
		var out []string
		if fn := trimmed(c.FunctionSQL); fn != "" {
			if !createFunctionStart.MatchString(fn) {
				return nil, errors.New("The function must be one CREATE FUNCTION statement (or leave it empty to run a function that exists).")
			}
			out = append(out, fn)
		}
		sql, err := triggerSQL()
		if err != nil {
			return nil, err
		}
		return append(out, sql), nil
	}
	return nil, fmt.Errorf("Unknown change %q.", c.Action)
}

// ChangeTrigger runs a change (PlanTriggerChange's statements) in one
// transaction on a pool connection, never on the editor's, with the editor
// session's role and search_path. Before it changes anything it checks that
// the trigger and its function are as they were loaded; after, that the
// change did exactly what it says (one trigger replaced on this table, the
// same function replaced, one new function made…). Any check that fails
// rolls everything back. It returns the table's triggers afterwards.
func (s *DBService) ChangeTrigger(ctx context.Context, c TriggerChange) ([]Trigger, error) {
	statements, err := triggerStatements(c)
	if err != nil {
		return nil, triggerError(err)
	}
	s.mu.Lock()
	pool, editor := s.pool, s.editor
	s.mu.Unlock()
	if pool == nil {
		return nil, errors.New("Not connected.")
	}
	settings, _, _ := s.explainSession(ctx, editor)

	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)", triggerLockWait, triggerStatement); err != nil {
			return err
		}
		if err := applySession(ctx, tx, settings); err != nil {
			return err
		}
		var rel uint32
		err := tx.QueryRow(ctx, `SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, c.Schema, c.Table).Scan(&rel)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%s isn't there any more.", pgx.Identifier{c.Schema, c.Table}.Sanitize())
		}
		if err != nil {
			return err
		}
		// The table's lock first (the one the change itself takes), so nothing changes between the checks and the change.
		if c.Action != "edit-function" {
			mode := "SHARE ROW EXCLUSIVE"
			if c.Action == "drop" || c.Action == "edit-trigger" {
				mode = "ACCESS EXCLUSIVE"
			}
			if _, err := tx.Exec(ctx, fmt.Sprintf("LOCK TABLE %s IN %s MODE", pgx.Identifier{c.Schema, c.Table}.Sanitize(), mode)); err != nil {
				return err
			}
		}
		if c.Action != "create" {
			if err := sameTrigger(ctx, tx, c, rel); err != nil {
				return err
			}
		}
		before, err := catalogCounts(ctx, tx, rel)
		if err != nil {
			return err
		}
		for _, sql := range statements {
			// The extended protocol takes one statement only, so "CREATE TRIGGER …; DROP TABLE …" is
			// refused by Postgres. (pgx's Exec without arguments uses the simple protocol, which runs both.)
			if _, err := tx.Conn().PgConn().ExecParams(ctx, sql, nil, nil, nil, nil).Close(); err != nil {
				return err
			}
		}
		after, err := catalogCounts(ctx, tx, rel)
		if err != nil {
			return err
		}
		return checkTriggerChange(ctx, tx, c, before, after)
	})
	if err != nil {
		return nil, triggerError(err)
	}
	return s.TableTriggers(ctx, c.Schema, c.Table)
}

// sameTrigger refuses a change when the trigger, or (for edit-function) its
// function, isn't what was loaded any more.
func sameTrigger(ctx context.Context, tx pgx.Tx, c TriggerChange, rel uint32) error {
	var on uint32
	var def string
	var fn uint32
	err := tx.QueryRow(ctx, `SELECT t.tgrelid, pg_catalog.pg_get_triggerdef(t.oid, true), t.tgfoid FROM pg_catalog.pg_trigger t WHERE t.oid = $1 AND NOT t.tgisinternal`, c.Trigger).Scan(&on, &def, &fn)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("The trigger %s isn't there any more: someone dropped it. Nothing changed: reload the triggers.", c.Name)
	}
	if err != nil {
		return err
	}
	if on != rel || def != c.Definition || fn != c.Function {
		return fmt.Errorf("The trigger %s changed since you loaded it. Nothing changed: reload the triggers.", c.Name)
	}
	if c.Action == "edit-function" {
		var code string
		if err := tx.QueryRow(ctx, "SELECT pg_catalog.pg_get_functiondef($1)", c.Function).Scan(&code); err != nil {
			return err
		}
		if code != c.Code {
			return errors.New("The function changed since you loaded it (someone else saved it). Nothing changed: reload the triggers.")
		}
	}
	return nil
}

// counts are what a change may alter, read before and after it: the
// triggers of every other table, every function, and this table's triggers.
// A trigger on a partitioned table is copied to each partition, so the
// table's partitions count as the table.
type counts struct {
	others    int64             // non-internal triggers of other tables (not this one or its partitions)
	functions int64             // functions in the database
	relations int64             // tables, views, indexes… (not temporary ones: other sessions make those all the time)
	onTable   map[uint32]string // this table's own triggers: OID → name
}

func catalogCounts(ctx context.Context, tx pgx.Tx, rel uint32) (counts, error) {
	c := counts{onTable: map[uint32]string{}}
	if err := tx.QueryRow(ctx, `WITH RECURSIVE tree(oid) AS (SELECT $1::oid UNION ALL SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN tree ON i.inhparent = tree.oid)
		SELECT (SELECT count(*) FROM pg_catalog.pg_trigger WHERE NOT tgisinternal AND tgrelid NOT IN (SELECT oid FROM tree)),
		       (SELECT count(*) FROM pg_catalog.pg_proc),
		       (SELECT count(*) FROM pg_catalog.pg_class WHERE relpersistence <> 't')`, rel).Scan(&c.others, &c.functions, &c.relations); err != nil {
		return c, err
	}
	rows, err := tx.Query(ctx, `SELECT oid, tgname FROM pg_catalog.pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal`, rel)
	if err != nil {
		return c, err
	}
	defer rows.Close()
	for rows.Next() {
		var oid uint32
		var name string
		if err := rows.Scan(&oid, &name); err != nil {
			return c, err
		}
		c.onTable[oid] = name
	}
	return c, rows.Err()
}

// checkTriggerChange is the last check, before the commit: the change did
// what it says, and nothing else.
func checkTriggerChange(ctx context.Context, tx pgx.Tx, c TriggerChange, before, after counts) error {
	added := 0
	for oid := range after.onTable {
		if _, ok := before.onTable[oid]; !ok {
			added++
		}
	}
	_, stillThere := after.onTable[c.Trigger]
	grew := len(after.onTable) - len(before.onTable)
	if after.others != before.others {
		return errors.New("The statement changed triggers of another table. Nothing changed.")
	}
	if after.relations != before.relations {
		return errors.New("The statement made or dropped a table, view or index. Nothing changed.")
	}
	switch c.Action {
	case "enable", "disable":
		var state string
		if err := tx.QueryRow(ctx, "SELECT tgenabled::text FROM pg_catalog.pg_trigger WHERE oid = $1", c.Trigger).Scan(&state); err != nil {
			return err
		}
		if (c.Action == "enable") != (state != "D") || added != 0 || grew != 0 {
			return errors.New("The trigger didn't change as asked. Nothing changed.")
		}
	case "drop":
		if stillThere || added != 0 || grew != -1 {
			return errors.New("The trigger wasn't dropped alone. Nothing changed.")
		}
	case "edit-trigger":
		if stillThere || added != 1 || grew != 0 {
			return errors.New("The CREATE TRIGGER must make one trigger on this table, in place of the one edited. Nothing changed.")
		}
		if after.functions != before.functions {
			return errors.New("The change made or dropped a function. Nothing changed.")
		}
	case "create":
		if added != 1 || grew != 1 {
			return errors.New("The CREATE TRIGGER must make one trigger on this table. Nothing changed.")
		}
		want := before.functions
		if strings.TrimSpace(c.FunctionSQL) != "" {
			want++
		}
		if after.functions != want {
			return errors.New("A function with that name and those arguments exists already: CREATE FUNCTION would replace it, and other code may use it. Pick another name, or leave the function empty and name the existing one in the trigger. Nothing changed.")
		}
	case "edit-function":
		var code string
		if err := tx.QueryRow(ctx, "SELECT pg_catalog.pg_get_functiondef($1)", c.Function).Scan(&code); err != nil {
			return errors.New("The function isn't there any more after the change. Nothing changed.")
		}
		if after.functions != before.functions || code == c.Code || added != 0 || grew != 0 {
			return errors.New("The statement must replace this same function (the same name and arguments), and only it. Nothing changed.")
		}
	}
	return nil
}

// triggerError says what went wrong, with "Nothing changed." where Postgres's
// own error doesn't say so; a lock that couldn't be had says why.
func triggerError(err error) error {
	qe := toQueryError(err)
	switch qe.Code {
	case "55P03": // lock_not_available
		qe.Message = fmt.Sprintf("Another transaction holds the table (Postgres waited %s for its lock). Nothing changed: try again in a moment.", triggerLockWait)
	case "57014":
		qe.Message = fmt.Sprintf("The change took longer than %s and was stopped. Nothing changed.", triggerStatement)
	case "42601":
		if strings.Contains(strings.ToLower(qe.Message), "multiple commands") {
			qe.Message = "Only one statement can run here: remove the others. Nothing changed."
		}
	}
	if !strings.Contains(qe.Message, "Nothing changed") {
		qe.Message = strings.TrimRight(qe.Message, ".") + ". Nothing changed."
	}
	return qe
}
