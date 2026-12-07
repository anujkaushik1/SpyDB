import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { SearchIcon, XIcon } from './icons'
import { swatch, THEMES, type Theme } from './themes'

type Props = {
  currentId: string
  onPreview: (theme: Theme) => void // the theme under the cursor: shown at once
  onPick: (theme: Theme) => void    // Enter or a click: kept
  onClose: () => void               // Esc or a click outside: the current theme stays
}

// Theme…: type part of a name or its maker, move with ↑ ↓ (the app takes
// the theme at once, to see it), keep it with Enter.
export default function ThemePicker({ currentId, onPreview, onPick, onClose }: Props) {
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const q = query.trim().toLowerCase()
  const matches = THEMES.filter((t) => !q || `${t.name} ${t.source} ${t.kind}`.toLowerCase().includes(q))
  const [index, setIndex] = useState(() => Math.max(0, THEMES.findIndex((t) => t.id === currentId)))

  useEffect(() => { input.current?.focus() }, [])
  // Typing moves to the first match (Enter keeps what you see first); an
  // empty search goes back to the theme in use.
  const typed = useRef(false)
  useEffect(() => {
    if (!typed.current) { typed.current = true; return }
    setIndex(q ? 0 : Math.max(0, THEMES.findIndex((t) => t.id === currentId)))
  }, [q])
  useEffect(() => {
    const theme = matches[index]
    if (theme) onPreview(theme)
    list.current?.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' })
  }, [index, q])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(i + 1, matches.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); if (matches[index]) onPick(matches[index]) }
    else if (e.key === 'Escape') { e.preventDefault(); onClose() }
  }

  // Grouped by maker, in the order listed.
  const items: { theme?: Theme; group?: string; at: number }[] = []
  let lastGroup = ''
  matches.forEach((t, i) => {
    if (t.source !== lastGroup) { items.push({ group: t.source, at: i }); lastGroup = t.source }
    items.push({ theme: t, at: i })
  })

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette theme-picker" role="dialog" aria-label="Theme" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-search">
          <SearchIcon />
          <input ref={input} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKeyDown}
                 placeholder="Theme…" aria-label="Theme name" aria-controls="theme-results"
                 spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
          {query && (
            <button type="button" className="sidebar-icon-btn" aria-label="Clear" onClick={() => { setQuery(''); input.current?.focus() }}><XIcon /></button>
          )}
        </div>
        <ul className="palette-list" id="theme-results" role="listbox" ref={list}>
          {items.map((item) => item.group !== undefined ? (
            <li key={`g-${item.group}`} className="palette-group" role="presentation">{item.group}</li>
          ) : (
            <li key={item.theme!.id} role="option" aria-selected={item.at === index} data-theme-id={item.theme!.id}
                className={item.at === index ? 'palette-item active' : 'palette-item'}
                onMouseMove={() => setIndex(item.at)} onClick={() => onPick(item.theme!)}>
              <span className="theme-swatch" style={{ background: swatch(item.theme!)[0] }} aria-hidden="true">
                {swatch(item.theme!).slice(1).map((color, i) => <i key={i} style={{ background: color }} />)}
              </span>
              <span className="theme-name">{item.theme!.name}</span>
              {item.theme!.id === currentId && <span className="theme-current">current</span>}
              <span className="theme-kind">{item.theme!.kind}</span>
            </li>
          ))}
          {matches.length === 0 && <li className="palette-empty">No theme matches “{query.trim()}”</li>}
        </ul>
        <div className="palette-footer">
          <span>↑ ↓ to see one</span><span>Enter to keep it</span><span>Esc to go back</span><span>{THEMES.length} themes</span>
        </div>
      </div>
    </div>
  )
}
