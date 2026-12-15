import { matches } from './shortcuts'
// The File actions (the rail's More menu, the macOS File menu, and their
// keys): New window, Import SQL file…, Copy connection string (see
// connectionString.ts). The rules here have no React or Wails imports, so
// the unit tests can load them.
import type { Tab } from './TabBar'
import { NOT_CONNECTED } from './connectionString'

export type FileAction = 'new-window' | 'import-sql' | 'copy-connection' | 'copy-connection-password'

type Keys = { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }

// The File action a key press asks for, or null: ⌘⇧N / Ctrl+Shift+N for a
// new window, ⌘O / Ctrl+O to import a SQL file. ⌘N, ⌘⇧O and keys with
// Alt are left alone.
export function fileShortcut(e: Keys, keys?: { newWindow: string; importSql: string; mac: boolean }): FileAction | null {
  if (keys) {
    if (matches(e, keys.newWindow, keys.mac)) return 'new-window'
    if (matches(e, keys.importSql, keys.mac)) return 'import-sql'
    return null
  }
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return null
  const key = e.key.toLowerCase()
  if (key === 'n' && e.shiftKey) return 'new-window'
  if (key === 'o' && !e.shiftKey) return 'import-sql'
  return null
}

// A key's label in the menu: "⇧⌘N" on macOS (Apple's order), "Ctrl+Shift+N" elsewhere.
export function shortcutLabel(key: string, shift: boolean, mac: boolean): string {
  if (mac) return `${shift ? '⇧' : ''}⌘${key}`
  return `Ctrl+${shift ? 'Shift+' : ''}${key}`
}

// The engine on screen with its connection, or null on a connect screen.
export type ShownEngine = 'postgres' | 'clickhouse' | 'duckdb' | 'dynamo' | null

export type SqlFile = { name: string; text: string }

// The tab that a SQL file opens in, for the engine on screen: a SQL query
// tab (Postgres, ClickHouse) or a PartiQL tab (DynamoDB), named after the
// file, with its text. With no connection on screen: an error to show.
export function sqlFileTab(shown: ShownEngine, workspace: string | null, id: string, file: SqlFile): Tab | { error: string } {
  if (!shown || !workspace) return { error: NOT_CONNECTED }
  if (shown === 'dynamo') return { id, workspace, kind: 'dynamo-query', title: file.name, initialStatement: file.text }
  return { id, workspace, kind: 'query', engine: shown, title: file.name, initialSql: file.text }
}

// The largest SQL file that Import SQL file… opens (20 MB), as in Go (file.go).
export const MAX_SQL_FILE = 20 * 1024 * 1024

export const tooLargeMessage = (name: string) => `${name} is larger than 20 MB: open it in an editor instead.`
export const notUtf8Message = (name: string) => `${name} is not UTF-8 text: save it as UTF-8, then import it again.`

// The part of a browser File that readSqlFile uses.
type PickedFile = { name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }

// Reads a SQL file that the page's own file input picked (the server
// build has no native dialog), with the same rules as Go's readSQLFile:
// over 20 MB is refused before it is read; text that is not UTF-8 is
// refused; a UTF-8 byte order mark at the start is removed. (File.text()
// would put U+FFFD in place of bytes that are not UTF-8, so the bytes go
// through a strict decoder.) Throws an Error with the message to show.
export async function readSqlFile(file: PickedFile): Promise<SqlFile> {
  if (file.size > MAX_SQL_FILE) throw new Error(tooLargeMessage(file.name))
  const bytes = await file.arrayBuffer()
  if (bytes.byteLength > MAX_SQL_FILE) throw new Error(tooLargeMessage(file.name))
  try {
    // fatal: refuse bytes that are not UTF-8. ignoreBOM false: remove a BOM at the start.
    return { name: file.name, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes) }
  } catch {
    throw new Error(notUtf8Message(file.name))
  }
}

// One press of ⌘O can come twice on macOS: from the page's key handler and
// from the menu bar. The second one within `ms` of the first, for the same
// action, is the same press.
export function isRepeat(last: { action: FileAction; at: number } | null, action: FileAction, now: number, ms = 400): boolean {
  return !!last && last.action === action && now - last.at < ms
}
