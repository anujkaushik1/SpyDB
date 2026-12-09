package clickhouse

import (
	"context"
	"fmt"
	"strings"
)

// RowInsert is one new row (Clone row in the grid): column → value, nil for
// NULL. A column left out takes its DEFAULT, or its type's empty value.
type RowInsert struct {
	Values map[string]*string `json:"values"`
}

// Changes is what SaveChanges wrote: each edited row as saved, then each
// new row as added.
type Changes struct {
	Saved []SavedRow `json:"saved"`
	Added []SavedRow `json:"added"`
}

// SaveChanges saves the grid's edits (as SaveRows does) and adds its new
// rows. ClickHouse has no transactions, so everything is checked before
// anything is written:
//   - the edits, as SaveRows checks them;
//   - each new row's values, cast to their columns' types as an edit's are
//     (a value that doesn't fit stops the save), with no value for a
//     column ClickHouse computes and no NULL where the type has none;
//   - each new row's key: given in full, and held by no row of the table
//     and no other new row. ClickHouse takes a second row with the same
//     key, and then SpyDB, which finds rows by their key, could change
//     neither of them.
//
// Then the edits run (one mutation per row, as SaveRows), then the new rows
// go in with one INSERT, which ClickHouse writes as one block: all of them
// or none. Each new row is read back by its key. A failure after the first
// write says what was written.
func (s *Service) SaveChanges(ctx context.Context, target EditTarget, edits []RowEdit, inserts []RowInsert) (Changes, error) {
	changes := Changes{Saved: []SavedRow{}, Added: []SavedRow{}}
	if len(edits) == 0 && len(inserts) == 0 {
		return changes, nil
	}
	c, columns, err := s.editTable(ctx, target)
	if err != nil {
		return Changes{}, err
	}
	plans, err := planEdits(ctx, c, target, columns, edits)
	if err != nil {
		return Changes{}, err
	}
	batches, err := planInserts(ctx, c, target, columns, inserts)
	if err != nil {
		return Changes{}, err
	}

	if changes.Saved, err = applyEdits(ctx, c, target, columns, edits, plans); err != nil {
		return Changes{}, err
	}
	written := 0
	for _, b := range batches {
		if _, err := c.run(ctx, request{sql: b.sql, params: b.p.m, settings: map[string]string{"async_insert": "0"}}, nil); err != nil {
			return Changes{}, insertError(len(edits), written, len(inserts), toQueryError(err))
		}
		written += len(b.rows)
	}
	for i, ins := range inserts {
		key := map[string]*string{}
		for _, name := range target.Key {
			key[name] = ins.Values[name]
		}
		row, err := readRow(ctx, c, target, columns, key)
		if err != nil {
			return Changes{}, insertError(len(edits), len(inserts), len(inserts), err)
		}
		if row == nil {
			return Changes{}, fmt.Errorf("New row %d isn't in %s.%s after the insert (the table may merge or drop rows by key). Reload.", i+1, target.Schema, target.Table)
		}
		changes.Added = append(changes.Added, SavedRow{Key: key, Values: ins.Values})
	}
	return changes, nil
}

// insertBatch is one INSERT: new rows that give the same columns.
type insertBatch struct {
	sql  string
	p    *params
	rows []int // which new rows (indexes into inserts)
}

// planInserts checks the new rows and makes their INSERTs; nothing is
// written. Rows that give the same columns share one INSERT (a clone's
// rows nearly always do).
func planInserts(ctx context.Context, c *client, target EditTarget, columns []column, inserts []RowInsert) ([]insertBatch, error) {
	byName := map[string]column{}
	for _, col := range columns {
		byName[col.Name] = col
	}
	table := quoteTable(target.Schema, target.Table)
	seen := map[string]int{} // a new row's key as text → which row
	var batches []insertBatch
	batchOf := map[string]int{} // the columns a row gives, joined → batch index
	for i, ins := range inserts {
		row := fmt.Sprintf("New row %d", i+1)
		if len(inserts) == 1 {
			row = "The new row"
		}
		names := sortedNames(ins.Values)
		for _, name := range names {
			col, ok := byName[name]
			if !ok {
				return nil, fmt.Errorf("%s: %s isn't a column of %s.%s. Reload.", row, name, target.Schema, target.Table)
			}
			if col.Generated {
				return nil, fmt.Errorf("%s: %s is computed by ClickHouse (%s), so a new row gives it no value.", row, name, col.defaultKind)
			}
			if ins.Values[name] == nil && !col.nullable {
				return nil, fmt.Errorf("%s: %s can't be NULL: its type is %s.", row, name, col.Type)
			}
			if v := ins.Values[name]; v != nil {
				if err := checkValue(col.Type, *v); err != nil {
					return nil, fmt.Errorf("%s: %s: %s.", row, name, err)
				}
				if err := checkCompound(ctx, c, col.Type, *v); err != nil {
					return nil, fmt.Errorf("%s: %s: %s.", row, name, err)
				}
			}
		}
		// Its key, given in full, new to the table and to the other new rows.
		key := map[string]*string{}
		var keyText []string
		for _, name := range target.Key {
			v, ok := ins.Values[name]
			if !ok {
				return nil, fmt.Errorf("%s: give it a value for %s: SpyDB tells rows apart by %s.", row, name, strings.Join(target.Key, ", "))
			}
			key[name] = v
			keyText = append(keyText, show(v))
		}
		joined := strings.Join(keyText, "\x00")
		if j, dup := seen[joined]; dup {
			return nil, fmt.Errorf("%s has the same %s as new row %d: give each new row its own.", row, describeKey(target, key), j+1)
		}
		seen[joined] = i
		// Each value, cast as the INSERT will cast it: a value that doesn't fit stops the save here.
		p := &params{}
		exprs := make([]string, len(names))
		for k, name := range names {
			if v := ins.Values[name]; v == nil {
				exprs[k] = "NULL"
			} else {
				exprs[k] = typedValue(byName[name].Type, *v, p)
			}
		}
		if len(exprs) > 0 {
			if _, _, err := c.rows(ctx, request{sql: "SELECT " + strings.Join(exprs, ", "), params: p.m, settings: map[string]string{"readonly": "1"}}); err != nil {
				return nil, fmt.Errorf("%s: %s", row, toQueryError(err).Error())
			}
		}
		taken, err := readRow(ctx, c, target, columns, key)
		if err != nil {
			return nil, fmt.Errorf("%s: %s", row, err.Error())
		}
		if taken != nil {
			return nil, fmt.Errorf("%s: a row with %s is there already. Give the new row its own %s: SpyDB tells rows apart by it.", row, describeKey(target, key), strings.Join(target.Key, ", "))
		}
		// Into the batch of rows that give the same columns.
		cols := strings.Join(names, "\x00")
		b, ok := batchOf[cols]
		if !ok {
			b = len(batches)
			batchOf[cols] = b
			quoted := make([]string, len(names))
			for k, name := range names {
				quoted[k] = quoteIdent(name)
			}
			batches = append(batches, insertBatch{sql: fmt.Sprintf("INSERT INTO %s (%s) ", table, strings.Join(quoted, ", ")), p: &params{}})
			if len(names) == 0 {
				batches[b].sql = fmt.Sprintf("INSERT INTO %s ", table)
			}
		}
		select_ := "SELECT " + strings.Join(rebind(exprs, p, batches[b].p), ", ")
		if len(names) == 0 {
			select_ = "SELECT * FROM (SELECT 1) WHERE 0" // never: a key is always given
		}
		if len(batches[b].rows) > 0 {
			batches[b].sql += " UNION ALL "
		}
		batches[b].sql += select_
		batches[b].rows = append(batches[b].rows, i)
	}
	return batches, nil
}

// rebind moves one row's parameters into the batch's: each {pN:Type} of
// exprs is renamed to the batch's next free name, with its value.
func rebind(exprs []string, from, to *params) []string {
	out := make([]string, len(exprs))
	rename := map[string]string{}
	for k := 0; k < len(from.m); k++ {
		old := fmt.Sprintf("p%d", k)
		v, ok := from.m[old]
		if !ok {
			continue
		}
		if to.m == nil {
			to.m = map[string]string{}
		}
		name := fmt.Sprintf("p%d", len(to.m))
		to.m[name] = v
		rename["{"+old+":"] = "{" + name + ":"
	}
	for i, e := range exprs {
		// Longest names first, so {p1: never rewrites part of {p10:.
		for k := len(from.m) - 1; k >= 0; k-- {
			old := fmt.Sprintf("{p%d:", k)
			if r, ok := rename[old]; ok {
				e = strings.ReplaceAll(e, old, "\x01"+r[1:])
			}
		}
		out[i] = strings.ReplaceAll(e, "\x01", "{")
	}
	return out
}

// insertError is a failed INSERT: what was written before it, and that the
// new rows from it on were not added.
func insertError(edits, written, total int, err error) error {
	before := ""
	switch {
	case edits > 0 && written > 0:
		before = fmt.Sprintf("The %d edited row(s) and %d of the %d new rows were saved; then: ", edits, written, total)
	case edits > 0:
		before = fmt.Sprintf("The %d edited row(s) were saved, but the new rows were not added: ", edits)
	case written > 0:
		before = fmt.Sprintf("%d of the %d new rows were added; then: ", written, total)
	default:
		before = "Nothing was added: "
	}
	return fmt.Errorf("%s%s", before, sentence(err.Error()))
}
