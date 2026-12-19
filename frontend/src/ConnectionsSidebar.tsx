import { useState, type ReactNode } from 'react'
import type { ConnectionLists as ClickHouseLists, SavedConnection as ClickHouseConnection } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import type { AWSProfile, SavedKeys } from '../bindings/github.com/anujkaushik1/SpyDB/dynamo'
import type { ConnectionLists as MongoLists, SavedConnection as MongoSaved } from '../bindings/github.com/anujkaushik1/SpyDB/mongodb'
import type { ConnectionLists, SavedConnection } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { ConnectionLists as RedisLists, SavedConnection as RedisSaved } from '../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import type { RecentFile } from '../bindings/github.com/anujkaushik1/SpyDB/filesdb'
import { redisLabel } from './redis/redisKeys'
import { ClickHouseLogo, DynamoLogo, FilesLogo, FolderOpenIcon, MongoLogo, PlusIcon, PostgresLogo, RedisLogo, SearchIcon, TrashIcon } from './icons'
import { SidebarResizer, useSidebarWidth } from './resize'
import { timeAgo } from './timeAgo'
import { ProdPill, useMarks } from './MarkPicker'
import { markHex, markKeys, markText } from './marks'
import { sshHostOfConfig } from './connectionSecurity'
import { mongoLabel, mongoTarget } from './mongo/mongoConnection'

// files: CSV, Excel, Parquet and JSON files and DuckDB databases, opened in DuckDB (filesdb/).
export type Engine = 'postgres' | 'dynamo' | 'clickhouse' | 'mongo' | 'redis' | 'files'

// The engines, in the order the rail and this sidebar show them.
export const ENGINES: { id: Engine; label: string; short: string; logo: () => ReactNode }[] = [
  { id: 'postgres', label: 'PostgreSQL', short: 'Pg', logo: PostgresLogo },
  { id: 'dynamo', label: 'DynamoDB', short: 'Dy', logo: DynamoLogo },
  { id: 'clickhouse', label: 'ClickHouse', short: 'CH', logo: ClickHouseLogo },
  { id: 'mongo', label: 'MongoDB', short: 'Mg', logo: MongoLogo },
  { id: 'redis', label: 'Redis', short: 'Rd', logo: RedisLogo },
  { id: 'files', label: 'Files', short: 'Fi', logo: FilesLogo },
]

// "host:port/database", for a saved connection of either SQL engine.
// "db.example:5432/shop", and " via bastion" through an SSH tunnel.
const target = (c: { config: { host: string; port: number; database: string; user: string; ssh?: { enabled: boolean; host: string } } }) =>
  `${c.config.host}:${c.config.port}/${c.config.database || c.config.user}${sshHostOfConfig(c.config.ssh) ? ` via ${c.config.ssh!.host.trim()}` : ''}`

type Props = {
  engine: Engine // the one whose form is shown; New connection is for it
  // PostgreSQL's saved connections (connections.json), and the one open in the form.
  postgres: { lists: ConnectionLists | null; error: string | null; selectedId: string | null }
  // DynamoDB signs in with an AWS profile from ~/.aws: those are its "saved connections".
  dynamo: { profiles: AWSProfile[] | null; keys: SavedKeys[]; error: string | null; selected: string; selectedKeys: string | null }
  // ClickHouse's saved connections (its own file), and the one open in its form.
  clickhouse: { lists: ClickHouseLists | null; error: string | null; selectedId: string | null }
  // MongoDB's (mongo-connections.json).
  mongo: { lists: MongoLists | null; error: string | null; selectedId: string | null }
  // Redis's (redis-connections.json).
  redis: { lists: RedisLists | null; error: string | null; selectedId: string | null }
  // Files opened lately (files-recent.json), and the one picked.
  files: { recent: RecentFile[] | null; error: string | null; selected: string | null }
  onNew: () => void // a new connection; for Files, the Open dialog
  // A click fills that engine's form (showing it); a double-click or Enter connects.
  onPickPostgres: (connection: SavedConnection, connect: boolean) => void
  onPickDynamo: (profile: string, connect: boolean) => void
  onPickDynamoKeys: (id: string, connect: boolean) => void // saved access keys
  onPickClickHouse: (connection: ClickHouseConnection, connect: boolean) => void
  onPickMongo: (connection: MongoSaved, connect: boolean) => void
  onPickRedis: (connection: RedisSaved, connect: boolean) => void
  onPickFile: (path: string, open: boolean) => void // a click puts it in the Files screen; a double-click opens it
  onDeleteDynamoKeys: (id: string) => void
  onDeletePostgres: (id: string) => void
  onDeleteClickHouse: (id: string) => void
  onDeleteMongo: (id: string) => void
  onDeleteRedis: (id: string) => void
  onForgetFile: (path: string) => void // off the recent list (the file stays)
}

// The connect screen's sidebar: every saved connection, under its database's
// heading (PostgreSQL, DynamoDB, ClickHouse, MongoDB). Click one to see it in its form,
// double-click to connect. New connection makes one for the database shown.
export default function ConnectionsSidebar({ engine, postgres, dynamo, clickhouse, mongo, redis, files, onNew, onPickPostgres, onPickDynamo, onPickDynamoKeys, onPickClickHouse, onPickMongo, onPickRedis, onPickFile, onDeleteDynamoKeys, onDeletePostgres, onDeleteClickHouse, onDeleteMongo, onDeleteRedis, onForgetFile }: Props) {
  const [filter, setFilter] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null) // asking "delete?" for this id
  const [width, setWidth] = useSidebarWidth()
  const query = filter.trim().toLowerCase()
  const matches = (text: string) => !query || text.toLowerCase().includes(query)

  const pg = (postgres.lists?.saved ?? []).filter((c) => matches(`${c.name} ${c.config.host} ${c.config.database} ${c.config.user}`))
  const profiles = (dynamo.profiles ?? []).filter((p) => matches(`${p.name} ${p.region} ${p.kind}`))
  const keys = dynamo.keys.filter((k) => matches(`${k.name} ${k.accessKeyId} ${k.region}`))
  const ch = (clickhouse.lists?.saved ?? []).filter((c) => matches(`${c.name} ${c.config.host} ${c.config.database} ${c.config.user}`))
  const mg = (mongo.lists?.saved ?? []).filter((c) => matches(`${c.name} ${mongoLabel(c.config)}`))
  const rd = (redis.lists?.saved ?? []).filter((c) => matches(`${c.name} ${redisLabel(c.config)}`))
  const fi = (files.recent ?? []).filter((f) => matches(f.path))
  const loaded = { postgres: postgres.lists !== null, dynamo: dynamo.profiles !== null, clickhouse: clickhouse.lists !== null, mongo: mongo.lists !== null, redis: redis.lists !== null, files: files.recent !== null }
  const counts = { postgres: postgres.lists?.saved?.length ?? 0, dynamo: (dynamo.profiles?.length ?? 0) + dynamo.keys.length, clickhouse: clickhouse.lists?.saved?.length ?? 0, mongo: mongo.lists?.saved?.length ?? 0, redis: redis.lists?.saved?.length ?? 0, files: files.recent?.length ?? 0 }
  const shown = { postgres: pg.length, dynamo: profiles.length + keys.length, clickhouse: ch.length, mongo: mg.length, redis: rd.length, files: fi.length }
  const errors = { postgres: postgres.error, dynamo: dynamo.error, clickhouse: clickhouse.error, mongo: mongo.error, redis: redis.error, files: files.error }
  const current = ENGINES.find((e) => e.id === engine)!
  const { marks } = useMarks()

  // A saved connection's mark: a dot in its colour after the name, and a
  // Production tag.
  const markOf = (key: string | null) => {
    const mark = key ? marks[key] : undefined
    const hex = markHex(mark)
    if (!hex) return null
    return (
      <span className="conn-mark" title={markText(mark)}>
        {mark?.production && <ProdPill short />}
        <span className="conn-mark-dot" style={{ background: hex }} aria-label={markText(mark)} />
      </span>
    )
  }

  const item = (key: string, active: boolean, engineId: Engine, name: ReactNode, sub: string, title: string, pick: (connect: boolean) => void, onDelete?: () => void, markKey: string | null = null) => (
    <li key={key}>
      {onDelete && deleting === key ? (
        <div className="conn-item confirm">
          {/* A recent file comes off the list; the file itself stays. */}
          <span className="conn-confirm-text">{engineId === 'files' ? <>Take “{name}” off the list?</> : <>Delete “{name}”?</>}</span>
          <button type="button" className="link-btn danger-link" onClick={() => { onDelete(); setDeleting(null) }}>{engineId === 'files' ? 'Remove' : 'Delete'}</button>
          <button type="button" className="link-btn" onClick={() => setDeleting(null)}>Cancel</button>
        </div>
      ) : (
        <div role="button" tabIndex={0} className={active ? 'conn-item active' : 'conn-item'}
             onClick={() => pick(false)} onDoubleClick={() => pick(true)}
             onKeyDown={(e) => { if (e.key === 'Enter') pick(true) }} title={`${title} — double-click to ${engineId === 'files' ? 'open' : 'connect'}`}>
          <span className={`conn-icon conn-icon-${engineId}`}>{ENGINES.find((e) => e.id === engineId)!.logo()}</span>
          <span className="conn-text">
            <span className="conn-name">{name}</span>
            <span className="conn-sub">{sub}</span>
          </span>
          {markOf(markKey)}
          {onDelete && (
            <button type="button" className="conn-delete" aria-label={engineId === 'files' ? `Remove ${name} from the list` : `Delete ${name}`} title={engineId === 'files' ? 'Remove from the list (the file stays)' : 'Delete'}
                    onClick={(e) => { e.stopPropagation(); setDeleting(key) }}>
              <TrashIcon />
            </button>
          )}
        </div>
      )}
    </li>
  )

  const section = (e: typeof ENGINES[number], list: ReactNode[], empty: string) => (
    <section key={e.id} className={engine === e.id ? 'conn-group current' : 'conn-group'} aria-label={e.id === 'files' ? 'Recent files' : `${e.label} connections`}>
      <div className="conn-section-title">
        <span className={`conn-group-logo conn-icon-${e.id}`}>{e.logo()}</span>
        {e.label}
        {loaded[e.id] && <span className="sidebar-count">{counts[e.id]}</span>}
      </div>
      {errors[e.id] && <p className="tree-message tree-error">{errors[e.id]}</p>}
      {loaded[e.id] && shown[e.id] === 0 && !errors[e.id] && (
        <p className="tree-message">{query ? `No ${e.id === 'files' ? 'files' : `${e.label} connections`} match.` : empty}</p>
      )}
      <ul className="conn-list">{list}</ul>
    </section>
  )

  return (
    <aside className="sidebar" aria-label="Connections" style={{ flexBasis: width }}>
      <div className="sidebar-new">
        {engine === 'files' ? (
          <button type="button" className="btn btn-secondary new-connection-btn" onClick={onNew} title="Open CSV, Excel, Parquet or JSON files, or a DuckDB database">
            <FolderOpenIcon /> Open files… <span className={`new-connection-logo conn-icon-${engine}`}>{current.logo()}</span>
          </button>
        ) : (
          <button type="button" className="btn btn-secondary new-connection-btn" onClick={onNew} title={`A new ${current.label} connection`}>
            <PlusIcon /> New connection <span className={`new-connection-logo conn-icon-${engine}`}>{current.logo()}</span>
          </button>
        )}
      </div>

      <div className="sidebar-search">
        <SearchIcon />
        <input type="text" value={filter} onChange={(e) => setFilter(e.target.value)}
               onKeyDown={(e) => { if (e.key === 'Escape') setFilter('') }}
               placeholder="Filter connections" aria-label="Filter connections"
               spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
      </div>

      <div className="tree">
        {section(ENGINES[0], pg.map((c) =>
          item(`pg:${c.id}`, c.id === postgres.selectedId && engine === 'postgres', 'postgres', c.name, target(c),
            `${target(c)} · ${c.config.user} · last used ${timeAgo(c.lastUsed)}`, (connect) => onPickPostgres(c, connect), () => onDeletePostgres(c.id), markKeys.postgres(c.config.host, c.config.port, sshHostOfConfig(c.config.ssh)))),
          'None yet. Fill in the PostgreSQL form and click Save to keep a connection here.')}
        {section(ENGINES[1], [
          ...keys.map((k) =>
            item(`keys:${k.id}`, k.id === dynamo.selectedKeys && engine === 'dynamo', 'dynamo', k.name,
              `${k.region} · saved keys ${k.accessKeyId}`, `Access keys ${k.accessKeyId} · last used ${timeAgo(Date.parse(k.lastUsed))}`,
              (connect) => onPickDynamoKeys(k.id, connect), () => onDeleteDynamoKeys(k.id), markKeys.dynamo(`keys:${k.name}`))),
          ...profiles.map((p) =>
            item(`aws:${p.name}`, p.name === dynamo.selected && engine === 'dynamo' && !dynamo.selectedKeys, 'dynamo', p.name,
              `${p.region || 'no region set'} · ${PROFILE_KINDS[p.kind] ?? p.kind}`, `AWS profile ${p.name}`, (connect) => onPickDynamo(p.name, connect), undefined, markKeys.dynamo(p.name))),
        ], 'None yet: type access keys on the DynamoDB screen and save them, sign in with your browser, or run aws configure.')}
        {section(ENGINES[2], ch.map((c) =>
          item(`ch:${c.id}`, c.id === clickhouse.selectedId && engine === 'clickhouse', 'clickhouse', c.name, target(c),
            `${target(c)} · ${c.config.user || 'default'} · last used ${timeAgo(c.lastUsed)}`, (connect) => onPickClickHouse(c, connect), () => onDeleteClickHouse(c.id), markKeys.clickhouse(c.config.host, c.config.port, sshHostOfConfig(c.config.ssh)))),
          'None yet. Fill in the ClickHouse form and click Save to keep a connection here.')}
        {section(ENGINES[3], mg.map((c) =>
          item(`mg:${c.id}`, c.id === mongo.selectedId && engine === 'mongo', 'mongo', c.name, mongoLabel(c.config),
            `${mongoLabel(c.config)} · last used ${timeAgo(c.lastUsed)}`, (connect) => onPickMongo(c, connect), () => onDeleteMongo(c.id), markKeys.mongo(mongoTarget(c.config).hosts))),
          'None yet. Fill in the MongoDB form and click Save to keep a connection here.')}
        {section(ENGINES[4], rd.map((c) =>
          item(`rd:${c.id}`, c.id === redis.selectedId && engine === 'redis', 'redis', c.name, redisLabel(c.config),
            `${redisLabel(c.config)} · last used ${timeAgo(c.lastUsed)}`, (connect) => onPickRedis(c, connect), () => onDeleteRedis(c.id), markKeys.redis(c.config.host, c.config.port, c.config.ssh?.enabled ? c.config.ssh.host : ''))),
          'None yet. Fill in the Redis form and connect: the connection is kept here.')}
        {section(ENGINES[5], fi.map((f) =>
          item(`fi:${f.path}`, f.path === files.selected && engine === 'files', 'files', f.name, f.missing ? 'not there now (moved or deleted?)' : folderOf(f.path),
            `${f.path} · opened ${timeAgo(f.openedAt)}`, (open) => onPickFile(f.path, open), () => onForgetFile(f.path))),
          'None yet. Files you open (CSV, Excel, Parquet, JSON, DuckDB) are listed here.')}
      </div>
      <SidebarResizer width={width} onResize={setWidth} />
    </aside>
  )
}

// The folder a file is in, as shown under its name.
const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || path

// What each kind of AWS profile signs in with (AWSProfile.kind).
const PROFILE_KINDS: Record<string, string> = { keys: 'access keys', sso: 'AWS SSO', login: 'browser sign-in', role: 'role', process: 'credential program' }
