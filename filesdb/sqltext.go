package filesdb

import (
	"context"
	"errors"
	"regexp"
	"strings"

	"github.com/duckdb/duckdb-go/v2"
)

// quoteIdent is a DuckDB identifier: "name", a " inside doubled.
func quoteIdent(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

// quoteTable is schema.table, both quoted.
func quoteTable(schema, table string) string {
	if schema == "" {
		return quoteIdent(table)
	}
	return quoteIdent(schema) + "." + quoteIdent(table)
}

// quoteLiteral is a DuckDB string literal: 'text', a ' inside doubled
// (DuckDB's strings take no backslash escapes).
func quoteLiteral(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

var plainIdent = regexp.MustCompile(`^[a-z_][a-z0-9_]*$`)

// qualifiedName is schema.table, each quoted only when SQL needs it (main
// is left out: it is DuckDB's default schema).
func qualifiedName(schema, table string) string {
	q := func(s string) string {
		if plainIdent.MatchString(s) && !reserved[strings.ToUpper(s)] {
			return s
		}
		return quoteIdent(s)
	}
	if schema == "main" || schema == "" {
		return q(table)
	}
	return q(schema) + "." + q(table)
}

// Words a plain name can't be without quotes (the common ones).
var reserved = map[string]bool{
	"SELECT": true, "FROM": true, "WHERE": true, "TABLE": true, "ORDER": true, "GROUP": true, "BY": true, "LIMIT": true,
	"USER": true, "DEFAULT": true, "CHECK": true, "COLUMN": true, "AND": true, "OR": true, "NOT": true, "NULL": true,
	"TO": true, "AS": true, "ON": true, "IN": true, "IS": true, "CASE": true, "WHEN": true, "END": true, "ALL": true,
}

// QueryError is what a failed query returns. Wails JSON-encodes it into the
// rejected promise's `cause`; the field names match the other engines'.
type QueryError struct {
	Message  string `json:"message"`
	Detail   string `json:"detail"`
	Hint     string `json:"hint"`
	Code     string `json:"code"`     // DuckDB's error type, e.g. "Parser", "Catalog"
	Position int    `json:"position"` // 1-based character in the editor's text; 0 if unknown
	// lineCaret is DuckDB's LINE and caret column (0-based) within the
	// statement, until RunQuery turns it into Position.
	lineCaret [2]int
}

func (e *QueryError) Error() string { return e.Message }

// queryError turns a DuckDB error into a QueryError: its first line (the
// type and message), the rest as detail, and where in the SQL it is, from
// DuckDB's "LINE n:" and caret.
func queryError(err error) *QueryError {
	var qe *QueryError
	if errors.As(err, &qe) {
		return qe
	}
	if errors.Is(err, context.Canceled) || strings.Contains(err.Error(), "INTERRUPT Error") {
		return &QueryError{Message: "Query cancelled."}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &QueryError{Message: "The query took too long and was stopped."}
	}
	msg := err.Error()
	code := ""
	var de *duckdb.Error
	if errors.As(err, &de) {
		msg = de.Msg
	}
	if at := strings.Index(msg, " Error: "); at > 0 && at < 30 && !strings.Contains(msg[:at], "\n") {
		code = msg[:at]
	}
	text, line, caret := splitLineInfo(msg)
	out := &QueryError{Message: firstLine(cleanMessage(text)), Code: code}
	if rest := strings.TrimSpace(strings.TrimPrefix(cleanMessage(text), out.Message)); rest != "" {
		out.Detail = rest
	}
	if line > 0 && caret >= 0 {
		out.lineCaret = [2]int{line, caret + 1} // +1: 0 means none
	}
	return out
}

// splitLineInfo cuts DuckDB's "\n\nLINE 3: select ...\n          ^^^" off a
// message: the line number, and the caret's column in that line (-1 when
// DuckDB shortened the line with "...", so the column can't be trusted).
func splitLineInfo(msg string) (text string, line, caret int) {
	at := strings.Index(msg, "\nLINE ")
	if at < 0 {
		return msg, 0, -1
	}
	text = strings.TrimRight(msg[:at], "\n ")
	rest := msg[at+1:]
	parts := strings.SplitN(rest, "\n", 3)
	if len(parts) < 2 {
		return text, 0, -1
	}
	head := parts[0] // LINE 3: select …
	colon := strings.Index(head, ": ")
	if colon < 0 {
		return text, 0, -1
	}
	for _, r := range head[len("LINE "):colon] {
		if r < '0' || r > '9' {
			return text, 0, -1
		}
		line = line*10 + int(r-'0')
	}
	shown := head[colon+2:]
	c := strings.IndexByte(parts[1], '^')
	if c < 0 || strings.HasPrefix(shown, "...") {
		return text, line, -1
	}
	return text, line, c - (colon + 2)
}

// placeIn sets e.Position: DuckDB's line and caret within the statement st
// of the editor's text sql, as a 1-based character of sql.
func (e *QueryError) placeIn(sql string, st statement) {
	if e.lineCaret[0] == 0 {
		return
	}
	if p := positionIn(st.text, e.lineCaret[0], e.lineCaret[1]-1); p > 0 {
		e.Position = len([]rune(sql[:st.from])) + p
	}
}

// positionIn turns a DuckDB line and caret into a 1-based character of
// sql. DuckDB counts the caret in characters of the line.
func positionIn(sql string, line, caret int) int {
	if line < 1 || caret < 0 {
		return 0
	}
	at := 0
	for l := 1; l < line; l++ {
		nl := strings.IndexByte(sql[at:], '\n')
		if nl < 0 {
			return 0
		}
		at += nl + 1
	}
	lineText := sql[at:]
	if nl := strings.IndexByte(lineText, '\n'); nl >= 0 {
		lineText = lineText[:nl]
	}
	if caret > len([]rune(lineText)) {
		return 0
	}
	return len([]rune(sql[:at])) + caret + 1
}

// cleanMessage drops DuckDB's "Did you mean …" noise lines' trailing space.
func cleanMessage(s string) string {
	return strings.TrimSpace(s)
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return strings.TrimSpace(s[:i])
	}
	return s
}

// statement is one statement of the editor's text: where it starts (0-based
// byte, for error positions) and its text without the semicolon.
type statement struct {
	from int
	text string
}

// splitStatements splits SQL on semicolons outside strings ('…', with ”
// inside, and E'…' with backslash escapes), quoted identifiers ("…"),
// dollar-quoted strings ($$…$$, $tag$…$tag$) and comments (-- …, /* … */,
// nested as DuckDB nests them).
func splitStatements(sql string) []statement {
	var out []statement
	add := func(start, end int) {
		text := sql[start:end]
		lead := len(text) - len(strings.TrimLeft(text, " \t\r\n"))
		if trimmed := strings.TrimSpace(text); trimmed != "" {
			out = append(out, statement{from: start + lead, text: trimmed})
		}
	}
	start := 0
	for i := 0; i < len(sql); {
		c := sql[i]
		switch {
		case (c == 'E' || c == 'e') && i+1 < len(sql) && sql[i+1] == '\'' && (i == 0 || !isWordByte(sql[i-1])):
			i += 2
			for i < len(sql) {
				if sql[i] == '\\' && i+1 < len(sql) {
					i += 2
				} else if sql[i] == '\'' && i+1 < len(sql) && sql[i+1] == '\'' {
					i += 2
				} else if sql[i] == '\'' {
					i++
					break
				} else {
					i++
				}
			}
		case c == '\'' || c == '"':
			i++
			for i < len(sql) {
				if sql[i] == c && i+1 < len(sql) && sql[i+1] == c {
					i += 2
				} else if sql[i] == c {
					i++
					break
				} else {
					i++
				}
			}
		case c == '$' && (i == 0 || !isWordByte(sql[i-1])):
			end := strings.IndexByte(sql[i+1:], '$')
			tag := ""
			if end >= 0 {
				tag = sql[i : i+1+end+1]
			}
			if end < 0 || !validDollarTag(tag) {
				i++
				continue
			}
			close := strings.Index(sql[i+len(tag):], tag)
			if close < 0 {
				i = len(sql)
			} else {
				i += len(tag) + close + len(tag)
			}
		case c == '-' && i+1 < len(sql) && sql[i+1] == '-':
			for i < len(sql) && sql[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(sql) && sql[i+1] == '*':
			depth := 0
			for i < len(sql) {
				if sql[i] == '/' && i+1 < len(sql) && sql[i+1] == '*' {
					depth++
					i += 2
				} else if sql[i] == '*' && i+1 < len(sql) && sql[i+1] == '/' {
					depth--
					i += 2
					if depth == 0 {
						break
					}
				} else {
					i++
				}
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

func isWordByte(b byte) bool {
	return b == '_' || b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= 0x80
}

// validDollarTag: $$ or $name$ (a letter or _ first, then letters, digits, _).
func validDollarTag(tag string) bool {
	inner := tag[1 : len(tag)-1]
	for i, r := range inner {
		if !(r == '_' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= 0x80 || i > 0 && r >= '0' && r <= '9') {
			return false
		}
	}
	return true
}

// firstWord is a statement's first keyword, upper case, past comments and
// opening brackets.
func firstWord(sql string) string {
	s := strings.TrimSpace(sql)
	for {
		switch {
		case strings.HasPrefix(s, "--"):
			if nl := strings.IndexByte(s, '\n'); nl >= 0 {
				s = strings.TrimSpace(s[nl+1:])
				continue
			}
			return ""
		case strings.HasPrefix(s, "/*"):
			if end := strings.Index(s, "*/"); end >= 0 {
				s = strings.TrimSpace(s[end+2:])
				continue
			}
			return ""
		case strings.HasPrefix(s, "("):
			s = strings.TrimSpace(s[1:])
			continue
		}
		break
	}
	end := 0
	for end < len(s) && isWordByte(s[end]) {
		end++
	}
	return strings.ToUpper(s[:end])
}
