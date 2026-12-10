import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { SchemaInfo, TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { SearchIcon, XIcon } from './icons'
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
}

// ⌘P / Ctrl+P: type part of a table name, pick with ↑ ↓, open with Enter.
export default function TablePalette({ schemas, onOpen, onClose, firstSchema, note, noun = 'table' }: Props) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)

  const q = query.trim().toLowerCase()
  const matches = rank(schemas.flatMap((s) => s.tables ?? []), q, firstSchema).slice(0, MAX_RESULTS)

  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => setIndex(0), [q])
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIndex((i) => Math.min(i + 1, matches.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIndex((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (matches[index]) onOpen(matches[index])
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
            placeholder={`Go to ${noun}…`}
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
          {matches.length === 0 && <li className="palette-empty">{query.trim() ? `No ${noun}s match “${query.trim()}”` : `No ${noun}s`}</li>}
        </ul>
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
