package clickhouse

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/findvalue"
)

// Find a value in every table, as on Postgres (see postgres/valuesearch.go):
// PlanValueSearch reads only system.tables and system.columns, and
// SearchTableForValue counts one column at a time, each query with
// readonly=1 and max_execution_time, at most findvalue.CountCap rows. A
// table above the row limit (or of unknown size) is searched only in the
// columns of its primary key and of its data skipping indexes. Views, and
// tables whose rows are outside ClickHouse, are searched only when asked;
// a table that reading changes (Kafka and the like: it takes the messages)
// or that runs a program (Executable) is never searched.

// ValueSearch is what to find, and the limits of the search.
type ValueSearch struct {
	Value     string `json:"value"`
	Part      bool   `json:"part"`      // match part of the text (ILIKE '%value%'), not the whole value
	RowLimit  int64  `json:"rowLimit"`  // above this many rows, only indexed columns are searched; 0 is 200,000
	TimeoutMs int    `json:"timeoutMs"` // each query's time limit; 0 is 5,000
}

// SearchColumn is a column that can hold the value.
type SearchColumn struct {
	Name    string `json:"name"`
	Type    string `json:"type"`    // as ClickHouse writes it, e.g. LowCardinality(String)
	Indexed bool   `json:"indexed"` // in the primary key, or in a data skipping index (for a part match: an ngram or token index)
}

// SearchTarget is a table with the columns that can hold the value.
type SearchTarget struct {
	Schema        string         `json:"schema"` // the database
	Table         string         `json:"table"`
	QualifiedName string         `json:"qualifiedName"`
	Kind          string         `json:"kind"`
	Engine        string         `json:"engine"`
	EstimatedRows *int64         `json:"estimatedRows"` // system.tables.total_rows; nil when the engine doesn't know
	Columns       []SearchColumn `json:"columns"`
}

// ColumnCount is a column that holds the value, and in how many rows.
type ColumnCount struct {
	Column string `json:"column"`
	Type   string `json:"type"`
	Count  int    `json:"count"`  // rows that hold the value, at most findvalue.CountCap
	Capped bool   `json:"capped"` // the count reached the cap: "1,000+"
}

// TableSearch is the result of one table's search (see the Postgres one).
type TableSearch struct {
	Schema        string        `json:"schema"`
	Table         string        `json:"table"`
	QualifiedName string        `json:"qualifiedName"`
	Kind          string        `json:"kind"`
	EstimatedRows *int64        `json:"estimatedRows"`
	Found         []ColumnCount `json:"found"`
	Searched      []string      `json:"searched"`
	Unindexed     []string      `json:"unindexed"`  // not searched: the table is above the row limit (or of unknown size), and they have no index
	Invalid       []string      `json:"invalid"`    // not searched: the value is not a valid value of their type
	Skipped       string        `json:"skipped"`    // why the table was not searched; "" when it was
	Never         bool          `json:"never"`      // Skipped, and Search anyway can't change that (reading it would change it)
	TimedOut      string        `json:"timedOut"`   // the column whose query took longer than the time limit
	NotReached    []string      `json:"notReached"` // not searched: a time-out or an error stopped the table first
	Error         string        `json:"error"`
	TimeLimitMs   int           `json:"timeLimitMs"`
	DurationMs    int           `json:"durationMs"`
}

// The base types (without Nullable and LowCardinality) whose columns can
// hold a value of each shape. Arrays, maps, JSON, dates and the like are
// never searched.
var (
	intType     = regexp.MustCompile(`^U?Int(8|16|32|64|128|256)$`)
	decimalType = regexp.MustCompile(`^(Decimal(32|64|128|256)?\(.*\)|Float32|Float64)$`)
)

// canHold says whether a column of type typ can hold value: a UUID-shaped
// value goes in UUID and text (String, FixedString) columns; an integer in
// integer, Decimal, Float and text columns; a decimal in Decimal, Float and
// text columns; anything else in text columns only. A part match of hex
// digits also looks in UUID columns.
func canHold(typ, value string, part bool) bool {
	base := baseType(typ)
	if base == "String" || strings.HasPrefix(base, "FixedString(") {
		return true
	}
	shape := findvalue.ShapeOf(value)
	switch {
	case base == "UUID":
		return shape == findvalue.UUID || part && findvalue.HexPart(value)
	case intType.MatchString(base):
		return shape == findvalue.Integer
	case decimalType.MatchString(base):
		return shape == findvalue.Integer || shape == findvalue.Decimal
	}
	return false
}

// decimalScale is the number of digits after the point a Decimal type
// keeps: Decimal(10, 2) and Decimal64(2) keep 2. ok is false for any other type.
var decimalScaleText = regexp.MustCompile(`^Decimal(?:32|64|128|256)?\((?:\s*\d+\s*,)?\s*(\d+)\s*\)$`)

func decimalScale(typ string) (scale int, ok bool) {
	m := decimalScaleText.FindStringSubmatch(baseType(typ))
	if m == nil {
		return 0, false
	}
	scale, err := strconv.Atoi(m[1])
	return scale, err == nil
}

// fitsScale says whether value has at most scale digits after its point
// (trailing zeros don't count): a cast to a Decimal cuts the others off,
// and 1.55 must not find 1.5. A value with an exponent is left to ClickHouse.
func fitsScale(value string, scale int) bool {
	if strings.ContainsAny(value, "eE") {
		return true
	}
	_, fraction, found := strings.Cut(value, ".")
	if !found {
		return true
	}
	return len(strings.TrimRight(fraction, "0")) <= scale
}

// engineSkip is why a table of this engine isn't searched unless asked
// (""), and whether it never is: reading a Kafka table takes its messages,
// and reading an Executable table runs a program.
func engineSkip(engine string) (reason string, never bool) {
	switch engine {
	case "Kafka", "RabbitMQ", "NATS", "S3Queue", "AzureQueue", "FileLog", "Redis Streams":
		return "a " + engine + " table: reading it takes its messages", true
	case "Executable", "ExecutablePool":
		return "an " + engine + " table: reading it runs a program", true
	case "View", "LiveView", "WindowView":
		return "a view: searching it runs its query", false
	case "Dictionary":
		return "a dictionary: its rows may come from another source", false
	}
	if mutable(engine) || strings.HasSuffix(engine, "MergeTree") {
		return "", false
	}
	switch engine {
	case "Log", "TinyLog", "StripeLog", "Buffer", "Join", "MaterializedView", "Null", "Distributed", "Merge",
		"EmbeddedRocksDB", "KeeperMap", "Set":
		return "", false
	}
	return "a " + engine + " table: its rows are outside ClickHouse", false
}

// Part-match indexes: ngram and token bloom filters, and the text index.
var partIndexTypes = map[string]bool{"ngrambf_v1": true, "tokenbf_v1": true, "text": true, "full_text": true, "inverted": true, "gin": true}

// maxValueLength keeps a pasted document out of the search.
const maxValueLength = 1000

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
func (s *Service) PlanValueSearch(ctx context.Context, q ValueSearch) ([]SearchTarget, error) {
	c, err := s.connected()
	if err != nil {
		return nil, err
	}
	value, err := searchValue(q)
	if err != nil {
		return nil, err
	}
	ctx, cancel := catalogContext(ctx)
	defer cancel()
	return searchTargets(ctx, c, value, q.Part, "", "")
}

// searchTargets lists the tables (all of them outside the system
// databases, or database.table) with their columns that can hold value.
func searchTargets(ctx context.Context, c *client, value string, part bool, database, table string) ([]SearchTarget, error) {
	where := "c.database NOT IN (" + systemDatabases + ")"
	params := map[string]string{}
	if database != "" {
		where = "c.database = {db:String} AND c.table = {t:String}"
		params = map[string]string{"db": database, "t": table}
	}
	rows, _, err := c.rows(ctx, request{params: params, sql: `
SELECT t.database, t.name, t.engine, t.total_rows, c.name, c.type, c.is_in_primary_key
FROM system.columns AS c
JOIN system.tables AS t ON t.database = c.database AND t.name = c.table
WHERE ` + where + ` AND NOT t.is_temporary AND c.default_kind <> 'EPHEMERAL'
ORDER BY t.database <> currentDatabase(), t.database, t.name, c.position`})
	if err != nil {
		return nil, toQueryError(err)
	}
	indexed, err := skipIndexes(ctx, c, where, params, part)
	if err != nil {
		return nil, err
	}
	targets := []SearchTarget{}
	for _, row := range rows {
		db, name, engine, col, typ := text(row[0]), text(row[1]), text(row[2]), text(row[4]), text(row[5])
		if !canHold(typ, value, part) {
			continue
		}
		if n := len(targets); n == 0 || targets[n-1].Schema != db || targets[n-1].Table != name {
			targets = append(targets, SearchTarget{Schema: db, Table: name, QualifiedName: qualifiedName(db, name),
				Kind: kindOf(engine), Engine: engine, EstimatedRows: number(row[3]), Columns: []SearchColumn{}})
		}
		last := &targets[len(targets)-1]
		// The primary key's order helps an exact match only; an index of its own helps either.
		inKey := text(row[6]) == "1" && !part
		last.Columns = append(last.Columns, SearchColumn{Name: col, Type: typ, Indexed: inKey || indexed[db+"\x00"+name+"\x00"+col]})
	}
	return targets, nil
}

// skipIndexes is the columns that a data skipping index covers by itself
// (its expression is just the column), as "database\x00table\x00column":
// any index for an exact match, an ngram or token index for a part match.
// A server too old to list them gives none.
func skipIndexes(ctx context.Context, c *client, where string, params map[string]string, part bool) (map[string]bool, error) {
	rows, _, err := c.rows(ctx, request{params: params, sql: "SELECT c.database, c.table, c.type, c.expr FROM system.data_skipping_indices AS c WHERE " + where})
	if err != nil {
		if ctx.Err() != nil {
			return nil, toQueryError(ctx.Err())
		}
		return map[string]bool{}, nil
	}
	out := map[string]bool{}
	for _, row := range rows {
		if part && !partIndexTypes[text(row[2])] {
			continue
		}
		col := strings.TrimSpace(text(row[3]))
		if strings.HasPrefix(col, "`") && strings.HasSuffix(col, "`") && len(col) > 1 {
			col = strings.ReplaceAll(col[1:len(col)-1], "``", "`")
		}
		out[text(row[0])+"\x00"+text(row[1])+"\x00"+col] = true
	}
	return out, nil
}

// SearchTableForValue searches one table for the value: each column that
// can hold it, one query at a time (see the file's top). Wails cancels ctx
// when the frontend cancels the call (Stop): the running query is then
// killed on the server too (KILL QUERY, as for RunQuery).
func (s *Service) SearchTableForValue(ctx context.Context, q ValueSearch, database, table string, force bool) (TableSearch, error) {
	c, err := s.connected()
	if err != nil {
		return TableSearch{}, err
	}
	value, err := searchValue(q)
	if err != nil {
		return TableSearch{}, err
	}
	rowLimit, timeout := findvalue.Limits(q.RowLimit, q.TimeoutMs)
	started := time.Now()
	result := TableSearch{Schema: database, Table: table, QualifiedName: qualifiedName(database, table), TimeLimitMs: int(timeout.Milliseconds()),
		Found: []ColumnCount{}, Searched: []string{}, Unindexed: []string{}, Invalid: []string{}, NotReached: []string{}}
	defer func() { result.DurationMs = int(time.Since(started).Milliseconds()) }()

	catalogCtx, cancel := catalogContext(ctx)
	targets, err := searchTargets(catalogCtx, c, value, q.Part, database, table)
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
	result.Kind, result.EstimatedRows = t.Kind, t.EstimatedRows
	if reason, never := engineSkip(t.Engine); reason != "" && (never || !force) {
		result.Skipped, result.Never = reason, never
		return result, nil
	}

	big := t.EstimatedRows == nil || *t.EstimatedRows > rowLimit
	var columns []SearchColumn
	for _, col := range t.Columns {
		if big && !col.Indexed && !force {
			result.Unindexed = append(result.Unindexed, col.Name)
		} else {
			columns = append(columns, col)
		}
	}
	if !q.Part {
		valid, err := s.castsOf(ctx, c, columns, value, timeout)
		if err != nil {
			if ctx.Err() != nil {
				return TableSearch{}, toQueryError(ctx.Err())
			}
			result.Error = err.Error()
			return result, nil
		}
		kept := columns[:0]
		for i, col := range columns {
			if valid[i] {
				kept = append(kept, col)
			} else {
				result.Invalid = append(result.Invalid, col.Name)
			}
		}
		columns = kept
	}
	for i, col := range columns {
		count, err := s.countValue(ctx, c, t, col, value, q.Part, timeout)
		if err == nil {
			result.Searched = append(result.Searched, col.Name)
			if count > 0 {
				result.Found = append(result.Found, ColumnCount{Column: col.Name, Type: col.Type, Count: count, Capped: count >= findvalue.CountCap})
			}
			continue
		}
		if ctx.Err() != nil {
			return TableSearch{}, toQueryError(ctx.Err())
		}
		var qe *QueryError
		errors.As(err, &qe)
		switch {
		case qe != nil && qe.number == errTimeoutExceeded, errors.Is(err, errTookTooLong):
			result.TimedOut = col.Name
		case qe != nil && parseFailure[qe.number] && !q.Part:
			result.Invalid = append(result.Invalid, col.Name)
			continue
		case qe != nil && qe.number == errReadonly:
			result.Error = fmt.Sprintf("%s: the query tried to write, and the search only reads: %s", col.Name, qe.Message)
		default:
			result.Error = fmt.Sprintf("%s: %s", col.Name, toQueryError(err).Error())
		}
		for _, rest := range columns[i+1:] {
			result.NotReached = append(result.NotReached, rest.Name)
		}
		break
	}
	return result, nil
}

const errTimeoutExceeded = 159 // TIMEOUT_EXCEEDED: max_execution_time

// What ClickHouse says when a value can't be read as a type: the value
// can't be in that column, so the column is left out, not an error.
var parseFailure = map[int]bool{6: true, 27: true, 38: true, 41: true, 69: true, 70: true, 72: true, 131: true, 321: true, 376: true, 407: true}

// errTookTooLong is a query that SpyDB stopped itself, a little after its
// time limit: ClickHouse didn't (a read-only user can't set max_execution_time).
var errTookTooLong = errors.New("took longer than the time limit")

// searchSettings make a search query read-only and time-limited.
func searchSettings(timeout time.Duration) map[string]string {
	return map[string]string{
		"readonly":           "1",
		"max_execution_time": strconv.FormatFloat(timeout.Seconds(), 'f', -1, 64),
	}
}

// runSearch runs one search query with searchSettings and hands back its
// rows. A user whose profile is read-only already can't change settings:
// the query then runs without them, and SpyDB itself kills it a second
// after the time limit. Either way it waits for one of the search's slots.
func (s *Service) runSearch(ctx context.Context, c *client, req request, timeout time.Duration) ([][]*string, error) {
	release, err := s.searchSlots.Take(ctx)
	if err != nil {
		return nil, toQueryError(err)
	}
	defer release()
	limited, cancel := context.WithTimeout(ctx, timeout+time.Second)
	defer cancel()
	req.settings = searchSettings(timeout)
	rows, _, err := c.rows(limited, req)
	var qe *QueryError
	if errors.As(err, &qe) && qe.number == errReadonly && strings.Contains(qe.Message, "Cannot modify") {
		req.settings = nil
		rows, _, err = c.rows(limited, req)
	}
	if err != nil && ctx.Err() == nil && limited.Err() != nil {
		return nil, errTookTooLong
	}
	return rows, err
}

// castsOf says, for each column, whether value can be read as its type:
// one query that reads no table. accurateCastOrNull is NULL for 300 as a
// UInt8 or a 12-letter text as a FixedString(10); a Decimal also needs the
// value to fit its scale, as the cast cuts off digits.
func (s *Service) castsOf(ctx context.Context, c *client, columns []SearchColumn, value string, timeout time.Duration) ([]bool, error) {
	valid := make([]bool, len(columns))
	p := &params{}
	param := p.add(value)
	var checks []string
	var at []int
	for i, col := range columns {
		base := baseType(col.Type)
		if scale, ok := decimalScale(base); ok && !fitsScale(value, scale) {
			continue
		}
		if base == "String" {
			valid[i] = true
			continue
		}
		checks = append(checks, fmt.Sprintf("isNotNull(accurateCastOrNull(%s, %s))", param, quoteString(base)))
		at = append(at, i)
	}
	if len(checks) == 0 {
		return valid, nil
	}
	rows, err := s.runSearch(ctx, c, request{sql: "SELECT " + strings.Join(checks, ", "), params: p.m}, timeout)
	if err != nil {
		return nil, toQueryError(err)
	}
	if len(rows) != 1 || len(rows[0]) != len(checks) {
		return nil, errors.New("ClickHouse's answer to the type check made no sense.")
	}
	for j, i := range at {
		valid[i] = text(rows[0][j]) == "1" || text(rows[0][j]) == "true"
	}
	return valid, nil
}

// countValue counts the rows of t whose column col holds value, up to
// findvalue.CountCap.
func (s *Service) countValue(ctx context.Context, c *client, t SearchTarget, col SearchColumn, value string, part bool, timeout time.Duration) (int, error) {
	p := &params{}
	condition := quoteIdent(col.Name) + " = " + typedValue(baseType(col.Type), value, p)
	if part {
		condition = "toString(" + quoteIdent(col.Name) + ") ILIKE " + p.add(findvalue.Contains(value))
	}
	sql := fmt.Sprintf("SELECT count() FROM (SELECT 1 FROM %s WHERE %s LIMIT %d)", quoteTable(t.Schema, t.Table), condition, findvalue.CountCap)
	rows, err := s.runSearch(ctx, c, request{sql: sql, params: p.m}, timeout)
	if err != nil {
		return 0, err
	}
	if len(rows) != 1 || len(rows[0]) != 1 {
		return 0, errors.New("ClickHouse's answer to the count made no sense.")
	}
	n, err := strconv.Atoi(text(rows[0][0]))
	if err != nil {
		return 0, fmt.Errorf("ClickHouse's count %q is not a number.", text(rows[0][0]))
	}
	return n, nil
}
