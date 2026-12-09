import { createContext } from 'react'
import type { RunRecord } from './history'

// How an editor records a run in the query history: App gives each tab the
// recorder of its own connection (null: the run isn't kept). Only the
// editors use it (SqlEditor, the PartiQL editor): SpyDB's own reads never do.
export const HistoryContext = createContext<((run: RunRecord) => void) | null>(null)
