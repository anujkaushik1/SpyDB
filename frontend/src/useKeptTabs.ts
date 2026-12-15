import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { SessionService } from '../bindings/github.com/anujkaushik1/SpyDB'
import type { DBConfig, TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import type { HistoryEngine } from './history'
import { fromStored, highestNumber, storedTables, toStored, type StoredTable, type TabState } from './session'
import type { SqlEngine } from './sqlApi'
import type { Tab } from './TabBar'

// A connection as App hands it over when it connects: its workspace (the
// tabs' group), its key on disk (history.ts connectionKey), and how to find
// the tables that are there now.
export type KeptConnection = {
  workspace: string
  key: string
  label: string // as the History panel names it
  engine: SqlEngine | 'dynamo'
  tables: () => Promise<TableInfo[]> // the connection's tables, as its sidebar lists them
  probe?: (table: StoredTable) => Promise<TableInfo | null> // a table the list doesn't have (a partition): is it there?
  config?: DBConfig // for a Connections tab (Postgres)
}

type Args = {
  tabs: Tab[]
  setTabs: Dispatch<SetStateAction<Tab[]>>
  activeTabs: Record<string, string>
  setActiveTabs: Dispatch<SetStateAction<Record<string, string>>>
  tabState: MutableRefObject<Record<string, TabState>>
  queryNumber: MutableRefObject<number> // Query 1, Query 2, …: a new tab's number
  seq: MutableRefObject<number> // for a duplicate's or compare tab's id
  presetSeq: MutableRefObject<number> // for a table tab's filter preset
}

type Kept = {
  connection: KeptConnection
  ready: boolean // its tabs as they come back (or none): from now on changes are written
  saved: string // the stored form last written (JSON), so an unchanged one isn't written again
  attempt: number
}

const SAVE_AFTER_MS = 500

// Each connection's open tabs, kept on disk (session.ts, Go's
// SessionService): written half a second after a change, and at once when
// the window closes. When a connection connects with no tabs open in this
// window, its kept tabs come back, the active one active; a table gone since
// is left out, and `leftOut` names it for a note. The connections open at a
// quit open again at the start (App.tsx, reopen/), and their tabs with them.
export function useKeptTabs(args: Args) {
  const latest = useRef(args)
  latest.current = args
  const kept = useRef(new Map<string, Kept>())
  const timer = useRef<number | undefined>(undefined)
  const [leftOut, setLeftOut] = useState<Record<string, string[]>>({}) // workspace → tables left out

  const flush = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = undefined
    const { tabs, activeTabs, tabState } = latest.current
    for (const [workspace, k] of kept.current) {
      if (!k.ready) continue
      const stored = toStored(tabs.filter((t) => t.workspace === workspace), activeTabs[workspace] ?? '', tabState.current)
      const text = JSON.stringify(stored)
      if (text === k.saved) continue
      k.saved = text
      SessionService.SaveSession(k.connection.key, { tabs: stored.tabs, active: stored.active, savedAt: 0 })
        .catch(() => { k.saved = '' }) // written again with the next change
    }
  }, [])
  const schedule = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, SAVE_AFTER_MS)
  }, [flush])

  useEffect(schedule, [args.tabs, args.activeTabs, schedule])
  // The window closes (or reloads): write the changes not yet written, at once.
  useEffect(() => {
    window.addEventListener('beforeunload', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('beforeunload', flush)
      window.removeEventListener('pagehide', flush)
    }
  }, [flush])

  // A connection connected (or switched to): bring its kept tabs back when
  // none of its tabs are open in this window.
  const connected = useCallback(async (connection: KeptConnection) => {
    const { workspace } = connection
    let k = kept.current.get(workspace)
    if (!k) {
      k = { connection, ready: false, saved: '', attempt: 0 }
      kept.current.set(workspace, k)
    }
    k.connection = connection
    if (latest.current.tabs.some((t) => t.workspace === workspace)) {
      k.ready = true
      return
    }
    const attempt = ++k.attempt
    k.ready = false
    const nothing = JSON.stringify(toStored([], '', {}))
    let saved = nothing // what is on disk, as far as a change goes
    try {
      const session = await SessionService.Session(connection.key)
      const raw = { tabs: session.tabs ?? [], active: session.active }
      if (attempt !== k.attempt || raw.tabs.length === 0) return
      // The tables the tabs show: the connection's list, and a look for each one it doesn't have.
      const wanted = storedTables(raw)
      const found = new Map<string, TableInfo>()
      const id = (t: StoredTable) => `${t.schema}\u0000${t.name}`
      if (wanted.length > 0) {
        for (const t of await connection.tables()) found.set(id(t), t)
        for (const t of wanted) {
          if (found.has(id(t)) || !connection.probe) continue
          const there = await connection.probe(t).catch(() => null)
          if (there) found.set(id(t), there)
        }
      }
      if (attempt !== k.attempt) return
      const { queryNumber, seq, presetSeq } = latest.current
      const restored = fromStored(raw, {
        workspace, engine: connection.engine, config: connection.config,
        findTable: (t) => found.get(id(t)) ?? null,
        nextQueryId: () => `query-${++queryNumber.current}`,
        nextSeq: () => ++seq.current,
        nextPresetSeq: () => ++presetSeq.current,
      })
      queryNumber.current = Math.max(queryNumber.current, highestNumber(restored.tabs))
      Object.assign(latest.current.tabState.current, restored.state)
      const emptyBefore = !latest.current.tabs.some((t) => t.workspace === workspace)
      // Before any tab opened meanwhile; one open already (the same table) stays as it is.
      latest.current.setTabs((current) => {
        const ids = new Set(current.map((t) => t.id))
        const mine = current.filter((t) => t.workspace === workspace)
        return [...current.filter((t) => t.workspace !== workspace), ...restored.tabs.filter((t) => !ids.has(t.id)), ...mine]
      })
      if (emptyBefore && restored.activeId) latest.current.setActiveTabs((current) => ({ ...current, [workspace]: restored.activeId }))
      setLeftOut((current) => ({ ...current, [workspace]: restored.leftOut }))
      saved = '' // write the tabs as they came back (without those left out)
    } catch {
      // Couldn't read them back: nothing changes, and the kept tabs stay on disk until the next change.
    } finally {
      if (attempt === k.attempt) {
        k.saved = saved
        k.ready = true
        schedule()
      }
    }
  }, [schedule])

  const connectionOf = useCallback((workspace: string): { key: string; label: string; engine: HistoryEngine } | null => {
    const c = kept.current.get(workspace)?.connection
    return c ? { key: c.key, label: c.label, engine: c.engine } : null
  }, [])
  const dismissLeftOut = useCallback((workspace: string) => setLeftOut((current) => ({ ...current, [workspace]: [] })), [])

  return { connected, schedule, connectionOf, leftOut, dismissLeftOut }
}
