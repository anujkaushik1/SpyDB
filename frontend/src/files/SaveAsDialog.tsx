import { useEffect, useState, type FormEvent } from 'react'
import { errorMessage } from '../Banner'
import { Spinner } from '../icons'

type Props = {
  onSave: (path: string) => Promise<void>
  onClose: () => void
}

// Save as DuckDB database… in the browser build, which has no Save dialog:
// the new file's path, typed in. (The desktop app shows the system's dialog.)
export default function SaveAsDialog({ onSave, onClose }: Props) {
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Esc closes it wherever the focus is (a button turned off while busy drops it to the page).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const p = path.trim().replace(/^"(.*)"$/, '$1')
    if (!p) return setError('Type the new file’s full path, e.g. /Users/me/work.duckdb.')
    setBusy(true)
    setError(null)
    try {
      await onSave(p)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }
  return (
    <div className="palette-backdrop centered" onMouseDown={onClose}>
      <form className="save-query" role="dialog" aria-label="Save as DuckDB database" onSubmit={submit}
            onMouseDown={(e) => e.stopPropagation()}
>
        <p className="save-query-title">Save as DuckDB database</p>
        <p className="save-query-note">Every table and file of this workspace goes into a new DuckDB file, which then opens in its place. SpyDB never overwrites a file.</p>
        <input className="input" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/path/to/work.duckdb" aria-label="New database file"
               autoFocus spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" disabled={busy} />
        {error && <p className="save-query-error" role="alert">{error}</p>}
        <div className="save-query-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>{busy ? <><Spinner /> Saving…</> : 'Save'}</button>
        </div>
      </form>
    </div>
  )
}
