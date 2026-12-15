import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { SchemaInfo, TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { FoundFile } from '../bindings/github.com/anujkaushik1/SpyDB/filesdb'
import { FileIcon, SearchIcon, XIcon } from './icons'
import { thisComputer, useFileSearch } from './files/useFileSearch'
import { bytes } from './monitor'
import { timeAgo } from './timeAgo'
import { compactCount, Highlight, KindIcon, kindClass } from './tableMeta'
import { rank } from './tableRank'

const MAX_RESULTS = 50

type Props = {
  schemas: SchemaInfo[]
  onOpen: (table: TableInfo) => void
  onClose: () => void
  firstSchema?: string // among equal matches, this schema's first (MongoDB: the sidebar's database)
  note?: string // a line above the keys: what is still loading, or couldn't be listed
  noun?: string // what the list holds: "table" (the default) or "collection"
  onOpenFile?: (file: FoundFile) => void // Files: the palette searches this computer's data files too
}

// ⌘P / Ctrl+P: type part of a table name, pick with ↑ ↓, open with Enter.
// In Files, the files on this computer that match come after the tables.
export default function TablePalette({ schemas, onOpen, onClose, firstSchema, note, noun = 'table', onOpenFile }: Props) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)

  const q = query.trim().toLowerCase()
  const matches = rank(schemas.flatMap((s) => s.tables ?? []), q, firstSchema).slice(0, MAX_RESULTS)
  const search = useFileSearch(query, !!onOpenFile)
  const found = onOpenFile && q ? search.files : []
  const count = matches.length + found.length
  const pick = (i: number) => {
    if (i < matches.length) onOpen(matches[i])
    else if (found[i - matches.length]) onOpenFile?.(found[i - matches.length])
  }
  const where = thisComputer()

  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => setIndex(0), [q])
  useEffect(() => {
    list.current?.querySelectorAll('[role="option"]')[index]?.scrollIntoView({ block: 'nearest' })
  }, [index])
  useEffect(() => setIndex((i) => Math.min(i, Math.max(count - 1, 0))), [count])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIndex((i) => Math.min(i + 1, count - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIndex((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      pick(index)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-label={`Go to ${noun}`} onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-search">
          <SearchIcon />
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={onOpenFile ? (schemas.some((s) => s.tables?.length) ? `Go to ${noun}, or search files on ${where}…` : `Search files on ${where}…`) : `Go to ${noun}…`}
            aria-label={`${noun[0].toUpperCase()}${noun.slice(1)} name`}
            aria-controls="palette-results"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
          />
          {query && (
            <button type="button" className="sidebar-icon-btn" aria-label="Clear" onClick={() => { setQuery(''); input.current?.focus() }}>
              <XIcon />
            </button>
          )}
        </div>

        <ul className="palette-list" id="palette-results" role="listbox" ref={list}>
          {matches.map((t, i) => (
            <li
              key={t.qualifiedName}
              role="option"
              aria-selected={i === index}
              className={i === index ? 'palette-item active' : 'palette-item'}
              onMouseMove={() => setIndex(i)}
              onClick={() => onOpen(t)}
            >
              <span className={`tree-icon ${kindClass(t.kind)}`}><KindIcon kind={t.kind} /></span>
              <span className="palette-name">
                {t.schema && <span className="palette-schema">{t.schema}.</span>}
                <Highlight text={t.name} query={q} />
              </span>
              {t.kind !== 'table' && <span className="palette-kind">{t.kind}</span>}
              {t.estimatedRows != null && <span className="tree-rows">~{compactCount(t.estimatedRows)}</span>}
            </li>
          ))}
          {matches.length === 0 && !onOpenFile && <li className="palette-empty">{query.trim() ? `No ${noun}s match “${query.trim()}”` : `No ${noun}s`}</li>}
          {onOpenFile && (q || matches.length === 0) && (
            <li className="palette-group" role="presentation">
              Files on {where}
              {search.searching || (search.indexing && q) ? ' · searching…' : ''}
            </li>
          )}
          {found.map((f, j) => {
            const i = matches.length + j
            return (
              <li
                key={f.path}
                role="option"
                aria-selected={i === index}
                className={i === index ? 'palette-item palette-file active' : 'palette-item palette-file'}
                title={f.path}
                onMouseMove={() => setIndex(i)}
                onClick={() => onOpenFile?.(f)}
              >
                <span className="tree-icon"><FileIcon /></span>
                <span className="palette-name">
                  <Highlight text={f.name} query={q} />
                  <span className="palette-folder">{f.folder.length > 60 ? `…${f.folder.slice(-59)}` : f.folder}</span>
                </span>
                <span className="tree-rows">{bytes(f.size)} · {timeAgo(f.modified)}</span>
              </li>
            )
          })}
          {onOpenFile && !q && <li className="palette-empty">Type part of a file’s name to search {where}: CSV, Excel, Parquet, JSON and DuckDB files.</li>}
          {onOpenFile && q && found.length === 0 && !search.searching && !search.indexing && (
            <li className="palette-empty">{search.error || `No ${matches.length ? 'files' : `${noun}s or files`} match “${query.trim()}”`}</li>
          )}
        </ul>
        {onOpenFile && search.indexing && <p className="palette-note" role="status">Listing the data files on {where}: {search.indexed.toLocaleString()} so far. Results come in as they are found.</p>}
        {note && <p className="palette-note" role="status">{note}</p>}

        <div className="palette-footer">
          <span><kbd>↑</kbd> <kbd>↓</kbd> move</span>
          <span><kbd>↵</kbd> open</span>
          <span><kbd>esc</kbd> close</span>
        </div>
      </div>
    </div>
  )
}
