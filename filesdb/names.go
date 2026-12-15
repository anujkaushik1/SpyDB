package filesdb

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/anujkaushik1/SpyDB/sheetfile"
)

// bareName is a column name SQL takes without quotes: letters, digits and
// _, not a reserved word. (DuckDB matches names in any case, so CUSTOMER_ID
// is bare: customer_id finds it.)
var bareChars = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func bareName(n string) bool { return bareChars.MatchString(n) && !reserved[strings.ToUpper(n)] }

// friendlyColumns is the select list that reads `from` (read_csv('…') and
// the like) with names SQL takes without quotes, as the Postgres importer
// names columns: "CUSTOMER ID" AS customer_id. Plain names stay as they are;
// "*" when none needs a new one. renamed pairs each header with its name.
func friendlyColumns(ctx context.Context, db queryer, from string) (list string, renamed [][2]string, err error) {
	rows, err := db.QueryContext(ctx, "DESCRIBE SELECT * FROM "+from)
	if err != nil {
		return "", nil, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return "", nil, err
	}
	var names []string
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return "", nil, err
		}
		names = append(names, fmt.Sprint(vals[0])) // column_name
	}
	if err := rows.Err(); err != nil {
		return "", nil, err
	}
	used := map[string]bool{} // lower case: DuckDB's names don't differ by case
	for _, n := range names {
		if bareName(n) {
			used[strings.ToLower(n)] = true
		}
	}
	parts := make([]string, 0, len(names))
	for i, n := range names {
		if bareName(n) {
			parts = append(parts, quoteIdent(n))
			continue
		}
		base := sheetfile.SnakeName(n)
		if reserved[strings.ToUpper(base)] {
			base += "_" // order → order_
		}
		if base == "" {
			base = fmt.Sprintf("column_%d", i+1)
		} else if base[0] >= '0' && base[0] <= '9' {
			base = "c_" + base
		}
		if len(base) > 60 {
			base = base[:60]
		}
		name := base
		for k := 2; used[strings.ToLower(name)]; k++ {
			name = fmt.Sprintf("%s_%d", base, k)
		}
		used[strings.ToLower(name)] = true
		parts = append(parts, quoteIdent(n)+" AS "+quoteIdent(name))
		renamed = append(renamed, [2]string{n, name})
	}
	if len(renamed) == 0 {
		return "*", nil, nil
	}
	return strings.Join(parts, ", "), renamed, nil
}

// renamedNote says which headers got new names, a few of them.
func renamedNote(file string, renamed [][2]string) string {
	shown := []string{}
	for i, r := range renamed {
		if i == 4 {
			shown = append(shown, fmt.Sprintf("and %d more", len(renamed)-4))
			break
		}
		shown = append(shown, r[0]+" → "+r[1])
	}
	return fmt.Sprintf("%s: columns renamed to need no quotes in SQL (%s). The file is unchanged.", file, strings.Join(shown, ", "))
}

// keepRenames remembers the headers renamed in this workspace, for quoteHint.
func (s *Service) keepRenames(renamed [][2]string) {
	if len(renamed) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.renames == nil {
		s.renames = map[string]string{}
	}
	for _, r := range renamed {
		s.renames[strings.ToLower(r[0])] = r[1]
	}
}

// quoteHint, for a query that failed: a column written in single quotes
// ('CUSTOMER ID': text in SQL) is named, with how to write it.
func (s *Service) quoteHint(ctx context.Context, sqlText string) string {
	lits := singleQuoted(sqlText)
	if len(lits) == 0 {
		return ""
	}
	db, _, err := s.connected()
	if err != nil {
		return ""
	}
	s.mu.Lock()
	renames := map[string]string{}
	for k, v := range s.renames {
		renames[k] = v
	}
	s.mu.Unlock()
	cols := map[string]string{}
	if rows, err := db.QueryContext(ctx, `SELECT DISTINCT column_name FROM duckdb_columns() WHERE database_name = current_database()`); err == nil {
		for rows.Next() {
			var n string
			if rows.Scan(&n) == nil {
				cols[strings.ToLower(n)] = n
			}
		}
		rows.Close()
	}
	for _, lit := range lits {
		key := strings.ToLower(lit)
		if name, ok := cols[key]; ok {
			ident := name
			if !bareName(name) {
				ident = quoteIdent(name)
			}
			return fmt.Sprintf("'%s' in single quotes is text, not a column. Write the column without quotes, or in double quotes: %s.", lit, ident)
		}
		if name, ok := renames[key]; ok {
			return fmt.Sprintf("'%s' in single quotes is text, not a column. Here that column is %s (names with spaces or symbols get SQL-friendly ones).", lit, name)
		}
	}
	return ""
}

// singleQuoted is the text of each '…' literal in sql (” is a quote in
// it), leaving out "…" names and comments.
func singleQuoted(sql string) []string {
	var out []string
	for i := 0; i < len(sql); i++ {
		switch {
		case sql[i] == '-' && i+1 < len(sql) && sql[i+1] == '-':
			for i < len(sql) && sql[i] != '\n' {
				i++
			}
		case sql[i] == '/' && i+1 < len(sql) && sql[i+1] == '*':
			end := strings.Index(sql[i+2:], "*/")
			if end < 0 {
				return out
			}
			i += end + 3
		case sql[i] == '"':
			end := strings.IndexByte(sql[i+1:], '"')
			if end < 0 {
				return out
			}
			i += end + 1
		case sql[i] == '\'':
			var b strings.Builder
			j := i + 1
			for ; j < len(sql); j++ {
				if sql[j] == '\'' {
					if j+1 < len(sql) && sql[j+1] == '\'' {
						b.WriteByte('\'')
						j++
						continue
					}
					break
				}
				b.WriteByte(sql[j])
			}
			out = append(out, b.String())
			i = j
		}
	}
	return out
}
