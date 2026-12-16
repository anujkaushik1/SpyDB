import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Service as Redis, type ConnectionInfo, type KeyInfo } from '../../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import { errorMessage } from '../Banner'
import ConfirmDialog from '../ConfirmDialog'
import { ChartIcon, ChevronIcon, CodeIcon, PlusIcon, PowerIcon, RefreshIcon, SearchIcon, Spinner, TableIcon, TrashIcon, XIcon } from '../icons'
import { SidebarResizer, useSidebarWidth } from '../resize'
import { matches } from '../shortcuts'
import { useShortcuts } from '../shortcutsContext'
import { MarkButton, ProdBadge } from '../MarkPicker'
import { markKeys, sshHostOf } from '../marks'
import RedisConsole from './RedisConsole'
import RedisKeyView from './RedisKeyView'
import RedisMonitor from './RedisMonitor'
import { keyTree, parseTTL, TYPE_LABEL, ttlText, type TreeNode } from './redisKeys'

export type RedisTab = { id: string; kind: 'key' | 'console' | 'monitor'; title: string; key?: string }

// The state Redis's sidebar and main area share (App puts the two where
// the other databases' sidebar and tabs go).
export function useRedisWorkspace(connection: ConnectionInfo | null) {
  const [keys, setKeys] = useState<KeyInfo[] | null>(null)
  const [cursor, setCursor] = useState('0')
  const [total, setTotal] = useState(0)
  const [pattern, setPattern] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tabs, setTabs] = useState<RedisTab[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const call = useRef(0)

  const scan = useCallback(async (from: string, pat: string, append: boolean) => {
    const seq = ++call.current
    setLoading(true)
    setError(null)
    try {
      const page = await Redis.ScanKeys(pat ? (pat.includes('*') || pat.includes('?') ? pat : `*${pat}*`) : '*', from)
      if (seq !== call.current) return
      setKeys((cur) => (append ? [...(cur ?? []), ...(page.keys ?? []).filter((k) => !(cur ?? []).some((c) => c.name === k.name))] : page.keys ?? []))
      setCursor(page.cursor); setTotal(page.total)
    } catch (err) {
      if (seq === call.current) setError(errorMessage(err))
    } finally {
      if (seq === call.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    setKeys(null)
    if (connection) scan('0', pattern, false)
  }, [connection?.conn])
  const reload = () => scan('0', pattern, false)
  const openKey = (key: string) => {
    const id = `key:${key}`
    setTabs((t) => (t.some((x) => x.id === id) ? t : [...t, { id, kind: 'key', title: key, key }]))
    setActive(id)
  }
  const openTool = (kind: 'console' | 'monitor') => {
    const id = kind
    setTabs((t) => (t.some((x) => x.id === id) ? t : [...t, { id, kind, title: kind === 'console' ? 'Console' : 'Monitor' }]))
    setActive(id)
  }
  const closeTab = (id: string) => {
    setTabs((t) => {
      const i = t.findIndex((x) => x.id === id)
      const next = t.filter((x) => x.id !== id)
      if (active === id) setActive(next[Math.min(i, next.length - 1)]?.id ?? null)
      return next
    })
  }
  const renameTab = (from: string, to: string) => {
    setTabs((t) => t.map((x) => (x.id === `key:${from}` ? { ...x, id: `key:${to}`, title: to, key: to } : x)))
    setActive(`key:${to}`)
  }
  // Tabs belong to one connection and database.
  useEffect(() => { setTabs([]); setActive(null) }, [connection?.conn])
  return { connection, keys, cursor, total, pattern, setPattern, loading, error, scan, reload, tabs, active, setActive, openKey, openTool, closeTab, renameTab, refresh, setRefresh }
}
export type RedisWorkspaceState = ReturnType<typeof useRedisWorkspace>

type SidebarProps = {
  ws: RedisWorkspaceState
  onSwitchDatabase: (db: number) => Promise<void>
  onDisconnect: () => void
  disconnecting: boolean
}

// Redis's sidebar: the database picker, a pattern search (SCAN MATCH), the
// keys as a tree by ":", with their type and expiry; new key, delete the
// keys ticked; Monitor and Console.
export function RedisSidebar({ ws, onSwitchDatabase, onDisconnect, disconnecting }: SidebarProps) {
  const c = ws.connection!
  const [width, setWidth] = useSidebarWidth()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [confirm, setConfirm] = useState(false)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [dbError, setDbError] = useState<string | null>(null)
  const [keySeen, setKeySeen] = useState(false)
  const search = useRef<HTMLInputElement>(null)
  const { bindings, mac, keyOf } = useShortcuts()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (matches(e, bindings.palette, mac)) { e.preventDefault(); search.current?.focus(); search.current?.select() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [bindings, mac])
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 4000); return () => clearTimeout(t) }, [notice])
  const tree = useMemo(() => keyTree(ws.keys ?? []), [ws.keys])
  const toggle = (path: string) => setOpen((o) => { const n = new Set(o); if (n.has(path)) n.delete(path); else n.add(path); return n })
  const row = (n: TreeNode, depth: number) => n.key ? (
    <li key={n.path}>
      <div className={['tree-item', 'rk-item', ws.active === `key:${n.key.name}` && 'active'].filter(Boolean).join(' ')} style={{ paddingLeft: 10 + depth * 14 }}>
        <input type="checkbox" aria-label={`Pick ${n.key.name}`} checked={ticked.has(n.key.name)} onChange={(e) => setTicked((t) => { const x = new Set(t); if (e.target.checked) x.add(n.key!.name); else x.delete(n.key!.name); return x })} />
        <button type="button" className="rk-item-open" onClick={() => ws.openKey(n.key!.name)} title={`${n.key.name} · ${n.key.type} · ${ttlText(n.key.ttlMs)}`}>
          <span className={`rk-badge t-${n.key.type}`}>{TYPE_LABEL[n.key.type] ?? n.key.type}</span>
          <span className="tree-label">{n.label}</span>
          {n.key.ttlMs >= 0 && <span className="tree-rows">{ttlText(n.key.ttlMs)}</span>}
        </button>
      </div>
    </li>
  ) : (
    <li key={n.path}>
      <button type="button" className="tree-item rk-folder" style={{ paddingLeft: 10 + depth * 14 }} onClick={() => toggle(n.path)} aria-expanded={open.has(n.path)}>
        <span className={open.has(n.path) ? 'chevron open' : 'chevron'}><ChevronIcon /></span>
        <span className="tree-label">{n.label}</span>
        <span className="tree-rows">{n.count.toLocaleString()}</span>
      </button>
      {open.has(n.path) && <ul className="tree-items">{n.children.map((ch) => row(ch, depth + 1))}</ul>}
    </li>
  )
  const pickedRefs = (ws.keys ?? []).filter((k) => ticked.has(k.name)).map((k) => ({ name: k.name, type: k.type }))

  return (
    <aside className="sidebar redis-sidebar" aria-label="Redis keys" style={{ flexBasis: width }}>
      <div className="db-picker">
        <label className="redis-db">
          <span className="db-picker-icon"><TableIcon /></span>
          <span>Database</span>
          <select value={c.db} onChange={async (e) => { setDbError(null); try { await onSwitchDatabase(Number(e.target.value)) } catch (err) { setDbError(errorMessage(err)) } }} aria-label="Database">
            {Array.from({ length: c.databases }, (_, i) => <option key={i} value={i}>db{i}</option>)}
          </select>
        </label>
        {dbError && <p className="tree-message tree-error">{dbError}</p>}
      </div>
      <div className="sidebar-header">
        <span className="sidebar-title">Keys <span className="sidebar-count">{ws.keys ? `${ws.keys.length.toLocaleString()}${ws.cursor !== '0' ? '+' : ''} of ${ws.total.toLocaleString()}` : '…'}</span></span>
        <button type="button" className="sidebar-icon-btn" onClick={() => setCreating(true)} aria-label="New key" title="New key"><PlusIcon /></button>
        <button type="button" className="sidebar-icon-btn" onClick={ws.reload} disabled={ws.loading} aria-label="Refresh keys" title="Refresh">{ws.loading ? <Spinner /> : <RefreshIcon />}</button>
      </div>
      <div className="sidebar-search">
        <SearchIcon />
        <input ref={search} value={ws.pattern} placeholder="Find keys: user:* or part of a name" aria-label="Find keys"
               onChange={(e) => ws.setPattern(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') ws.scan('0', ws.pattern, false); if (e.key === 'Escape') { ws.setPattern(''); ws.scan('0', '', false) } }}
               spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
        <span className="kbd-hint"><kbd>{keyOf('palette') || '↵'}</kbd></span>
      </div>
      <div className="tree">
        {ws.error && <p className="tree-message tree-error">{ws.error} <button type="button" className="link-btn" onClick={ws.reload}>Retry</button></p>}
        {!ws.error && !ws.keys && <p className="tree-message">Reading keys…</p>}
        {!ws.error && ws.keys?.length === 0 && ws.cursor === '0' && <p className="tree-message">{ws.pattern ? `No keys match “${ws.pattern}”` : 'No keys in this database'}</p>}
        <ul className="tree-items">{tree.map((n) => row(n, 0))}</ul>
        {ws.cursor !== '0' && ws.keys && (
          <button type="button" className="btn btn-secondary btn-sm rk-more" disabled={ws.loading} onClick={() => ws.scan(ws.cursor, ws.pattern, true)}>
            {ws.loading ? <><Spinner /> Scanning…</> : 'Scan more'}
          </button>
        )}
        <p className="tree-message rk-scan-note">Keys are found with SCAN, a little at a time: a busy server isn’t blocked.</p>
      </div>
      {ticked.size > 0 && (
        <div className="rk-picked">
          <span>{ticked.size} picked</span>
          <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirm(true)}><TrashIcon /> Delete…</button>
          <button type="button" className="link-btn" onClick={() => setTicked(new Set())}>Clear</button>
        </div>
      )}
      {notice && <p className="tree-message" role="status">{notice}</p>}
      {c.hostKey && !keySeen && (
        <div className="rk-hostkey" role="status">
          <p>First connection to the SSH server {c.ssh.split('@')[1]}. SpyDB keeps its key and refuses a different one later:</p>
          <code>{c.hostKey}</code>
          <button type="button" className="link-btn" onClick={() => setKeySeen(true)}>OK</button>
        </div>
      )}
      <div className="sidebar-footer">
        <div className="sidebar-footer-info">
          <p className="sidebar-footer-db"><span className="status-dot" aria-hidden="true" /> <span className="sidebar-footer-name">db{c.db}{c.role === 'replica' ? ' · replica (read-only)' : ''}</span></p>
          <p className="sidebar-footer-host" title={`${c.host}:${c.port}${c.ssh ? ` via ${c.ssh}` : ''} · Redis ${c.version}`}><ProdBadge short markKey={markKeys.redis(c.host, c.port, sshHostOf(c.ssh))} />{c.host}:{c.port}{c.ssh ? ` via ${c.ssh.split('@')[1]}` : ''} · v{c.version}</p>
        </div>
        <button type="button" className="sidebar-icon-btn" onClick={() => ws.openTool('monitor')} aria-label="Monitor" title="Monitor: memory, commands, slow log, clients"><ChartIcon /></button>
        <button type="button" className="sidebar-icon-btn" onClick={() => ws.openTool('console')} aria-label="Console" title="Console: run Redis commands"><CodeIcon /></button>
        <MarkButton markKey={markKeys.redis(c.host, c.port, sshHostOf(c.ssh))} label={`${c.host}:${c.port}`} />
        <button type="button" className="sidebar-icon-btn danger" onClick={onDisconnect} disabled={disconnecting} aria-label="Disconnect" title="Disconnect">{disconnecting ? <Spinner /> : <PowerIcon />}</button>
      </div>
      <SidebarResizer width={width} onResize={setWidth} />
      {confirm && (
        <ConfirmDialog title={`Delete ${pickedRefs.length} key${pickedRefs.length === 1 ? '' : 's'}?`}
                       message={<>{pickedRefs.slice(0, 8).map((k) => k.name).join(', ')}{pickedRefs.length > 8 ? ` and ${pickedRefs.length - 8} more` : ''}. All or none: if one changed type or went meanwhile, nothing is deleted.</>}
                       confirmLabel="Delete" onCancel={() => setConfirm(false)}
                       onConfirm={async () => {
                         setConfirm(false)
                         try {
                           const n = await Redis.DeleteKeys(pickedRefs)
                           setNotice(`${n} key${n === 1 ? '' : 's'} deleted.`)
                           for (const k of pickedRefs) ws.closeTab(`key:${k.name}`)
                           setTicked(new Set()); ws.reload()
                         } catch (err) { setNotice(errorMessage(err)) }
                       }} />
      )}
      {creating && <NewKeyDialog onClose={() => setCreating(false)} onMade={(name) => { setCreating(false); ws.reload(); ws.openKey(name) }} />}
    </aside>
  )
}

function NewKeyDialog({ onClose, onMade }: { onClose: () => void; onMade: (name: string) => void }) {
  const [v, setV] = useState({ name: '', type: 'string', value: '', field: '', score: '0', ttl: '' })
  const [error, setError] = useState<string | null>(null)
  const make = async () => {
    setError(null)
    const ttl = v.ttl.trim() ? parseTTL(v.ttl) : 'none'
    if (ttl === null) { setError('Write the expiry as 90s, 15m, 2h or 7d (empty: never).'); return }
    try {
      await Redis.CreateKey({ name: v.name, type: v.type, value: v.value, field: v.field, score: Number(v.score) || 0, pairs: v.type === 'stream' ? [v.field, v.value] : [], ttlMs: ttl === 'none' ? 0 : ttl })
      onMade(v.name)
    } catch (err) { setError(errorMessage(err)) }
  }
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }))
  return (
    <div className="palette-backdrop centered" onMouseDown={onClose}>
      <div className="save-query rk-new" role="dialog" aria-label="New key" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') onClose() }}>
        <p className="details-title">New key</p>
        <label className="label">Name<input className="input" autoFocus value={v.name} onChange={set('name')} placeholder="user:42" spellCheck={false} /></label>
        <label className="label">Type
          <select className="input" value={v.type} onChange={set('type')}>{Object.entries(TYPE_LABEL).map(([t, l]) => <option key={t} value={t}>{l.toLowerCase()} ({t})</option>)}</select>
        </label>
        {(v.type === 'hash' || v.type === 'stream') && <label className="label">Field<input className="input" value={v.field} onChange={set('field')} spellCheck={false} /></label>}
        {v.type === 'zset' && <label className="label">Score<input className="input" value={v.score} onChange={set('score')} inputMode="decimal" /></label>}
        <label className="label">{v.type === 'set' || v.type === 'zset' ? 'Member' : v.type === 'list' ? 'First item' : 'Value'}<textarea className="input" rows={3} value={v.value} onChange={set('value')} spellCheck={false} /></label>
        <label className="label">Expires in<input className="input" value={v.ttl} onChange={set('ttl')} placeholder="never (or 90s, 15m, 2h, 7d)" /></label>
        {error && <p className="field-error">{error}</p>}
        <div className="save-query-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={!v.name.trim()} onClick={make}>Make key</button>
        </div>
        <p className="details-note">A name another key has is refused: nothing is overwritten.</p>
      </div>
    </div>
  )
}

// Redis's main area: its tabs (a key, the console, the Monitor). App's
// keys and the macOS menu reach them: ⌘W closes one, ⌘T opens the console,
// ⌘R (F5 on Windows) reloads the key on screen and the key list.
export function RedisMain({ ws }: { ws: RedisWorkspaceState }) {
  return (
    <>
      <div className="tabbar" role="tablist">
        {ws.tabs.map((t) => (
          <div key={t.id} className={t.id === ws.active ? 'tab active' : 'tab'} role="tab" aria-selected={t.id === ws.active}
               onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); ws.closeTab(t.id) } }} onClick={() => ws.setActive(t.id)} title={t.title}>
            <span className="tab-icon">{t.kind === 'console' ? <CodeIcon /> : t.kind === 'monitor' ? <ChartIcon /> : <TableIcon />}</span>
            <span className="tab-title">{t.title}</span>
            <button type="button" className="tab-close" aria-label={`Close ${t.title}`} onClick={(e) => { e.stopPropagation(); ws.closeTab(t.id) }}><XIcon /></button>
          </div>
        ))}
        <button type="button" className="tab-add" onClick={() => ws.openTool('console')} aria-label="Console" title="Console"><PlusIcon /></button>
      </div>
      {ws.tabs.length === 0 && (
        <div className="workspace-empty">
          <span className="workspace-empty-icon"><TableIcon /></span>
          <p className="workspace-empty-title">Redis · db{ws.connection?.db}</p>
          <p className="workspace-empty-text">Pick a key on the left, or open the <button type="button" className="link-btn" onClick={() => ws.openTool('console')}>Console</button> or the <button type="button" className="link-btn" onClick={() => ws.openTool('monitor')}>Monitor</button>.</p>
        </div>
      )}
      {ws.tabs.map((t) => (
        <div key={t.id} role="tabpanel" className={`tab-panel tab-panel-redis-${t.kind}`} hidden={t.id !== ws.active}>
          {t.kind === 'key' && t.key && <RedisKeyView name={t.key} conn={ws.connection?.conn ?? 0} refresh={ws.refresh} onGone={() => ws.closeTab(t.id)}
                                                      onRenamed={(to) => ws.renameTab(t.key!, to)} onChanged={ws.reload} />}
          {t.kind === 'console' && <RedisConsole active={t.id === ws.active} onRan={ws.reload} />}
          {t.kind === 'monitor' && <RedisMonitor shown={t.id === ws.active} />}
        </div>
      ))}
    </>
  )
}
