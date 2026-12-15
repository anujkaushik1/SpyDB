package filesdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// pageSize is how many rows go to the screen at a time.
	pageSize = 1000
	// maxStoredRows caps the rows kept in Go per statement for paging, so a
	// SELECT on a huge file can't use unbounded memory.
	maxStoredRows = 100_000
)

// QueryResult is what one RunQuery returns: a result per statement.
type QueryResult struct {
	RunID       int               `json:"runId"`    // pass to FetchRows for later pages
	PageSize    int               `json:"pageSize"` // rows per page
	Results     []StatementResult `json:"results"`
	DurationMs  int               `json:"durationMs"`
	Reconnected bool              `json:"reconnected"` // always false: DuckDB runs in SpyDB, nothing to lose
}

// StatementResult is one statement's output. Statements that return no rows
// (INSERT, CREATE TABLE, …) have no columns and only a command tag.
type StatementResult struct {
	Columns    []Column    `json:"columns"`
	Target     *EditTarget `json:"target"`     // the table the rows save to (a plain SELECT from one table), or nil
	ReadOnly   string      `json:"readOnly"`   // why it's read-only, when Target is nil
	Note       string      `json:"note"`       // unused for now
	Rows       [][]*string `json:"rows"`       // first page; values as text; nil is NULL
	Keys       [][]*string `json:"keys"`       // per row, its rowid, when Target is set
	RowCount   int         `json:"rowCount"`   // rows the statement returned
	StoredRows int         `json:"storedRows"` // rows kept for paging (at most maxStoredRows)
	Command    string      `json:"command"`    // e.g. "SELECT", "INSERT 3", "CREATE TABLE"
}

// Column is one column of a result.
type Column struct {
	Name       string `json:"name"`
	Type       string `json:"type"`     // as DuckDB writes it
	Category   string `json:"category"` // number, bool, time, json, text or other
	Source     string `json:"source"`   // the table's column it shows, when the result is editable
	PrimaryKey bool   `json:"primaryKey"`
}

// storedRun holds every kept row of one RunQuery, per statement.
type storedRun struct {
	id         int
	generation uint64        // the workspace it ran in
	statements []string      // each statement's text, for exporting a result too big to keep
	columns    [][]Column    // per statement
	rows       [][][]*string // per statement, at most maxStoredRows each
	rowCounts  []int         // per statement: rows the statement returned
	keys       [][][]*string // per statement, each row's rowid (nil when not editable)
}

// RunQuery runs sql in the query editor's connection and returns the first
// page of each statement's rows. The text is split into statements, and
// each runs in turn on one connection: SET, USE, BEGIN … COMMIT and
// temporary tables carry over between statements and runs. tab names the
// query tab, so each tab keeps its own rows for FetchRows. Wails cancels
// ctx when the frontend cancels the call (the Cancel button): DuckDB then
// stops the query.
func (s *Service) RunQuery(ctx context.Context, tab string, sql string) (QueryResult, error) {
	if strings.TrimSpace(sql) == "" {
		return QueryResult{}, &QueryError{Message: "Write a query first."}
	}

	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	if ctx.Err() != nil { // cancelled while waiting for another tab's query: don't start
		return QueryResult{}, queryError(ctx.Err())
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	s.mu.Lock()
	editor, generation := s.editor, s.generation
	s.cancelQuery = cancel
	delete(s.runs, tab) // this run replaces the tab's previous rows
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.cancelQuery = nil
		s.mu.Unlock()
	}()
	if editor == nil {
		return QueryResult{}, &QueryError{Message: "No workspace is open. Open a file first."}
	}

	readOnlyDB := false
	if info := s.ActiveConnection(); info != nil {
		readOnlyDB = info.ReadOnly
	}
	statements := splitStatements(sql)
	if len(statements) == 0 {
		return QueryResult{}, &QueryError{Message: "Write a query first."}
	}
	started := time.Now()
	run := &storedRun{generation: generation}
	results := []StatementResult{}
	for _, st := range statements {
		// A plain SELECT from one table: its rows come with their rowids, to edit (resultedit.go).
		src := sourceOf(ctx, editor, st.text, readOnlyDB)
		data, keys, editable := runEditable(ctx, editor, src)
		var err error
		if !editable {
			data, err = runStatement(ctx, editor, st.text)
		}
		if err != nil {
			qe := queryError(err)
			qe.placeIn(sql, st)
			if qe.Hint == "" && ctx.Err() == nil {
				qe.Hint = s.quoteHint(ctx, st.text)
			}
			if len(statements) > 1 && len(results) > 0 {
				ran := "The statement before it ran."
				if len(results) > 1 {
					ran = fmt.Sprintf("The %d statements before it ran.", len(results))
				}
				qe.Detail = strings.TrimSpace(qe.Detail + "\n\n" + ran)
			}
			return QueryResult{}, qe
		}
		if tag := strings.Fields(data.command + " ."); rowWriting[tag[0]] || rowWriting[firstWord(st.text)] {
			s.markAllEdited(ctx, editor) // INSERT, UPDATE, …: changed rows are in memory only now
		}
		run.statements = append(run.statements, st.text)
		run.columns = append(run.columns, data.columns)
		run.rows = append(run.rows, data.rows)
		run.rowCounts = append(run.rowCounts, data.rowCount)
		result := StatementResult{
			Columns:    data.columns,
			ReadOnly:   "query results",
			Rows:       page(data.rows, 0),
			Keys:       [][]*string{},
			RowCount:   data.rowCount,
			StoredRows: len(data.rows),
			Command:    data.command,
		}
		switch {
		case editable:
			result.Target = &EditTarget{Schema: src.schema, Table: src.table, Kind: rowidKey, Key: []string{rowidKey}, OID: src.oid, Conn: generation, Query: st.text}
			result.ReadOnly = ""
			result.Keys = page(keys, 0)
		case src != nil && src.readOnly != "" && len(data.columns) > 0:
			result.ReadOnly = src.table + " is " + src.readOnly
		}
		run.keys = append(run.keys, keys)
		results = append(results, result)
	}

	// Store the run only once it is complete, so FetchRows never sees it half-built.
	s.mu.Lock()
	s.runSeq++
	run.id = s.runSeq
	if s.runs == nil {
		s.runs = map[string]*storedRun{}
	}
	s.runs[tab] = run
	s.mu.Unlock()
	return QueryResult{RunID: run.id, PageSize: pageSize, Results: results, DurationMs: int(time.Since(started).Milliseconds())}, nil
}

// Statements that change a table's rows (a new table has no file anyway: UnsavedTables counts it).
var rowWriting = map[string]bool{"INSERT": true, "UPDATE": true, "DELETE": true, "MERGE": true, "ALTER": true, "TRUNCATE": true}

// statementData is one statement's full output before it is split into pages.
type statementData struct {
	columns  []Column
	rows     [][]*string // at most maxStoredRows
	rowCount int
	command  string
}

// runStatement runs one statement on conn and keeps up to maxStoredRows of
// its rows, as text.
func runStatement(ctx context.Context, conn queryer, text string) (*statementData, error) {
	data := &statementData{columns: []Column{}, rows: [][]*string{}}
	columns, wrapped, err := queryText(ctx, conn, text, func(row []*string) error {
		data.rowCount++
		if len(data.rows) < maxStoredRows {
			data.rows = append(data.rows, row)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	data.columns = columns
	data.command = commandTag(text, data, wrapped)
	return data, nil
}

// Statements that can be a subquery: queryText has DuckDB write their
// values as text itself.
var subqueryWords = map[string]bool{"SELECT": true, "WITH": true, "FROM": true, "VALUES": true, "TABLE": true}

// queryText runs one statement and hands each row to each, every value as
// text the way DuckDB's CAST(… AS VARCHAR) writes it, as table tabs show
// them. A query that can be a subquery runs as
// SELECT COLUMNS(*)::VARCHAR FROM (…), its columns' names and types read
// first with DESCRIBE (which binds the query, without running it): then
// DuckDB writes the text, JSON as it was stored and nested values quoted
// as DuckDB quotes them. Anything else (SHOW, PRAGMA, … RETURNING) runs as
// it is, its Go values written as DuckDB would (values.go). wrapped says
// which way it ran.
func queryText(ctx context.Context, conn queryer, text string, each func([]*string) error) ([]Column, bool, error) {
	if subqueryWords[firstWord(text)] {
		if columns, err := describe(ctx, conn, text); err == nil && len(columns) > 0 {
			rows, err := conn.QueryContext(ctx, "SELECT COLUMNS(*)::VARCHAR FROM (\n"+text+"\n)")
			if err != nil {
				return nil, true, shiftLine(err)
			}
			defer rows.Close()
			if got, _ := rows.Columns(); len(got) != len(columns) {
				return nil, true, fmt.Errorf("DuckDB returned %d columns for %d described", len(got), len(columns))
			}
			vals := make([]sql.NullString, len(columns))
			ptrs := make([]any, len(columns))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			for rows.Next() {
				if err := rows.Scan(ptrs...); err != nil {
					return nil, true, err
				}
				row := make([]*string, len(vals))
				for i, v := range vals {
					if v.Valid {
						s := v.String
						row[i] = &s
					}
				}
				if err := each(row); err != nil {
					return nil, true, err
				}
			}
			if err := rows.Err(); err != nil {
				return nil, true, shiftLine(err)
			}
			return columns, true, nil
		}
		// DESCRIBE refused it (a WITH … INSERT, or an error): run it as it
		// is, so its own error comes with its own line and column.
	}
	rows, err := conn.QueryContext(ctx, text)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, false, err
	}
	columns := []Column{}
	for _, t := range types {
		typ := t.DatabaseTypeName()
		columns = append(columns, Column{Name: t.Name(), Type: typ, Category: categoryOf(typ)})
	}
	vals := make([]any, len(types))
	ptrs := make([]any, len(types))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return nil, false, err
		}
		row := make([]*string, len(vals))
		for i, v := range vals {
			row[i] = textOf(v, columns[i].Type)
		}
		if err := each(row); err != nil {
			return nil, false, err
		}
	}
	return columns, false, rows.Err()
}

// describe is a query's result columns, from DESCRIBE.
func describe(ctx context.Context, conn queryer, text string) ([]Column, error) {
	rows, err := conn.QueryContext(ctx, "DESCRIBE "+text)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var columns []Column
	for rows.Next() {
		var name, typ string
		var rest [4]sql.NullString
		if err := rows.Scan(&name, &typ, &rest[0], &rest[1], &rest[2], &rest[3]); err != nil {
			return nil, err
		}
		columns = append(columns, Column{Name: name, Type: typ, Category: categoryOf(typ)})
	}
	return columns, rows.Err()
}

// shiftLine moves an error of the wrapped query (SELECT COLUMNS(*)… FROM (
// on its own line) back to the statement's own lines.
func shiftLine(err error) error {
	qe := queryError(err)
	out := *qe
	switch {
	case out.lineCaret[0] > 1:
		out.lineCaret[0]--
	default:
		out.lineCaret = [2]int{}
	}
	return &out
}

// Words that follow a statement's first word in its command tag: "CREATE TABLE".
var tagSecondWords = map[string]bool{
	"TABLE": true, "VIEW": true, "SCHEMA": true, "INDEX": true, "SEQUENCE": true, "MACRO": true, "FUNCTION": true,
	"TYPE": true, "DATABASE": true, "SECRET": true, "TEMPORARY": true, "TEMP": true, "OR": true,
}

// Statements whose own result is the result, whatever its columns are named.
var resultWords = map[string]bool{
	"SELECT": true, "FROM": true, "VALUES": true, "TABLE": true, "SHOW": true, "DESCRIBE": true, "DESC": true,
	"SUMMARIZE": true, "EXPLAIN": true, "PRAGMA": true, "CALL": true,
}

// commandTag names what a statement did, like Postgres's "CREATE TABLE" or
// "INSERT 3". DuckDB answers a statement that returns no rows of its own
// with one column, Count (rows changed; no row for DDL) or Success (SET):
// those become the tag, and the result has no columns. A query (wrapped by
// queryText, or one whose first word says it returns rows) keeps its
// columns, even one named Count.
func commandTag(text string, data *statementData, wrapped bool) string {
	words := topLevelWords(text)
	if len(words) == 0 {
		return ""
	}
	first := words[0]
	tag := first
	if first == "WITH" {
		// WITH … INSERT/UPDATE/DELETE: the main statement's verb.
		for _, w := range words[1:] {
			if w == "INSERT" || w == "UPDATE" || w == "DELETE" || w == "SELECT" {
				tag = w
				break
			}
		}
	} else if len(words) > 1 {
		rest := words[1:]
		for len(rest) > 0 && (rest[0] == "OR" || rest[0] == "REPLACE" || rest[0] == "TEMPORARY" || rest[0] == "TEMP" || rest[0] == "PERSISTENT") {
			rest = rest[1:] // CREATE OR REPLACE TEMP TABLE → CREATE TABLE, as Postgres says it
		}
		if len(rest) > 0 && tagSecondWords[rest[0]] {
			tag += " " + rest[0]
		}
	}
	if wrapped || resultWords[first] || len(data.columns) != 1 {
		return tag
	}
	switch data.columns[0].Name {
	case "Count":
		if len(data.rows) == 1 && data.rows[0][0] != nil {
			switch tag {
			case "INSERT", "UPDATE", "DELETE", "COPY", "MERGE":
				tag += " " + *data.rows[0][0]
			}
		}
		data.columns, data.rows, data.rowCount = []Column{}, [][]*string{}, 0
	case "Success":
		data.columns, data.rows, data.rowCount = []Column{}, [][]*string{}, 0
	}
	return tag
}

// topLevelWords are a statement's keywords outside brackets, strings and
// comments, upper case (the first dozen are enough for a tag).
func topLevelWords(text string) []string {
	var words []string
	depth := 0
	for i := 0; i < len(text) && len(words) < 40; {
		c := text[i]
		switch {
		case c == '\'' || c == '"':
			i++
			for i < len(text) && text[i] != c {
				i++
			}
			i++
		case c == '-' && i+1 < len(text) && text[i+1] == '-':
			for i < len(text) && text[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(text) && text[i+1] == '*':
			if end := strings.Index(text[i+2:], "*/"); end >= 0 {
				i += end + 4
			} else {
				i = len(text)
			}
		case c == '(':
			depth++
			i++
		case c == ')':
			depth--
			i++
		case isWordByte(c) && !(c >= '0' && c <= '9'):
			j := i
			for j < len(text) && isWordByte(text[j]) {
				j++
			}
			if depth == 0 {
				words = append(words, strings.ToUpper(text[i:j]))
			}
			i = j
		default:
			i++
		}
	}
	return words
}

// ResultPage is one page of a statement's rows.
type ResultPage struct {
	Rows [][]*string `json:"rows"`
	Keys [][]*string `json:"keys"`
}

// FetchRows returns one page of a statement's rows from a tab's latest run,
// starting at offset. The rows are already in memory.
func (s *Service) FetchRows(tab string, runID, statement, offset int) (ResultPage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.runs[tab]
	if run == nil || run.id != runID {
		return ResultPage{}, errors.New("These results are no longer available. Run the query again.")
	}
	if statement < 0 || statement >= len(run.rows) {
		return ResultPage{}, errors.New("No such statement in this run.")
	}
	keys := [][]*string{}
	if statement < len(run.keys) && run.keys[statement] != nil {
		keys = page(run.keys[statement], offset)
	}
	return ResultPage{Rows: page(run.rows[statement], offset), Keys: keys}, nil
}

// ForgetRun drops a tab's stored rows; the frontend calls it when a query tab closes.
func (s *Service) ForgetRun(tab string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.runs, tab)
}

// page returns up to pageSize rows starting at offset.
func page(rows [][]*string, offset int) [][]*string {
	if offset < 0 || offset >= len(rows) {
		return [][]*string{}
	}
	return rows[offset:min(offset+pageSize, len(rows))]
}
