package filesdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// Edits, new rows and deletes run in one DuckDB transaction on a
// connection of their own: everything is written, or nothing. Rows are
// found by rowid, and each change also checks the row still holds the
// values the grid showed (as text, CAST(… AS VARCHAR), as TableData read
// them), so a row changed since it was loaded is never overwritten.

// RowEdit is one row's changed cells.
type RowEdit struct {
	Key    map[string]*string `json:"key"`    // {"rowid": "12"}
	Old    map[string]*string `json:"old"`    // column → its value when loaded; the save fails if it changed since
	Values map[string]*string `json:"values"` // column → new value; nil sets NULL
}

// SavedRow is one saved row as DuckDB now holds it.
type SavedRow struct {
	Key    map[string]*string `json:"key"`
	Values map[string]*string `json:"values"` // each saved column, as DuckDB shows it now (1.50 may read 1.5)
}

// RowDelete is one row to delete: its key, and the values the grid showed.
type RowDelete struct {
	Key map[string]*string `json:"key"`
	Old map[string]*string `json:"old"` // column → its value when loaded; the delete fails if one changed
}

// RowInsert is one new row (Clone row in the grid): column → value, nil for
// NULL. A column left out takes its DEFAULT, or NULL.
type RowInsert struct {
	Values map[string]*string `json:"values"`
}

// Changes is what SaveChanges wrote: each edited row as saved, then each
// new row as added.
type Changes struct {
	Saved []SavedRow `json:"saved"`
	Added []SavedRow `json:"added"`
}

const nothingSaved = "Nothing was saved."

// SaveRows saves edited cells to target, all rows in one transaction.
func (s *Service) SaveRows(ctx context.Context, target EditTarget, edits []RowEdit) ([]SavedRow, error) {
	changes, err := s.SaveChanges(ctx, target, edits, nil)
	if err != nil {
		return nil, err
	}
	return changes.Saved, nil
}

// SaveChanges applies the grid's edits and adds its new rows in one
// transaction. The edits run first, so a new row can take a unique value
// an edit gave up.
func (s *Service) SaveChanges(ctx context.Context, target EditTarget, edits []RowEdit, inserts []RowInsert) (Changes, error) {
	changes := Changes{Saved: []SavedRow{}, Added: []SavedRow{}}
	if len(edits) == 0 && len(inserts) == 0 {
		return changes, nil
	}
	w, err := s.beginWrite(ctx, target, nothingSaved)
	if err != nil {
		return Changes{}, err
	}
	defer w.tx.Rollback() // no-op after Commit
	table := quoteTable(target.Schema, target.Table)
	for i, e := range edits {
		row, err := w.update(ctx, table, e)
		if err != nil {
			return Changes{}, withNothing(rowProblem("Row", i, len(edits), err), nothingSaved)
		}
		changes.Saved = append(changes.Saved, row)
	}
	for i, ins := range inserts {
		row, err := w.insert(ctx, table, ins)
		if err != nil {
			return Changes{}, withNothing(rowProblem("New row", i, len(inserts), err), nothingSaved)
		}
		changes.Added = append(changes.Added, row)
	}
	if err := w.tx.Commit(); err != nil {
		return Changes{}, withNothing(queryError(err), nothingSaved)
	}
	s.markEdited(target.Schema, target.Table)
	return changes, nil
}

// DeleteRows deletes rows from target in one transaction: all of them, or
// none. Each row must still be there with the values the grid showed.
// Wails cancels ctx when the frontend cancels (Stop): nothing is deleted.
func (s *Service) DeleteRows(ctx context.Context, target EditTarget, rows []RowDelete) (int, error) {
	if len(rows) == 0 {
		return 0, nil
	}
	const nothing = "Nothing was deleted."
	w, err := s.beginWrite(ctx, target, nothing)
	if err != nil {
		return 0, err
	}
	defer w.tx.Rollback()
	table := quoteTable(target.Schema, target.Table)
	for i, r := range rows {
		where, args, err := w.match(r.Key, r.Old)
		if err != nil {
			return 0, withNothing(err, nothing)
		}
		res, err := w.tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE "+where, args...)
		if err != nil {
			return 0, withNothing(rowProblem("Row", i, len(rows), queryError(err)), nothing)
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return 0, withNothing(rowProblem("Row", i, len(rows), w.missing(ctx, table, r.Key)), nothing)
		}
	}
	if err := w.tx.Commit(); err != nil {
		return 0, withNothing(queryError(err), nothing)
	}
	s.markEdited(target.Schema, target.Table)
	return len(rows), nil
}

// rowWrite is an open write transaction on target's table.
type rowWrite struct {
	tx      *sql.Tx
	columns []column
	byName  map[string]column
	nothing string // "Nothing was saved." or "Nothing was deleted."
}

// beginWrite checks target is still the table its rows were read from, in
// this workspace, and can be written; then starts the transaction.
func (s *Service) beginWrite(ctx context.Context, target EditTarget, nothing string) (*rowWrite, error) {
	db, generation, err := s.connected()
	if err != nil {
		return nil, err
	}
	if target.Kind != rowidKey || len(target.Key) != 1 || target.Key[0] != rowidKey {
		return nil, errors.New("These rows can't be edited. " + nothing)
	}
	if target.Conn != generation {
		return nil, errors.New("These rows were read in a workspace that has closed since. Reload the table. " + nothing)
	}
	readOnlyDB := false
	if info := s.ActiveConnection(); info != nil {
		readOnlyDB = info.ReadOnly
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, queryError(err)
	}
	fail := func(err error) (*rowWrite, error) {
		tx.Rollback()
		return nil, err
	}
	rel, err := findRelation(ctx, tx, target.Schema, target.Table, readOnlyDB)
	if err != nil {
		return fail(queryError(err))
	}
	switch {
	case rel == nil:
		return fail(fmt.Errorf("%s.%s isn't there any more. %s", target.Schema, target.Table, nothing))
	case rel.oid != target.OID:
		return fail(fmt.Errorf("%s.%s was dropped and made again since these rows were read. Reload the table. %s", target.Schema, target.Table, nothing))
	case rel.readOnly != "":
		return fail(fmt.Errorf("%s.%s can't be changed: it is %s. %s", target.Schema, target.Table, rel.readOnly, nothing))
	}
	columns, err := tableColumns(ctx, tx, target.Schema, target.Table)
	if err != nil {
		return fail(queryError(err))
	}
	w := &rowWrite{tx: tx, columns: columns, byName: map[string]column{}, nothing: nothing}
	for _, c := range columns {
		w.byName[c.Name] = c
	}
	return w, nil
}

// match is the WHERE for one row: its rowid, and each old value as text.
func (w *rowWrite) match(key, old map[string]*string) (string, []any, error) {
	rowid, err := rowidOf(key)
	if err != nil {
		return "", nil, err
	}
	conds := []string{"rowid = ?"}
	args := []any{rowid}
	for _, name := range sortedNames(old) {
		if _, ok := w.byName[name]; !ok {
			return "", nil, fmt.Errorf("%s isn't a column of this table any more. Reload the table.", name)
		}
		conds = append(conds, asText(name)+" IS NOT DISTINCT FROM ?")
		args = append(args, nullable(old[name]))
	}
	return strings.Join(conds, " AND "), args, nil
}

// update runs one row's edit and reads the row back.
func (w *rowWrite) update(ctx context.Context, table string, e RowEdit) (SavedRow, error) {
	if len(e.Values) == 0 {
		return SavedRow{}, errors.New("no cell of it changed")
	}
	names := sortedNames(e.Values)
	var sets []string
	var args []any
	for _, name := range names {
		set, arg, err := w.value(name, e.Values[name])
		if err != nil {
			return SavedRow{}, err
		}
		sets = append(sets, quoteIdent(name)+" = "+set)
		args = append(args, arg...)
	}
	where, whereArgs, err := w.match(e.Key, e.Old)
	if err != nil {
		return SavedRow{}, err
	}
	returning := make([]string, len(names))
	for i, name := range names {
		returning[i] = asText(name)
	}
	q := fmt.Sprintf("UPDATE %s SET %s WHERE %s RETURNING %s", table, strings.Join(sets, ", "), where, strings.Join(returning, ", "))
	rows, err := w.tx.QueryContext(ctx, q, append(args, whereArgs...)...)
	if err != nil {
		return SavedRow{}, queryError(err)
	}
	got, err := readTextRows(rows, len(names))
	if err != nil {
		return SavedRow{}, queryError(err)
	}
	if len(got) != 1 {
		return SavedRow{}, w.missing(ctx, table, e.Key)
	}
	saved := SavedRow{Key: map[string]*string{rowidKey: e.Key[rowidKey]}, Values: map[string]*string{}}
	for i, name := range names {
		saved.Values[name] = got[0][i]
	}
	return saved, nil
}

// insert adds one new row.
func (w *rowWrite) insert(ctx context.Context, table string, ins RowInsert) (SavedRow, error) {
	names := sortedNames(ins.Values)
	var cols, vals []string
	var args []any
	for _, name := range names {
		set, arg, err := w.value(name, ins.Values[name])
		if err != nil {
			return SavedRow{}, err
		}
		cols = append(cols, quoteIdent(name))
		vals = append(vals, set)
		args = append(args, arg...)
	}
	returning := make([]string, len(w.columns))
	for i, c := range w.columns {
		returning[i] = asText(c.Name)
	}
	q := "INSERT INTO " + table + " DEFAULT VALUES"
	if len(cols) > 0 {
		q = fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", table, strings.Join(cols, ", "), strings.Join(vals, ", "))
	}
	rows, err := w.tx.QueryContext(ctx, q+" RETURNING "+strings.Join(returning, ", "), args...)
	if err != nil {
		return SavedRow{}, queryError(err)
	}
	got, err := readTextRows(rows, len(w.columns))
	if err != nil {
		return SavedRow{}, queryError(err)
	}
	if len(got) != 1 {
		return SavedRow{}, errors.New("DuckDB didn't add it")
	}
	// A new row's rowid is only given when the transaction commits; the
	// table tab reloads after a save, which shows it.
	added := SavedRow{Key: map[string]*string{}, Values: map[string]*string{}}
	for i, c := range w.columns {
		added.Values[c.Name] = got[0][i]
	}
	return added, nil
}

// value is a column's new value as SQL and its parameter: cast to the
// column's type, so DuckDB checks it (and refuses text that isn't one).
func (w *rowWrite) value(name string, v *string) (string, []any, error) {
	col, ok := w.byName[name]
	if !ok {
		return "", nil, fmt.Errorf("%s isn't a column of this table. Reload the table.", name)
	}
	if col.Generated {
		return "", nil, fmt.Errorf("%s can't be changed: DuckDB computes it (GENERATED ALWAYS AS)", name)
	}
	if v == nil {
		if !col.nullable {
			return "", nil, fmt.Errorf("%s can't be NULL (NOT NULL)", name)
		}
		return "NULL::" + col.Type, nil, nil
	}
	return castParam(col.Type), []any{*v}, nil
}

// missing says why a row's change matched no row: gone, or changed since.
func (w *rowWrite) missing(ctx context.Context, table string, key map[string]*string) error {
	rowid, err := rowidOf(key)
	if err != nil {
		return err
	}
	var n int
	if err := w.tx.QueryRowContext(ctx, "SELECT count(*) FROM "+table+" WHERE rowid = ?", rowid).Scan(&n); err != nil {
		return queryError(err)
	}
	if n == 0 {
		return errors.New("it isn't in the table any more (deleted since it was loaded). Reload the table")
	}
	return errors.New("it changed since it was loaded. Reload the table to see it as it is now")
}

// rowidOf is a row's rowid from its key.
func rowidOf(key map[string]*string) (int64, error) {
	v := key[rowidKey]
	if v == nil {
		return 0, errors.New("a row has no rowid. Reload the table")
	}
	n, err := strconv.ParseInt(*v, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("a row's rowid %q isn't a number. Reload the table", *v)
	}
	return n, nil
}

// readTextRows reads rows of n text columns.
func readTextRows(rows *sql.Rows, n int) ([][]*string, error) {
	defer rows.Close()
	var out [][]*string
	for rows.Next() {
		vals := make([]sql.NullString, n)
		ptrs := make([]any, n)
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make([]*string, n)
		for i, v := range vals {
			if v.Valid {
				s := v.String
				row[i] = &s
			}
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func nullable(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

func sortedNames(m map[string]*string) []string {
	names := make([]string, 0, len(m))
	for k := range m {
		names = append(names, k)
	}
	sort.Strings(names)
	return names
}

// rowProblem names the row an error is about, when there are several.
func rowProblem(noun string, i, n int, err error) error {
	var qe *QueryError
	if errors.As(err, &qe) {
		out := *qe
		if n > 1 {
			out.Message = fmt.Sprintf("%s %d of %d: %s", noun, i+1, n, qe.Message)
		}
		return &out
	}
	if n > 1 {
		return fmt.Errorf("%s %d of %d: %v.", noun, i+1, n, err)
	}
	msg := err.Error()
	return fmt.Errorf("%s%s.", strings.ToUpper(msg[:1]), msg[1:])
}

// withNothing adds "Nothing was saved." (or deleted) to an error.
func withNothing(err error, nothing string) error {
	var qe *QueryError
	if errors.As(err, &qe) {
		out := *qe
		if !strings.Contains(out.Message, nothing) {
			out.Message = strings.TrimRight(out.Message, ".") + ". " + nothing
		}
		return &out
	}
	if strings.Contains(err.Error(), nothing) {
		return err
	}
	return fmt.Errorf("%s %s", strings.TrimRight(err.Error(), ".")+".", nothing)
}
