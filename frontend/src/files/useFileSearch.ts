import { useEffect, useState } from 'react'
import { Service as Files, type FoundFile } from '../../bindings/github.com/anujkaushik1/SpyDB/filesdb'
export { thisComputer } from '../platform'

export type FileSearchState = {
  files: FoundFile[]
  searching: boolean // a search for the query is running
  indexing: boolean // Linux and Windows: the index is still being built, so more may come
  indexed: number
  error: string
}

const empty: FileSearchState = { files: [], searching: false, indexing: false, indexed: 0, error: '' }

// Files on this computer whose path holds every word of query (Go's
// SearchFiles): asked 150 ms after the last key, again each second while
// the index is still being built. An answer to an old query is dropped.
export function useFileSearch(query: string, enabled: boolean): FileSearchState {
  const [state, setState] = useState<FileSearchState>(empty)
  const q = query.trim()
  useEffect(() => {
    if (!enabled || !q) {
      setState((s) => (s.files.length === 0 && !s.searching && !s.error ? s : { ...empty, indexing: s.indexing, indexed: s.indexed }))
      return
    }
    let stale = false
    let timer = 0
    const ask = async () => {
      try {
        const r = await Files.SearchFiles(q)
        if (stale) return
        setState({ files: r.files ?? [], searching: false, indexing: r.indexing, indexed: r.indexed, error: '' })
        if (r.indexing) timer = window.setTimeout(ask, 1000)
      } catch (err) {
        if (!stale) setState({ ...empty, error: err instanceof Error ? err.message : String(err) })
      }
    }
    setState((s) => ({ ...s, searching: true }))
    timer = window.setTimeout(ask, 150)
    return () => { stale = true; window.clearTimeout(timer) }
  }, [q, enabled])
  return state
}
