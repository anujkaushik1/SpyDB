// The Table details dialog's text for a ClickHouse column (ColumnDescription
// in clickhouse/describe.go). No React or Wails imports, so the unit tests
// can load it.

export type ClickHouseColumn = {
  name: string
  type: string
  defaultKind: string // "", DEFAULT, MATERIALIZED, ALIAS, EPHEMERAL
  default: string // the expression, "" if none
  comment: string
  inSortingKey: boolean
  inPrimaryKey: boolean
  inPartitionKey: boolean
}

// The column's default as ClickHouse writes it in CREATE TABLE: the kind and
// the expression ("DEFAULT now()", "MATERIALIZED lower(name)"). EPHEMERAL
// can stand alone, and the kind matters as much as the expression: a
// MATERIALIZED or ALIAS column can't be edited.
export function columnDefault(c: Pick<ClickHouseColumn, 'defaultKind' | 'default'>): string {
  return [c.defaultKind, c.default].filter(Boolean).join(' ')
}

// Which of the table's keys the column is in, in the order ClickHouse lists
// them. The sorting key is how SpyDB finds a row again, so it's named first.
export function columnKeys(c: Pick<ClickHouseColumn, 'inSortingKey' | 'inPrimaryKey' | 'inPartitionKey'>): string {
  const keys: string[] = []
  if (c.inSortingKey) keys.push('sorting')
  if (c.inPrimaryKey) keys.push('primary')
  if (c.inPartitionKey) keys.push('partition')
  return keys.join(', ')
}
