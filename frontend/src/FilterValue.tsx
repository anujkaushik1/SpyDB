import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import { clearFilterHistory, matchingFilters, recentFilters, type Condition, type RecentFilter } from './filterHistory'
import { LIST_OPERATORS, linesAsList } from './filterList'
import { ClockIcon } from './icons'
import { timeAgo } from './timeAgo'
import { useDismiss } from './useDismiss'

export const FilterWorkspace = createContext('')
export function useFilterScope(schema: string, table: string) {
  return JSON.stringify([useContext(FilterWorkspace), schema, table])
}

type Props = {
  scope: string
  value: string
  operator: string
  operators: { value: string; label: string }[]
  disabled: boolean
  onChange: (value: string) => void
  onPick: (condition: Condition) => void
}

// Enter applies a typed value as before. Only an explicit arrow selection
// or click recalls a condition, leaving it available to edit before Apply.
export default function FilterValue({ scope, value, operator, operators, disabled, onChange, onPick }: Props) {
  const [rows, setRows] = useState<RecentFilter[]>([])
  const [query, setQuery] = useState('')
  const [manual, setManual] = useState(false)
  const [index, setIndex] = useState(-1)
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  const list = LIST_OPERATORS.has(operator)
  const matches = matchingFilters(rows, query)
  const open = manual || matches.length > 0
  const close = () => { setRows([]); setIndex(-1); setManual(false) }
  useDismiss(rows.length > 0 || open, root, close)
  useEffect(close, [scope])
  useEffect(() => {
    if (index >= 0) document.getElementById(id + index)?.scrollIntoView({ block: 'nearest' })
  }, [id, index])

  const show = (text = '') => {
    if (!rows.length) setRows(recentFilters(scope).filter((r) => operators.some((op) => op.value === r.operator)))
    setQuery(text)
    setManual(false)
    setIndex(-1)
  }
  const pick = ({ field, operator, value, type }: RecentFilter) => {
    onPick({ field, operator, value, type })
    close()
  }
  const change = (text: string) => {
    onChange(text)
    show(text)
  }
  return (
    <div ref={root} className="filter-entry" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) close() }}
         onKeyDown={(e) => {
           if (e.nativeEvent.isComposing) { e.stopPropagation(); return }
           if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
             e.preventDefault()
             if (!matches.length) { show(); return }
             setIndex(e.key === 'ArrowDown' ? (index + 1) % matches.length : index <= 0 ? matches.length - 1 : index - 1)
           } else if (e.key === 'Enter' && (e.target === input.current || ((e.target as HTMLElement).classList.contains('filter-clock') && matches[index]))) {
             if (matches[index]) { e.preventDefault(); e.stopPropagation(); pick(matches[index]) }
             else close()
           } else if (e.key === 'Escape' && open) { e.stopPropagation(); close() }
         }}>
      <input ref={input} className="input filter-value" role="combobox" aria-label="Filter value" aria-autocomplete="list"
             aria-expanded={open} aria-controls={open ? id : undefined} aria-activedescendant={matches[index] ? id + index : undefined}
             value={disabled ? '' : value} disabled={disabled}
             placeholder={disabled ? '' : list ? 'Values, separated by commas' : 'Enter value'}
             title={list ? 'Separate the values with commas. Put a value in double quotes when it has a comma in it. Paste a column of values: each line becomes one.' : undefined}
             onFocus={() => show()} onClick={() => { if (!open) show() }}
             onChange={(e) => change(e.target.value)}
             onPaste={(e) => {
               if (!list) return
               const text = e.clipboardData.getData('text/plain')
               const converted = linesAsList(text)
               if (text === converted) return
               e.preventDefault()
               const el = e.currentTarget
               el.setRangeText(converted, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, 'end')
               change(el.value)
             }}
             spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
      <button type="button" className="sidebar-icon-btn filter-clock" aria-label="Recent filters" title="Recent filters"
              aria-expanded={open} onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                if (open) { close(); return }
                if (disabled) e.currentTarget.focus()
                else input.current?.focus()
                show()
                setManual(true)
              }}><ClockIcon /></button>
      {open && (
        <div className="field-picker-menu filter-history" onMouseDown={(e) => e.preventDefault()}>
          {matches.length > 0 && <div className="filter-history-head">Recent filters
            <button type="button" className="link-btn" onClick={() => { clearFilterHistory(scope); close() }}>Clear history</button>
          </div>}
          <ul className="field-picker-list" id={id} role="listbox" aria-label="Recent filters">
            {!matches.length && <li className="field-picker-empty">Apply a filter to see it here.</li>}
            {matches.map((r, i) => {
              const op = operators.find((o) => o.value === r.operator)?.label
              const label = [r.field, op, r.value].join(' ').trimEnd()
              return (
                <li key={i} id={id + i} role="option" aria-selected={index === i} title={label}
                    className={`field-picker-item${index === i ? ' active' : ''}`}
                    onClick={() => pick(r)}>
                  <span className="field-picker-name">{r.field} <span className="filter-op">{op}</span> {r.value}</span>
                  <span className="field-picker-note">{timeAgo(r.at)}</span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
