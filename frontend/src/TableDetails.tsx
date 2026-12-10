import { useEffect, useState, type ReactNode } from 'react'
import { Service as ClickHouse, type TableDescription as ClickHouseTable } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import { Service as Dynamo, type TableDetails as DynamoTable } from '../bindings/github.com/anujkaushik1/SpyDB/dynamo'
import { DBService, type TableDescription, type TableInfo, type Trigger } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { errorMessage } from './Banner'
import { columnDefault, columnKeys } from './clickhouseDetails'
import { formatSize } from './dynamo/itemGrid'
import TableDetailsDialog, { type DetailsSection, type Fact } from './TableDetailsDialog'
import { firesWhen, level, stateLabel } from './triggers'

// ClickHouse's TableInfo has every field of Postgres's (and the engine), so
// its tables arrive as the same type.
export type DetailsTarget =
  | { engine: 'postgres'; table: TableInfo }
  | { engine: 'dynamo'; table: string }
  | { engine: 'clickhouse'; table: TableInfo }

// Table details for a Postgres table (DBService.DescribeTable: facts,
// columns, indexes, foreign keys) or a DynamoDB table (Dynamo.DescribeTable:
// its key, counts, capacity, indexes), read when opened. A ClickHouse table
// (ClickHouse.DescribeTable) shows its engine, keys, columns and the CREATE
// statement.
export default function TableDetails({ target, onClose }: { target: DetailsTarget; onClose: () => void }) {
  const [pg, setPg] = useState<TableDescription | null>(null)
  const [pgTriggers, setPgTriggers] = useState<Trigger[] | null>(null)
  const [dy, setDy] = useState<DynamoTable | null>(null)
  const [ch, setCh] = useState<ClickHouseTable | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setPg(null); setDy(null); setCh(null); setError(null); setPgTriggers(null)
    if (target.engine === 'postgres') DBService.TableTriggers(target.table.schema, target.table.name).then((t) => setPgTriggers(t ?? []), () => setPgTriggers(null))
    const call = target.engine === 'postgres'
      ? DBService.DescribeTable(target.table.schema, target.table.name).then(setPg)
      : target.engine === 'clickhouse'
      ? ClickHouse.DescribeTable(target.table.schema, target.table.name).then(setCh)
      : Dynamo.DescribeTable(target.table).then(setDy)
    call.catch((err) => setError(errorMessage(err)))
  }, [target])

  const yes = (b: boolean) => (b ? '✓' : '')
  const count = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString())
  let title = ''
  let subtitle: string | undefined
  let facts: Fact[] = []
  let sections: DetailsSection[] = []
  let extra: ReactNode
  if (target.engine === 'clickhouse') {
    title = target.table.qualifiedName
    subtitle = `ClickHouse ${ch?.kind ?? target.table.kind}`
    if (ch) {
      const key = (expr: string, k: string) => (expr ? <code key={k}>{expr}</code> : '— (none)')
      facts = [
        ['Engine', ch.engine],
        ['Rows', ch.estimatedRows == null ? '— (a view)' : `~${count(ch.estimatedRows)} · the engine’s own count, not a scan`],
        ['Size on disk', ch.sizeBytes == null ? '—' : `${formatSize(ch.sizeBytes)} · compressed`],
        ['Sorting key', key(ch.sortingKey, 's')],
        ['Primary key', key(ch.primaryKey, 'p')],
        ['Partition key', key(ch.partitionKey, 'r')],
        ...(ch.comment ? [['Comment', ch.comment] as Fact] : []),
      ]
      sections = [
        { title: 'Columns', columns: ['Name', 'Type', 'Default', 'In key', 'Comment'],
          rows: (ch.columns ?? []).map((c) => [<code key="n">{c.name}</code>, c.type, columnDefault(c) ? <code key="d">{columnDefault(c)}</code> : '', columnKeys(c), c.comment]) },
      ]
      // SHOW CREATE TABLE: everything the sections leave out (settings, TTL, codecs).
      if (ch.create) extra = <pre className="details-create">{ch.create}</pre>
    }
  } else if (target.engine === 'postgres') {
    title = target.table.qualifiedName
    subtitle = `PostgreSQL ${pg?.kind ?? target.table.kind}`
    if (pg) {
      facts = [
        ['Rows (estimate)', pg.estimatedRows == null ? '— (a view)' : `~${count(pg.estimatedRows)} · from ANALYZE statistics, not a count`],
        ['Size on disk', pg.sizeBytes == null ? '—' : `${formatSize(pg.sizeBytes)} · table, indexes and TOAST`],
        ['Owner', pg.owner],
        ...(pg.comment ? [['Comment', pg.comment] as Fact] : []),
      ]
      sections = [
        { title: 'Columns', columns: ['Name', 'Type', 'Nullable', 'Default', 'Primary key', 'Comment'],
          rows: (pg.columns ?? []).map((c) => [<code key="n">{c.name}</code>, c.type, yes(c.nullable), c.identity ? `identity (${c.identity})` : c.default ? <code key="d">{c.default}</code> : '', yes(c.primaryKey), c.comment]) },
        { title: 'Indexes', columns: ['Name', 'Columns', 'Unique', 'Method', 'Size'], empty: 'No indexes.',
          rows: (pg.indexes ?? []).map((ix) => [<code key="n" title={ix.definition}>{ix.name}{ix.primary ? ' (primary key)' : ''}</code>, (ix.columns ?? []).join(', '), yes(ix.unique), ix.method, formatSize(ix.sizeBytes)]) },
        { title: 'Foreign keys', columns: ['Name', 'Columns', 'Points to'], empty: 'No foreign keys.',
          rows: (pg.foreignKeys ?? []).map((fk) => [<code key="n">{fk.name}</code>, (fk.columns ?? []).join(', '), `${fk.refQualifiedName} (${(fk.refColumns ?? []).join(', ')})`]) },
        ...(pgTriggers ? [{ title: 'Triggers', columns: ['Name', 'Fires', 'Runs', 'State'], empty: 'No triggers. Open the table and click Triggers to make one.',
          rows: pgTriggers.map((t) => [<code key="n">{t.name}</code>, `${firesWhen(t)}, ${level(t)}${t.when ? ` when ${t.when}` : ''}`, <code key="f">{t.function}</code>, stateLabel(t) || 'enabled']) }] : []),
      ]
    }
  } else {
    title = target.table
    subtitle = 'DynamoDB table'
    if (dy) {
      const avg = dy.itemCount > 0 ? dy.sizeBytes / dy.itemCount : null
      facts = [
        ['Partition key', <code key="p">{dy.partitionKey}</code>],
        ['Sort key', dy.sortKey ? <code key="s">{dy.sortKey}</code> : '— (none)'],
        ['Items', `~${count(dy.itemCount)} · AWS’s count, updated about every 6 hours`],
        ['Size', `${formatSize(dy.sizeBytes)}${avg != null ? ` · about ${formatSize(Math.round(avg))} per item` : ''}`],
        ['Capacity', dy.billing === 'on-demand' ? 'On-demand (pay per request)' : 'Provisioned'],
        ['Status', dy.status],
        ...(dy.createdAt ? [['Created', new Date(dy.createdAt).toLocaleString()] as Fact] : []),
        ...(dy.arn ? [['ARN', <code key="a" className="details-wrap">{dy.arn}</code>] as Fact] : []),
      ]
      const typeName: Record<string, string> = { S: 'string', N: 'number', B: 'binary' }
      sections = [
        { title: 'Key fields', columns: ['Field', 'Type', 'Used by'],
          rows: Object.entries(dy.keyTypes ?? {}).map(([field, type]) => [<code key="f">{field}</code>, typeName[type ?? ''] ?? type ?? '',
            [field === dy.partitionKey || field === dy.sortKey ? 'the table' : '', ...(dy.indexes ?? []).filter((ix) => ix.partitionKey === field || ix.sortKey === field).map((ix) => ix.name)].filter(Boolean).join(', ')]) },
        { title: 'Indexes', columns: ['Name', 'Partition key', 'Sort key', 'Keeps', 'Items', 'Size'], empty: 'No secondary indexes: items can only be found by the table’s key.',
          rows: (dy.indexes ?? []).map((ix) => [<code key="n">{ix.name}</code>, <code key="p">{ix.partitionKey}</code>, ix.sortKey ? <code key="s">{ix.sortKey}</code> : '—', ix.allFields ? 'every field' : 'some fields', `~${count(ix.itemCount)}`, formatSize(ix.sizeBytes)]) },
      ]
    }
  }
  return <TableDetailsDialog title={title} subtitle={subtitle} facts={facts} sections={sections} extra={extra} loading={!pg && !dy && !ch} error={error} onClose={onClose} />
}
