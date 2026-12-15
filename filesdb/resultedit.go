package filesdb

import (
	"context"
	"regexp"
	"strings"
)

// Editable query results: a plain SELECT from one table, such as
//
//	SELECT * FROM clients WHERE code > 1 ORDER BY name
//	SELECT name, amount FROM main.sales s LIMIT 50
//
// runs with the table's rowid added in front, so each row comes with its
// key and its cells save back to the table, as a table tab's do. Anything
// more (a join, GROUP BY, DISTINCT, an expression in the column list, a
// subquery after FROM) stays read-only: its rows aren't one table's rows.
// A view's rows (a file read as it is on disk) have no rowid: read-only,
// saying why.

// resultKey names the rowid column added in front; it never reaches the screen.
const resultKey = "__spydb_rowid"

// resultSource is the table a SELECT's rows come from.
type resultSource struct {
	query    string   // the statement with the rowid added in front
	schema   string   // as DuckDB names it
	table    string   // as DuckDB names it
	sources  []string // per result column, the table's column it shows ("" for a generated one)
	oid      int64
	readOnly string // why its rows can't be edited (a view, a read-only file), or ""
}

const identPattern = `(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`

var (
	plainSelect = regexp.MustCompile(`(?is)^\s*SELECT\s+(.*?)\s+FROM\s+(` + identPattern + `(?:\s*\.\s*` + identPattern + `)?)` +
		`(?:\s+(?:AS\s+)?(` + identPattern + `))?` +
		`((?:\s+(?:WHERE|ORDER|LIMIT|OFFSET)\b.*)?)\s*;?\s*$`)
	columnList = regexp.MustCompile(`(?s)^\s*(?:\*|` + identPattern + `(?:\s*,\s*` + identPattern + `)*)\s*$`)
	identToken = regexp.MustCompile(identPattern)
)

// Words that make a SELECT more than one table's rows (outside brackets).
var notPlainWords = map[string]bool{
	"JOIN": true, "GROUP": true, "HAVING": true, "DISTINCT": true, "UNION": true, "INTERSECT": true, "EXCEPT": true,
	"WINDOW": true, "QUALIFY": true, "PIVOT": true, "UNPIVOT": true, "USING": true, "TABLESAMPLE": true, "LATERAL": true,
	"POSITIONAL": true, "ASOF": true, "NATURAL": true, "CROSS": true, "ON": true, "INTO": true,
}

// Words an alias can't be.
var aliasKeywords = map[string]bool{"WHERE": true, "ORDER": true, "LIMIT": true, "OFFSET": true, "AS": true}

// unquoteIdent: "My Col" → My Col; abc → abc.
func unquoteIdent(s string) string {
	if strings.HasPrefix(s, `"`) {
		return strings.ReplaceAll(s[1:len(s)-1], `""`, `"`)
	}
	return s
}

// sourceOf is the table text's rows come from, when text is a plain SELECT
// from one table (or view), else nil.
func sourceOf(ctx context.Context, db queryer, text string, readOnlyDB bool) *resultSource {
	m := plainSelect.FindStringSubmatch(text)
	if m == nil || !columnList.MatchString(m[1]) {
		return nil
	}
	words := topLevelWords(text)
	froms := 0
	for _, w := range words {
		if notPlainWords[w] {
			return nil
		}
		if w == "FROM" {
			froms++
		}
	}
	if froms != 1 || (m[3] != "" && aliasKeywords[strings.ToUpper(m[3])]) {
		return nil
	}
	parts := identToken.FindAllString(m[2], -1)
	var schema, name string
	if len(parts) == 2 {
		schema, name = unquoteIdent(parts[0]), unquoteIdent(parts[1])
	} else {
		name = unquoteIdent(parts[0])
	}
	// DuckDB's names, which match any case: the schema too, when not given (main, or SET schema's).
	err := db.QueryRowContext(ctx, `SELECT schema_name, name FROM (
		SELECT schema_name, table_name AS name, 0 AS o FROM duckdb_tables() WHERE database_name = current_database()
		UNION ALL SELECT schema_name, view_name, 1 FROM duckdb_views() WHERE database_name = current_database() AND NOT internal)
		WHERE lower(name) = lower(?) AND (CASE WHEN ? = '' THEN schema_name = current_schema() ELSE lower(schema_name) = lower(?) END)
		ORDER BY o LIMIT 1`, name, schema, schema).Scan(&schema, &name)
	if err != nil {
		return nil
	}
	rel, err := findRelation(ctx, db, schema, name, readOnlyDB)
	if err != nil || rel == nil {
		return nil
	}
	src := &resultSource{schema: schema, table: name, oid: rel.oid, readOnly: rel.readOnly}
	if rel.readOnly != "" {
		return src // read-only, saying why; the statement runs as it is
	}
	cols, err := tableColumns(ctx, db, schema, name)
	if err != nil {
		return nil
	}
	byName := map[string]column{}
	for _, c := range cols {
		byName[strings.ToLower(c.Name)] = c
	}
	if _, clash := byName["rowid"]; clash {
		return nil // a column named rowid hides DuckDB's own
	}
	source := func(c column) string {
		if c.Generated {
			return ""
		}
		return c.Name
	}
	if strings.TrimSpace(m[1]) == "*" {
		for _, c := range cols {
			src.sources = append(src.sources, source(c))
		}
	} else {
		for _, id := range identToken.FindAllString(m[1], -1) {
			c, ok := byName[strings.ToLower(unquoteIdent(id))]
			if !ok {
				return nil // DuckDB says why when it runs as it is
			}
			src.sources = append(src.sources, source(c))
		}
	}
	alias := ""
	if m[3] != "" {
		alias = " " + m[3]
	}
	rest := strings.TrimRight(strings.TrimSpace(m[4]), "; \t\r\n")
	if rest != "" {
		rest = "\n" + rest
	}
	src.query = "SELECT rowid AS " + resultKey + ", " + strings.TrimSpace(m[1]) + "\nFROM " + m[2] + alias + rest
	return src
}

// runEditable runs a plain SELECT from one table with its rowids (src.query):
// the rows, each one's key, and each column's table column. ok is false when
// it didn't run that way (the statement then runs as it is).
func runEditable(ctx context.Context, conn queryer, src *resultSource) (*statementData, [][]*string, bool) {
	if src == nil || src.query == "" {
		return nil, nil, false
	}
	data, err := runStatement(ctx, conn, src.query)
	if err != nil || len(data.columns) != len(src.sources)+1 || data.columns[0].Name != resultKey {
		return nil, nil, false
	}
	keys := make([][]*string, len(data.rows))
	for i, row := range data.rows {
		keys[i] = []*string{row[0]}
		data.rows[i] = row[1:]
	}
	data.columns = data.columns[1:]
	for i := range data.columns {
		data.columns[i].Source = src.sources[i]
	}
	data.command = "SELECT"
	return data, keys, true
}
