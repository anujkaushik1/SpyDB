import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { HistoryService, type HistoryEntry } from '../bindings/github.com/anujkaushik1/SpyDB'
import { errorMessage } from './Banner'
import { copyText } from './clipboard'
import ConfirmDialog from './ConfirmDialog'
import ContextMenu from './ContextMenu'
import { durationText, previewLines, rowsText } from './history'
import { ClockIcon, RefreshIcon, SearchIcon, Spinner, TrashIcon } from './icons'
import { Highlight } from './tableMeta'
import { timeAgo } from './timeAgo'

type Props = {
  connectionKey: string // the connection shown (history.ts connectionKey)
  connectionLabel: string // as the Clear dialog names it
  version: number // a new run was kept: read the list again
  onOpen: (entry: HistoryEntry) => void // a new query (or PartiQL) tab with its SQL
}

const LIMIT = 500 // entries listed; the search finds older ones

// The sidebar's History view: every query run on the connection shown,
// newest first (HistoryService, history.json), or every connection's with
// "All connections". The search finds text anywhere in the SQL. Click (or
// Enter) opens an entry in a new tab; right-click to copy or delete it.
export default function HistoryPanel({ connectionKey, connectionLabel, version, onOpen }: Props) {
  const [search, setSearch] = useState('')
  const [all, setAll] = useState(false)
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [highlight, setHighlight] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: HistoryEntry } | null>(null)
  const [clearing, setClearing] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [reloads, setReloads] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  const reload = () => setReloads((n) => n + 1)

  // Read again on a new search (after a short pause after the last key), the
  // switch, a new run, or a change made here.
  useEffect(() => {
    let current = true
    const timer = window.setTimeout(() => {
      setLoading(true)
      HistoryService.History({ key: all ? '' : connectionKey, search, limit: LIMIT })
        .then((page) => {
          if (!current) return
          setEntries(page.entries ?? [])
          setTotal(page.total)
          setError(null)
        })
        .catch((err) => { if (current) setError(errorMessage(err)) })
        .finally(() => { if (current) setLoading(false) })
    }, search ? 150 : 0)
    return () => { current = false; window.clearTimeout(timer) }
  }, [connectionKey, all, search, version, reloads])

  useEffect(() => setHighlight(0), [search, all])
  useEffect(() => {
    list.current?.querySelector('.hist-item.highlighted')?.scrollIntoView({ block: 'nearest' })
  }, [highlight])
  useEffect(() => {
    if (!note) return
    const timer = window.setTimeout(() => setNote(null), 2500)
    return () => window.clearTimeout(timer)
  }, [note])

  const shown = entries ?? []
  const query = search.trim().toLowerCase()

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setHighlight((h) => Math.min(Math.max(h + step, 0), Math.max(shown.length - 1, 0)))
    } else if (e.key === 'Enter' && shown[highlight]) {
      e.preventDefault()
      onOpen(shown[highlight])
    } else if (e.key === 'Escape') {
      setSearch('')
    }
  }

  const act = async (fn: () => Promise<void>) => {
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(errorMessage(err))
    }
    reload()
  }
  const copy = async (entry: HistoryEntry) => {
    try {
      await copyText(entry.sql)
      setNote('Copied the SQL')
    } catch (err) {
      setNote(`Couldn’t copy: ${errorMessage(err)}`)
    }
  }
  const onContextMenu = (e: MouseEvent, entry: HistoryEntry) => {
    e.preventDefault()
    setMenu({ x: e.clientX, y: e.clientY, entry })
  }

  return (
    <div className="hist-panel">
      <div className="sidebar-header">
        <span className="sidebar-title">
          History
          {entries && <span className="sidebar-count">{total.toLocaleString()}</span>}
        </span>
        <button type="button" className="sidebar-icon-btn danger hist-clear" onClick={() => setClearing(true)}
                aria-label="Clear history of this connection" title={`Clear the history of ${connectionLabel}…`}>
          <TrashIcon />
        </button>
        <button type="button" className="sidebar-icon-btn" onClick={reload} disabled={loading}
                aria-label="Refresh history" title="Refresh">
          {loading ? <Spinner /> : <RefreshIcon />}
        </button>
      </div>

      <div className="sidebar-search hist-search">
        <SearchIcon />
        <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={onSearchKeyDown}
               placeholder="Search the SQL" aria-label="Search the history"
               spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
      </div>
      <label className="hist-all">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
        All connections
      </label>

      <div className="tree">
        {error && <p className="tree-message tree-error">{error} <button type="button" className="link-btn" onClick={reload}>Retry</button></p>}
        {!error && !entries && <p className="tree-message">Loading…</p>}
        {entries && entries.length === 0 && (
          <p className="tree-message">
            {query ? `No query in the history has “${search.trim()}”.`
              : all ? 'No queries run yet.' : 'No queries run on this connection yet. Every query you run in a query tab or a table’s SQL comes here.'}
          </p>
        )}
        <ul className="sq-list hist-list" ref={list}>
          {shown.map((entry, i) => {
            const lines = previewLines(entry.sql)
            const rows = rowsText(entry.rows, entry.affected)
            const when = new Date(entry.at).toLocaleString()
            return (
              <li key={entry.id} className={i === highlight ? 'hist-item highlighted' : 'hist-item'} data-id={entry.id}
                  onMouseMove={() => setHighlight(i)} onContextMenu={(e) => onContextMenu(e, entry)}>
                <button type="button" className="hist-open" onClick={() => onOpen(entry)}
                        title={`${when} · ${entry.label}${entry.cut ? ' · cut: too long to keep whole' : ''}\n\n${entry.sql.slice(0, 600)}`}>
                  <span className="hist-sql">
                    {lines.map((line, k) => <span key={k} className="hist-line"><Highlight text={line} query={query} /></span>)}
                  </span>
                  <span className="hist-meta">
                    {all && <span className={entry.key === connectionKey ? 'sq-db here' : 'sq-db'}>{entry.label}</span>}
                    <span className="hist-when"><ClockIcon /> {timeAgo(entry.at)}</span>
                    <span className="hist-duration">{durationText(entry.durationMs)}</span>
                    {entry.error
                      ? <span className="hist-error">{entry.error}</span>
                      : rows && <span className="hist-rows">{rows}</span>}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
        {entries && total > shown.length && (
          <p className="tree-message">The newest {shown.length.toLocaleString()} of {total.toLocaleString()} show here: search to find older ones.</p>
        )}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
          { label: 'Open in new tab', onClick: () => { setMenu(null); onOpen(menu.entry) } },
          { label: 'Copy SQL', onClick: () => { setMenu(null); copy(menu.entry) } },
          'separator',
          { label: 'Delete from history', onClick: () => { const id = menu.entry.id; setMenu(null); act(() => HistoryService.DeleteHistory(id)) } },
        ]} />
      )}
      {clearing && (
        <ConfirmDialog
          title="Clear the history of this connection?"
          message={<>Every query kept for <strong>{connectionLabel}</strong> goes. Other connections keep theirs. You can’t undo this.</>}
          confirmLabel="Clear history"
          onConfirm={() => { setClearing(false); act(() => HistoryService.ClearHistory(connectionKey)) }}
          onCancel={() => setClearing(false)}
        />
      )}
      {note && <div className="copy-toast" role="status">{note}</div>}
    </div>
  )
}
