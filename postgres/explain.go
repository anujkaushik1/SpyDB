package postgres

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Explain is what Visual explain draws: the plan of one statement.
type Explain struct {
	Plan      string   `json:"plan"`      // EXPLAIN's FORMAT JSON output
	Analyzed  bool     `json:"analyzed"`  // with ANALYZE: actual times, rows and pages read
	Statement string   `json:"statement"` // the statement explained, without a leading EXPLAIN
	Notes     []string `json:"notes"`     // what the plan doesn't show, said above it
}

const (
	writesNote = "This statement writes, so SpyDB didn't run it: the plan shows Postgres's estimates only."
	openTxNote = "The editor has an open transaction. The plan ran on a separate connection, so it doesn't see that transaction's changes."
	busyNote   = "A query runs in the editor, so SpyDB couldn't read its session: the plan has the connection's own role and settings."
)

// ExplainQuery draws the plan of one statement for Visual explain. It never
// uses the editor's connection, where your SET and open transaction live:
// it copies that session's settings (role, search_path, …) to a separate
// connection from the pool, in a READ ONLY transaction it always rolls
// back. There it runs EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON), which runs
// the statement to measure it; a statement that writes (INSERT, UPDATE, a
// WITH … DELETE, nextval()…) is refused by the read-only transaction, and
// then only planned, with EXPLAIN (FORMAT JSON), which runs nothing.
// Wails cancels ctx when the frontend cancels the call (the Cancel button).
func (s *DBService) ExplainQuery(ctx context.Context, sql string) (Explain, error) {
	statement, start, err := explainTarget(sql)
	if err != nil {
		return Explain{}, err
	}
	s.mu.Lock()
	pool, editor, editorPath := s.pool, s.editor, s.editorPath
	s.mu.Unlock()
	if pool == nil {
		return Explain{}, &QueryError{Message: "Not connected. Click Connect first."}
	}

	out := Explain{Statement: statement, Notes: []string{}}
	settings, inTx, busy := s.explainSession(ctx, editor)
	if settings == nil && editorPath != "" {
		settings = map[string]string{"search_path": editorPath}
	}
	if busy {
		out.Notes = append(out.Notes, busyNote)
	}
	if inTx {
		out.Notes = append(out.Notes, openTxNote)
	}

	plan, prefix, err := explainOnce(ctx, pool.Begin, settings, statement, true)
	if errors.Is(err, errNoRows) || isReadOnlyRefusal(err) {
		out.Notes = append(out.Notes, writesNote)
		plan, prefix, err = explainOnce(ctx, pool.Begin, settings, statement, false)
	} else {
		out.Analyzed = err == nil
	}
	if err != nil {
		return Explain{}, explainError(err, utf8.RuneCountInString(sql[:start])-utf8.RuneCountInString(prefix))
	}
	out.Plan = plan
	return out, nil
}

// explainSession reads the editor session's settings (sessionOf) and
// whether it is inside a transaction. While a query runs there it doesn't
// wait (busy): the plan then has the connection's own role and settings,
// with the search_path last SET in the editor.
func (s *DBService) explainSession(ctx context.Context, editor *pgxpool.Conn) (settings map[string]string, inTx, busy bool) {
	if editor == nil {
		return nil, false, false
	}
	if !s.queryMu.TryLock() {
		return nil, false, true
	}
	defer s.queryMu.Unlock()
	conn := editor.Conn()
	if conn == nil || conn.IsClosed() {
		return nil, false, false
	}
	return sessionOf(ctx, conn), conn.PgConn().TxStatus() != 'I', false
}

// errNoRows: the statement returns no rows (CREATE TABLE AS, SELECT INTO,
// an INSERT without RETURNING…), so it is only planned.
var errNoRows = errors.New("the statement returns no rows")

// explainOnce runs one EXPLAIN in its own READ ONLY transaction on a pool
// connection, with the editor's settings, and always rolls it back. It
// returns the plan, and the text that came before the statement in what
// Postgres was sent (for an error's position).
//
// With analyze, the statement must first return rows, as Postgres
// describes it without running it: EXPLAIN ANALYZE of CREATE TABLE AS or
// SELECT INTO creates and fills the table, which the read-only transaction
// doesn't stop (the rollback would, but only after a big table was
// written). A statement that returns rows and writes (INSERT … RETURNING,
// WITH … DELETE, nextval()) is then refused by the read-only transaction.
// The extended protocol (Prepare, QueryExecModeExec) takes one statement
// only, so "SELECT 1; DELETE …" is refused by Postgres itself.
func explainOnce(ctx context.Context, begin func(context.Context) (pgx.Tx, error), settings map[string]string, statement string, analyze bool) (plan, prefix string, err error) {
	tx, err := begin(ctx)
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if _, err := tx.Exec(ctx, "SET TRANSACTION READ ONLY"); err != nil {
		return "", "", err
	}
	if err := applySession(ctx, tx, settings); err != nil {
		return "", "", err
	}
	prefix = "EXPLAIN (FORMAT JSON) "
	if analyze {
		described, err := tx.Conn().PgConn().Prepare(ctx, "", statement, nil)
		if err != nil {
			return "", "", err
		}
		if len(described.Fields) == 0 {
			return "", "", errNoRows
		}
		prefix = "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "
	}
	if err := tx.QueryRow(ctx, prefix+statement, pgx.QueryExecModeExec).Scan(&plan); err != nil {
		return "", prefix, err
	}
	return plan, prefix, nil
}

// isReadOnlyRefusal: the statement tried to write in the READ ONLY
// transaction (SQLSTATE 25006, read_only_sql_transaction).
func isReadOnlyRefusal(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "25006"
}

// explainError says what went wrong in Visual explain's words, keeping
// Postgres's hint and its error position, moved by shift from the text
// sent (EXPLAIN … statement) to the text the editor sent.
func explainError(err error, shift int) error {
	qe := toQueryError(err)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch {
		case pgErr.Code == "42601" && strings.Contains(pgErr.Message, "multiple commands"):
			return &QueryError{Message: "Visual explain takes one statement. Select it, or put the cursor in it."}
		case pgErr.Code == "42P01":
			qe.Message += " (A temporary table of the editor's session isn't seen: Visual explain runs on a separate connection.)"
		case pgErr.Code == "26000":
			qe.Message += " (A statement PREPAREd in the editor's session isn't seen: Visual explain runs on a separate connection.)"
		}
		if qe.Position > 0 {
			qe.Position += shift
			if qe.Position < 1 {
				qe.Position = 0 // in SpyDB's EXPLAIN, not in your text
			}
		}
	}
	return qe
}

// explainable are the statements EXPLAIN takes, by their first word.
var explainable = map[string]bool{
	"select": true, "with": true, "values": true, "table": true, "insert": true, "update": true,
	"delete": true, "merge": true, "execute": true, "declare": true, "create": true, "(": true,
}

// createAs is the start of a CREATE that EXPLAIN takes: CREATE TABLE … AS
// (temporary or unlogged too) and CREATE MATERIALIZED VIEW … AS.
var createAs = regexp.MustCompile(`(?is)^create\s+(?:(?:global|local)\s+)?(?:(?:temp|temporary|unlogged)\s+)?(?:table|materialized\s+view)\b`)

// explainTarget is the statement to explain: sql without a leading
// EXPLAIN and its options (EXPLAIN ANALYZE …, EXPLAIN (ANALYZE, BUFFERS) …),
// which SpyDB sets itself, and the byte where it starts in sql; it refuses
// text EXPLAIN can't take.
func explainTarget(sql string) (string, int, error) {
	i := skipBlank(sql, 0)
	if word := wordAt(sql, i); strings.EqualFold(word, "explain") {
		i = skipBlank(sql, i+len(word))
		if i < len(sql) && sql[i] == '(' {
			end := closingParen(sql, i)
			if end < 0 {
				return "", 0, &QueryError{Message: "The EXPLAIN options aren't closed with a ). Remove them: Visual explain sets its own."}
			}
			i = skipBlank(sql, end+1)
		} else {
			for {
				w := strings.ToLower(wordAt(sql, i))
				if w != "analyze" && w != "analyse" && w != "verbose" {
					break
				}
				i = skipBlank(sql, i+len(w))
			}
		}
	}
	statement := strings.TrimRight(sql[i:], "; \t\r\n")
	if statement == "" {
		return "", 0, &QueryError{Message: "Write a query first."}
	}
	first := strings.ToLower(wordAt(statement, 0))
	if first == "" && strings.HasPrefix(statement, "(") {
		first = "("
	}
	if first == "create" && !createAs.MatchString(statement) {
		// CREATE TABLE … AS and CREATE MATERIALIZED VIEW … AS only: name the rest as "CREATE INDEX".
		j := skipBlank(statement, len(first))
		first += " " + strings.ToLower(wordAt(statement, j))
	}
	if !explainable[first] {
		return "", 0, &QueryError{Message: fmt.Sprintf("Visual explain can't take %s. It takes SELECT, INSERT, UPDATE, DELETE, MERGE, VALUES, EXECUTE and CREATE TABLE … AS.", strings.ToUpper(strings.TrimSpace(firstOr(first, "this statement"))))}
	}
	return statement, i, nil
}

func firstOr(word, other string) string {
	if word == "" {
		return other
	}
	return word
}

// skipBlank skips spaces and comments (-- to the end of the line, and
// /* … */, which Postgres lets nest) from i.
func skipBlank(s string, i int) int {
	for i < len(s) {
		switch {
		case s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r' || s[i] == '\f':
			i++
		case strings.HasPrefix(s[i:], "--"):
			if j := strings.IndexByte(s[i:], '\n'); j >= 0 {
				i += j + 1
			} else {
				i = len(s)
			}
		case strings.HasPrefix(s[i:], "/*"):
			depth := 0
			for i < len(s) {
				if strings.HasPrefix(s[i:], "/*") {
					depth++
					i += 2
				} else if strings.HasPrefix(s[i:], "*/") {
					depth--
					i += 2
					if depth == 0 {
						break
					}
				} else {
					i++
				}
			}
		default:
			return i
		}
	}
	return i
}

// wordAt is the word (letters, digits, _) at i, or "".
func wordAt(s string, i int) string {
	j := i
	for j < len(s) && (s[j] == '_' || s[j] >= 'a' && s[j] <= 'z' || s[j] >= 'A' && s[j] <= 'Z' || j > i && s[j] >= '0' && s[j] <= '9') {
		j++
	}
	return s[i:j]
}

// closingParen is the index of the ) that closes the ( at open, past
// quoted text; -1 if there is none.
func closingParen(s string, open int) int {
	depth := 0
	for i := open; i < len(s); i++ {
		switch s[i] {
		case '\'', '"':
			q := s[i]
			for i++; i < len(s) && s[i] != q; i++ {
			}
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}
