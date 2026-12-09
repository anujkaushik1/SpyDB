package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/anujkaushik1/SpyDB/findvalue"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Find a value in every table: you type a PAN or a UUID, and SpyDB lists
// each table and column that holds it. Production databases are big, so the
// search is careful:
//
//   - PlanValueSearch reads only the catalog: each table, the columns whose
//     type can hold the value, the table's estimated rows, and whether an
//     index starts with each column.
//   - SearchTableForValue searches one table, one column at a time. Each
//     query runs in its own READ ONLY transaction with a statement_timeout
//     and a lock_timeout, and counts at most findvalue.CountCap rows.
//   - A table above the row limit is searched only in its indexed columns;
//     a view or a foreign table is not searched at all. Search anyway
//     (force) searches them too.
//   - At most findvalue.Parallel of these queries run at once.

// ValueSearch is what to find, and the limits of the search.
type ValueSearch struct {
	Value     string `json:"value"`
	Part      bool   `json:"part"`      // match part of the text (ILIKE '%value%'), not the whole value
	RowLimit  int64  `json:"rowLimit"`  // above this many rows (estimated), only indexed columns are searched; 0 is 200,000
	TimeoutMs int    `json:"timeoutMs"` // each query's time limit; 0 is 5,000
}

// SearchColumn is a column that can hold the value.
type SearchColumn struct {
	Name    string `json:"name"`
	Type    string `json:"type"`    // as format_type writes it, e.g. character varying(10)
	Indexed bool   `json:"indexed"` // an index starts with it (for a part match: a trigram index)

	castType string // the base type to cast the value to, e.g. pg_catalog."varchar"
}

// SearchTarget is a table with the columns that can hold the value.
type SearchTarget struct {
	Schema        string         `json:"schema"`
	Table         string         `json:"table"`
	QualifiedName string         `json:"qualifiedName"`
	Kind          string         `json:"kind"`          // table, partitioned table, foreign table, view, materialized view
	EstimatedRows *int64         `json:"estimatedRows"` // nil for a view or a foreign table
	Columns       []SearchColumn `json:"columns"`
}

// ColumnCount is a column that holds the value, and in how many rows.
type ColumnCount struct {
	Column string `json:"column"`
	Type   string `json:"type"`
	Count  int    `json:"count"`  // rows that hold the value, at most findvalue.CountCap
	Capped bool   `json:"capped"` // the count reached the cap: "1,000+"
}

// TableSearch is the result of one table's search.
type TableSearch struct {
	Schema        string        `json:"schema"`
	Table         string        `json:"table"`
	QualifiedName string        `json:"qualifiedName"`
	Kind          string        `json:"kind"`
	EstimatedRows *int64        `json:"estimatedRows"`
	Found         []ColumnCount `json:"found"`       // the columns that hold the value
	Searched      []string      `json:"searched"`    // the columns searched
	Unindexed     []string      `json:"unindexed"`   // not searched: the table is above the row limit, and no index starts with them
	Invalid       []string      `json:"invalid"`     // not searched: the value is not a valid value of their type
	Skipped       string        `json:"skipped"`     // why the table was not searched (a view, a foreign table); "" when it was
	TimedOut      string        `json:"timedOut"`    // the column whose query took longer than the time limit
	NotReached    []string      `json:"notReached"`  // not searched: a time-out or an error stopped the table first
	Error         string        `json:"error"`       // the query failed (no permission…); the columns after it are in NotReached
	TimeLimitMs   int           `json:"timeLimitMs"` // each query's time limit, for "took longer than 5 s"
	DurationMs    int           `json:"durationMs"`
}

// The base types (pg_type.typname, a domain's own base type) whose columns
// can hold a value. Arrays, json, bytea and the like are never searched.
var (
	textTypes    = []string{"text", "varchar", "bpchar", "citext", "name"}
	integerTypes = []string{"int2", "int4", "int8"}
	decimalTypes = []string{"numeric", "float4", "float8"}
)

// holdingTypes is the base types of the columns that can hold value: a
// UUID-shaped value goes in uuid and text columns; an integer in integer,
// decimal and text columns; a decimal in decimal and text columns;
// anything else in text columns only. A part match of hex digits also
// looks in uuid columns (their text can hold it).
func holdingTypes(value string, part bool) []string {
	types := slices.Clone(textTypes)
	shape := findvalue.ShapeOf(value)
	if shape == findvalue.UUID || part && findvalue.HexPart(value) {
		types = append(types, "uuid")
	}
	switch shape {
	case findvalue.Integer:
		types = append(append(types, integerTypes...), decimalTypes...)
	case findvalue.Decimal:
		types = append(types, decimalTypes...)
	}
	return types
}

// canHold says whether a column of base type typname can hold value.
func canHold(typname, value string, part bool) bool {
	return slices.Contains(holdingTypes(value, part), typname)
}

// searchTargetsQuery lists the tables (all, or the one in $1.$2) with
// their columns of the types in $3 that the role may read. The row
// estimate is the larger of the statistics collector's count and the
// planner's (after a statistics reset one of them is 0); a partitioned
// table's is the sum of its partitions'. "Indexed" means a valid,
// complete (not partial) index starts with the column: a btree or hash
// index for an exact match, a trigram index (pg_trgm) for a part match.
const searchTargetsQuery = `
WITH rels AS (
  SELECT c.oid, n.nspname, c.relname, c.relkind::text AS kind,
         quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS qualified,
         CASE WHEN c.relkind IN ('r', 'm') THEN greatest(coalesce(s.n_live_tup, 0), c.reltuples::bigint, 0)
              WHEN c.relkind = 'p' THEN (
                WITH RECURSIVE tree(oid) AS (
                  SELECT i.inhrelid FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid
                  UNION ALL
                  SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN tree ON i.inhparent = tree.oid)
                SELECT coalesce(sum(greatest(coalesce(ps.n_live_tup, 0), pc.reltuples::bigint, 0)), 0)::bigint
                FROM tree
                JOIN pg_catalog.pg_class pc ON pc.oid = tree.oid
                LEFT JOIN pg_catalog.pg_stat_user_tables ps ON ps.relid = pc.oid
                WHERE pc.relkind IN ('r', 'm'))
         END AS estimate
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
  WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm')
    AND NOT c.relispartition
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg\_toast%'
    AND n.nspname NOT LIKE 'pg\_temp\_%'
    AND ($1 = '' OR (n.nspname = $1 AND c.relname = $2))
)
SELECT r.nspname, r.relname, r.kind, r.qualified, r.estimate,
       a.attname,
       pg_catalog.format_type(a.atttypid, a.atttypmod),
       pg_catalog.format('%I.%I', bn.nspname, b.typname),
       EXISTS (SELECT 1 FROM pg_catalog.pg_index i
               JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
               JOIN pg_catalog.pg_am am ON am.oid = ic.relam
               WHERE i.indrelid = r.oid AND i.indkey[0] = a.attnum AND i.indisvalid AND i.indpred IS NULL
                 AND am.amname IN ('btree', 'hash')),
       EXISTS (SELECT 1 FROM pg_catalog.pg_index i
               JOIN pg_catalog.pg_opclass oc ON oc.oid = i.indclass[0]
               WHERE i.indrelid = r.oid AND i.indkey[0] = a.attnum AND i.indisvalid AND i.indpred IS NULL
                 AND oc.opcname LIKE '%trgm%')
FROM rels r
JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
JOIN pg_catalog.pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END
JOIN pg_catalog.pg_namespace bn ON bn.oid = b.typnamespace
WHERE b.typname = ANY ($3::text[])
  AND pg_catalog.has_column_privilege(r.oid, a.attnum, 'SELECT')
ORDER BY r.nspname <> 'public', r.nspname, r.relname, a.attnum`

// maxValueLength keeps a pasted document out of the search.
const maxValueLength = 1000

// searchValue is q's value, cleaned, or why it can't be searched for.
func searchValue(q ValueSearch) (string, error) {
	value := findvalue.Clean(q.Value)
	switch {
	case value == "":
		return "", errors.New("Type a value to find.")
	case len(value) > maxValueLength:
		return "", fmt.Errorf("The value is too long: find at most %d characters.", maxValueLength)
	}
	return value, nil
}

// PlanValueSearch lists every table with a column that can hold the value,
// from the catalog alone: nothing is searched yet.
func (s *DBService) PlanValueSearch(ctx context.Context, q ValueSearch) ([]SearchTarget, error) {
	pool, err := s.connectedPool()
	if err != nil {
		return nil, err
	}
	value, err := searchValue(q)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	return searchTargets(ctx, pool, value, q.Part, "", "")
}

func (s *DBService) connectedPool() (*pgxpool.Pool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pool == nil {
		return nil, errors.New("Not connected.")
	}
	return s.pool, nil
}

// searchTargets reads searchTargetsQuery: every table, or schema.table.
func searchTargets(ctx context.Context, q querier, value string, part bool, schema, table string) ([]SearchTarget, error) {
	rows, err := q.Query(ctx, searchTargetsQuery, schema, table, holdingTypes(value, part))
	if err != nil {
		return nil, toQueryError(err)
	}
	defer rows.Close()
	targets := []SearchTarget{}
	for rows.Next() {
		var t SearchTarget
		var kind string
		var c SearchColumn
		var eqIndexed, partIndexed bool
		if err := rows.Scan(&t.Schema, &t.Table, &kind, &t.QualifiedName, &t.EstimatedRows,
			&c.Name, &c.Type, &c.castType, &eqIndexed, &partIndexed); err != nil {
			return nil, err
		}
		c.Indexed = eqIndexed
		if part {
			c.Indexed = partIndexed
		}
		// Rows arrive sorted by table, so a new name starts a new table.
		if n := len(targets); n == 0 || targets[n-1].Schema != t.Schema || targets[n-1].Table != t.Table {
			t.Kind = relkindNames[kind]
			t.Columns = []SearchColumn{}
			targets = append(targets, t)
		}
		last := &targets[len(targets)-1]
		last.Columns = append(last.Columns, c)
	}
	return targets, rows.Err()
}

// SearchTableForValue searches one table for the value: each column that
// can hold it, one query at a time. A table above the row limit is
// searched only in its indexed columns, and a view or a foreign table not
// at all, unless force is true (Search anyway). A query that takes longer
// than the time limit, or fails, stops this table only: its result says
// so. Wails cancels ctx when the frontend cancels the call (Stop); the
// query running then is cancelled on the server too.
func (s *DBService) SearchTableForValue(ctx context.Context, q ValueSearch, schema, table string, force bool) (TableSearch, error) {
	pool, err := s.connectedPool()
	if err != nil {
		return TableSearch{}, err
	}
	value, err := searchValue(q)
	if err != nil {
		return TableSearch{}, err
	}
	rowLimit, timeout := findvalue.Limits(q.RowLimit, q.TimeoutMs)
	started := time.Now()
	result := TableSearch{Schema: schema, Table: table, QualifiedName: pgx.Identifier{schema, table}.Sanitize(), TimeLimitMs: int(timeout.Milliseconds()),
		Found: []ColumnCount{}, Searched: []string{}, Unindexed: []string{}, Invalid: []string{}, NotReached: []string{}}
	defer func() { result.DurationMs = int(time.Since(started).Milliseconds()) }()

	catalogCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	targets, err := searchTargets(catalogCtx, pool, value, q.Part, schema, table)
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return TableSearch{}, toQueryError(ctx.Err())
		}
		result.Error = err.Error()
		return result, nil
	}
	if len(targets) == 0 {
		result.Error = "The table is not there any more, or no column of it can hold the value."
		return result, nil
	}
	t := targets[0]
	result.QualifiedName, result.Kind, result.EstimatedRows = t.QualifiedName, t.Kind, t.EstimatedRows
	if !force {
		switch t.Kind {
		case "view":
			result.Skipped = "a view: searching it runs its query"
			return result, nil
		case "foreign table":
			result.Skipped = "a foreign table: its rows are on another server"
			return result, nil
		}
	}

	big := t.EstimatedRows == nil || *t.EstimatedRows > rowLimit
	var columns []SearchColumn
	for _, c := range t.Columns {
		if big && !c.Indexed && !force {
			result.Unindexed = append(result.Unindexed, c.Name)
		} else {
			columns = append(columns, c)
		}
	}
	for i, c := range columns {
		count, err := s.countValue(ctx, pool, t, c, value, q.Part, timeout)
		if err == nil {
			result.Searched = append(result.Searched, c.Name)
			if count > 0 {
				result.Found = append(result.Found, ColumnCount{Column: c.Name, Type: c.Type, Count: count, Capped: count >= findvalue.CountCap})
			}
			continue
		}
		if ctx.Err() != nil {
			return TableSearch{}, toQueryError(ctx.Err())
		}
		var pgErr *pgconn.PgError
		errors.As(err, &pgErr)
		switch {
		case pgErr != nil && parseFailure[pgErr.Code] && !q.Part:
			// The value doesn't parse as this column's type (too big for an int4…): it can't be in it.
			result.Invalid = append(result.Invalid, c.Name)
			continue
		case pgErr != nil && pgErr.Code == "57014":
			result.TimedOut = c.Name
		case pgErr != nil && pgErr.Code == "55P03":
			result.Error = fmt.Sprintf("%s: waited too long for a lock (another session holds the table).", c.Name)
		case pgErr != nil && pgErr.Code == "25006":
			result.Error = fmt.Sprintf("%s: the query tried to write, and the search only reads: %s", c.Name, pgErr.Message)
		default:
			result.Error = fmt.Sprintf("%s: %s", c.Name, toQueryError(err).Error())
		}
		for _, rest := range columns[i+1:] {
			result.NotReached = append(result.NotReached, rest.Name)
		}
		break
	}
	return result, nil
}

// What Postgres says when the cast of the value to a column's type fails:
// invalid_text_representation, numeric_value_out_of_range,
// invalid_datetime_format, datetime_field_overflow,
// character_not_in_repertoire. Another error (a view's division by zero)
// is an error of the table.
var parseFailure = map[string]bool{"22P02": true, "22003": true, "22007": true, "22008": true, "22021": true}

// countValue counts the rows of t whose column c holds value, up to
// findvalue.CountCap, in a READ ONLY transaction of its own with a time
// limit. It waits for one of the search's slots first.
func (s *DBService) countValue(ctx context.Context, pool *pgxpool.Pool, t SearchTarget, c SearchColumn, value string, part bool, timeout time.Duration) (int, error) {
	release, err := s.searchSlots.Take(ctx)
	if err != nil {
		return 0, err
	}
	defer release()

	col := pgx.Identifier{c.Name}.Sanitize()
	condition := fmt.Sprintf("%s = CAST($1::text AS %s)", col, c.castType)
	arg := value
	if part {
		condition = col + "::text ILIKE $1"
		arg = findvalue.Contains(value)
	}
	sql := fmt.Sprintf("SELECT count(*) FROM (SELECT 1 FROM %s WHERE %s LIMIT %d) AS found",
		pgx.Identifier{t.Schema, t.Table}.Sanitize(), condition, findvalue.CountCap)

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return 0, err
	}
	defer func() {
		// Not ctx: a cancelled search must still end its transaction.
		end, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = tx.Rollback(end)
	}()
	lock := min(timeout, time.Second)
	if _, err := tx.Exec(ctx, "SELECT pg_catalog.set_config('statement_timeout', $1, true), pg_catalog.set_config('lock_timeout', $2, true)",
		strconv.FormatInt(timeout.Milliseconds(), 10), strconv.FormatInt(lock.Milliseconds(), 10)); err != nil {
		return 0, err
	}
	var count int
	if err := tx.QueryRow(ctx, sql, arg).Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}
