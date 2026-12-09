package clickhouse

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
)

// Edits and deletes run as ClickHouse mutations: ALTER TABLE … UPDATE and
// DELETE FROM, each waiting until it has happened (mutations_sync). There
// are no transactions: each row is checked (still there, still as shown,
// one row only for its key) just before its own mutation, and a failure
// part way says how many rows went before it.

// RowEdit is one row's changed cells.
type RowEdit struct {
	Key    map[string]*string `json:"key"`    // EditTarget.Key name → this row's value
	Old    map[string]*string `json:"old"`    // column → its value when loaded; the save fails if it changed since
	Values map[string]*string `json:"values"` // column → new value; nil sets NULL
}

// SavedRow is one saved row as ClickHouse now holds it.
type SavedRow struct {
	Key    map[string]*string `json:"key"`
	Values map[string]*string `json:"values"` // each saved column, as ClickHouse shows it now (1.50 may read 1.5)
}

// RowDelete is one row to delete: its key, and the values the grid showed.
type RowDelete struct {
	Key map[string]*string `json:"key"`
	Old map[string]*string `json:"old"` // table column → its value when loaded; the delete fails if one changed
}

// SaveRows saves edited cells to target, one mutation per row, in order.
// Each row must still be there, as it was loaded (Old), and alone with its
// key: ClickHouse keys aren't unique, and a mutation would change every
// row that matched. Rows are checked first, all of them, then saved; if a
// later row fails, the earlier ones stay saved (no transactions) and the
// error says so.
func (s *Service) SaveRows(ctx context.Context, target EditTarget, edits []RowEdit) ([]SavedRow, error) {
	if len(edits) == 0 {
		return []SavedRow{}, nil
	}
	c, columns, err := s.editTable(ctx, target)
	if err != nil {
		return nil, err
	}
	plans, err := planEdits(ctx, c, target, columns, edits)
	if err != nil {
		return nil, err
	}
	return applyEdits(ctx, c, target, columns, edits, plans)
}

// editPlan is what one row's edit changes, checked before anything runs.
type editPlan struct {
	where   string
	p       *params
	sets    []string
	changed []string // the edited columns, sorted
}

// planEdits checks every edit (its columns, its values, its row as it is
// now) and makes its mutation; nothing is written.
func planEdits(ctx context.Context, c *client, target EditTarget, columns []column, edits []RowEdit) ([]editPlan, error) {
	byName := map[string]column{}
	for _, col := range columns {
		byName[col.Name] = col
	}
	plans := make([]editPlan, len(edits))
	for i, e := range edits {
		if len(e.Values) == 0 {
			return nil, fmt.Errorf("Row %d has no changed cells.", i+1)
		}
		p := &params{}
		where, err := rowWhere(target, byName, e.Key, e.Old, p)
		if err != nil {
			return nil, err
		}
		changed := sortedNames(e.Values)
		var sets []string
		for _, name := range changed {
			col, ok := byName[name]
			if !ok {
				return nil, fmt.Errorf("%s isn't a column of %s.%s.", name, target.Schema, target.Table)
			}
			if !col.Editable {
				return nil, fmt.Errorf("%s can't be changed: %s.", name, whyNotEditable(col))
			}
			v := e.Values[name]
			if v == nil {
				if !col.nullable {
					return nil, fmt.Errorf("%s can't be NULL: its type is %s.", name, col.Type)
				}
				sets = append(sets, quoteIdent(name)+" = NULL")
			} else {
				if err := checkValue(col.Type, *v); err != nil {
					return nil, fmt.Errorf("%s: %s. Nothing was saved.", name, err)
				}
				if err := checkCompound(ctx, c, col.Type, *v); err != nil {
					return nil, fmt.Errorf("%s: %s. Nothing was saved.", name, err)
				}
				sets = append(sets, quoteIdent(name)+" = "+typedValue(col.Type, *v, p))
			}
		}
		if err := checkRow(ctx, c, target, columns, e.Key, e.Old); err != nil {
			return nil, err
		}
		plans[i] = editPlan{where: where, p: p, sets: sets, changed: changed}
	}
	return plans, nil
}

// applyEdits runs the planned mutations one by one and reads each row back.
func applyEdits(ctx context.Context, c *client, target EditTarget, columns []column, edits []RowEdit, plans []editPlan) ([]SavedRow, error) {
	saved := make([]SavedRow, 0, len(edits))
	for i, pl := range plans {
		sql := fmt.Sprintf("ALTER TABLE %s UPDATE %s WHERE %s", quoteTable(target.Schema, target.Table), strings.Join(pl.sets, ", "), pl.where)
		if _, err := c.run(ctx, request{sql: sql, params: pl.p.m, settings: map[string]string{"mutations_sync": "2"}}, nil); err != nil {
			return nil, partWay("Saved", i, len(edits), toQueryError(err))
		}
		// As ClickHouse holds the row now (found by its key as it is now: a
		// whole-row key changes with the row); a row changed under the
		// mutation (its old values no longer matched) is left as it was.
		newKey := map[string]*string{}
		for name, v := range edits[i].Key {
			newKey[name] = v
		}
		for _, name := range target.Key {
			if v, changed := edits[i].Values[name]; changed {
				newKey[name] = v
			}
		}
		now, err := readRow(ctx, c, target, columns, newKey)
		if err != nil {
			return nil, partWay("Saved", i, len(edits), err)
		}
		if now == nil {
			return nil, partWay("Saved", i, len(edits), errors.New("the row was deleted while it was being saved"))
		}
		for _, name := range pl.changed {
			old, has := edits[i].Old[name]
			if has && sameText(now[name], old) && !sameText(old, edits[i].Values[name]) {
				return nil, partWay("Saved", i, len(edits), fmt.Errorf("the row changed while it was being saved (%s is still %s). Reload and try again", name, show(old)))
			}
		}
		values := map[string]*string{}
		for _, name := range pl.changed {
			values[name] = now[name]
		}
		saved = append(saved, SavedRow{Key: newKey, Values: values})
	}
	return saved, nil
}

// DeleteRows deletes rows of target, one mutation per row, in order, each
// checked first as SaveRows checks a row (there, as shown, alone with its
// key). It returns how many rows were deleted; a failure part way says how
// many went before it.
func (s *Service) DeleteRows(ctx context.Context, target EditTarget, rows []RowDelete) (int, error) {
	if len(rows) == 0 {
		return 0, nil
	}
	c, columns, err := s.editTable(ctx, target)
	if err != nil {
		return 0, err
	}
	byName := map[string]column{}
	for _, col := range columns {
		byName[col.Name] = col
	}
	wheres := make([]string, len(rows))
	ps := make([]*params, len(rows))
	for i, r := range rows {
		p := &params{}
		where, err := rowWhere(target, byName, r.Key, r.Old, p)
		if err != nil {
			return 0, err
		}
		if err := checkRow(ctx, c, target, columns, r.Key, r.Old); err != nil {
			return 0, err
		}
		wheres[i], ps[i] = where, p
	}
	table := quoteTable(target.Schema, target.Table)
	lightweight := target.Engine != "Memory" // DELETE FROM: the rows go at once, the parts are rewritten later
	for i := range rows {
		if testHooks.beforeDelete != nil {
			testHooks.beforeDelete(i)
		}
		if err := deleteRow(ctx, c, table, wheres[i], ps[i], &lightweight); err != nil {
			return i, partWay("Deleted", i, len(rows), err)
		}
		now, err := readRow(ctx, c, target, columns, rows[i].Key)
		if err != nil {
			return i, partWay("Deleted", i, len(rows), err)
		}
		if now != nil {
			return i, partWay("Deleted", i, len(rows), errors.New("the row is still there: it changed while it was being deleted. Reload and try again"))
		}
	}
	return len(rows), nil
}

// testHooks lets the tests get between a delete's steps, as another
// client would. Nil outside tests.
var testHooks struct {
	beforeDelete func(i int) // before row i's own DELETE, after every row was checked
}

// deleteRow deletes the rows matching where: a lightweight DELETE FROM
// where the engine takes one, else (Memory, and ClickHouse before 23.3)
// the ALTER TABLE … DELETE mutation, waited for.
func deleteRow(ctx context.Context, c *client, table, where string, p *params, lightweight *bool) error {
	if *lightweight {
		_, err := c.run(ctx, request{sql: fmt.Sprintf("DELETE FROM %s WHERE %s", table, where), params: p.m, settings: map[string]string{"lightweight_deletes_sync": "2", "mutations_sync": "2"}}, nil)
		var qe *QueryError
		if err == nil || !errors.As(err, &qe) || !(qe.number == errNotImplemented || qe.number == errSyntax || qe.number == errBadArguments || qe.number == errUnknownSetting) {
			return toQueryErrorOrNil(err)
		}
		*lightweight = false // this server or engine hasn't got it: the mutation, from here on
	}
	_, err := c.run(ctx, request{sql: fmt.Sprintf("ALTER TABLE %s DELETE WHERE %s", table, where), params: p.m, settings: map[string]string{"mutations_sync": "2"}}, nil)
	return toQueryErrorOrNil(err)
}

func toQueryErrorOrNil(err error) error {
	if err == nil {
		return nil
	}
	return toQueryError(err)
}

// editTable is the open client and target's columns, once target is checked.
func (s *Service) editTable(ctx context.Context, target EditTarget) (*client, []column, error) {
	s.mu.Lock()
	c, generation := s.client, s.generation
	s.mu.Unlock()
	if c == nil {
		return nil, nil, errors.New("Not connected.")
	}
	if target.Conn != generation {
		return nil, nil, errors.New("These rows were read over an earlier connection. Reload them, then edit.")
	}
	if len(target.Key) == 0 {
		return nil, nil, errors.New("Nothing can tell this table's rows apart, so none can be changed.")
	}
	rel, err := findTable(ctx, c, target.Schema, target.Table)
	if err != nil {
		return nil, nil, toQueryError(err)
	}
	if rel == nil {
		return nil, nil, fmt.Errorf("Table %s.%s is gone.", target.Schema, target.Table)
	}
	if why := rel.readOnly(); why != "" {
		return nil, nil, fmt.Errorf("%s.%s is read-only: %s.", target.Schema, target.Table, why)
	}
	if target.UUID != "" && rel.uuid != "" && rel.uuid != target.UUID {
		return nil, nil, fmt.Errorf("Table %s.%s was dropped and made again since these rows were read. Reload them, then edit.", target.Schema, target.Table)
	}
	columns, err := tableColumns(ctx, c, target.Schema, target.Table)
	if err != nil {
		return nil, nil, toQueryError(err)
	}
	return c, columns, nil
}

// rowWhere finds one row: its key columns, plus every value the grid showed
// (old) that ClickHouse can compare, so a row that changed meanwhile isn't
// touched. Values that can't be compared (JSON), and ALIAS columns (a
// lightweight DELETE can't name one: they're computed from the others, which
// are compared), are checked in Go instead (checkRow).
func rowWhere(target EditTarget, byName map[string]column, key, old map[string]*string, p *params) (string, error) {
	var conds []string
	for _, name := range target.Key {
		col, ok := byName[name]
		if !ok {
			return "", fmt.Errorf("Key column %s isn't in %s.%s any more. Reload.", name, target.Schema, target.Table)
		}
		v, ok := key[name]
		if !ok {
			return "", fmt.Errorf("The row's key is missing %s. Reload.", name)
		}
		conds = append(conds, condition(col, v, p))
	}
	inKey := map[string]bool{}
	for _, name := range target.Key {
		inKey[name] = true
	}
	for _, name := range sortedNames(old) {
		col, ok := byName[name]
		if !ok {
			return "", fmt.Errorf("Column %s isn't in %s.%s any more. Reload.", name, target.Schema, target.Table)
		}
		if inKey[name] || !comparable(col.Type) || col.defaultKind == "ALIAS" {
			continue
		}
		conds = append(conds, condition(col, old[name], p))
	}
	return strings.Join(conds, " AND "), nil
}

// condition is col = value, or col IS NULL.
func condition(col column, v *string, p *params) string {
	if v == nil {
		return quoteIdent(col.Name) + " IS NULL"
	}
	return quoteIdent(col.Name) + " = " + typedValue(col.Type, *v, p)
}

// checkRow reads the row key names and makes sure it is there, alone, and
// still holds old's values (every column old names, compared as text).
func checkRow(ctx context.Context, c *client, target EditTarget, columns []column, key, old map[string]*string) error {
	now, err := readRow(ctx, c, target, columns, key)
	if err != nil {
		return err
	}
	if now == nil {
		return fmt.Errorf("The row with %s isn't there any more: it was deleted, or its key changed. Reload.", describeKey(target, key))
	}
	for _, name := range sortedNames(old) {
		if v, has := now[name]; has && !sameText(v, old[name]) {
			return fmt.Errorf("The row with %s changed since you loaded it: %s is now %s. Reload and try again.", describeKey(target, key), name, show(v))
		}
	}
	return nil
}

// readRow is the row with this key as ClickHouse holds it now (every
// column), nil if there is none, or an error if several rows share the key.
func readRow(ctx context.Context, c *client, target EditTarget, columns []column, key map[string]*string) (map[string]*string, error) {
	byName := map[string]column{}
	names := make([]string, len(columns))
	for i, col := range columns {
		byName[col.Name] = col
		names[i] = quoteIdent(col.Name)
	}
	p := &params{}
	var conds []string
	for _, name := range target.Key {
		col, ok := byName[name]
		if !ok {
			return nil, fmt.Errorf("Key column %s isn't in %s.%s any more. Reload.", name, target.Schema, target.Table)
		}
		v, ok := key[name]
		if !ok {
			return nil, fmt.Errorf("The row's key is missing %s. Reload.", name)
		}
		conds = append(conds, condition(col, v, p))
	}
	sql := fmt.Sprintf("SELECT %s FROM %s WHERE %s LIMIT 2", strings.Join(names, ", "), quoteTable(target.Schema, target.Table), strings.Join(conds, " AND "))
	rows, _, err := c.rows(ctx, request{sql: sql, params: p.m})
	if err != nil {
		return nil, toQueryError(err)
	}
	switch len(rows) {
	case 0:
		return nil, nil
	case 1:
		row := map[string]*string{}
		for i, col := range columns {
			row[col.Name] = rows[0][i]
		}
		return row, nil
	}
	return nil, fmt.Errorf("Several rows share %s, so SpyDB won't change them: a mutation would change them all. Use the query editor.", describeKey(target, key))
}

// describeKey is "id = 5, s = 'one'", for messages.
func describeKey(target EditTarget, key map[string]*string) string {
	parts := make([]string, 0, len(target.Key))
	for _, name := range target.Key {
		parts = append(parts, name+" = "+show(key[name]))
	}
	return strings.Join(parts, ", ")
}

// show is a value for a message: quoted, or NULL.
func show(v *string) string {
	if v == nil {
		return "NULL"
	}
	return "'" + *v + "'"
}

// whyNotEditable says why a column can't be updated.
func whyNotEditable(col column) string {
	switch {
	case col.PrimaryKey:
		return "it's in the sorting key, which ClickHouse can't update"
	case col.defaultKind == "MATERIALIZED":
		return "it's MATERIALIZED, computed by ClickHouse"
	case col.defaultKind == "ALIAS":
		return "it's an ALIAS, computed by ClickHouse"
	case dynamic(col.Type):
		return "ClickHouse can't update a " + baseType(col.Type) + " column in place"
	}
	return "ClickHouse can't change it"
}

// partWay wraps a failure after some rows were done: ClickHouse has no
// transactions, so those stay done.
func partWay(verb string, done, total int, err error) error {
	msg := strings.TrimSuffix(err.Error(), ".")
	if done == 0 {
		return errors.New(sentence(msg + " (nothing was " + strings.ToLower(verb) + ")"))
	}
	return fmt.Errorf("%s %d of %d rows, then the next failed: %s. ClickHouse has no transactions, so the %d stay %s; reload to see them.",
		verb, done, total, msg, done, strings.ToLower(verb))
}

func sortedNames(m map[string]*string) []string {
	names := make([]string, 0, len(m))
	for name := range m {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// sameText compares two values: both NULL, or the same text.
func sameText(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
