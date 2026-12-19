import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ConnectionInfo, SchemaInfo, TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { ActivityIcon, ChartIcon, ChevronIcon, DiagramIcon, PlusIcon, PowerIcon, RefreshIcon, SearchIcon, Spinner, TunnelIcon, UploadIcon } from './icons'
import { SidebarResizer, useSidebarWidth } from './resize'
import { compactCount, Highlight, KindIcon, kindClass, tableTooltip } from './tableMeta'
import ContextMenu, { type MenuItem } from './ContextMenu'
import { copyText } from './clipboard'
import { FindValueIcon, findValueKeys } from './FindValueDialog'
import { useShortcuts } from './shortcutsContext'
import { MarkButton, ProdBadge } from './MarkPicker'
import { sshHostOf } from './marks'

type Props = {
  databasePicker: ReactNode // shown at the very top
  content?: ReactNode // another view (Saved queries, History) in place of the tables list
  contentLabel?: string // that view's name, for screen readers
  schemas: SchemaInfo[] | null // null until the first load
  loading: boolean
  error: string | null
  onRefresh: () => void
  onImportFile?: () => void // import a CSV / Excel file as a new table (Postgres); none: no button
  importText?: { label: string; title: string } // that button's words, when not Postgres's (Files: add files)
  onNewTable?: () => void // the New table form: columns, keys, foreign keys, no SQL to write (Postgres); none: no button
  activeTable: string | null // qualifiedName of the table in the active tab
  onOpenTable: (table: TableInfo) => void
  onTableDetails?: (table: TableInfo) => void // right-click → Table details…
  tableMenu?: (table: TableInfo) => MenuItem[] // more right-click items for a table (Files: Import as table, Copy path)
  onOpenPalette: () => void
  onFindValue?: () => void // Find a value in every table (⇧⌘F); none: no button
  // The footer's strip (Files: a DuckDB workspace). ssh: "user@host" of an SSH tunnel; tls: "TLS 1.3"
  // (Postgres); secure: HTTPS (ClickHouse).
  connection: Pick<ConnectionInfo, 'host' | 'port' | 'user' | 'database' | 'serverVersion'> & { ssh?: string; tls?: string; secure?: boolean }
  server?: { label: string; short: string } // the product, for the strip at the bottom: PostgreSQL / PG unless given
  footerHost?: { text: string; title: string } // the strip's second line, when there is no host:port (Files: the database file)
  footerButtons?: ReactNode // more buttons on the strip, before Disconnect
  markKey?: string // the server's mark (marks.ts): the strip's mark button and Production badge; none for Files
  disconnectLabel?: string // Disconnect's name (Files: Close workspace)
  onShowConnections?: () => void // the server's client connections (Postgres); none: no button
  onShowMonitor?: () => void // the server's Monitor (Postgres); none: no button
  onShowDiagram?: (schema: string) => void // a schema's ER diagram (Postgres); none: no button
  onDisconnect: () => void
  disconnecting: boolean
}

// Schemas with their tables and views, plus the connection strip at the bottom.
// ClickHouse's databases are shown the same way: the engine decides which
// buttons there are.
// How the connection is encrypted, for the footer's title: "TLS 1.3",
// "HTTPS", or "not encrypted" (Postgres without TLS, ClickHouse over HTTP).
const encryption = (c: { tls?: string; secure?: boolean }) => c.tls || (c.secure ? 'HTTPS' : 'not encrypted')

export default function SchemaSidebar(props: Props) {
  const { keyOf } = useShortcuts() // the keys set in Keyboard shortcuts, for the hints
  const [menu, setMenu] = useState<{ x: number; y: number; table: TableInfo } | null>(null)
  const [schemaMenu, setSchemaMenu] = useState<{ x: number; y: number; schema: string } | null>(null) // right-click on a schema
  const { schemas, loading, error, onRefresh, activeTable, onOpenTable, onOpenPalette, connection, onTableDetails, server = { label: 'PostgreSQL', short: 'PG' } } = props
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [highlighted, setHighlighted] = useState<string | null>(null) // qualifiedName picked with ↑/↓ or a click
  const tree = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useSidebarWidth()

  const toggle = (schema: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(schema)) next.delete(schema)
    else next.add(schema)
    return next
  })

  const query = filter.trim().toLowerCase()
  const total = (schemas ?? []).reduce((n, s) => n + (s.tables ?? []).length, 0)
  // While filtering, keep only matching tables and hide schemas with none.
  const groups = (schemas ?? [])
    .map((s) => ({ name: s.name, tables: (s.tables ?? []).filter((t) => !query || t.name.toLowerCase().includes(query)) }))
    .filter((s) => !query || s.tables.length > 0)
  const isOpen = (schema: string) => query !== '' || !collapsed.has(schema) // filtering opens every group
  const visible = groups.flatMap((g) => (isOpen(g.name) ? g.tables : []))

  // The table ↑/↓ and Enter act on. While filtering it defaults to the first
  // match, so typing a name and pressing Enter opens it.
  const current = visible.find((t) => t.qualifiedName === highlighted) ?? (query ? visible[0] : undefined)

  useEffect(() => {
    tree.current?.querySelector('.tree-item.highlighted')?.scrollIntoView({ block: 'nearest' })
  }, [current?.qualifiedName])

  const changeFilter = (value: string) => {
    setFilter(value)
    setHighlighted(null)
  }

  const open = (table: TableInfo) => {
    setHighlighted(table.qualifiedName)
    onOpenTable(table)
  }

  // ↑/↓ move through the visible tables, Enter opens the highlighted one.
  // Returns true when the key was used.
  const navigate = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (visible.length === 0) return true
      const step = e.key === 'ArrowDown' ? 1 : -1
      const i = current ? visible.indexOf(current) : -1
      const next = i === -1 ? (step === 1 ? 0 : visible.length - 1) : Math.min(Math.max(i + step, 0), visible.length - 1)
      setHighlighted(visible[next].qualifiedName)
      return true
    }
    if (e.key === 'Enter' && current) {
      e.preventDefault()
      open(current)
      return true
    }
    return false
  }

  const onTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Schema headers and Retry keep their own Enter.
    if ((e.target as HTMLElement).closest('.tree-schema, .link-btn')) return
    // Move focus off a clicked button onto the list, so its focus ring
    // doesn't sit on a different row from the highlight.
    if (navigate(e) && e.target !== tree.current) tree.current?.focus({ preventScroll: true })
  }

  return (
    <aside className="sidebar" aria-label={props.content ? props.contentLabel ?? 'Saved queries' : 'Tables and views'} style={{ flexBasis: width }}>
      {props.databasePicker}
      {props.content ?? (<>
      <div className="sidebar-header">
        <span className="sidebar-title">
          Tables &amp; views
          {schemas && <span className="sidebar-count">{total}</span>}
        </span>
        {props.onFindValue && (
          <button type="button" className="sidebar-icon-btn sidebar-find-value" onClick={props.onFindValue}
                  aria-label="Find a value in every table" title={`Find a value in every table (${findValueKeys})`}>
            <FindValueIcon />
          </button>
        )}
        {props.onShowDiagram && schemas && schemas.length > 0 && (
          <button type="button" className="sidebar-icon-btn sidebar-diagram-btn"
                  onClick={() => props.onShowDiagram!((schemas.find((x) => x.name === 'public') ?? schemas.find((x) => (x.tables ?? []).length > 0) ?? schemas[0]).name)}
                  aria-label="ER diagram" title="ER diagram: the tables and the keys between them (right-click a schema for another)">
            <DiagramIcon />
          </button>
        )}
        {props.onNewTable && (
          <button type="button" className="sidebar-icon-btn" onClick={props.onNewTable}
                  aria-label="New table" title="New table: columns, keys, foreign keys, without writing the SQL">
            <PlusIcon />
          </button>
        )}
        {props.onImportFile && (
          <button type="button" className="sidebar-icon-btn sidebar-import-btn" onClick={props.onImportFile}
                  aria-label={props.importText?.label ?? 'Import a file as a new table'} title={props.importText?.title ?? 'Import a CSV or Excel file as a new table'}>
            {props.importText ? <PlusIcon /> : <UploadIcon />}
          </button>
        )}
        <button type="button" className="sidebar-icon-btn" onClick={onRefresh} disabled={loading}
                aria-label="Refresh tables" title="Refresh">
          {loading ? <Spinner /> : <RefreshIcon />}
        </button>
      </div>

      <div className="sidebar-search">
        <SearchIcon />
        <input
          type="text"
          value={filter}
          onChange={(e) => changeFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') changeFilter('')
            else navigate(e)
          }}
          placeholder="Filter tables"
          aria-label="Filter tables"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
        />
        <button type="button" className="kbd-hint" onClick={onOpenPalette} title={`Go to table (${keyOf('palette') || 'no key'})`}>
          <kbd>{keyOf('palette') || '—'}</kbd>
        </button>
      </div>

      <div className="tree" ref={tree} tabIndex={-1} onKeyDown={onTreeKeyDown}>
        {error && (
          <p className="tree-message tree-error">
            {error} <button type="button" className="link-btn" onClick={onRefresh}>Retry</button>
          </p>
        )}
        {!error && !schemas && <p className="tree-message">Loading…</p>}
        {!error && schemas && groups.length === 0 && (
          <p className="tree-message">{query ? `No tables match “${filter.trim()}”` : 'No schemas'}</p>
        )}

        {groups.map((schema) => {
          const expanded = isOpen(schema.name)
          return (
            <div className="tree-group" key={schema.name}>
              <button type="button" className="tree-schema" onClick={() => toggle(schema.name)} aria-expanded={expanded}
                      onContextMenu={props.onShowDiagram ? (e) => { e.preventDefault(); setSchemaMenu({ x: e.clientX, y: e.clientY, schema: schema.name }) } : undefined}>
                <span className={expanded ? 'tree-chevron open' : 'tree-chevron'}><ChevronIcon /></span>
                <span className="tree-label">{schema.name}</span>
                <span className="tree-badge">{schema.tables.length}</span>
              </button>

              {expanded && schema.tables.length === 0 && <p className="tree-empty">No tables</p>}
              {expanded && schema.tables.length > 0 && (
                <ul className="tree-items">
                  {schema.tables.map((t) => (
                    <li key={t.qualifiedName}>
                      <button
                        type="button"
                        className={['tree-item', t.qualifiedName === activeTable && 'active', t === current && 'highlighted'].filter(Boolean).join(' ')}
                        onClick={() => {
                          open(t)
                          // WebKit doesn't focus a button on click; focus the list so ↑/↓ work next.
                          if (!tree.current?.contains(document.activeElement)) tree.current?.focus({ preventScroll: true })
                        }}
                        onFocus={() => setHighlighted(t.qualifiedName)}
                        onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, table: t }) }}
                        title={tableTooltip(t)}
                      >
                        <span className={`tree-icon ${kindClass(t.kind)}`}><KindIcon kind={t.kind} /></span>
                        <span className="tree-label"><Highlight text={t.name} query={query} /></span>
                        {t.estimatedRows != null && <span className="tree-rows">~{compactCount(t.estimatedRows)}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })}
      </div>
      </>)}

      <div className="sidebar-footer">
        <div className="sidebar-footer-info">
          <p className="sidebar-footer-db"><span className="status-dot" aria-hidden="true" /> <span className="sidebar-footer-name">{connection.database}</span></p>
          {props.footerHost ? (
            <p className="sidebar-footer-host" title={props.footerHost.title}><ProdBadge short markKey={props.markKey} />{props.footerHost.text}</p>
          ) : (
            <p className="sidebar-footer-host" title={`${connection.user}@${connection.host}:${connection.port}${connection.ssh ? ` via ${connection.ssh}` : ''} · ${encryption(connection)} · ${server.label} ${connection.serverVersion}`}>
              <ProdBadge short markKey={props.markKey} />
              {connection.ssh && <span className="footer-tunnel" role="img" aria-label={`through ${sshHostOf(connection.ssh)}`}><TunnelIcon /></span>}
              {connection.host}:{connection.port} · {server.short} {connection.serverVersion.split(' ')[0]}
            </p>
          )}
        </div>
        {props.onShowMonitor && (
          <button type="button" className="sidebar-icon-btn" onClick={props.onShowMonitor}
                  aria-label="Monitor" title="Monitor: graphs, slow queries, sessions">
            <ChartIcon />
          </button>
        )}
        {props.onShowConnections && (
          <button type="button" className="sidebar-icon-btn" onClick={props.onShowConnections}
                  aria-label="Active connections" title="Active connections">
            <ActivityIcon />
          </button>
        )}
        {props.footerButtons}
        {props.markKey && <MarkButton markKey={props.markKey} label={`${connection.host}:${connection.port}`} />}
        <button type="button" className="sidebar-icon-btn danger" onClick={props.onDisconnect} disabled={props.disconnecting}
                aria-label={props.disconnectLabel ?? 'Disconnect'} title={props.disconnectLabel ?? 'Disconnect'}>
          {props.disconnecting ? <Spinner /> : <PowerIcon />}
        </button>
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
          { label: 'Open', onClick: () => { setMenu(null); open(menu.table) } },
          ...(onTableDetails || !props.tableMenu ? [{ label: 'Table details…', onClick: () => { setMenu(null); onTableDetails?.(menu.table) }, disabled: !onTableDetails }] : []),
          ...(props.tableMenu ? props.tableMenu(menu.table).map((item) => (item === 'separator' ? item : { ...item, onClick: () => { setMenu(null); item.onClick() } })) : []),
          'separator',
          { label: 'Copy name', onClick: () => { setMenu(null); copyText(menu.table.qualifiedName).catch(() => {}) } },
        ]} />
      )}
      {schemaMenu && props.onShowDiagram && (
        <ContextMenu x={schemaMenu.x} y={schemaMenu.y} onClose={() => setSchemaMenu(null)} items={[
          { label: 'ER diagram', onClick: () => { setSchemaMenu(null); props.onShowDiagram!(schemaMenu.schema) } },
          'separator',
          { label: 'Copy name', onClick: () => { setSchemaMenu(null); copyText(schemaMenu.schema).catch(() => {}) } },
        ]} />
      )}
      <SidebarResizer width={width} onResize={setWidth} />
    </aside>
  )
}
