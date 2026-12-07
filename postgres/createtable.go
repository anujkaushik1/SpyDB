package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Making a table without writing the CREATE TABLE: the New table form sends
// what it holds (NewTable), SpyDB writes the SQL (CreateTableSQL, shown in
// the form as you go) and runs it (CreateTable). Names are quoted here;
// types, defaults and check expressions are SQL and go in as typed.

// NewColumn is one column of the table to make.
type NewColumn struct {
	Name     string `json:"name"`
	Type     string `json:"type"`     // as SQL writes it: integer, text, numeric(12,2), timestamptz…
	NotNull  bool   `json:"notNull"`  // NOT NULL (a primary key column is anyway)
	Default  string `json:"default"`  // a SQL expression: 0, now(), 'new', gen_random_uuid(); "" for none
	Primary  bool   `json:"primary"`  // part of the primary key
	Unique   bool   `json:"unique"`   // UNIQUE on its own
	Identity string `json:"identity"` // "", "always" or "by default": GENERATED … AS IDENTITY, for integer kinds
	Check    string `json:"check"`    // a CHECK on this column, e.g. price >= 0; "" for none
}

// NewForeignKey is one foreign key of the table to make.
type NewForeignKey struct {
	Columns    []string `json:"columns"`   // this table's columns
	RefSchema  string   `json:"refSchema"` // the table they point at
	RefTable   string   `json:"refTable"`
	RefColumns []string `json:"refColumns"` // its columns, as many as Columns
	OnDelete   string   `json:"onDelete"`   // "" (NO ACTION), RESTRICT, CASCADE, SET NULL or SET DEFAULT
	OnUpdate   string   `json:"onUpdate"`
}

// NewTable is the table to make.
type NewTable struct {
	Schema      string          `json:"schema"`
	Name        string          `json:"name"`
	Columns     []NewColumn     `json:"columns"`
	Uniques     [][]string      `json:"uniques"`     // UNIQUE over several columns each
	Checks      []string        `json:"checks"`      // CHECK expressions over the row
	ForeignKeys []NewForeignKey `json:"foreignKeys"` //
	Comment     string          `json:"comment"`     // COMMENT ON TABLE; "" for none
}

var fkActions = []string{"", "NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"}

// TablePreview is what the New table form shows as you go: the SQL that
// CreateTable would run, or what the form still needs.
type TablePreview struct {
	SQL     string `json:"sql"`
	Problem string `json:"problem"`
}

// CreateTableSQL is the SQL that CreateTable would run for t: the CREATE
// TABLE, then a COMMENT ON TABLE when there's a comment; or, as Problem,
// what the form still needs. (A method, so the form can ask as you type; a
// problem is a value, not an error, so half-typed forms don't fill the log.)
func (s *DBService) CreateTableSQL(t NewTable) TablePreview {
	statements, err := createTableStatements(t)
	if err != nil {
		return TablePreview{Problem: err.Error()}
	}
	return TablePreview{SQL: strings.Join(statements, ";\n\n") + ";"}
}

// CreateTable makes the table, in one transaction: all of it or nothing.
func (s *DBService) CreateTable(ctx context.Context, t NewTable) error {
	statements, err := createTableStatements(t)
	if err != nil {
		return err
	}
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return errors.New("Not connected.")
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	tx, err := pool.Begin(ctx)
	if err != nil {
		return toQueryError(err)
	}
	defer tx.Rollback(context.WithoutCancel(ctx)) // no-op after Commit
	if _, err := tx.Exec(ctx, "SET LOCAL lock_timeout = '5s'"); err != nil {
		return toQueryError(err)
	}
	for _, statement := range statements {
		if _, err := tx.Exec(ctx, statement); err != nil {
			return toQueryError(err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return toQueryError(err)
	}
	return nil
}

// createTableStatements checks t and writes its statements.
func createTableStatements(t NewTable) ([]string, error) {
	t.Schema, t.Name, t.Comment = strings.TrimSpace(t.Schema), strings.TrimSpace(t.Name), strings.TrimSpace(t.Comment)
	if t.Schema == "" || t.Name == "" {
		return nil, errors.New("The table needs a schema and a name.")
	}
	if len(t.Columns) == 0 {
		return nil, errors.New("Add at least one column.")
	}
	names := map[string]bool{}
	var defs, primary []string
	for i, c := range t.Columns {
		c.Name, c.Type, c.Default, c.Check = strings.TrimSpace(c.Name), strings.TrimSpace(c.Type), strings.TrimSpace(c.Default), strings.TrimSpace(c.Check)
		if c.Name == "" {
			return nil, fmt.Errorf("Column %d needs a name.", i+1)
		}
		if names[c.Name] {
			return nil, fmt.Errorf("Two columns are named %s.", c.Name)
		}
		names[c.Name] = true
		if c.Type == "" {
			return nil, fmt.Errorf("%s needs a type.", c.Name)
		}
		for what, text := range map[string]string{"type": c.Type, "default": c.Default, "check": c.Check} {
			if strings.Contains(text, ";") {
				return nil, fmt.Errorf("%s's %s can't have a semicolon.", c.Name, what)
			}
		}
		def := pgx.Identifier{c.Name}.Sanitize() + " " + c.Type
		switch c.Identity {
		case "":
		case "always":
			def += " GENERATED ALWAYS AS IDENTITY"
		case "by default":
			def += " GENERATED BY DEFAULT AS IDENTITY"
		default:
			return nil, fmt.Errorf("%s: identity must be always or by default.", c.Name)
		}
		if c.Identity != "" && c.Default != "" {
			return nil, fmt.Errorf("%s can have a default or an identity, not both.", c.Name)
		}
		if c.NotNull && !c.Primary {
			def += " NOT NULL"
		}
		if c.Default != "" {
			def += " DEFAULT " + c.Default
		}
		if c.Unique {
			def += " UNIQUE"
		}
		if c.Check != "" {
			def += " CHECK (" + c.Check + ")"
		}
		defs = append(defs, def)
		if c.Primary {
			primary = append(primary, c.Name)
		}
	}
	if len(primary) > 0 {
		defs = append(defs, "PRIMARY KEY ("+identList(primary)+")")
	}
	for _, u := range t.Uniques {
		if len(u) == 0 {
			continue
		}
		if missing := firstMissing(u, names); missing != "" {
			return nil, fmt.Errorf("A unique constraint names a column that isn't there: %s.", missing)
		}
		defs = append(defs, "UNIQUE ("+identList(u)+")")
	}
	for _, check := range t.Checks {
		check = strings.TrimSpace(check)
		if check == "" {
			continue
		}
		if strings.Contains(check, ";") {
			return nil, errors.New("A check can't have a semicolon.")
		}
		defs = append(defs, "CHECK ("+check+")")
	}
	for i, fk := range t.ForeignKeys {
		fk.RefSchema, fk.RefTable = strings.TrimSpace(fk.RefSchema), strings.TrimSpace(fk.RefTable)
		where := fmt.Sprintf("Foreign key %d", i+1)
		if len(fk.Columns) == 0 {
			return nil, fmt.Errorf("%s: pick the column (or columns) it's on.", where)
		}
		if missing := firstMissing(fk.Columns, names); missing != "" {
			return nil, fmt.Errorf("%s names a column that isn't there: %s.", where, missing)
		}
		if fk.RefTable == "" {
			return nil, fmt.Errorf("%s: pick the table it points at.", where)
		}
		if len(fk.RefColumns) != len(fk.Columns) {
			return nil, fmt.Errorf("%s: pick as many columns in %s as here (%d).", where, fk.RefTable, len(fk.Columns))
		}
		if !slices.Contains(fkActions, fk.OnDelete) || !slices.Contains(fkActions, fk.OnUpdate) {
			return nil, fmt.Errorf("%s: on delete / on update must be one of no action, restrict, cascade, set null, set default.", where)
		}
		ref := pgx.Identifier{fk.RefTable}.Sanitize()
		if fk.RefSchema != "" {
			ref = pgx.Identifier{fk.RefSchema, fk.RefTable}.Sanitize()
		}
		def := "FOREIGN KEY (" + identList(fk.Columns) + ") REFERENCES " + ref + " (" + identList(fk.RefColumns) + ")"
		if fk.OnDelete != "" {
			def += " ON DELETE " + fk.OnDelete
		}
		if fk.OnUpdate != "" {
			def += " ON UPDATE " + fk.OnUpdate
		}
		defs = append(defs, def)
	}
	table := pgx.Identifier{t.Schema, t.Name}.Sanitize()
	statements := []string{"CREATE TABLE " + table + " (\n  " + strings.Join(defs, ",\n  ") + "\n)"}
	if t.Comment != "" {
		statements = append(statements, "COMMENT ON TABLE "+table+" IS '"+strings.ReplaceAll(t.Comment, "'", "''")+"'")
	}
	return statements, nil
}

// identList is names quoted and comma-separated: "a", "b".
func identList(names []string) string {
	quoted := make([]string, len(names))
	for i, n := range names {
		quoted[i] = pgx.Identifier{strings.TrimSpace(n)}.Sanitize()
	}
	return strings.Join(quoted, ", ")
}

// firstMissing is the first of names not in have, or "".
func firstMissing(names []string, have map[string]bool) string {
	for _, n := range names {
		if !have[strings.TrimSpace(n)] {
			return n
		}
	}
	return ""
}

// TableRead is what the New table form gets back for the SQL it holds (the
// SQL pane is editable): the table the SQL describes, or what is wrong with
// the SQL and where it starts (Line and Column are 1-based; 0 when there is
// no problem). A problem is a value, not an error, so half-typed SQL does
// not fill the log.
type TableRead struct {
	Table   NewTable `json:"table"`
	Problem string   `json:"problem"`
	Line    int      `json:"line"`
	Column  int      `json:"column"`
}

// ReadCreateTable reads a CREATE TABLE (and its COMMENT ON TABLE) back into
// the form's NewTable, so an edit in the SQL pane updates the form.
func (s *DBService) ReadCreateTable(sql string) TableRead {
	t, err := ParseCreateTable(sql)
	if err != nil {
		var pe *ParseError
		if errors.As(err, &pe) {
			return TableRead{Problem: pe.Message, Line: pe.Line, Column: pe.Column}
		}
		return TableRead{Problem: err.Error(), Line: 1, Column: 1}
	}
	return TableRead{Table: t}
}
