package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// The Monitor tab (MonitorTab.tsx) asks for a sample every few seconds and
// draws graphs from the differences between samples. A sample reads only
// Postgres's statistics views, in a READ ONLY transaction with a short time
// limit, on a pool connection (never the editor's).

// MonitorRequest says which of the heavier parts a sample reads: the top
// queries (pg_stat_statements) and the tables' sizes are read less often.
type MonitorRequest struct {
	Statements bool `json:"statements"`
	Tables     bool `json:"tables"`
}

// MonitorSample is one moment of the server, as Postgres's statistics show
// it. The counters only grow (since the server started, or the statistics
// were reset): the graphs use the difference between two samples.
type MonitorSample struct {
	At       int64   `json:"at"` // the server's clock, Unix milliseconds
	Database string  `json:"database"`
	Version  string  `json:"version"`
	UptimeS  float64 `json:"uptimeS"`
	Replica  bool    `json:"replica"` // in recovery: a standby

	// This database's counters (pg_stat_database).
	Commits      int64  `json:"commits"`
	Rollbacks    int64  `json:"rollbacks"`
	BlocksRead   int64  `json:"blocksRead"` // read from disk (or the OS cache)
	BlocksHit    int64  `json:"blocksHit"`  // found in Postgres's shared buffers
	RowsReturned int64  `json:"rowsReturned"`
	RowsFetched  int64  `json:"rowsFetched"`
	RowsInserted int64  `json:"rowsInserted"`
	RowsUpdated  int64  `json:"rowsUpdated"`
	RowsDeleted  int64  `json:"rowsDeleted"`
	TempFiles    int64  `json:"tempFiles"`
	TempBytes    int64  `json:"tempBytes"`
	Deadlocks    int64  `json:"deadlocks"`
	SizeBytes    *int64 `json:"sizeBytes"` // with Tables only

	// The server's sessions now (pg_stat_activity).
	Connections    int       `json:"connections"` // client connections, every database
	MaxConnections int       `json:"maxConnections"`
	Active         int       `json:"active"`
	Idle           int       `json:"idle"`
	IdleInTx       int       `json:"idleInTx"`
	WaitingOnLock  int       `json:"waitingOnLock"`
	LongestQueryS  float64   `json:"longestQueryS"` // the longest running statement, seconds
	LongestTxS     float64   `json:"longestTxS"`    // the oldest open transaction, seconds
	Sessions       []Session `json:"sessions"`

	Statements      []StatementStat `json:"statements"`      // with Statements, when pg_stat_statements can be read
	StatementsNote  string          `json:"statementsNote"`  // why there are none
	StatementsSince string          `json:"statementsSince"` // when pg_stat_statements last started counting (Postgres 14+), RFC 3339; "" if unknown
	Tables          []TableStat     `json:"tables"`          // with Tables
}

// Session is one client connection and what it does now.
type Session struct {
	PID          int      `json:"pid"`
	Database     string   `json:"database"`
	User         string   `json:"user"`
	Application  string   `json:"application"`
	Client       string   `json:"client"`
	State        string   `json:"state"` // active, idle, idle in transaction…
	WaitType     string   `json:"waitType"`
	Wait         string   `json:"wait"`
	QueryS       *float64 `json:"queryS"` // since its statement started
	TxS          *float64 `json:"txS"`    // since its transaction started
	ConnectedS   float64  `json:"connectedS"`
	Query        string   `json:"query"`        // its statement (the last one, when idle), at most 4,000 characters
	BlockedBy    []int    `json:"blockedBy"`    // the sessions it waits for (a lock)
	BackendStart string   `json:"backendStart"` // to tell this session from a later one with the same pid (EndSession)
}

// StatementStat is one normalized statement of pg_stat_statements, with
// its totals since the statistics were reset.
type StatementStat struct {
	ID         string  `json:"id"` // queryid (with the user, as pg_stat_statements keys it)
	Query      string  `json:"query"`
	User       string  `json:"user"`
	Calls      int64   `json:"calls"`
	TotalMs    float64 `json:"totalMs"`
	MeanMs     float64 `json:"meanMs"`
	MaxMs      float64 `json:"maxMs"`
	Rows       int64   `json:"rows"`
	BlocksHit  int64   `json:"blocksHit"`
	BlocksRead int64   `json:"blocksRead"`
	TempBlocks int64   `json:"tempBlocks"`
}

// TableStat is one table's activity (pg_stat_user_tables).
type TableStat struct {
	Schema     string   `json:"schema"`
	Name       string   `json:"name"`
	SeqScans   int64    `json:"seqScans"`
	SeqRows    int64    `json:"seqRows"` // rows read by full reads
	IndexScans int64    `json:"indexScans"`
	LiveRows   int64    `json:"liveRows"`
	DeadRows   int64    `json:"deadRows"`
	Inserted   int64    `json:"inserted"`
	Updated    int64    `json:"updated"`
	Deleted    int64    `json:"deleted"`
	VacuumedS  *float64 `json:"vacuumedS"` // since the last (auto)vacuum
	AnalyzedS  *float64 `json:"analyzedS"`
	SizeBytes  int64    `json:"sizeBytes"`
}

const (
	monitorTimeout = "5s"
	monitorLock    = "1s"
)

// monitorMark starts every statement the Monitor runs: pg_stat_statements
// keeps comments, so the Monitor leaves its own reads out of the top queries.
const monitorMark = "/* spydb monitor */ "

const monitorDatabaseQuery = monitorMark + `
SELECT (EXTRACT(epoch FROM clock_timestamp()) * 1000)::bigint, current_database(), current_setting('server_version'),
       EXTRACT(epoch FROM now() - pg_postmaster_start_time())::float8, pg_is_in_recovery(),
       COALESCE(d.xact_commit, 0), COALESCE(d.xact_rollback, 0), COALESCE(d.blks_read, 0), COALESCE(d.blks_hit, 0),
       COALESCE(d.tup_returned, 0), COALESCE(d.tup_fetched, 0), COALESCE(d.tup_inserted, 0), COALESCE(d.tup_updated, 0), COALESCE(d.tup_deleted, 0),
       COALESCE(d.temp_files, 0), COALESCE(d.temp_bytes, 0), COALESCE(d.deadlocks, 0)
FROM pg_stat_database d WHERE d.datname = current_database()`

const monitorConnectionsQuery = monitorMark + `
SELECT count(*)::int,
       current_setting('max_connections')::int,
       count(*) FILTER (WHERE state = 'active')::int,
       count(*) FILTER (WHERE state = 'idle')::int,
       count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int,
       count(*) FILTER (WHERE wait_event_type = 'Lock')::int,
       COALESCE(EXTRACT(epoch FROM max(now() - query_start) FILTER (WHERE state = 'active')), 0)::float8,
       COALESCE(EXTRACT(epoch FROM max(now() - xact_start)), 0)::float8
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`

// pg_blocking_pids takes the lock manager's locks: only for sessions that wait on a lock.
const monitorSessionsQuery = monitorMark + `
SELECT pid, COALESCE(datname, ''), COALESCE(usename, ''), COALESCE(application_name, ''), COALESCE(host(client_addr), ''),
       COALESCE(state, ''), COALESCE(wait_event_type, ''), COALESCE(wait_event, ''),
       EXTRACT(epoch FROM now() - query_start)::float8, EXTRACT(epoch FROM now() - xact_start)::float8,
       COALESCE(EXTRACT(epoch FROM now() - backend_start), 0)::float8,
       left(COALESCE(query, ''), 4000),
       CASE WHEN wait_event_type = 'Lock' THEN pg_blocking_pids(pid) ELSE '{}'::int[] END,
       backend_start::text
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
ORDER BY (state = 'active') DESC, (state LIKE 'idle in transaction%') DESC, query_start NULLS LAST
LIMIT 200`

// Tables: the 20 with the most rows read by full reads, the 20 with the most
// dead rows and the 20 largest (by relpages: no file is read to choose them),
// each with its size on disk.
const monitorTablesQuery = monitorMark + `
WITH t AS (
  SELECT s.relid, s.schemaname, s.relname, COALESCE(s.seq_scan, 0) AS seq_scan, COALESCE(s.seq_tup_read, 0) AS seq_tup_read,
         COALESCE(s.idx_scan, 0) AS idx_scan, s.n_live_tup, s.n_dead_tup, s.n_tup_ins, s.n_tup_upd, s.n_tup_del,
         GREATEST(s.last_vacuum, s.last_autovacuum) AS vacuumed, GREATEST(s.last_analyze, s.last_autoanalyze) AS analyzed, c.relpages
  FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
), picked AS (
  (SELECT relid FROM t ORDER BY seq_tup_read DESC LIMIT 20)
  UNION (SELECT relid FROM t ORDER BY n_dead_tup DESC LIMIT 20)
  UNION (SELECT relid FROM t ORDER BY relpages DESC LIMIT 20)
)
SELECT t.schemaname, t.relname, t.seq_scan, t.seq_tup_read, t.idx_scan, t.n_live_tup, t.n_dead_tup, t.n_tup_ins, t.n_tup_upd, t.n_tup_del,
       EXTRACT(epoch FROM now() - t.vacuumed)::float8, EXTRACT(epoch FROM now() - t.analyzed)::float8,
       pg_total_relation_size(t.relid)
FROM t JOIN picked p ON p.relid = t.relid
ORDER BY t.seq_tup_read DESC`

// MonitorSample reads one sample of the server's statistics.
func (s *DBService) MonitorSample(ctx context.Context, req MonitorRequest) (MonitorSample, error) {
	s.mu.Lock()
	pool := s.pool
	var major int
	if s.info != nil {
		major = serverMajor(s.info.ServerVersion)
	}
	s.mu.Unlock()
	if pool == nil {
		return MonitorSample{}, errors.New("Not connected.")
	}
	out := MonitorSample{Sessions: []Session{}, Statements: []StatementStat{}, Tables: []TableStat{}}
	err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, monitorMark+"SELECT pg_catalog.set_config('statement_timeout', $1, true), pg_catalog.set_config('lock_timeout', $2, true)", monitorTimeout, monitorLock); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, monitorDatabaseQuery).Scan(&out.At, &out.Database, &out.Version, &out.UptimeS, &out.Replica,
			&out.Commits, &out.Rollbacks, &out.BlocksRead, &out.BlocksHit, &out.RowsReturned, &out.RowsFetched,
			&out.RowsInserted, &out.RowsUpdated, &out.RowsDeleted, &out.TempFiles, &out.TempBytes, &out.Deadlocks); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, monitorConnectionsQuery).Scan(&out.Connections, &out.MaxConnections, &out.Active, &out.Idle,
			&out.IdleInTx, &out.WaitingOnLock, &out.LongestQueryS, &out.LongestTxS); err != nil {
			return err
		}
		if err := readSessions(ctx, tx, &out); err != nil {
			return err
		}
		if req.Tables {
			var size int64
			if err := tx.QueryRow(ctx, monitorMark+"SELECT pg_database_size(current_database())").Scan(&size); err != nil {
				return err
			}
			out.SizeBytes = &size
			if err := readTables(ctx, tx, &out); err != nil {
				return err
			}
		}
		if req.Statements {
			// A failure here (the extension can't be read) mustn't lose the rest: a savepoint keeps the transaction usable.
			if _, err := tx.Exec(ctx, "SAVEPOINT spydb_statements"); err != nil {
				return err
			}
			if note, err := readStatements(ctx, tx, major, &out); err != nil {
				if _, rerr := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT spydb_statements"); rerr != nil {
					return rerr
				}
				out.StatementsNote = statementsError(err)
			} else {
				out.StatementsNote = note
			}
		}
		return nil
	})
	if err != nil {
		return MonitorSample{}, toQueryError(err)
	}
	return out, nil
}

func readSessions(ctx context.Context, tx pgx.Tx, out *MonitorSample) error {
	rows, err := tx.Query(ctx, monitorSessionsQuery)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var x Session
		var blocked []int32
		if err := rows.Scan(&x.PID, &x.Database, &x.User, &x.Application, &x.Client, &x.State, &x.WaitType, &x.Wait,
			&x.QueryS, &x.TxS, &x.ConnectedS, &x.Query, &blocked, &x.BackendStart); err != nil {
			return err
		}
		x.BlockedBy = make([]int, len(blocked))
		for i, b := range blocked {
			x.BlockedBy[i] = int(b)
		}
		out.Sessions = append(out.Sessions, x)
	}
	return rows.Err()
}

func readTables(ctx context.Context, tx pgx.Tx, out *MonitorSample) error {
	rows, err := tx.Query(ctx, monitorTablesQuery)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var t TableStat
		if err := rows.Scan(&t.Schema, &t.Name, &t.SeqScans, &t.SeqRows, &t.IndexScans, &t.LiveRows, &t.DeadRows,
			&t.Inserted, &t.Updated, &t.Deleted, &t.VacuumedS, &t.AnalyzedS, &t.SizeBytes); err != nil {
			return err
		}
		out.Tables = append(out.Tables, t)
	}
	return rows.Err()
}

// readStatements reads the 200 statements with the most time in this
// database from pg_stat_statements, wherever its extension lives. Without
// the extension it returns how to add it.
func readStatements(ctx context.Context, tx pgx.Tx, major int, out *MonitorSample) (string, error) {
	var schema string
	err := tx.QueryRow(ctx, monitorMark+`SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements'`).Scan(&schema)
	if errors.Is(err, pgx.ErrNoRows) {
		return "pg_stat_statements isn’t installed in this database, so there are no per-query times. To add it: put pg_stat_statements in shared_preload_libraries (on RDS: the parameter group), restart, then run CREATE EXTENSION pg_stat_statements;", nil
	}
	if err != nil {
		return "", err
	}
	// Since when it has counted (pg_stat_statements_info, Postgres 14+): the totals are since then.
	// Its own savepoint: an older extension (before 1.9) hasn't the view, and the error mustn't spoil the reads after it.
	if major >= 14 {
		if _, err := tx.Exec(ctx, "SAVEPOINT spydb_since"); err != nil {
			return "", err
		}
		var since *time.Time
		err := tx.QueryRow(ctx, fmt.Sprintf(monitorMark+"SELECT stats_reset FROM %s.pg_stat_statements_info", pgx.Identifier{schema}.Sanitize())).Scan(&since)
		if err == nil && since != nil {
			out.StatementsSince = since.UTC().Format(time.RFC3339)
		}
		undo := "RELEASE SAVEPOINT spydb_since"
		if err != nil {
			undo = "ROLLBACK TO SAVEPOINT spydb_since"
		}
		if _, err := tx.Exec(ctx, undo); err != nil {
			return "", err
		}
	}
	// Postgres 13 named the times total_exec_time…; before, total_time….
	total, mean, max := "total_exec_time", "mean_exec_time", "max_exec_time"
	if major > 0 && major < 13 {
		total, mean, max = "total_time", "mean_time", "max_time"
	}
	sql := fmt.Sprintf(monitorMark+`SELECT s.queryid::text || ':' || s.userid::text, left(COALESCE(s.query, ''), 8000), COALESCE(r.rolname, ''),
	       s.calls, s.%[2]s, s.%[3]s, s.%[4]s, s.rows, s.shared_blks_hit, s.shared_blks_read, s.temp_blks_written
	FROM %[1]s.pg_stat_statements s LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.userid
	WHERE s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()) AND s.queryid IS NOT NULL
	  AND s.query NOT LIKE '%%/* spydb monitor */%%' AND s.query NOT LIKE 'SAVEPOINT spydb_%%' AND s.query NOT LIKE 'ROLLBACK TO SAVEPOINT spydb_%%' AND s.query NOT LIKE 'RELEASE SAVEPOINT spydb_%%'
	ORDER BY s.%[2]s DESC LIMIT 200`, pgx.Identifier{schema}.Sanitize(), total, mean, max)
	rows, err := tx.Query(ctx, sql)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	hidden := 0
	for rows.Next() {
		var st StatementStat
		if err := rows.Scan(&st.ID, &st.Query, &st.User, &st.Calls, &st.TotalMs, &st.MeanMs, &st.MaxMs, &st.Rows, &st.BlocksHit, &st.BlocksRead, &st.TempBlocks); err != nil {
			return "", err
		}
		if st.Query == "<insufficient privilege>" {
			hidden++
		}
		out.Statements = append(out.Statements, st)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if hidden > 0 {
		return fmt.Sprintf("%d statements of other users show no text: this user needs the pg_read_all_stats role to see them.", hidden), nil
	}
	return "", nil
}

func statementsError(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && strings.Contains(pgErr.Message, "shared_preload_libraries") {
		return "pg_stat_statements is installed but not loaded: add it to shared_preload_libraries (on RDS: the parameter group) and restart the server."
	}
	return "Couldn’t read pg_stat_statements: " + toQueryError(err).Message
}

// EndSession cancels a session's running statement (terminate false:
// pg_cancel_backend), or ends the session (pg_terminate_backend). It acts
// only on the session that was shown: the same pid AND the same start time,
// so a pid that a new connection has taken since is never touched; and never
// on the monitor's own connection.
func (s *DBService) EndSession(ctx context.Context, pid int, backendStart string, terminate bool) error {
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return errors.New("Not connected.")
	}
	if pid <= 0 || backendStart == "" {
		return errors.New("Pick a session first.")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	fn := "pg_cancel_backend"
	if terminate {
		fn = "pg_terminate_backend"
	}
	var done bool
	err := pool.QueryRow(ctx, `SELECT pg_catalog.`+fn+`(pid) FROM pg_catalog.pg_stat_activity
		WHERE pid = $1 AND backend_start::text = $2 AND pid <> pg_backend_pid() AND backend_type = 'client backend'`, pid, backendStart).Scan(&done)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("Session %d has ended already (or another connection took its number). Nothing was done.", pid)
	}
	if err != nil {
		return toQueryError(err)
	}
	if !done {
		return fmt.Errorf("Postgres didn’t %s session %d: it may have ended just now.", map[bool]string{false: "cancel the statement of", true: "end"}[terminate], pid)
	}
	return nil
}
