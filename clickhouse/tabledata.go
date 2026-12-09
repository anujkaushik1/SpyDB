package clickhouse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/inlist"
)

// TableQuery asks for one page of a table tab.
type TableQuery struct {
	Schema   string        `json:"schema"` // the database
	Table    string        `json:"table"`
	Page     int           `json:"page"` // 0-based
	PageSize int           `json:"pageSize"`
	SortBy   string        `json:"sortBy"` // column name; "" sorts by the sorting key
	SortDesc bool          `json:"sortDesc"`
	Filters  []TableFilter `json:"filters"` // combined with AND
}

// TableFilter is one row of the filter bar.
type TableFilter struct {
	Column   string `json:"column"`
	Operator string `json:"operator"` // a key of filterOperators
	Value    string `json:"value"`
}

// TableColumn describes a column for the grid header.
type TableColumn struct {
	Name       string `json:"name"`
	Type       string `json:"type"`       // as ClickHouse writes it: UInt32, Nullable(String), DateTime64(3)
	Category   string `json:"category"`   // number, bool, time, json, text or other (for colouring)
	PrimaryKey bool   `json:"primaryKey"` // in the sorting key: part of each row's identity
	Editable   bool   `json:"editable"`   // can be changed: not in the key, not MATERIALIZED or ALIAS
	// For a new row (Clone row): Generated means ClickHouse computes it
	// (MATERIALIZED or ALIAS), so a new row gives it no value; HasDefault
	// means a DEFAULT expression fills it when a new row leaves it out.
	Generated  bool `json:"generated"`
	HasDefault bool `json:"hasDefault"`
}

// EditTarget is the table that edited cells are saved to, and how each row
// is found again: by the columns in Key, which must match one row only.
type EditTarget struct {
	Schema string `json:"schema"`
	Table  string `json:"table"`
	Engine string `json:"engine"`
	UUID   string `json:"uuid"` // the table's id when read: a table dropped and made again under the same name is another table
	// Kind is "key" when rows are found by the sorting key's columns, or
	// "row" for a table without one: by every column that can be compared.
	Kind string   `json:"kind"`
	Key  []string `json:"key"` // the names of the values in each row's key
	// Conn is the connection the rows were read over (Service.generation):
	// after a reconnect, maybe to another server, their keys mean nothing.
	Conn uint64 `json:"conn"`
}

// TablePage is one page of rows.
type TablePage struct {
	Columns    []TableColumn `json:"columns"`
	Rows       [][]*string   `json:"rows"`     // values as text; nil is NULL
	Target     *EditTarget   `json:"target"`   // where edited cells save to; nil means read-only
	ReadOnly   string        `json:"readOnly"` // why it's read-only, e.g. "a view"
	Keys       [][]*string   `json:"keys"`     // per row, its key (Target.Key); empty when read-only
	HasMore    bool          `json:"hasMore"`  // another page follows
	DurationMs int           `json:"durationMs"`
}

// Filter SQL per operator; %s is the quoted column, %s the value as the
// column's own type (typedValue), so `id = 5` works on a UInt32 column and
// bad input ("abc" for a number) gets ClickHouse's own error. in and
// not_in get their values (inlist.Split) as a list of those, which the
// primary key index answers as a set.
var filterOperators = map[string]string{
	"eq":          "%s = %s",
	"neq":         "%s <> %s",
	"in":          "%s IN (%s)",
	"not_in":      "%s NOT IN (%s)",
	"gt":          "%s > %s",
	"gte":         "%s >= %s",
	"lt":          "%s < %s",
	"lte":         "%s <= %s",
	"contains":    "toString(%s) ILIKE %s",
	"starts":      "toString(%s) ILIKE %s",
	"is_null":     "%s IS NULL",
	"is_not_null": "%s IS NOT NULL",
}

// params collects a query's parameters ({name:Type} in the SQL, param_name
// in the request). Values never go into the SQL text itself.
type params struct {
	m map[string]string
}

// add is a String parameter holding value exactly: ClickHouse reads
// parameter values with backslash escapes (as TabSeparated writes them),
// so a tab, a newline or a backslash is escaped first.
func (p *params) add(value string) string {
	return p.addTyped(escapeParam(value), "String")
}

// addTyped is a parameter of the given type, whose value ClickHouse parses
// as that type's literal: ['a','b'] for an Array(String), {'k':1} for a Map.
func (p *params) addTyped(value, typ string) string {
	if p.m == nil {
		p.m = map[string]string{}
	}
	name := fmt.Sprintf("p%d", len(p.m))
	p.m[name] = value
	return "{" + name + ":" + typ + "}"
}

// escapeParam makes value read back exactly as a String parameter.
func escapeParam(value string) string {
	return strings.NewReplacer(`\`, `\\`, "\t", `\t`, "\n", `\n`, "\r", `\r`, "\x00", `\0`).Replace(value)
}

// typedValue is an SQL expression for a text value as typ: the parameter
// parsed as that type for Array, Map and the like (their literal form, as
// the grid shows them), else accurateCast of a String parameter, which
// refuses what doesn't fit (200 as an Int8, 'toolong' as a FixedString(4))
// where a plain CAST would quietly bend it.
//
// The cast is to the type inside Nullable and LowCardinality: accurateCast
// to Nullable(Int8) turns "abc" or 300 into NULL instead of an error, so an
// edit would have stored NULL. NULL itself never comes here (the callers
// write NULL), and the column takes the inner type's value as it is.
func typedValue(typ, value string, p *params) string {
	if compound(typ) {
		return p.addTyped(value, typ)
	}
	return "accurateCast(" + p.add(value) + ", " + quoteString(baseType(typ)) + ")"
}

// quoteString is a ClickHouse string literal.
func quoteString(s string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, "'", `\'`).Replace(s) + "'"
}

// TableData returns one page of a table or view, sorted and filtered.
// Wails cancels ctx when the frontend cancels the call.
func (s *Service) TableData(ctx context.Context, q TableQuery) (TablePage, error) {
	s.mu.Lock()
	c, generation := s.client, s.generation
	s.mu.Unlock()
	if c == nil {
		return TablePage{}, errors.New("Not connected.")
	}
	if q.PageSize < 1 || q.PageSize > maxStoredRows || q.Page < 0 {
		return TablePage{}, errors.New("Invalid page.")
	}

	started := time.Now()
	columns, err := tableColumns(ctx, c, q.Schema, q.Table)
	if err != nil {
		return TablePage{}, toQueryError(err)
	}
	rel, err := findTable(ctx, c, q.Schema, q.Table)
	if err != nil {
		return TablePage{}, toQueryError(err)
	}

	page := TablePage{Rows: [][]*string{}, Keys: [][]*string{}}
	var keyAt []int // positions of the key values in each row
	var keyNames []string
	switch {
	case rel == nil:
		page.ReadOnly = "table not found"
	case rel.readOnly() != "":
		page.ReadOnly = rel.readOnly()
	default:
		names, kind := identity(columns)
		if kind == "" {
			page.ReadOnly = "no column can tell its rows apart"
			break
		}
		for _, name := range names {
			for i, col := range columns {
				if col.Name == name {
					keyAt = append(keyAt, i)
				}
			}
		}
		if kind == "key" {
			keyNames = names
		}
		page.Target = &EditTarget{Schema: q.Schema, Table: q.Table, Engine: rel.engine, UUID: rel.uuid, Kind: kind, Key: names, Conn: generation}
	}

	sql, p, err := buildTableQuery(q, columns, keyNames)
	if err != nil {
		return TablePage{}, err
	}
	for _, col := range columns {
		page.Columns = append(page.Columns, col.TableColumn)
	}
	_, err = c.run(ctx, request{sql: sql, params: p.m}, func(row []*string) error {
		if page.Target != nil {
			key := make([]*string, len(keyAt))
			for j, at := range keyAt {
				key[j] = row[at]
			}
			page.Keys = append(page.Keys, key)
		}
		page.Rows = append(page.Rows, row)
		return nil
	})
	if err != nil {
		return TablePage{}, toQueryError(err)
	}

	// One extra row was asked for, to know whether another page exists.
	if len(page.Rows) > q.PageSize {
		page.Rows = page.Rows[:q.PageSize]
		page.HasMore = true
		if page.Target != nil {
			page.Keys = page.Keys[:q.PageSize]
		}
	}
	// ClickHouse keys aren't unique: rows that share one on this page can't
	// be told apart, so none is edited.
	if page.Target != nil && !distinctKeys(page.Keys) {
		why := "rows repeat: several rows share a sorting key"
		if page.Target.Kind == "row" {
			why = "rows repeat: no sorting key, and some rows are the same in every column"
		}
		page.Target, page.Keys, page.ReadOnly = nil, [][]*string{}, why
	}
	page.DurationMs = int(time.Since(started).Milliseconds())
	return page, nil
}

// distinctKeys says whether no two keys are the same (NULLs count as equal).
func distinctKeys(keys [][]*string) bool {
	seen := map[string]bool{}
	for _, key := range keys {
		id, _ := json.Marshal(key)
		if seen[string(id)] {
			return false
		}
		seen[string(id)] = true
	}
	return true
}

// buildTableQuery turns q into SQL plus parameters. Column names are only
// ever taken from the catalog and quoted; typed values travel as query
// parameters. keyNames order the rows when no sort column is chosen.
func buildTableQuery(q TableQuery, columns []column, keyNames []string) (string, *params, error) {
	byName := map[string]column{}
	names := make([]string, len(columns))
	for i, c := range columns {
		byName[c.Name] = c
		names[i] = quoteIdent(c.Name)
	}

	p := &params{}
	var where []string
	for _, f := range q.Filters {
		c, ok := byName[f.Column]
		if !ok {
			return "", nil, fmt.Errorf("Unknown column %q in filter.", f.Column)
		}
		pattern, ok := filterOperators[f.Operator]
		if !ok {
			return "", nil, fmt.Errorf("Unknown filter operator %q.", f.Operator)
		}
		col := quoteIdent(c.Name)
		switch f.Operator {
		case "is_null", "is_not_null":
			where = append(where, fmt.Sprintf(pattern, col))
		case "contains", "starts":
			value := escapeLike(f.Value) + "%"
			if f.Operator == "contains" {
				value = "%" + value
			}
			where = append(where, fmt.Sprintf(pattern, col, p.add(value)))
		case "in", "not_in":
			values := inlist.Split(f.Value)
			if len(values) == 0 {
				return "", nil, fmt.Errorf("Give the %s filter on %s at least one value, separated by commas.", strings.ReplaceAll(f.Operator, "_", " "), c.Name)
			}
			typed := make([]string, len(values))
			for i, v := range values {
				if err := checkValue(c.Type, v); err != nil {
					return "", nil, fmt.Errorf("Filter on %s: %s.", c.Name, err)
				}
				typed[i] = typedValue(c.Type, v, p)
			}
			where = append(where, fmt.Sprintf(pattern, col, strings.Join(typed, ", ")))
		default:
			if err := checkValue(c.Type, f.Value); err != nil {
				return "", nil, fmt.Errorf("Filter on %s: %s.", c.Name, err)
			}
			where = append(where, fmt.Sprintf(pattern, col, typedValue(c.Type, f.Value, p)))
		}
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "SELECT %s FROM %s", strings.Join(names, ", "), quoteTable(q.Schema, q.Table))
	if len(where) > 0 {
		sb.WriteString(" WHERE " + strings.Join(where, " AND "))
	}

	// Paging needs a stable order: the chosen column, else the sorting key.
	switch {
	case q.SortBy != "":
		if _, ok := byName[q.SortBy]; !ok {
			return "", nil, fmt.Errorf("Unknown sort column %q.", q.SortBy)
		}
		direction := "ASC"
		if q.SortDesc {
			direction = "DESC"
		}
		fmt.Fprintf(&sb, " ORDER BY %s %s", quoteIdent(q.SortBy), direction)
	case len(keyNames) > 0:
		quoted := make([]string, len(keyNames))
		for i, k := range keyNames {
			quoted[i] = quoteIdent(k)
		}
		sb.WriteString(" ORDER BY " + strings.Join(quoted, ", "))
	}

	// PageSize 0 means every row (exports); otherwise one page plus one extra
	// row, to know whether another page exists.
	if q.PageSize > 0 {
		fmt.Fprintf(&sb, " LIMIT %d OFFSET %d", q.PageSize+1, q.Page*q.PageSize)
	}
	return sb.String(), p, nil
}

// escapeLike makes % and _ in a user's value match literally in ILIKE.
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
