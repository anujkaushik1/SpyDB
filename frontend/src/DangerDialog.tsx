import { useEffect, useId, useState } from 'react'
import { AlertIcon, Spinner } from './icons'
import { ProdPill } from './MarkPicker'
import { dangerReason, dangerTitle, nameToType, typedMatches, type CountLike, type Danger } from './dangerous'
import type { SqlApi } from './sqlApi'

type Props = {
  api: SqlApi
  dangers: Danger[] // from findDangers: at least one
  production: boolean // the connection is marked Production: type the name to run
  onRun: () => void
  onCancel: () => void
}

const VERB = { update: 'UPDATE', delete: 'DELETE', truncate: 'TRUNCATE', drop: 'DROP' } as const

// Asks before a dangerous query runs, the row count first ("This changes all
// 2,40,000 rows"). Cancel has the focus, so Enter and Esc both keep the data
// as it is; on Production the table's name must be typed first.
export default function DangerDialog({ api, dangers, production, onRun, onCancel }: Props) {
  const [counts, setCounts] = useState<(CountLike | undefined)[] | null>(null)
  const [typed, setTyped] = useState('')
  const titleId = useId()

  // Count each table's rows (Go stops a count after a few seconds and gives
  // the estimate). A failed count leaves the title without a number.
  useEffect(() => {
    let live = true
    const asked = dangers.filter((d) => d.counts)
    if (asked.length === 0) { setCounts(dangers.map(() => undefined)); return }
    api.countRows(asked.map((d) => ({ written: d.written, schema: d.schema, name: d.name })))
      .then((got) => {
        if (!live) return
        let k = 0
        setCounts(dangers.map((d) => (d.counts ? got[k++] : undefined)))
      })
      .catch(() => { if (live) setCounts(dangers.map(() => undefined)) })
    return () => { live = false }
  }, [api, dangers])

  const counting = counts === null
  const target = dangers[0]
  const unlocked = !production || typedMatches(typed, target)
  // Red only for a wrong letter, not for a name still half typed.
  const wrong = typed.trim() !== '' && !unlocked && ![target.name, target.written, `${target.schema}.${target.name}`]
    .some((n) => n.toLowerCase().startsWith(typed.trim().toLowerCase()))
  const single = dangers.length === 1
  const count = counts?.[0]
  const estimated = counts?.some((c, i) => dangers[i].counts && c?.found && !c.exact)
  const missing = single && target.counts && count && !count.found

  const run = () => { if (unlocked) onRun() }

  const rowsText = (i: number) => {
    const d = dangers[i]
    if (!d.counts) return d.object
    const c = counts?.[i]
    if (counting) return '…'
    if (!c?.found || c.rows < 0) return '—'
    return `${c.exact ? '' : '~'}${c.rows.toLocaleString()} ${c.rows === 1 ? 'row' : 'rows'}`
  }

  return (
    <div className="palette-backdrop centered" onMouseDown={onCancel}>
      <div className="save-query danger-check" role="alertdialog" aria-labelledby={titleId} aria-modal="true"
           onMouseDown={(e) => e.stopPropagation()}
           onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel() } }}>
        <div className="danger-head">
          <span className="danger-icon" aria-hidden="true"><AlertIcon /></span>
          <div className="danger-head-text">
            <p className="danger-title" id={titleId}>
              {dangerTitle(dangers, counts)}
              {counting && <span className="danger-counting"><Spinner /> Counting rows…</span>}
            </p>
            <p className="danger-reason">
              {single ? dangerReason(target) : 'Each statement below changes a whole table.'}
              {missing && ` SpyDB can’t find ${target.written}, so there is no count.`}
              {estimated && ' The count is an estimate: too many rows to count in a few seconds.'}
            </p>
          </div>
        </div>

        {single ? (
          <pre className="danger-sql">{target.statement}</pre>
        ) : (
          <ul className="danger-list">
            {dangers.map((d, i) => (
              <li key={i}>
                <span className="danger-verb">{VERB[d.kind]}</span>
                <span className="danger-name" title={d.written}>{d.written}</span>
                <span className="danger-rows">{rowsText(i)}</span>
              </li>
            ))}
          </ul>
        )}

        {production && (
          <div className="danger-type">
            <label className="danger-type-label" htmlFor={`${titleId}-type`}>
              <ProdPill short /> Type <code>{nameToType(dangers)}</code> to run it
            </label>
            <input id={`${titleId}-type`} className="save-query-input danger-type-input" value={typed} autoFocus
                   spellCheck={false} autoComplete="off" autoCapitalize="off" aria-invalid={wrong}
                   placeholder={nameToType(dangers)}
                   onChange={(e) => setTyped(e.target.value)}
                   onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); run() } }} />
          </div>
        )}

        <div className="save-query-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel} autoFocus={!production}>Cancel</button>
          <button type="button" className="btn btn-danger btn-sm danger-run" onClick={run} disabled={!unlocked}
                  title={unlocked ? undefined : `Type ${nameToType(dangers)} first`}>
            Run anyway
          </button>
        </div>
      </div>
    </div>
  )
}
