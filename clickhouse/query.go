package clickhouse

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	// pageSize is how many rows go to the screen at a time.
	pageSize = 1000
	// maxStoredRows caps the rows kept in Go per statement for paging, so a
	// SELECT on a huge table can't use unbounded memory.
	maxStoredRows = 100_000
	// lockRetries × lockWait is how long a query waits for the editor's
	// session when the server still holds it (a query just cancelled).
	lockRetries = 50
	lockWait    = 100 * time.Millisecond
)

// QueryResult is what one RunQuery returns: a result per statement.
type QueryResult struct {
	RunID      int               `json:"runId"`    // pass to FetchRows for later pages
	PageSize   int               `json:"pageSize"` // rows per page
	Results    []StatementResult `json:"results"`
	DurationMs int               `json:"durationMs"`
	// The editor's session had expired (an hour idle), and this ran in a new one.
	Reconnected bool `json:"reconnected"`
}

// StatementResult is one statement's output. Statements that return no rows
// (INSERT, CREATE TABLE, …) have no columns and only a command tag.
type StatementResult struct {
	Columns    []Column    `json:"columns"`
	ReadOnly   string      `json:"readOnly"`   // why it's read-only: query results always are here
	Note       string      `json:"note"`       // e.g. the output is text, as the query named its own FORMAT
	Rows       [][]*string `json:"rows"`       // first page; values as text; nil is NULL
	Keys       [][]*string `json:"keys"`       // always empty: query results aren't edited
	RowCount   int         `json:"rowCount"`   // rows the statement returned
	StoredRows int         `json:"storedRows"` // rows kept for paging (at most maxStoredRows)
	Command    string      `json:"command"`    // e.g. "SELECT", "INSERT 3", "CREATE TABLE"
}

// Column is one column of a result.
type Column struct {
	Name       string `json:"name"`
	Type       string `json:"type"`     // as ClickHouse writes it
	Category   string `json:"category"` // number, bool, time, json, text or other
	Source     string `json:"source"`   // always "": results aren't edited
	PrimaryKey bool   `json:"primaryKey"`
}

// storedRun holds every kept row of one RunQuery, per statement.
type storedRun struct {
	id         int
	statements []string      // each statement's text, for exporting a result too big to keep
	columns    [][]Column    // per statement
	rows       [][][]*string // per statement, at most maxStoredRows each
	rowCounts  []int         // per statement: rows the statement returned
}

// RunQuery runs sql in the query editor's session and returns the first
// page of each statement's rows. ClickHouse takes one statement per
// request, so the text is split on semicolons (outside strings and
// comments) and each runs in turn, in one session: SET, USE and temporary
// tables carry over. tab names the query tab, so each tab keeps its own
// rows for FetchRows. Wails cancels ctx when the frontend cancels the call
// (the Cancel button); the query is then killed on the server too.
func (s *Service) RunQuery(ctx context.Context, tab string, sql string) (QueryResult, error) {
	if strings.TrimSpace(sql) == "" {
		return QueryResult{}, &QueryError{Message: "Write a query first."}
	}

	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	if ctx.Err() != nil { // cancelled while waiting for another tab's query: don't start
		return QueryResult{}, toQueryError(ctx.Err())
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	s.mu.Lock()
	c := s.client
	s.cancelQuery = cancel
	delete(s.runs, tab) // this run replaces the tab's previous rows
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.cancelQuery = nil
		s.mu.Unlock()
	}()
	if c == nil {
		return QueryResult{}, &QueryError{Message: "Not connected. Click Connect first."}
	}

	statements := splitStatements(sql)
	if len(statements) == 0 {
		return QueryResult{}, &QueryError{Message: "Write a query first."}
	}
	started := time.Now()
	run := &storedRun{}
	results := []StatementResult{}
	reconnected := false
	for _, st := range statements {
		data, again, err := s.runStatement(ctx, c, st.text)
		reconnected = reconnected || again
		if err != nil {
			qe := toQueryError(err)
			if qe.Position > 0 {
				qe.Position += st.from
			}
			return QueryResult{}, qe
		}
		run.statements = append(run.statements, st.text)
		run.columns = append(run.columns, data.columns)
		run.rows = append(run.rows, data.rows)
		run.rowCounts = append(run.rowCounts, data.rowCount)
		results = append(results, StatementResult{
			Columns:    data.columns,
			ReadOnly:   data.readOnly,
			Note:       data.note,
			Rows:       page(data.rows, 0),
			Keys:       [][]*string{},
			RowCount:   data.rowCount,
			StoredRows: len(data.rows),
			Command:    data.command,
		})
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
	return QueryResult{RunID: run.id, PageSize: pageSize, Results: results, DurationMs: int(time.Since(started).Milliseconds()), Reconnected: reconnected}, nil
}

// statementData is one statement's full output before it is split into pages.
type statementData struct {
	columns  []Column
	rows     [][]*string // at most maxStoredRows
	rowCount int
	command  string
	readOnly string
	note     string
}

// runStatement runs one statement in the editor's session. A session the
// server has dropped (idle an hour) is replaced by a new one, in the
// connection's database, and `again` says so; a session the server still
// holds for a query just cancelled is waited for.
func (s *Service) runStatement(ctx context.Context, c *client, text string) (data *statementData, again bool, err error) {
	for attempt := 0; ; attempt++ {
		s.mu.Lock()
		session, used, database := s.session, s.sessionUsed, s.cfg.Database
		s.mu.Unlock()
		if session == "" {
			return nil, again, &QueryError{Message: "Not connected. Click Connect first."}
		}
		if !used && database != "" {
			// A new session starts in the user's default database, whatever
			// the request says; USE puts it in the connection's, to stay.
			_, err = runOnce(ctx, c, request{sql: "USE " + quoteIdent(database), session: session})
		}
		if err == nil {
			data, err = runOnce(ctx, c, request{sql: text, session: session, sessionCheck: used, keepDatabase: true, rawFormat: namesFormat(text)})
		}
		var qe *QueryError
		if err == nil {
			s.mu.Lock()
			s.sessionUsed = true
			s.mu.Unlock()
			return data, again, nil
		}
		if !errors.As(err, &qe) {
			return nil, again, err
		}
		switch {
		case qe.number == errSessionNotFound && !again:
			s.mu.Lock()
			s.session, s.sessionUsed = newID(), false
			s.mu.Unlock()
			again = true
		case qe.number == errSessionIsLocked && attempt < lockRetries:
			select {
			case <-ctx.Done():
				return nil, again, toQueryError(ctx.Err())
			case <-time.After(lockWait):
			}
		case qe.number == errSessionIsLocked:
			return nil, again, &QueryError{Message: "The query editor's session is still busy with the query that was cancelled. Try again in a moment.", Code: qe.Code}
		default:
			return nil, again, qe
		}
	}
}

// runOnce runs one statement and keeps up to maxStoredRows of its rows.
func runOnce(ctx context.Context, c *client, req request) (*statementData, error) {
	st := &statementData{columns: []Column{}, rows: [][]*string{}, readOnly: "query results"}
	r, err := c.run(ctx, req, func(row []*string) error {
		st.rowCount++
		if len(st.rows) < maxStoredRows {
			st.rows = append(st.rows, row)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if req.rawFormat {
		// Whatever FORMAT the query named, as lines of text.
		st.columns = []Column{{Name: "output", Type: "String", Category: "text"}}
		st.note = "shown as text: the query names its own FORMAT"
		for _, line := range strings.Split(strings.TrimRight(r.raw, "\n"), "\n") {
			line := line
			st.rowCount++
			if len(st.rows) < maxStoredRows {
				st.rows = append(st.rows, []*string{&line})
			}
		}
	}
	for i, name := range r.columns {
		typ := ""
		if i < len(r.types) {
			typ = r.types[i]
		}
		st.columns = append(st.columns, Column{Name: name, Type: typ, Category: categoryOf(typ)})
	}
	st.command = commandTag(req.sql, r.summary, len(st.columns) > 0)
	return st, nil
}

// ResultPage is one page of a statement's rows.
type ResultPage struct {
	Rows [][]*string `json:"rows"`
	Keys [][]*string `json:"keys"`
}

// FetchRows returns one page of a statement's rows from a tab's latest run,
// starting at offset. The rows are already in memory; nothing goes to ClickHouse.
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
	return ResultPage{Rows: page(run.rows[statement], offset), Keys: [][]*string{}}, nil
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

// statement is one statement of the editor's text: where it starts (from,
// 0-based, for error positions) and its text without the semicolon.
type statement struct {
	from int
	text string
}

// splitStatements splits SQL on semicolons outside quoted strings ('…'),
// quoted identifiers ("…" and `…`) and comments (-- …, # …, /* … */).
// ClickHouse's strings and identifiers escape with backslashes, and a
// doubled quote is a quote too.
func splitStatements(sql string) []statement {
	var out []statement
	add := func(start, end int) {
		text := sql[start:end]
		lead := len(text) - len(strings.TrimLeft(text, " \t\r\n"))
		trimmed := strings.TrimSpace(text)
		if trimmed != "" {
			out = append(out, statement{from: start + lead, text: trimmed})
		}
	}
	start := 0
	for i := 0; i < len(sql); {
		c := sql[i]
		switch {
		case c == '\'' || c == '"' || c == '`':
			i++
			for i < len(sql) {
				if sql[i] == '\\' && i+1 < len(sql) {
					i += 2
				} else if sql[i] == c && i+1 < len(sql) && sql[i+1] == c {
					i += 2
				} else if sql[i] == c {
					i++
					break
				} else {
					i++
				}
			}
		case c == '-' && i+1 < len(sql) && sql[i+1] == '-', c == '#':
			for i < len(sql) && sql[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(sql) && sql[i+1] == '*':
			end := strings.Index(sql[i+2:], "*/")
			if end < 0 {
				i = len(sql)
			} else {
				i += 2 + end + 2
			}
		case c == ';':
			add(start, i)
			start = i + 1
			i++
		default:
			i++
		}
	}
	add(start, len(sql))
	return out
}

// A FORMAT clause at the end of a statement: ClickHouse then writes the
// reply in that format, which SpyDB shows as text.
var formatClause = regexp.MustCompile(`(?i)\bFORMAT\s+[A-Za-z][A-Za-z0-9_]*\s*$`)

// namesFormat says whether a statement ends with its own FORMAT.
func namesFormat(text string) bool {
	// A trailing SETTINGS … after FORMAT isn't allowed by ClickHouse either, so the end is enough.
	return formatClause.MatchString(strings.TrimSpace(text))
}

// Words that follow a statement's first word in its command tag: "CREATE TABLE", "KILL QUERY".
var tagSecondWords = map[string]bool{
	"TABLE": true, "DATABASE": true, "VIEW": true, "DICTIONARY": true, "FUNCTION": true, "USER": true, "ROLE": true,
	"INDEX": true, "QUERY": true, "MUTATION": true, "PROJECTION": true, "TEMPORARY": true, "MATERIALIZED": true,
	"NAMED": true, "SETTINGS": true, "QUOTA": true, "POLICY": true, "PROFILE": true,
}

// commandTag names what a statement did, like Postgres's "CREATE TABLE" or
// "INSERT 3": its first word (two, for CREATE TABLE and the like), and
// the rows an INSERT wrote.
func commandTag(sql string, sum summary, hasColumns bool) string {
	words := strings.Fields(strings.ReplaceAll(sql, "(", " ("))
	if len(words) == 0 {
		return ""
	}
	tag := strings.ToUpper(words[0])
	if len(words) > 1 {
		second := strings.ToUpper(strings.TrimRight(words[1], ";"))
		if tagSecondWords[second] {
			tag += " " + second
		}
	}
	if hasColumns {
		return tag
	}
	if tag == "INSERT" {
		return tag + " " + itoa(sum.WrittenRows)
	}
	return tag
}

func itoa(n int64) string {
	return strconv.FormatInt(n, 10)
}
