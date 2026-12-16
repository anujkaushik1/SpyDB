package postgres

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// A table's analytics (the Analytics view of a table tab,
// TableAnalytics.tsx): how much it is read and written, its size, its
// indexes' use, its upkeep, and the statements that name it
// (pg_stat_statements). Postgres counts all of it since its statistics were
// last reset; the panel asks again every few seconds and draws the
// differences as rates. Like the Monitor: Postgres's statistics views only,
// in a READ ONLY transaction with a short time limit, on a pool connection.
// A partitioned table's numbers are its partitions' added up.

// TableAnalytics is one table's numbers at one moment.
type TableAnalytics struct {
	At         int64  `json:"at"` // the server's clock, Unix milliseconds
	Schema     string `json:"schema"`
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Partitions int    `json:"partitions"` // a partitioned table's partitions (leaves), 0 for any other
	Counted    bool   `json:"counted"`    // Postgres keeps read and write counts for it (not for a view)
	StatsSince string `json:"statsSince"` // when this database's statistics were last reset, RFC 3339; "" if never

	// Reads.
	SeqScans      int64  `json:"seqScans"`      // full reads of the table
	SeqRows       int64  `json:"seqRows"`       // rows those read
	IndexScans    int64  `json:"indexScans"`    // reads through an index
	IndexRows     int64  `json:"indexRows"`     // rows those fetched
	LastSeqScan   string `json:"lastSeqScan"`   // Postgres 16+, RFC 3339
	LastIndexScan string `json:"lastIndexScan"` // Postgres 16+

	// Writes.
	Inserted   int64 `json:"inserted"`
	Updated    int64 `json:"updated"`
	HotUpdated int64 `json:"hotUpdated"` // updates that touched no index (HOT)
	Deleted    int64 `json:"deleted"`

	// Rows and upkeep.
	LiveRows        int64  `json:"liveRows"`
	DeadRows        int64  `json:"deadRows"`
	ModifiedRows    int64  `json:"modifiedRows"` // changed since the last ANALYZE
	LastVacuum      string `json:"lastVacuum"`   // the later of VACUUM and autovacuum, RFC 3339
	LastAutovacuum  bool   `json:"lastAutovacuum"`
	LastAnalyze     string `json:"lastAnalyze"`
	LastAutoanalyze bool   `json:"lastAutoanalyze"`
	Vacuums         int64  `json:"vacuums"` // VACUUMs and autovacuums
	Analyzes        int64  `json:"analyzes"`

	// Blocks (8 kB) found in Postgres's shared buffers (hit) or read from disk or the OS cache.
	HeapHit   int64 `json:"heapHit"`
	HeapRead  int64 `json:"heapRead"`
	IndexHit  int64 `json:"indexHit"`
	IndexRead int64 `json:"indexRead"`

	// Size on disk.
	TableBytes int64 `json:"tableBytes"` // with its TOAST
	IndexBytes int64 `json:"indexBytes"`
	TotalBytes int64 `json:"totalBytes"`

	Indexes []IndexUse `json:"indexes"`

	// For the index hints (tableStats.ts): the table's columns and its
	// foreign keys, to tell which filters an index would serve.
	Columns     []string        `json:"columns"`
	ForeignKeys []KeyOfAnalytic `json:"foreignKeys"`

	Statements      []TableStatement `json:"statements"`      // the statements that name the table, the most time first
	StatementsNote  string           `json:"statementsNote"`  // why there are none (no pg_stat_statements…), or a word about them
	StatementsSince string           `json:"statementsSince"` // when pg_stat_statements last started counting (Postgres 14+)
}

// IndexUse is one index of the table and how often it is used.
type IndexUse struct {
	Name        string   `json:"name"`
	Definition  string   `json:"definition"`
	Primary     bool     `json:"primary"`
	Unique      bool     `json:"unique"`
	Scans       int64    `json:"scans"`
	RowsRead    int64    `json:"rowsRead"` // index entries read
	Bytes       int64    `json:"bytes"`
	LastScan    string   `json:"lastScan"` // Postgres 16+
	Valid       bool     `json:"valid"`    // false: a CREATE INDEX CONCURRENTLY that failed; it is kept up but never used
	Constraint  bool     `json:"constraint"`
	Partitioned bool     `json:"partitioned"` // its numbers are its partitions' indexes added up
	Columns     []string `json:"columns"`     // its key columns in order (an expression as its text)
	Partial     bool     `json:"partial"`     // it has a WHERE: it serves only some rows
}

// KeyOfAnalytic is one foreign key of the table: its columns and the table
// they point at. Postgres makes no index for them by itself.
type KeyOfAnalytic struct {
	Columns    []string `json:"columns"`
	References string   `json:"references"` // schema.table
}

// TableStatement is a statement of pg_stat_statements that names the
// table, and whether it reads or writes.
type TableStatement struct {
	StatementStat
	Kind string `json:"kind"` // read, write or other
}

const analyticsMark = "/* spydb analytics */ "

// maxTableStatements caps the statements read for one table.
const maxTableStatements = 500

// TableAnalytics reads one table's numbers (schema.name; a view gives only
// its size and statements).
func (s *DBService) TableAnalytics(ctx context.Context, schema, name string) (TableAnalytics, error) {
	s.mu.Lock()
	pool := s.pool
	var major int
	if s.info != nil {
		major = serverMajor(s.info.ServerVersion)
	}
	s.mu.Unlock()
	if pool == nil {
		return TableAnalytics{}, errors.New("Not connected.")
	}
	out := TableAnalytics{Schema: schema, Name: name, Indexes: []IndexUse{}, Statements: []TableStatement{}, Columns: []string{}, ForeignKeys: []KeyOfAnalytic{}}
	err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, analyticsMark+"SELECT pg_catalog.set_config('statement_timeout', $1, true), pg_catalog.set_config('lock_timeout', $2, true)", monitorTimeout, monitorLock); err != nil {
			return err
		}
		var oid uint32
		var relkind string
		var since *time.Time
		err := tx.QueryRow(ctx, analyticsMark+`SELECT c.oid, c.relkind::text, (EXTRACT(epoch FROM clock_timestamp()) * 1000)::bigint,
		       (SELECT d.stats_reset FROM pg_catalog.pg_stat_database d WHERE d.datname = current_database())
		FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = $1 AND c.relname = $2`, schema, name).Scan(&oid, &relkind, &out.At, &since)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%s.%s isn’t there any more: it may have been dropped or renamed.", schema, name)
		}
		if err != nil {
			return err
		}
		out.Kind = kindName(relkind)
		out.StatsSince = rfc3339(since)
		if err := readTableCounts(ctx, tx, major, oid, relkind, &out); err != nil {
			return err
		}
		if err := readIndexUse(ctx, tx, major, oid, relkind, &out); err != nil {
			return err
		}
		if err := readColumnsAndKeys(ctx, tx, oid, &out); err != nil {
			return err
		}
		// pg_stat_statements may be missing or unreadable: that mustn't lose the rest.
		if _, err := tx.Exec(ctx, "SAVEPOINT spydb_statements"); err != nil {
			return err
		}
		if note, err := readTableStatements(ctx, tx, major, schema, name, &out); err != nil {
			if _, rerr := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT spydb_statements"); rerr != nil {
				return rerr
			}
			out.StatementsNote = statementsError(err)
		} else {
			out.StatementsNote = note
		}
		return nil
	})
	if err != nil {
		return TableAnalytics{}, toQueryError(err)
	}
	return out, nil
}

// The table's relations: a partitioned table's leaves (Postgres 12+), else
// itself (pg_partition_tree lists nothing for a table that isn't partitioned).
func relationsOf(major int, relkind string) string {
	if relkind == "p" && major >= 12 {
		return `(SELECT relid FROM pg_catalog.pg_partition_tree($1::oid) WHERE isleaf)`
	}
	return `(SELECT $1::oid AS relid)`
}

func readTableCounts(ctx context.Context, tx pgx.Tx, major int, oid uint32, relkind string, out *TableAnalytics) error {
	lastScans := "NULL::timestamptz, NULL::timestamptz"
	if major >= 16 {
		lastScans = "max(s.last_seq_scan), max(s.last_idx_scan)"
	}
	rels := relationsOf(major, relkind)
	q := fmt.Sprintf(analyticsMark+`WITH r AS %[1]s
	SELECT (SELECT count(*) FROM r)::int, count(s.relid)::int,
	       COALESCE(sum(s.seq_scan), 0)::bigint, COALESCE(sum(s.seq_tup_read), 0)::bigint, COALESCE(sum(s.idx_scan), 0)::bigint, COALESCE(sum(s.idx_tup_fetch), 0)::bigint,
	       %[2]s,
	       COALESCE(sum(s.n_tup_ins), 0)::bigint, COALESCE(sum(s.n_tup_upd), 0)::bigint, COALESCE(sum(s.n_tup_hot_upd), 0)::bigint, COALESCE(sum(s.n_tup_del), 0)::bigint,
	       COALESCE(sum(s.n_live_tup), 0)::bigint, COALESCE(sum(s.n_dead_tup), 0)::bigint, COALESCE(sum(s.n_mod_since_analyze), 0)::bigint,
	       max(s.last_vacuum), max(s.last_autovacuum), max(s.last_analyze), max(s.last_autoanalyze),
	       COALESCE(sum(s.vacuum_count + s.autovacuum_count), 0)::bigint, COALESCE(sum(s.analyze_count + s.autoanalyze_count), 0)::bigint,
	       (SELECT COALESCE(sum(io.heap_blks_hit), 0)::bigint FROM pg_catalog.pg_statio_all_tables io WHERE io.relid IN (SELECT relid FROM r)),
	       (SELECT COALESCE(sum(io.heap_blks_read), 0)::bigint FROM pg_catalog.pg_statio_all_tables io WHERE io.relid IN (SELECT relid FROM r)),
	       (SELECT COALESCE(sum(io.idx_blks_hit), 0)::bigint FROM pg_catalog.pg_statio_all_tables io WHERE io.relid IN (SELECT relid FROM r)),
	       (SELECT COALESCE(sum(io.idx_blks_read), 0)::bigint FROM pg_catalog.pg_statio_all_tables io WHERE io.relid IN (SELECT relid FROM r)),
	       (SELECT COALESCE(sum(pg_catalog.pg_table_size(relid)), 0)::bigint FROM r),
	       (SELECT COALESCE(sum(pg_catalog.pg_indexes_size(relid)), 0)::bigint FROM r)
	FROM pg_catalog.pg_stat_all_tables s WHERE s.relid IN (SELECT relid FROM r)`, rels, lastScans)
	var lastSeq, lastIdx, vac, autovac, an, autoan *time.Time
	var leaves, counted int
	if err := tx.QueryRow(ctx, q, oid).Scan(&leaves, &counted, &out.SeqScans, &out.SeqRows, &out.IndexScans, &out.IndexRows, &lastSeq, &lastIdx,
		&out.Inserted, &out.Updated, &out.HotUpdated, &out.Deleted, &out.LiveRows, &out.DeadRows, &out.ModifiedRows,
		&vac, &autovac, &an, &autoan, &out.Vacuums, &out.Analyzes,
		&out.HeapHit, &out.HeapRead, &out.IndexHit, &out.IndexRead, &out.TableBytes, &out.IndexBytes); err != nil {
		return err
	}
	out.Counted = counted > 0
	if relkind == "p" {
		out.Partitions = leaves
	}
	out.TotalBytes = out.TableBytes + out.IndexBytes
	out.LastSeqScan, out.LastIndexScan = rfc3339(lastSeq), rfc3339(lastIdx)
	out.LastVacuum, out.LastAutovacuum = later(vac, autovac)
	out.LastAnalyze, out.LastAutoanalyze = later(an, autoan)
	return nil
}

func readIndexUse(ctx context.Context, tx pgx.Tx, major int, oid uint32, relkind string, out *TableAnalytics) error {
	// A partitioned table's indexes are partitioned too: their numbers are their partitions' indexes'.
	leaves := `(SELECT i.indexrelid AS relid)`
	if major >= 12 {
		// pg_partition_tree lists nothing for an index that isn't partitioned: that one is its own leaf.
		leaves = `(SELECT relid FROM pg_catalog.pg_partition_tree(i.indexrelid) WHERE isleaf AND ic.relkind = 'I' UNION ALL SELECT i.indexrelid WHERE ic.relkind <> 'I')`
	}
	lastScan := "NULL::timestamptz"
	if major >= 16 {
		lastScan = "max(st.last_idx_scan)"
	}
	keyCount := "i.indnatts"
	if major >= 11 {
		keyCount = "i.indnkeyatts" // INCLUDE columns are not keys
	}
	q := fmt.Sprintf(analyticsMark+`SELECT ic.relname, pg_catalog.pg_get_indexdef(i.indexrelid), i.indisprimary, i.indisunique, i.indisvalid,
	       ARRAY(SELECT pg_catalog.pg_get_indexdef(i.indexrelid, k, true) FROM pg_catalog.generate_series(1, %[3]s::int) k), i.indpred IS NOT NULL,
	       EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = i.indexrelid AND con.conrelid = i.indrelid),
	       ic.relkind = 'I',
	       COALESCE(sum(st.idx_scan), 0)::bigint, COALESCE(sum(st.idx_tup_read), 0)::bigint, COALESCE(sum(pg_catalog.pg_relation_size(l.relid)), 0)::bigint, %[2]s
	FROM pg_catalog.pg_index i
	JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
	CROSS JOIN LATERAL %[1]s l
	LEFT JOIN pg_catalog.pg_stat_all_indexes st ON st.indexrelid = l.relid
	WHERE i.indrelid = $1
	GROUP BY ic.relname, i.indexrelid, i.indisprimary, i.indisunique, i.indisvalid, i.indrelid, ic.relkind, %[3]s, i.indpred IS NOT NULL
	ORDER BY i.indisprimary DESC, ic.relname`, leaves, lastScan, keyCount)
	rows, err := tx.Query(ctx, q, oid)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var ix IndexUse
		var last *time.Time
		if err := rows.Scan(&ix.Name, &ix.Definition, &ix.Primary, &ix.Unique, &ix.Valid, &ix.Columns, &ix.Partial, &ix.Constraint, &ix.Partitioned, &ix.Scans, &ix.RowsRead, &ix.Bytes, &last); err != nil {
			return err
		}
		ix.LastScan = rfc3339(last)
		out.Indexes = append(out.Indexes, ix)
	}
	return rows.Err()
}

// readColumnsAndKeys reads the table's column names and its foreign keys
// (a partitioned table's own: its partitions have the same).
func readColumnsAndKeys(ctx context.Context, tx pgx.Tx, oid uint32, out *TableAnalytics) error {
	rows, err := tx.Query(ctx, analyticsMark+`SELECT a.attname FROM pg_catalog.pg_attribute a
	WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, oid)
	if err != nil {
		return err
	}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return err
		}
		out.Columns = append(out.Columns, name)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = tx.Query(ctx, analyticsMark+`SELECT ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
	         JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.o),
	       pg_catalog.quote_ident(fn.nspname) || '.' || pg_catalog.quote_ident(fc.relname)
	FROM pg_catalog.pg_constraint con
	JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
	WHERE con.conrelid = $1 AND con.contype = 'f' ORDER BY con.conname`, oid)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var k KeyOfAnalytic
		if err := rows.Scan(&k.Columns, &k.References); err != nil {
			return err
		}
		out.ForeignKeys = append(out.ForeignKeys, k)
	}
	return rows.Err()
}

// readTableStatements reads the statements of this database that name the
// table: its name as a whole word (quoted or not, with or without its
// schema), the most time first. A name used by another schema's table, or
// as a column, matches too: the panel says so.
func readTableStatements(ctx context.Context, tx pgx.Tx, major int, schema, name string, out *TableAnalytics) (string, error) {
	ext, since, note, err := statementsSource(ctx, tx, major)
	if err != nil || note != "" {
		return note, err
	}
	out.StatementsSince = since
	total, mean, max := statementTimes(major)
	q := fmt.Sprintf(analyticsMark+`SELECT s.queryid::text || ':' || s.userid::text, left(COALESCE(s.query, ''), 8000), COALESCE(r.rolname, ''),
	       s.calls, s.%[2]s, s.%[3]s, s.%[4]s, s.rows, s.shared_blks_hit, s.shared_blks_read, s.temp_blks_written
	FROM %[1]s.pg_stat_statements s LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.userid
	WHERE s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()) AND s.queryid IS NOT NULL
	  AND s.query ~* $1
	  AND s.query NOT LIKE '%%/* spydb monitor */%%' AND s.query NOT LIKE '%%/* spydb analytics */%%'
	  AND s.query NOT LIKE 'SAVEPOINT spydb_%%' AND s.query NOT LIKE 'ROLLBACK TO SAVEPOINT spydb_%%' AND s.query NOT LIKE 'RELEASE SAVEPOINT spydb_%%'
	ORDER BY s.%[2]s DESC LIMIT %[5]d`, pgx.Identifier{ext}.Sanitize(), total, mean, max, maxTableStatements)
	rows, err := tx.Query(ctx, q, nameMatcher(name))
	if err != nil {
		return "", err
	}
	defer rows.Close()
	for rows.Next() {
		var st TableStatement
		if err := rows.Scan(&st.ID, &st.Query, &st.User, &st.Calls, &st.TotalMs, &st.MeanMs, &st.MaxMs, &st.Rows, &st.BlocksHit, &st.BlocksRead, &st.TempBlocks); err != nil {
			return "", err
		}
		st.Kind = statementKind(st.Query)
		out.Statements = append(out.Statements, st)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	return "", nil
}

// statementsSource finds pg_stat_statements (the schema its extension is
// in) and since when it has counted (Postgres 14+). Without the extension,
// a note on how to add it.
func statementsSource(ctx context.Context, tx pgx.Tx, major int) (schema, since, note string, err error) {
	err = tx.QueryRow(ctx, monitorMark+`SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements'`).Scan(&schema)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "pg_stat_statements isn’t installed in this database, so there are no per-query times. To add it: put pg_stat_statements in shared_preload_libraries (on RDS: the parameter group), restart, then run CREATE EXTENSION pg_stat_statements;", nil
	}
	if err != nil {
		return "", "", "", err
	}
	// Its own savepoint: an older extension (before 1.9) hasn't the view, and the error mustn't spoil the reads after it.
	if major >= 14 {
		if _, err := tx.Exec(ctx, "SAVEPOINT spydb_since"); err != nil {
			return "", "", "", err
		}
		var at *time.Time
		qerr := tx.QueryRow(ctx, fmt.Sprintf(monitorMark+"SELECT stats_reset FROM %s.pg_stat_statements_info", pgx.Identifier{schema}.Sanitize())).Scan(&at)
		if qerr == nil {
			since = rfc3339(at)
		}
		undo := "RELEASE SAVEPOINT spydb_since"
		if qerr != nil {
			undo = "ROLLBACK TO SAVEPOINT spydb_since"
		}
		if _, err := tx.Exec(ctx, undo); err != nil {
			return "", "", "", err
		}
	}
	return schema, since, "", nil
}

// statementTimes: Postgres 13 named the times total_exec_time…; before, total_time….
func statementTimes(major int) (total, mean, max string) {
	if major > 0 && major < 13 {
		return "total_time", "mean_time", "max_time"
	}
	return "total_exec_time", "mean_exec_time", "max_exec_time"
}

// nameMatcher is a Postgres regular expression (for ~*) that finds a table
// name as a whole word in a statement: not part of a longer name
// (orders_archive), quoted or not.
func nameMatcher(name string) string {
	return `(^|[^[:alnum:]_$])"?` + regexp.QuoteMeta(name) + `"?($|[^[:alnum:]_$])`
}

var (
	leadingComments = regexp.MustCompile(`^(\s+|--[^\n]*\n?|/\*(?s:.*?)\*/)+`)
	firstWord       = regexp.MustCompile(`^[A-Za-z]+`)
	writesInWith    = regexp.MustCompile(`(?i)\b(insert\s+into|update\s|delete\s+from|merge\s+into)`)
	copyFrom        = regexp.MustCompile(`(?i)\bfrom\s+(stdin|'|program)`)
)

// statementKind says whether a statement reads (SELECT, a WITH that only
// reads, COPY … TO, TABLE, VALUES), writes (INSERT, UPDATE, DELETE, MERGE,
// COPY … FROM, a WITH with a write in it) or does something else (DDL,
// VACUUM, LOCK…).
func statementKind(query string) string {
	q := leadingComments.ReplaceAllString(query, "")
	switch strings.ToLower(firstWord.FindString(q)) {
	case "select", "table", "values", "fetch", "explain", "show": // SELECT … FOR UPDATE locks rows, but reads them
		return "read"
	case "with":
		if writesInWith.MatchString(q) {
			return "write"
		}
		return "read"
	case "insert", "update", "delete", "merge":
		return "write"
	case "copy":
		if copyFrom.MatchString(q) {
			return "write"
		}
		return "read"
	}
	return "other"
}

func rfc3339(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// later is the later of a manual and an automatic run (VACUUM and
// autovacuum), and whether it was the automatic one.
func later(manual, auto *time.Time) (string, bool) {
	switch {
	case manual == nil && auto == nil:
		return "", false
	case manual == nil || (auto != nil && auto.After(*manual)):
		return rfc3339(auto), true
	default:
		return rfc3339(manual), false
	}
}
