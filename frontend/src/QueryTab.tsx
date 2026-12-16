import { useEffect, useState } from 'react'
import Banner, { errorMessage } from './Banner'
import Playground, { Shortcuts } from './Playground'
import SaveQueryDialog from './SaveQueryDialog'
import SqlEditor from './SqlEditor'
import { modKey } from './platform'
import { suggestName } from './savedQueries'
import type { SqlApi } from './sqlApi'

type Props = {
  api: SqlApi // the engine the SQL runs on (Postgres or ClickHouse)
  tabId: string
  title: string // the tab's title; the Save dialog falls back to it for a name
  initialSql: string // '' for a new tab, the saved SQL when opened from Saved queries
  linked: boolean // the tab belongs to a saved query, so Save updates it
  database: string // the label a newly saved query gets
  active: boolean // this tab is showing (focus the editor)
  onSchemaChange: () => void
  onDirtyChange: (dirty: boolean) => void
  onSaveQuery: (sql: string, name: string | null) => Promise<void> // name null: update the linked query
  onSqlChange?: (sql: string) => void // the editor's text as typed, for Duplicate
  onSend?: (sql: string, selection: string) => void // Send to SpyDB nearby (nearby/)
  production?: boolean // the connection is marked Production (a dangerous query asks for the table's name)
}

// What the results area lists before anything has run.
const SHORTCUTS: [string, string[]][] = [
  ['Run (the selection, if any)', [modKey(), '↵']],
  ['Run the statement at the cursor', [modKey(), '⇧', '↵']],
  ['Save query', [modKey(), 'S']],
  ['Autocomplete', ['Ctrl', 'Space']],
  ['Comment / uncomment lines', [modKey(), '/']],
  ['Find & replace', [modKey(), 'F']],
  ['New query tab', [modKey(), 'T']],
  ['Go to table', [modKey(), 'P']],
]

// A Ctrl+T / ⌘T tab, a SQL playground: the editor on top, results below, and
// a divider between them to drag. Results that come straight from one table
// (with its primary key) can be edited in place. Save keeps the SQL as a
// saved query: the first time it asks for a name.
export default function QueryTab({ api, tabId, title, initialSql, linked, database, active, onSchemaChange, onDirtyChange, onSaveQuery, onSqlChange, onSend, production }: Props) {
  const [dialogSql, setDialogSql] = useState<string | null>(null) // asking for a name
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)

  useEffect(() => {
    if (saveState !== 'saved') return
    const timer = setTimeout(() => setSaveState('idle'), 1500)
    return () => clearTimeout(timer)
  }, [saveState])

  const save = async (sql: string) => {
    setSaveError(null)
    if (!linked) {
      setDialogSql(sql)
      return
    }
    setSaveState('saving')
    try {
      await onSaveQuery(sql, null)
      setSaveState('saved')
    } catch (err) {
      setSaveState('idle')
      setSaveError(errorMessage(err))
    }
  }

  return (
    <>
      <SqlEditor
        api={api}
        tabId={tabId}
        initialSql={initialSql}
        active={active}
        leading={null}
        onSchemaChange={onSchemaChange}
        onRan={() => {}}
        onDirtyChange={onDirtyChange}
        onSqlChange={onSqlChange}
        onSave={save}
        saveState={saveState}
        onSend={onSend}
        production={production}
        layout="playground"
      >
        {(sql) => (
          <Playground editor={sql.editor} results={<>
            {saveError && <div className="save-query-banner"><Banner tone="error" title="Couldn’t save the query" message={saveError} /></div>}
            {sql.notice}
            {sql.results ?? <Shortcuts list={SHORTCUTS} />}
          </>} />
        )}
      </SqlEditor>
      {dialogSql !== null && (
        <SaveQueryDialog
          initialName={suggestName(dialogSql, title)}
          database={database}
          onSave={async (name) => {
            await onSaveQuery(dialogSql, name)
            setDialogSql(null)
            setSaveState('saved')
          }}
          onClose={() => setDialogSql(null)}
        />
      )}
    </>
  )
}
