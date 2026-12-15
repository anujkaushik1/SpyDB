import { useEffect, useState, type FormEvent } from 'react'
import { Service as Files, type Opened } from '../../bindings/github.com/anujkaushik1/SpyDB/filesdb'
import Banner, { errorMessage, type Notice } from '../Banner'
import { thisComputer } from './useFileSearch'
import { DatabaseIcon, FilesLogo, FolderOpenIcon, PlusIcon, Spinner } from '../icons'

type Props = {
  hidden: boolean
  desktop: boolean | null // the build has file dialogs (FileService.Desktop); null until known
  path: string | null // a recent file picked in the sidebar: put in the path box
  onOpened: (opened: Opened) => void
  onSearch?: () => void // ⌘P: search this computer's data files
  searchKeys?: string // its keys' label, e.g. "⌘P"
}

// The Files screen before anything is open: open data files (each becomes a
// table of a DuckDB workspace in memory), make or open a DuckDB database, or
// start an empty workspace for SQL alone. A path can be typed too: the
// browser build has no file dialogs.
export default function FilesStart({ hidden, desktop, path, onOpened, onSearch, searchKeys }: Props) {
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  useEffect(() => { if (path !== null) setTyped(path) }, [path])
  if (hidden) return null

  const run = async (what: string, action: () => Promise<Opened | null>) => {
    setBusy(what)
    setNotice(null)
    try {
      const opened = await action()
      if (opened) onOpened(opened)
    } catch (err) {
      setNotice({ tone: 'error', title: 'Couldn’t open it', message: errorMessage(err) })
    } finally {
      setBusy(null)
    }
  }
  const openFiles = () => run('files', async () => {
    const paths = (await Files.ChooseFiles()) ?? []
    return paths.length > 0 ? Files.AddFiles(paths) : null
  })
  const newDatabase = () => run('new', async () => {
    const file = await Files.ChooseNewDatabase('New DuckDB database')
    return file ? { info: await Files.OpenDatabase(file, true), tables: [], notes: [], problems: [] } : null
  })
  const memory = () => run('memory', async () => ({ info: await Files.OpenMemory(), tables: [], notes: [], problems: [] }))
  const openTyped = (e: FormEvent) => {
    e.preventDefault()
    const p = typed.trim().replace(/^"(.*)"$/, '$1') // a path copied from Windows comes in quotes
    if (!p) return setNotice({ tone: 'error', title: 'No file', message: 'Type or paste a file’s full path.' })
    run('path', () => Files.OpenFile(p))
  }
  const noDialogs = desktop === false

  return (
    <div className="card files-start" aria-label="Files">
      <header className="card-header">
        <span className="db-badge db-badge-files"><FilesLogo /></span>
        <div className="card-heading">
          <h1 className="card-title">Open files</h1>
          <p className="card-subtitle">CSV, Excel, Parquet, JSON and DuckDB, with DuckDB’s SQL</p>
        </div>
      </header>
      <div className="files-actions">
        <button type="button" className="files-action" onClick={openFiles} disabled={busy !== null || noDialogs}
                title={noDialogs ? 'The browser build has no file dialogs: type the path below' : 'Choose one or more files'}>
          <span className="files-action-title">{busy === 'files' ? <Spinner /> : <FolderOpenIcon />} Open files…</span>
          <span className="files-action-text">Each file becomes a table you can filter, sort and query. A DuckDB database opens as it is.</span>
        </button>
        <button type="button" className="files-action" onClick={newDatabase} disabled={busy !== null || noDialogs}
                title={noDialogs ? 'The browser build has no file dialogs: type a new path ending in .duckdb below' : 'Make a new DuckDB database file'}>
          <span className="files-action-title">{busy === 'new' ? <Spinner /> : <PlusIcon />} New DuckDB database…</span>
          <span className="files-action-text">A file of your own: tables you make or import stay in it.</span>
        </button>
        <button type="button" className="files-action" onClick={memory} disabled={busy !== null}>
          <span className="files-action-title">{busy === 'memory' ? <Spinner /> : <DatabaseIcon />} Empty workspace</span>
          <span className="files-action-text">DuckDB in memory, for SQL alone. Read any file with read_csv('…') and the like.</span>
        </button>
      </div>
      <p className="files-kinds">
        A file opens as a table you can edit (copied in: a file over 256 MB is read from disk, read-only). The file itself changes only when you save to it, with the Save button at the bottom of the sidebar.
      </p>
      {onSearch && (
        <p className="files-kinds">
          Find a data file anywhere on {thisComputer()}: <button type="button" className="link-btn" onClick={onSearch}>search files</button>
          {searchKeys && <> with <span className="keys"><kbd>{searchKeys}</kbd></span></>}.
        </p>
      )}
      <form className="files-path" onSubmit={openTyped}>
        <label className="label" htmlFor="files-path">Or open a file by its path</label>
        <div className="files-path-row">
          <input id="files-path" className="input" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={busy !== null}
                 placeholder="/path/to/data.csv" spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>{busy === 'path' ? <><Spinner /> Opening…</> : 'Open'}</button>
        </div>
      </form>
      <div className="result-slot" aria-live="polite">{notice && <Banner {...notice} />}</div>
    </div>
  )
}
