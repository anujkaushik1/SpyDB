package clickhouse

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// SchemaInfo is one database and the tables and views in it. ClickHouse's
// databases play the part of Postgres's schemas: one connection sees them all.
type SchemaInfo struct {
	Name   string      `json:"name"`
	Tables []TableInfo `json:"tables"`
}

// TableInfo is a table or view shown in the sidebar.
type TableInfo struct {
	Schema        string `json:"schema"` // the database
	Name          string `json:"name"`
	Kind          string `json:"kind"`          // table, view, materialized view, dictionary
	Engine        string `json:"engine"`        // MergeTree, ReplacingMergeTree, Memory, Log, Distributed…
	QualifiedName string `json:"qualifiedName"` // database.name, quoted only where SQL needs it
	EstimatedRows *int64 `json:"estimatedRows"` // system.tables.total_rows; nil for views or if unknown
}

// Databases of ClickHouse's own that the sidebar leaves out (the query
// editor can still read them).
const systemDatabases = "'system', 'INFORMATION_SCHEMA', 'information_schema'"

// kindOf is the sidebar's kind for a table engine.
func kindOf(engine string) string {
	switch engine {
	case "View", "LiveView", "WindowView":
		return "view"
	case "MaterializedView":
		return "materialized view"
	case "Dictionary":
		return "dictionary"
	}
	return "table"
}

// mutable says whether rows of a table with this engine can be changed in
// place: the MergeTree family (ALTER TABLE … UPDATE and lightweight DELETE)
// and Memory (mutations).
func mutable(engine string) bool {
	return strings.HasSuffix(engine, "MergeTree") || engine == "Memory"
}

var plainIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// qualifiedName is database.table, each quoted only when SQL needs it.
func qualifiedName(database, table string) string {
	q := func(s string) string {
		if plainIdent.MatchString(s) {
			return s
		}
		return quoteIdent(s)
	}
	return q(database) + "." + q(table)
}

const tablesQuery = `
SELECT d.name, t.name, t.engine, t.total_rows
FROM system.databases AS d
LEFT JOIN system.tables AS t ON t.database = d.name AND NOT t.is_temporary
WHERE d.name NOT IN (` + systemDatabases + `)
ORDER BY d.name <> currentDatabase(), d.name, t.engine IN ('View', 'MaterializedView', 'LiveView', 'WindowView', 'Dictionary'), t.name`

// ListTables returns every database (empty ones too) with its tables, views
// and dictionaries, the connection's database first. Row counts are
// system.tables.total_rows, kept by the engine (MergeTree knows its rows;
// a view has none).
func (s *Service) ListTables() ([]SchemaInfo, error) {
	c, err := s.connected()
	if err != nil {
		return nil, err
	}
	ctx, cancel := catalogContext(nil)
	defer cancel()
	rows, _, err := c.rows(ctx, request{sql: tablesQuery})
	if err != nil {
		return nil, toQueryError(err)
	}
	schemas := []SchemaInfo{}
	for _, row := range rows {
		database := text(row[0])
		// Rows arrive sorted by database, so a new name starts a new group.
		if len(schemas) == 0 || schemas[len(schemas)-1].Name != database {
			schemas = append(schemas, SchemaInfo{Name: database, Tables: []TableInfo{}})
		}
		if row[1] == nil || *row[1] == "" {
			continue // a database with no tables: the LEFT JOIN's empty side
		}
		group := &schemas[len(schemas)-1]
		engine := text(row[2])
		group.Tables = append(group.Tables, TableInfo{
			Schema: database, Name: *row[1], Kind: kindOf(engine), Engine: engine,
			QualifiedName: qualifiedName(database, *row[1]), EstimatedRows: number(row[3]),
		})
	}
	return schemas, nil
}

// TableColumns lists one table's or view's columns, for the SQL editor's
// autocomplete.
type TableColumns struct {
	Schema  string   `json:"schema"`
	Table   string   `json:"table"`
	Columns []string `json:"columns"`
}

const allColumnsQuery = `
SELECT database, table, groupArray(name)
FROM (SELECT database, table, name FROM system.columns WHERE database NOT IN (` + systemDatabases + `) ORDER BY database, table, position)
GROUP BY database, table
ORDER BY database, table`

// ListColumns returns every table's and view's columns (the ones ListTables
// lists), in one catalog query.
func (s *Service) ListColumns() ([]TableColumns, error) {
	c, err := s.connected()
	if err != nil {
		return nil, err
	}
	ctx, cancel := catalogContext(nil)
	defer cancel()
	rows, _, err := c.rows(ctx, request{sql: allColumnsQuery})
	if err != nil {
		return nil, toQueryError(err)
	}
	tables := []TableColumns{}
	for _, row := range rows {
		tables = append(tables, TableColumns{Schema: text(row[0]), Table: text(row[1]), Columns: parseArray(text(row[2]))})
	}
	return tables, nil
}

// parseArray reads an Array(String) as TabSeparated prints it: ['a','b\'c']
// (the TSV escaping is already undone).
func parseArray(s string) []string {
	out := []string{}
	s = strings.TrimSpace(s)
	if len(s) < 2 || s[0] != '[' || s[len(s)-1] != ']' {
		return out
	}
	s = s[1 : len(s)-1]
	for i := 0; i < len(s); {
		if s[i] != '\'' {
			i++
			continue
		}
		var b strings.Builder
		i++
		for i < len(s) {
			if s[i] == '\\' && i+1 < len(s) {
				b.WriteByte(s[i+1])
				i += 2
				continue
			}
			if s[i] == '\'' {
				i++
				break
			}
			b.WriteByte(s[i])
			i++
		}
		out = append(out, b.String())
	}
	return out
}

// relation is a table as system.tables describes it.
type relation struct {
	database, name string
	engine         string
	sortingKey     string
	totalRows      *int64
	uuid           string // the table's own id: dropped and made again under the same name, it's another table
}

// findTable reads system.tables for one table; nil if there is none.
func findTable(ctx context.Context, c *client, database, table string) (*relation, error) {
	rows, _, err := c.rows(ctx, request{
		sql:    "SELECT engine, sorting_key, total_rows, toString(uuid) FROM system.tables WHERE database = {db:String} AND name = {t:String}",
		params: map[string]string{"db": database, "t": table},
	})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &relation{database: database, name: table, engine: text(rows[0][0]), sortingKey: text(rows[0][1]), totalRows: number(rows[0][2]), uuid: text(rows[0][3])}, nil
}

// readOnly is why this table's rows can't be changed in place, or "".
func (r *relation) readOnly() string {
	switch kindOf(r.engine) {
	case "view":
		return "a view"
	case "materialized view":
		return "a materialized view"
	case "dictionary":
		return "a dictionary"
	}
	if !mutable(r.engine) {
		return fmt.Sprintf("a %s table: ClickHouse can't change its rows in place", r.engine)
	}
	return ""
}

// column is one column as system.columns describes it.
type column struct {
	TableColumn
	defaultKind string // "", DEFAULT, MATERIALIZED, ALIAS, EPHEMERAL
	nullable    bool
}

const columnsQuery = `
SELECT name, type, default_kind, is_in_sorting_key
FROM system.columns
WHERE database = {db:String} AND table = {t:String}
ORDER BY position`

// tableColumns reads a table's columns from system.columns. A column in
// the sorting key is part of each row's identity (PrimaryKey) and can't be
// updated; neither can a MATERIALIZED or ALIAS column (ClickHouse computes
// those).
func tableColumns(ctx context.Context, c *client, database, table string) ([]column, error) {
	rows, _, err := c.rows(ctx, request{sql: columnsQuery, params: map[string]string{"db": database, "t": table}})
	if err != nil {
		return nil, err
	}
	columns := []column{}
	for _, row := range rows {
		col := column{defaultKind: text(row[2])}
		col.Name, col.Type = text(row[0]), text(row[1])
		col.Category = categoryOf(col.Type)
		col.PrimaryKey = text(row[3]) == "1"
		col.nullable = strings.HasPrefix(col.Type, "Nullable(") || strings.HasPrefix(col.Type, "LowCardinality(Nullable(")
		col.Editable = !col.PrimaryKey && col.defaultKind != "MATERIALIZED" && col.defaultKind != "ALIAS" && !dynamic(col.Type)
		col.Generated = col.defaultKind == "MATERIALIZED" || col.defaultKind == "ALIAS"
		col.HasDefault = col.defaultKind == "DEFAULT"
		columns = append(columns, col)
	}
	if len(columns) == 0 {
		return nil, fmt.Errorf("Table %s.%s was not found. Refresh the sidebar.", database, table)
	}
	return columns, nil
}

// baseType is a type without its Nullable(…) and LowCardinality(…) wrappers.
func baseType(typ string) string {
	for {
		switch {
		case strings.HasPrefix(typ, "Nullable(") && strings.HasSuffix(typ, ")"):
			typ = typ[len("Nullable(") : len(typ)-1]
		case strings.HasPrefix(typ, "LowCardinality(") && strings.HasSuffix(typ, ")"):
			typ = typ[len("LowCardinality(") : len(typ)-1]
		default:
			return typ
		}
	}
}

// categoryOf groups a type for colouring in the grid: number, bool, time,
// json, text or other.
func categoryOf(typ string) string {
	t := baseType(typ)
	head := t
	if at := strings.IndexByte(t, '('); at >= 0 {
		head = t[:at]
	}
	switch {
	case head == "Bool":
		return "bool"
	case strings.HasPrefix(head, "Int") || strings.HasPrefix(head, "UInt") || strings.HasPrefix(head, "Float") ||
		strings.HasPrefix(head, "Decimal") || head == "BFloat16":
		return "number"
	case strings.HasPrefix(head, "Date") || head == "Time" || head == "Time64":
		return "time"
	case head == "JSON" || head == "Object":
		return "json"
	case head == "String" || head == "FixedString" || head == "UUID" || strings.HasPrefix(head, "Enum") ||
		head == "IPv4" || head == "IPv6":
		return "text"
	}
	return "other"
}

// dynamic says whether a type has dynamic subcolumns (JSON, Dynamic,
// Variant), which ClickHouse can't update in place.
func dynamic(typ string) bool {
	head := baseType(typ)
	if at := strings.IndexByte(head, '('); at >= 0 {
		head = head[:at]
	}
	return head == "JSON" || head == "Object" || head == "Dynamic" || head == "Variant"
}

// identity is what finds a row again: the sorting key's columns (kind
// "key"), or, for a table without one (ORDER BY tuple(), Memory, Log),
// every column ClickHouse can compare (kind "row"), as Postgres matches a
// row without a primary key by its whole contents. kind is "" if nothing can.
func identity(columns []column) (names []string, kind string) {
	for _, col := range columns {
		if col.PrimaryKey {
			names = append(names, col.Name)
		}
	}
	if len(names) > 0 {
		return names, "key"
	}
	for _, col := range columns {
		if comparable(col.Type) && col.defaultKind != "ALIAS" {
			names = append(names, col.Name)
		}
	}
	if len(names) > 0 {
		return names, "row"
	}
	return nil, ""
}

// compound says whether a type's text form is a literal with parts (an
// Array, Map, Tuple, JSON…) rather than one value: those go to ClickHouse
// as parameters of their own type, not as text to cast.
func compound(typ string) bool {
	head := baseType(typ)
	if at := strings.IndexByte(head, '('); at >= 0 {
		head = head[:at]
	}
	switch head {
	case "Array", "Map", "Tuple", "Nested", "JSON", "Object", "Variant", "Dynamic",
		"Point", "Ring", "LineString", "MultiLineString", "Polygon", "MultiPolygon", "Geometry":
		return true
	}
	return false
}

// comparable says whether values of this type can go in a WHERE col = …:
// JSON and the like can't be compared, so those are checked in Go instead.
func comparable(typ string) bool {
	switch categoryOf(typ) {
	case "json":
		return false
	}
	head := baseType(typ)
	if at := strings.IndexByte(head, '('); at >= 0 {
		head = head[:at]
	}
	switch head {
	case "Variant", "Dynamic", "AggregateFunction", "SimpleAggregateFunction", "Nothing", "Nested":
		return false
	}
	return true
}

// text is a value as text, "" for NULL.
func text(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

// number is a value as a number, nil for NULL or anything else.
func number(v *string) *int64 {
	if v == nil {
		return nil
	}
	n, err := strconv.ParseInt(*v, 10, 64)
	if err != nil {
		return nil
	}
	return &n
}
