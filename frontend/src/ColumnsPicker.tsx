import { useEffect, useRef, useState } from 'react'
import { cleanHidden, columnsLabel, filterColumns, onlyColumn, shownCount, toggleColumn } from './columnsView'
import { ColumnsIcon, KeyIcon, SearchIcon } from './icons'
import { useDismiss } from './useDismiss'

type Column = { name: string; type: string; primaryKey?: boolean }

type Props = {
  columns: Column[]
  hidden: string[]
  onChange: (hidden: string[]) => void
}

// The table tab's Columns button: tick the columns to draw, or "only" to
// draw just one; Show all draws them all again. Hidden columns are only not
// drawn: the rows still carry them, so saves and deletes check whole rows.
export default function ColumnsPicker({ columns, hidden, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  useDismiss(open, root, () => setOpen(false))
  useEffect(() => { if (open) { setQuery(''); input.current?.focus() } }, [open])

  const now = cleanHidden(hidden, columns)
  const shown = shownCount(now, columns)
  const matches = filterColumns(columns, query)
  const some = now.length > 0

  return (
    <div className="columns-picker" ref={root}>
      <button type="button" className={some ? 'btn btn-secondary btn-sm columns-btn on' : 'btn btn-secondary btn-sm columns-btn'}
              aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}
              title="Choose the columns to show">
        <ColumnsIcon /> {columnsLabel(now, columns)}
      </button>
      {open && (
        <div className="columns-menu" role="dialog" aria-label="Columns to show"
             onKeyDown={(e) => {
               // Esc closes the menu; Enter is the menu's own (the filter bar would take it as Apply).
               if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false) }
               else if (e.key === 'Enter') e.stopPropagation()
             }}>
          <div className="field-picker-search">
            <SearchIcon />
            <input ref={input} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search columns" aria-label="Search columns"
                   spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
          </div>
          <div className="columns-menu-bar">
            <span className="columns-count">{shown} of {columns.length} shown</span>
            <button type="button" className="link-btn" disabled={!some} onClick={() => onChange([])}>Show all</button>
          </div>
          <ul className="columns-list">
            {matches.map((c) => {
              const on = !now.includes(c.name)
              const last = on && shown === 1
              return (
                <li key={c.name} className="columns-item">
                  <label title={last ? 'At least one column stays shown' : undefined}>
                    <input type="checkbox" checked={on} disabled={last} onChange={() => onChange(toggleColumn(now, columns, c.name))} />
                    <span className="field-picker-icon">{c.primaryKey && <KeyIcon />}</span>
                    <span className="columns-name">{c.name}</span>
                    <span className="columns-type">{c.type}</span>
                  </label>
                  <button type="button" className="link-btn columns-only" onClick={() => onChange(onlyColumn(columns, c.name))}
                          title={`Show only ${c.name}`}>only</button>
                </li>
              )
            })}
            {matches.length === 0 && <li className="columns-empty">No column matches “{query.trim()}”</li>}
          </ul>
        </div>
      )}
    </div>
  )
}
