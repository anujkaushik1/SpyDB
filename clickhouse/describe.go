package clickhouse

import (
	"context"
	"fmt"
)

// TableDescription is what the sidebar's "Table details" shows for a
// ClickHouse table: the facts system.tables keeps about it, its columns
// and its CREATE statement. Nothing in the table itself is read.
type TableDescription struct {
	Schema        string              `json:"schema"`
	Name          string              `json:"name"`
	Kind          string              `json:"kind"` // table, view, materialized view, dictionary
	Engine        string              `json:"engine"`
	Comment       string              `json:"comment"`
	EstimatedRows *int64              `json:"estimatedRows"` // total_rows; nil for a view
	SizeBytes     *int64              `json:"sizeBytes"`     // total_bytes, compressed on disk; nil for a view
	SortingKey    string              `json:"sortingKey"`    // the ORDER BY: how rows are kept, and how SpyDB finds a row again
	PrimaryKey    string              `json:"primaryKey"`
	PartitionKey  string              `json:"partitionKey"`
	Columns       []ColumnDescription `json:"columns"`
	Create        string              `json:"create"` // SHOW CREATE TABLE
}

// ColumnDescription is one column as ClickHouse defines it.
type ColumnDescription struct {
	Name           string `json:"name"`
	Type           string `json:"type"`
	DefaultKind    string `json:"defaultKind"` // "", DEFAULT, MATERIALIZED, ALIAS, EPHEMERAL
	Default        string `json:"default"`     // the expression, "" if none
	Comment        string `json:"comment"`
	InSortingKey   bool   `json:"inSortingKey"`
	InPrimaryKey   bool   `json:"inPrimaryKey"`
	InPartitionKey bool   `json:"inPartitionKey"`
}

const describeTableQuery = `
SELECT engine, comment, total_rows, total_bytes, sorting_key, primary_key, partition_key, create_table_query
FROM system.tables WHERE database = {db:String} AND name = {t:String}`

const describeColumnsQuery = `
SELECT name, type, default_kind, default_expression, comment, is_in_sorting_key, is_in_primary_key, is_in_partition_key
FROM system.columns WHERE database = {db:String} AND table = {t:String} ORDER BY position`

// DescribeTable reads a table's facts, columns and CREATE statement from
// ClickHouse's system tables.
func (s *Service) DescribeTable(ctx context.Context, schema, table string) (TableDescription, error) {
	c, err := s.connected()
	if err != nil {
		return TableDescription{}, err
	}
	ctx, cancel := catalogContext(ctx)
	defer cancel()
	p := map[string]string{"db": schema, "t": table}
	rows, _, err := c.rows(ctx, request{sql: describeTableQuery, params: p})
	if err != nil {
		return TableDescription{}, toQueryError(err)
	}
	if len(rows) == 0 {
		return TableDescription{}, fmt.Errorf("Table %s.%s was not found. Refresh the sidebar.", schema, table)
	}
	row := rows[0]
	d := TableDescription{
		Schema: schema, Name: table, Engine: text(row[0]), Kind: kindOf(text(row[0])), Comment: text(row[1]),
		EstimatedRows: number(row[2]), SizeBytes: number(row[3]),
		SortingKey: text(row[4]), PrimaryKey: text(row[5]), PartitionKey: text(row[6]), Create: text(row[7]),
		Columns: []ColumnDescription{},
	}
	cols, _, err := c.rows(ctx, request{sql: describeColumnsQuery, params: p})
	if err != nil {
		return TableDescription{}, toQueryError(err)
	}
	for _, r := range cols {
		d.Columns = append(d.Columns, ColumnDescription{
			Name: text(r[0]), Type: text(r[1]), DefaultKind: text(r[2]), Default: text(r[3]), Comment: text(r[4]),
			InSortingKey: text(r[5]) == "1", InPrimaryKey: text(r[6]) == "1", InPartitionKey: text(r[7]) == "1",
		})
	}
	// SHOW CREATE writes the statement over several lines; the catalog's copy is one line.
	if shown, _, err := c.rows(ctx, request{sql: "SHOW CREATE TABLE " + quoteTable(schema, table)}); err == nil && len(shown) == 1 && len(shown[0]) == 1 && shown[0][0] != nil {
		d.Create = *shown[0][0]
	}
	return d, nil
}
