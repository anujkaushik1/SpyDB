import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { MarkService } from '../bindings/github.com/anujkaushik1/SpyDB'
import { MARK_COLOURS, markHex, markText, NO_MARK, type ConnMark, type Marks } from './marks'
import { useDismiss } from './useDismiss'
import { ShieldIcon } from './icons'

// Every server's mark, for every part of the app that shows one, and the
// way to change one. App provides it (useMarksState).
type MarksState = { marks: Marks; setMark: (key: string, mark: ConnMark) => Promise<void>; error: string | null }
const MarksContext = createContext<MarksState>({ marks: {}, setMark: async () => {}, error: null })

export const MarksProvider = MarksContext.Provider
export const useMarks = () => useContext(MarksContext)
export const useMark = (key: string | null | undefined): ConnMark | undefined => {
  const { marks } = useMarks()
  return key ? marks[key] : undefined
}

// The bindings' map, with its optional values dropped.
const clean = (m: Record<string, ConnMark | undefined> | null | undefined): Marks =>
  Object.fromEntries(Object.entries(m ?? {}).filter((e): e is [string, ConnMark] => !!e[1]))

// The marks, read at start and again when the window comes back to the
// front (another SpyDB window may have changed one).
export function useMarksState(): MarksState {
  const [marks, setMarks] = useState<Marks>({})
  const [error, setError] = useState<string | null>(null)
  const read = useCallback(() => {
    MarkService.Marks().then((m) => setMarks(clean(m))).catch(() => {}) // an old Go side: no marks
  }, [])
  useEffect(() => {
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [read])
  const setMark = useCallback(async (key: string, mark: ConnMark) => {
    try {
      setMarks(clean(await MarkService.SetMark(key, mark)))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      throw err
    }
  }, [])
  return { marks, setMark, error }
}

// The colour swatches and the Production switch for one server. Changes
// are kept at once (no Save): a mark belongs to the server, not to a form.
export function MarkPicker({ markKey, compact }: { markKey: string; compact?: boolean }) {
  const { marks, setMark, error } = useMarks()
  const mark = marks[markKey] ?? NO_MARK
  const change = (next: Partial<ConnMark>) => setMark(markKey, { ...mark, ...next }).catch(() => {})
  return (
    <div className={compact ? 'mark-picker compact' : 'mark-picker'}>
      <div className="mark-row">
        <span className="mark-label" id={`mark-colour-${compact ? 'c' : 'f'}`}>Colour</span>
        <div className="mark-swatches" role="radiogroup" aria-labelledby={`mark-colour-${compact ? 'c' : 'f'}`}>
          <button type="button" role="radio" aria-checked={!mark.colour} className={!mark.colour ? 'mark-swatch none on' : 'mark-swatch none'}
                  onClick={() => change({ colour: '' })} title="No colour" aria-label="No colour" />
          {MARK_COLOURS.map((c) => (
            <button key={c.id} type="button" role="radio" aria-checked={mark.colour === c.id} className={mark.colour === c.id ? 'mark-swatch on' : 'mark-swatch'}
                    style={{ ['--swatch' as string]: c.hex }} onClick={() => change({ colour: c.id })} title={c.label} aria-label={c.label} />
          ))}
        </div>
      </div>
      <label className={mark.production ? 'mark-prod on' : 'mark-prod'}>
        <input type="checkbox" checked={mark.production} onChange={(e) => change({ production: e.target.checked })} />
        <span className="mark-switch" aria-hidden="true" />
        <span className="mark-prod-text">
          <span className="mark-prod-title">Production</span>
          <span className="mark-prod-note">A red Production pill next to the server’s name, so you always know where you are.</span>
        </span>
      </label>
      {error && <p className="mark-error" role="alert">{error}</p>}
    </div>
  )
}

// A connected server's mark in its sidebar's footer: a dot in the mark's
// colour (a ring with none) that opens the picker above it.
export function MarkButton({ markKey, label }: { markKey: string; label: string }) {
  const mark = useMark(markKey)
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useDismiss(open, box, () => setOpen(false))
  const hex = markHex(mark)
  return (
    <div className="mark-button-box" ref={box} style={{ display: 'contents' }}>
      <button type="button" className={`sidebar-icon-btn mark-button${hex ? ' marked' : ''}`} aria-haspopup="dialog" aria-expanded={open}
              aria-label={`Mark this server: ${markText(mark)}`} title={`Colour and Production mark for ${label} (${markText(mark)})`}
              style={hex ? { ['--mark' as string]: hex } : undefined} onClick={() => setOpen((o) => !o)}>
        <span className="mark-dot" aria-hidden="true" />
      </button>
      {open && (
        <div className="mark-pop" role="dialog" aria-label={`Mark ${label}`}>
          <p className="mark-pop-title">Mark <b>{label}</b></p>
          <p className="mark-pop-sub">For every database and saved connection on this server.</p>
          <MarkPicker markKey={markKey} compact />
        </div>
      )}
    </div>
  )
}

// A soft "Production" pill with a shield, where a server's name is shown.
// short: the narrow places (the sidebar's strip, the saved list).
export function ProdBadge({ markKey, short }: { markKey: string | null | undefined; short?: boolean }) {
  const mark = useMark(markKey)
  if (!mark?.production) return null
  return <ProdPill short={short} />
}

export function ProdPill({ short }: { short?: boolean }) {
  return (
    <span className={short ? 'prod-badge small' : 'prod-badge'} title="This server is marked Production">
      <ShieldIcon />{short ? 'Prod' : 'Production'}
    </span>
  )
}
