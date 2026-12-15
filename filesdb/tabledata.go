package filesdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/inlist"
)

// TableQuery asks for one page of a table tab.
type TableQuery struct {
	Schema   string        `json:"schema"`
	Table    string        `json:"table"`
	Page     int           `json:"page"` // 0-based
	PageSize int           `json:"pageSize"`
	SortBy   string        `json:"sortBy"` // column name; "" keeps the table's own order
	SortDesc bool          `json:"sortDesc"`
	Filters  []TableFilter `json:"filters"` // combined with AND
}

// TableFilter is one row of the filter bar.
type TableFilter struct {
	Column   string `json:"column"`
	Operator string `json:"operator"` // a key of filterOperators
	Value    string `json:"value"`
}

// EditTarget is the table edited cells are saved to. Rows are found by
// DuckDB's rowid (every table row has one; a view's don't), and each
// change also checks the row still holds the values loaded with it.
type EditTarget struct {
	Schema string   `json:"schema"`
	Table  string   `json:"table"`
	Kind   string   `json:"kind"` // always "rowid"
	Key    []string `json:"key"`  // ["rowid"]
	OID    int64    `json:"oid"`  // the table's id when read: dropped and made again, it's another table
	Conn   uint64   `json:"conn"` // the workspace the rows were read in (ConnectionInfo.Conn)
	// Query: for a query result's rows, the SELECT they came from (Save to
	// file then asks for a file of their own); "" for a table tab's.
	Query string `json:"query"`
}

// TablePage is one page of rows.
type TablePage struct {
	Columns    []TableColumn `json:"columns"`
	Rows       [][]*string   `json:"rows"`     // values as DuckDB writes them as text; nil is NULL
	Target     *EditTarget   `json:"target"`   // where edits save to; nil means read-only
	ReadOnly   string        `json:"readOnly"` // why it's read-only, e.g. "a view"
	Keys       [][]*string   `json:"keys"`     // per row, its rowid; empty when read-only
	HasMore    bool          `json:"hasMore"`
	DurationMs int           `json:"durationMs"`
}

const (
	rowidKey     = "rowid"
	maxPageSize  = 100_000
	rowidColumns = 1 // TableData's first column is the rowid, for tables
)

// Filter SQL per operator; values are parameters cast to the column's type
// (so 5 matches an INTEGER and "abc" for one gets DuckDB's own error).
var filterOperators = map[string]string{
	"eq":          "%s = %s",
	"neq":         "%s <> %s",
	"in":          "%s IN (%s)",
	"not_in":      "%s NOT IN (%s)",
	"gt":          "%s > %s",
	"gte":         "%s >= %s",
	"lt":          "%s < %s",
	"lte":         "%s <= %s",
	"contains":    "CAST(%s AS VARCHAR) ILIKE %s ESCAPE '\\'",
	"starts":      "CAST(%s AS VARCHAR) ILIKE %s ESCAPE '\\'",
	"is_null":     "%s IS NULL",
	"is_not_null": "%s IS NOT NULL",
}

// TableData returns one page of a table or view, sorted and filtered.
// Wails cancels ctx when the frontend cancels the call.
func (s *Service) TableData(ctx context.Context, q TableQuery) (TablePage, error) {
	db, generation, err := s.connected()
	if err != nil {
		return TablePage{}, err
	}
	if q.PageSize < 1 || q.PageSize > maxPageSize || q.Page < 0 {
		return TablePage{}, errors.New("Invalid page.")
	}
	started := time.Now()
	readOnlyDB := false
	if info := s.ActiveConnection(); info != nil {
		readOnlyDB = info.ReadOnly
	}
	rel, err := findRelation(ctx, db, q.Schema, q.Table, readOnlyDB)
	if err != nil {
		return TablePage{}, queryError(err)
	}
	if rel == nil {
		return TablePage{}, fmt.Errorf("%s.%s was not found. Refresh the sidebar.", q.Schema, q.Table)
	}
	columns, err := tableColumns(ctx, db, q.Schema, q.Table)
	if err != nil {
		return TablePage{}, queryError(err)
	}
	page := TablePage{Rows: [][]*string{}, Keys: [][]*string{}, Columns: []TableColumn{}}
	withRowid := rel.kind == "table"
	if rel.readOnly != "" {
		page.ReadOnly = rel.readOnly
	} else {
		page.Target = &EditTarget{Schema: q.Schema, Table: q.Table, Kind: rowidKey, Key: []string{rowidKey}, OID: rel.oid, Conn: generation}
	}
	for _, c := range columns {
		c.Editable = page.Target != nil && !c.Generated
		page.Columns = append(page.Columns, c.TableColumn)
	}
	text, args, err := buildTableQuery(q, columns, withRowid)
	if err != nil {
		return TablePage{}, err
	}
	rows, err := db.QueryContext(ctx, text, args...)
	if err != nil {
		return TablePage{}, queryError(err)
	}
	defer rows.Close()
	for rows.Next() {
		row, key, err := scanTextRow(rows, len(columns), withRowid)
		if err != nil {
			return TablePage{}, queryError(err)
		}
		page.Rows = append(page.Rows, row)
		if page.Target != nil {
			page.Keys = append(page.Keys, []*string{key})
		}
	}
	if err := rows.Err(); err != nil {
		return TablePage{}, queryError(err)
	}
	if len(page.Rows) > q.PageSize { // one extra row was asked for: another page follows
		page.Rows = page.Rows[:q.PageSize]
		page.HasMore = true
		if page.Target != nil {
			page.Keys = page.Keys[:q.PageSize]
		}
	}
	page.DurationMs = int(time.Since(started).Milliseconds())
	return page, nil
}

// scanTextRow reads one row of a buildTableQuery result: the rowid first
// (tables), then each column as text.
func scanTextRow(rows *sql.Rows, n int, withRowid bool) ([]*string, *string, error) {
	vals := make([]sql.NullString, n)
	ptrs := make([]any, 0, n+1)
	var rowid sql.NullInt64
	if withRowid {
		ptrs = append(ptrs, &rowid)
	}
	for i := range vals {
		ptrs = append(ptrs, &vals[i])
	}
	if err := rows.Scan(ptrs...); err != nil {
		return nil, nil, err
	}
	row := make([]*string, n)
	for i, v := range vals {
		if v.Valid {
			s := v.String
			row[i] = &s
		}
	}
	var key *string
	if withRowid && rowid.Valid {
		k := strconv.FormatInt(rowid.Int64, 10)
		key = &k
	}
	return row, key, nil
}

// asText is a column as DuckDB writes it as text: what the grid shows, and
// what an edit compares (the same CAST, so 1.50 and 1.5 can't differ).
func asText(name string) string {
	return "CAST(" + quoteIdent(name) + " AS VARCHAR)"
}

// buildTableQuery turns q into SQL plus its arguments. Column names come
// from the catalog, quoted; values are parameters.
func buildTableQuery(q TableQuery, columns []column, withRowid bool) (string, []any, error) {
	byName := map[string]column{}
	selects := []string{}
	if withRowid {
		selects = append(selects, rowidKey)
	}
	for _, c := range columns {
		byName[c.Name] = c
		selects = append(selects, asText(c.Name))
	}
	var where []string
	var args []any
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
			where = append(where, fmt.Sprintf(pattern, col, "?"))
			args = append(args, value)
		case "in", "not_in":
			values := inlist.Split(f.Value)
			if len(values) == 0 {
				return "", nil, fmt.Errorf("Give the %s filter on %s at least one value, separated by commas.", strings.ReplaceAll(f.Operator, "_", " "), c.Name)
			}
			typed := make([]string, len(values))
			for i, v := range values {
				typed[i] = castParam(c.Type)
				args = append(args, v)
			}
			where = append(where, fmt.Sprintf(pattern, col, strings.Join(typed, ", ")))
		default:
			where = append(where, fmt.Sprintf(pattern, col, castParam(c.Type)))
			args = append(args, f.Value)
		}
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "SELECT %s FROM %s", strings.Join(selects, ", "), quoteTable(q.Schema, q.Table))
	if len(where) > 0 {
		sb.WriteString(" WHERE " + strings.Join(where, " AND "))
	}
	switch {
	case q.SortBy != "":
		if _, ok := byName[q.SortBy]; !ok {
			return "", nil, fmt.Errorf("Unknown sort column %q.", q.SortBy)
		}
		direction := "ASC"
		if q.SortDesc {
			direction = "DESC"
		}
		// Ties keep the table's order, so paging is stable.
		fmt.Fprintf(&sb, " ORDER BY %s %s NULLS LAST", quoteIdent(q.SortBy), direction)
		if withRowid {
			sb.WriteString(", rowid")
		}
	case withRowid:
		sb.WriteString(" ORDER BY rowid")
	}
	if q.PageSize > 0 {
		fmt.Fprintf(&sb, " LIMIT %d OFFSET %d", q.PageSize+1, q.Page*q.PageSize)
	}
	return sb.String(), args, nil
}

// castParam is a parameter cast to a column's type. DuckDB parses its own
// text form of every type back (lists, structs, dates…), and refuses text
// that isn't one.
func castParam(typ string) string {
	return "CAST(? AS " + typ + ")"
}

// escapeLike makes % and _ in a user's value match literally in ILIKE … ESCAPE '\'.
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
