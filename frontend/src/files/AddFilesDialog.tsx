import { useEffect, useState, type FormEvent } from 'react'
import { Service as Files, type Opened } from '../../bindings/github.com/anujkaushik1/SpyDB/filesdb'
import { errorMessage } from '../Banner'
import { Spinner } from '../icons'

type Props = {
  desktop: boolean | null // the build has file dialogs
  onAdded: (opened: Opened) => void
  onClose: () => void
}

// Adds files to the open workspace: chosen in the system's dialog, or by a
// path typed in (the browser build has no dialogs).
export default function AddFilesDialog({ desktop, onAdded, onClose }: Props) {
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Esc closes it wherever the focus is (a button turned off while busy drops it to the page).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const done = async (action: () => Promise<Opened | null>) => {
    setBusy(true)
    setError(null)
    try {
      const opened = await action()
      if (opened) onAdded(opened)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const choose = () => done(async () => {
    const paths = (await Files.ChooseFiles()) ?? []
    return paths.length > 0 ? Files.AddFiles(paths) : null
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = path.trim().replace(/^"(.*)"$/, '$1')
    if (!p) return setError('Type or paste a file’s full path.')
    done(() => Files.OpenFile(p))
  }
  return (
    <div className="palette-backdrop centered" onMouseDown={onClose}>
      <form className="save-query" role="dialog" aria-label="Add files" onSubmit={submit}
            onMouseDown={(e) => e.stopPropagation()}
>
        <p className="save-query-title">Add files to this workspace</p>
        <p className="save-query-note">CSV, TSV, Excel, Parquet or JSON. Each becomes a table of the workspace; a DuckDB database opens in place of this workspace.</p>
        {desktop !== false && (
          <button type="button" className="btn btn-secondary" onClick={choose} disabled={busy}>Choose files…</button>
        )}
        <input className="input" value={path} onChange={(e) => setPath(e.target.value)} placeholder="Or a file’s full path" aria-label="File path"
               autoFocus={desktop === false} spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" disabled={busy} />
        {error && <p className="save-query-error" role="alert">{error}</p>}
        <div className="save-query-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>{busy ? <><Spinner /> Adding…</> : 'Add'}</button>
        </div>
      </form>
    </div>
  )
}
