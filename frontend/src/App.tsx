import { Events } from '@wailsio/runtime'
import { FileService, ShortcutService, ThemeService } from '../bindings/github.com/anujkaushik1/SpyDB'
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { DBService, type ConnectionInfo, type ConnectionLists, type SavedConnection, type SavedQuery, type SchemaInfo, type TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { Service as Dynamo, type AWSIdentity, type AWSProfile, type Connection as DynamoConnection, type SavedKeys, type TableSummary } from '../bindings/github.com/anujkaushik1/SpyDB/dynamo'
import { Service as ClickHouse, type ConnectionInfo as ClickHouseConnection, type ConnectionLists as ClickHouseLists, type SavedConnection as ClickHouseSaved } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import { Service as Files, type ConnectionInfo as FilesConnection, type Opened as FilesOpened, type RecentFile, type TableRef as FileTableRef } from '../bindings/github.com/anujkaushik1/SpyDB/filesdb'
import FilesStart from './files/FilesStart'
import AddFilesDialog from './files/AddFilesDialog'
import SaveAsDialog from './files/SaveAsDialog'
import { Service as Mongo, type CollectionInfo, type ConnectionInfo as MongoConnectionInfo, type ConnectionLists as MongoConnectionLists, type Filter as MongoFilter, type SavedConnection as MongoSavedConnection } from '../bindings/github.com/anujkaushik1/SpyDB/mongodb'
import { errorMessage } from './Banner'
import ClickHouseConnectionForm, { type ClickHouseFormRequest } from './ClickHouseConnectionForm'
import { DEFAULT_CONFIG as CLICKHOUSE_DEFAULTS } from './clickhouseForm'
import ConfirmDialog from './ConfirmDialog'
import ContextMenu, { type MenuItem } from './ContextMenu'
import { copyText } from './clipboard'
import { connectionString, copyState, NO_PASSWORD, NOT_CONNECTED, type CopyTarget } from './connectionString'
import { fileShortcut, isRepeat, readSqlFile, sqlFileTab, type FileAction, type ShownEngine, type SqlFile } from './fileActions'
import ConnectionForm, { type FormRequest } from './ConnectionForm'
import ConnectionsSidebar, { ENGINES, type Engine } from './ConnectionsSidebar'
import DynamoSidebar from './dynamo/DynamoSidebar'
import DynamoQueryTab from './dynamo/DynamoQueryTab'
import DynamoTableTab from './dynamo/DynamoTableTab'
import DynamoSignIn, { type ProfilePick } from './dynamo/DynamoSignIn'
import DatabasePicker from './DatabasePicker'
import MongoCollectionTab from './mongo/MongoCollectionTab'
import MongoConnectForm, { type MongoFormRequest } from './mongo/MongoConnectForm'
import MongoQueryTab from './mongo/MongoQueryTab'
import MongoSidebar from './mongo/MongoSidebar'
import { Service as Redis, type ConnectionInfo as RedisConnectionInfo, type ConnectionLists as RedisConnectionLists, type SavedConnection as RedisSavedConnection } from '../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import RedisConnectForm, { type RedisFormRequest } from './redis/RedisConnectForm'
import { RedisMain, RedisSidebar, useRedisWorkspace } from './redis/RedisWorkspace'
import { mongoWorkspace } from './mongo/mongoConnection'
import { collectionTabId, otherDatabases, paletteGroups, paletteNote, type DatabaseCollectionsLike } from './mongo/collectionPalette'
import { collectionRef } from './mongo/shellText'
import ImportDialog from './ImportDialog'
import CreateTableDialog from './CreateTableDialog'
import QueryTab from './QueryTab'
import SavedQueriesPanel from './SavedQueriesPanel'
import SchemaSidebar from './SchemaSidebar'
import ServerConnectionsPanel from './ServerConnectionsPanel'
import TabBar, { type Tab } from './TabBar'
import TablePalette from './TablePalette'
import MonitorTab from './MonitorTab'
import DiagramTab from './diagram/DiagramTab'
import KeyboardShortcutsDialog from './KeyboardShortcutsDialog'
import { ShortcutsContext } from './shortcutsContext'
import { changes, DEFAULTS, label as keyLabel, matches, merged, type Bindings } from './shortcuts'
import ThemePicker from './ThemePicker'
import { applyTheme, DEFAULT_THEME, themeById } from './themes'
import TableTab, { type FollowTarget } from './TableTab'
import CompareTab from './CompareTab'
import { compareTitle, withSide, type Side } from './compare'
import TableDetails, { type DetailsTarget } from './TableDetails'
import { targetKey } from './connectionSearch'
import { CodeIcon, MoreIcon, PaletteIcon, SaveIcon, TableIcon } from './icons'
import { isMac, isWindows } from './platform'
import { upsertQuery } from './savedQueries'
import { activeAfterClose, tabsToClose, type CloseCommand } from './tabActions'
import { apiFor, clickhouseApi, duckdbApi, onDuckDBSaved, type SqlEngine } from './sqlApi'
import { resultExport, type ResultExport, type ResultFormat } from './resultExports'
import { completionSchema, type CompletionSchema } from './sqlCompletion'
import { SqlSchemaContext } from './sqlSchema'
// The query history and the tabs kept for the next start.
import { HistoryService, SessionService, type HistoryEntry } from '../bindings/github.com/anujkaushik1/SpyDB'
import HistoryPanel from './HistoryPanel'
import { FilterWorkspace } from './FilterValue'
import { HistoryContext } from './historyContext'
import { connectionKey, connectionLabel, duckdbTarget, dynamoTarget, type ConnectionTarget, type HistoryEngine, type RunRecord } from './history'
import { diagramTitle, type StoredTable, type TabState } from './session'
import { postgresApi } from './sqlApi'
import { useKeptTabs } from './useKeptTabs'
import { ClockIcon, XIcon } from './icons'
import FindValueDialog from './FindValueDialog'
import { markHex, markKeys, sshHostOf } from './marks'
import { withPgSecurity } from './connectionSecurity'
import { MarksProvider, ProdPill, useMarksState } from './MarkPicker'
import { ShieldIcon } from './icons'
import { NearbyProvider, useNearbyState } from './nearby/useNearby'
import { NearbyButton } from './nearby/NearbyPanel'
import SendDialog from './nearby/SendDialog'
import NearbyCorner from './nearby/NearbyCorner'
import Tooltips from './Tooltips'
import { firstName } from './nearby/nearby'
import type { Offer } from '../bindings/github.com/anujkaushik1/SpyDB/share'
import { dynamoFilter, sqlFilter, type FindEngine, type Hit, type Outcome } from './valueSearch'

// The start's reopening of the connections runs once, not again when React
// runs the effects a second time (development).
let reopenStarted = false

// A query result's edits, to save to a file of their own.
type QueryFileAsk = { conn: number; schema: string; table: string; query: string; initial: string }

function App() {
  // The open connection, or null when disconnected.
  const [connection, setConnection] = useState<ConnectionInfo | null>(null)
  const [disconnecting, setDisconnecting] = useState(false)
  // Schemas and tables, shared by the sidebar and the ⌘P / Ctrl+P switcher.
  const [schemas, setSchemas] = useState<SchemaInfo[] | null>(null)
  const [schemasLoading, setSchemasLoading] = useState(false)
  const [schemasError, setSchemasError] = useState<string | null>(null)
  // Tables and columns for the SQL editors' autocomplete; loads with the sidebar.
  const [completion, setCompletion] = useState<CompletionSchema | undefined>(undefined)
  // Open tabs of every connection used this session. Each connection (server,
  // login, database) is a workspace: switching away hides its tabs, switching
  // back shows them as they were (SQL, results, filters, unsaved edits).
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeTabs, setActiveTabs] = useState<Record<string, string>>({}) // workspace → tab id
  const [paletteOpen, setPaletteOpen] = useState(false)
  // Which database the window shows: its connect screen, or its tables once
  // connected. Each keeps its own connection while another is shown, so
  // switching back finds it (and its tabs) as it was.
  const [engine, setEngine] = useState<Engine>('postgres')
  // The theme (its id); the rail's last button picks one. It is kept in a
  // file in SpyDB's settings folder (ThemeService), so SpyDB opens with it
  // next time. The web view's storage is a fast first guess for the first
  // paint; the file, read once at the start, has the last word, unless a
  // theme was picked before it answered.
  const [theme, setTheme] = useState<string>(readTheme)
  const [themePickerOpen, setThemePickerOpen] = useState(false)
  // Keyboard shortcuts: the keys in use (defaults, then the changes kept on
  // disk by Go), the panel that changes them, and whether it is waiting for
  // keys (no action runs then). keys is for the key handlers, set up once.
  const [bindings, setBindings] = useState<Bindings>(DEFAULTS)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const recordingKeys = useRef(false)
  const keys = useRef(bindings)
  keys.current = bindings
  useEffect(() => {
    ShortcutService.Shortcuts().then((saved) => setBindings(merged(saved)), () => {})
  }, [])
  const changeBindings = (next: Bindings) => {
    setBindings(next)
    return ShortcutService.SetShortcuts(changes(next))
  }
  const shortcutsState = useMemo(() => ({ bindings, mac: isMac, recording: recordingKeys }), [bindings])
  const themePicked = useRef(false)
  useEffect(() => {
    applyTheme(themeById(theme))
    try { localStorage.setItem(THEME_KEY, theme) } catch { /* private window: not remembered */ }
  }, [theme])
  useEffect(() => {
    ThemeService.Theme().then((id) => {
      if (id && !themePicked.current) setTheme(themeById(id).id)
    }, () => { /* no file service (a browser): the web view's storage stands */ })
  }, [])
  const keepTheme = (id: string) => {
    themePicked.current = true
    setTheme(id)
    ThemeService.SetTheme(id).catch(() => { /* not kept on disk: the web view's storage still has it */ })
  }
  // The DynamoDB sign-in's AWS profiles, for the connect screen's sidebar, and the one picked there.
  const [dynamoProfiles, setDynamoProfiles] = useState<AWSProfile[] | null>(null)
  const [dynamoProfilesError, setDynamoProfilesError] = useState<string | null>(null)
  const [dynamoProfile, setDynamoProfile] = useState('')
  const [dynamoPick, setDynamoPick] = useState<ProfilePick | null>(null)
  const [dynamoKeys, setDynamoKeys] = useState<SavedKeys[]>([]) // access keys saved on this computer
  const [dynamoSelectedKeys, setDynamoSelectedKeys] = useState<string | null>(null)
  // Signed in to AWS and showing its DynamoDB tables, or null.
  const [dynamo, setDynamo] = useState<{ connection: DynamoConnection; identity: AWSIdentity } | null>(null)
  // ClickHouse: its open connection, its databases with their tables (they
  // play the part of Postgres's schemas), the editors' autocomplete, and its
  // connect screen's lists and form. Kept apart from Postgres's, so each
  // stays connected while the other is shown.
  const [clickhouse, setClickhouse] = useState<ClickHouseConnection | null>(null)
  const [chSchemas, setChSchemas] = useState<SchemaInfo[] | null>(null)
  const [chSchemasLoading, setChSchemasLoading] = useState(false)
  const [chSchemasError, setChSchemasError] = useState<string | null>(null)
  const [chCompletion, setChCompletion] = useState<CompletionSchema | undefined>(undefined)
  const [chLists, setChLists] = useState<ClickHouseLists | null>(null)
  const [chListsError, setChListsError] = useState<string | null>(null)
  const [chSelectedSaved, setChSelectedSaved] = useState<string | null>(null)
  const [chFormRequest, setChFormRequest] = useState<ClickHouseFormRequest | null>(null)
  // Connected to MongoDB, or null.
  const [mongo, setMongo] = useState<MongoConnectionInfo | null>(null)
  // The shown engine's connection; null while it shows its connect screen.
  const shownPostgres = engine === 'postgres' ? connection : null
  const shownDynamo = engine === 'dynamo' ? dynamo : null
  const shownClickHouse = engine === 'clickhouse' ? clickhouse : null
  const shownMongo = engine === 'mongo' ? mongo : null
  // Connected to Redis, or null; its connect screen's lists and form; its workspace (redis/RedisWorkspace.tsx).
  const [redis, setRedis] = useState<RedisConnectionInfo | null>(null)
  const shownRedis = engine === 'redis' ? redis : null
  const [redisLists, setRedisLists] = useState<RedisConnectionLists | null>(null)
  const [redisListsError, setRedisListsError] = useState<string | null>(null)
  const [redisSelected, setRedisSelected] = useState<string | null>(null)
  const [redisFormRequest, setRedisFormRequest] = useState<RedisFormRequest | null>(null)
  const redisWs = useRedisWorkspace(redis)
  // Files: the DuckDB workspace (CSV, Excel, Parquet and JSON files, DuckDB
  // databases; filesdb/), its tables with their files, the editors'
  // autocomplete, the files opened lately, and the dialogs to add files and
  // to save a workspace in memory as a database file.
  const [files, setFiles] = useState<FilesConnection | null>(null)
  const shownFiles = engine === 'files' ? files : null
  const filesScreen = engine === 'files' // the Files screen, with a workspace open or not
  const [fileSchemas, setFileSchemas] = useState<SchemaInfo[] | null>(null)
  const [fileSchemasLoading, setFileSchemasLoading] = useState(false)
  const [fileSchemasError, setFileSchemasError] = useState<string | null>(null)
  const [fileCompletion, setFileCompletion] = useState<CompletionSchema | undefined>(undefined)
  const [recentFiles, setRecentFiles] = useState<RecentFile[] | null>(null)
  const [recentFilesError, setRecentFilesError] = useState<string | null>(null)
  const [pickedFile, setPickedFile] = useState<string | null>(null)
  const [addFilesOpen, setAddFilesOpen] = useState(false)
  const [saveAsOpen, setSaveAsOpen] = useState(false)
  const [saveFileAsk, setSaveFileAsk] = useState<{ schema: string; table: string; initial: string } | null>(null) // Save to file… in the browser build: a path typed in
  const [closeFilesAsk, setCloseFilesAsk] = useState(false)
  const [desktopBuild, setDesktopBuild] = useState<boolean | null>(null) // FileService.Desktop(), for the Files screen's dialogs
  const [canSearchFiles, setCanSearchFiles] = useState(false) // ⌘P in Files searches this computer's files (not in the browser build)
  const redisTools = useRef(redisWs.openTool)
  redisTools.current = redisWs.openTool
  // The SQL engine shown, for the table and query tabs opened now.
  const sqlEngine: SqlEngine | null = shownPostgres ? 'postgres' : shownClickHouse ? 'clickhouse' : shownFiles ? 'duckdb' : null
  const connectedTo: Record<Engine, boolean> = { postgres: !!connection, dynamo: !!dynamo, clickhouse: !!clickhouse, mongo: !!mongo, redis: !!redis, files: !!files }
  // Each connected server's mark key (marks.ts): its colour on the rail, and
  // the shown one's on the tabs, the title bar and the sidebar. Files are on
  // this computer, so they have none.
  const marksState = useMarksState()
  const nearby = useNearbyState()
  // A query someone nearby sent, accepted: it opens in a new query tab once
  // its engine is shown and connected (at once, when it already is).
  const [sharedSql, setSharedSql] = useState<{ sql: string; title: string; engine: SqlEngine } | null>(null)
  const markKeyOf: Record<Engine, string | null> = {
    postgres: connection ? markKeys.postgres(connection.host, connection.port, sshHostOf(connection.ssh)) : null,
    dynamo: dynamo ? markKeys.dynamo(dynamo.connection.profile) : null,
    clickhouse: clickhouse ? markKeys.clickhouse(clickhouse.host, clickhouse.port, sshHostOf(clickhouse.ssh)) : null,
    mongo: mongo ? markKeys.mongo(mongo.host) : null,
    redis: redis ? markKeys.redis(redis.host, redis.port, sshHostOf(redis.ssh)) : null,
    files: null,
  }
  const shownMarkKey = markKeyOf[engine]
  const shownMark = shownMarkKey ? marksState.marks[shownMarkKey] : undefined
  const shownMarkHex = markHex(shownMark)
  // A tab's connection is marked Production: its dangerous queries ask for the table's name.
  const productionOf = (sql: SqlEngine) => { const key = markKeyOf[sql === 'duckdb' ? 'files' : sql]; return !!(key && marksState.marks[key]?.production) }
  const railDot = (id: Engine) => {
    const key = markKeyOf[id]
    const hex = key ? markHex(marksState.marks[key]) : null
    return hex ? { background: hex } : undefined
  }
  // The open MongoDB database's collections, shared by its sidebar and the Ctrl+P / ⌘P switcher.
  const [mongoCollections, setMongoCollections] = useState<CollectionInfo[] | null>(null)
  const [mongoCollectionsLoading, setMongoCollectionsLoading] = useState(false)
  const [mongoCollectionsError, setMongoCollectionsError] = useState<string | null>(null)
  // ⌘P for MongoDB: every database's collections, read each time the palette
  // opens (kept for the connection, so a second ⌘P shows them at once).
  const [mongoAll, setMongoAll] = useState<{ conn: number; list: DatabaseCollectionsLike[] } | null>(null)
  const [mongoAllState, setMongoAllState] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null })
  // MongoDB's connect screen: its saved + recent connections, and what its form should load.
  const [mongoLists, setMongoLists] = useState<MongoConnectionLists | null>(null)
  const [mongoListsError, setMongoListsError] = useState<string | null>(null)
  const [mongoSelected, setMongoSelected] = useState<string | null>(null)
  const [mongoFormRequest, setMongoFormRequest] = useState<MongoFormRequest | null>(null)
  // Its tables, shared by its sidebar and the Ctrl+P / ⌘P switcher.
  const [dynamoTables, setDynamoTables] = useState<TableSummary[] | null>(null)
  // The Table details dialog (right-click a table in a sidebar), or null.
  const [details, setDetails] = useState<DetailsTarget | null>(null)
  const [dynamoTablesLoading, setDynamoTablesLoading] = useState(false)
  const [dynamoTablesError, setDynamoTablesError] = useState<string | null>(null)
  // The Import a file as a new table dialog.
  const [importOpen, setImportOpen] = useState(false)
  const [newTableOpen, setNewTableOpen] = useState(false)
  // Tabs with unsaved cell edits.
  const [dirtyTabs, setDirtyTabs] = useState<Set<string>>(new Set())
  // Numbers for query tabs: Query 1, Query 2, … (not reused after closing).
  const queryNumber = useRef(0)
  // Each tab's latest filters, sort and hidden columns (table tabs), its
  // MongoDB filters (collection tabs) or SQL (query tabs), for Duplicate and
  // the tabs kept for the next start.
  const tabState = useRef<Record<string, TabState & { mongoFilters?: MongoFilter[] }>>({})
  // Tabs shown at least once. A tab's panel mounts (and reads its rows) the
  // first time it shows, then stays mounted: the kept tabs coming back at
  // start don't all read at once, each on a connection to the server of its own.
  const everShown = useRef(new Set<string>())
  useEffect(() => { // a closed tab opened again mounts again when shown
    const open = new Set(tabs.map((t) => t.id))
    for (const id of everShown.current) if (!open.has(id)) everShown.current.delete(id)
  }, [tabs])
  // Tabs waiting to close until the user confirms losing their unsaved edits.
  const [closing, setClosing] = useState<{ ids: string[]; from?: string } | null>(null)
  const duplicateSeq = useRef(0)
  // ⌘R / Ctrl+R: per table tab, how many times its rows were asked to reload.
  const [refreshes, setRefreshes] = useState<Record<string, number>>({})
  const refreshActive = useRef(() => {}) // set below, once tabs and the active tab are known
  const lastRefresh = useRef(0)
  const closeActive = useRef(() => {}) // ⌘W: set below, like refreshActive
  const lastClose = useRef(0)
  // Disconnected screen: saved + recent connections, and what the form should load.
  const [lists, setLists] = useState<ConnectionLists | null>(null)
  const [listsError, setListsError] = useState<string | null>(null)
  const [selectedSaved, setSelectedSaved] = useState<string | null>(null)
  const [formRequest, setFormRequest] = useState<FormRequest | null>(null)
  // The left rail picks the sidebar's view. Saved queries are shared by every
  // connection (queries.json, see queries.go).
  const [sidebarView, setSidebarView] = useState<'tables' | 'queries' | 'history'>('tables')
  const [savedQueries, setSavedQueries] = useState<SavedQuery[] | null>(null)
  const [queriesLoading, setQueriesLoading] = useState(false)
  const [queriesError, setQueriesError] = useState<string | null>(null)
  // The File actions (see below): the rail's More menu, a short message after
  // one, and the page's own file input for a SQL file where Go has no dialog.
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null)
  const [saveMenu, setSaveMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null) // the Files sidebar's Save
  const [saveResultAsk, setSaveResultAsk] = useState<ResultExport | null>(null) // its path box, in the browser build
  const [saveQueryAsk, setSaveQueryAsk] = useState<QueryFileAsk | null>(null) // a query result's edits: the path box, in the browser build
  const [notice, setNotice] = useState<{ text: string; error: boolean; ms?: number } | null>(null)
  const desktop = useRef<boolean | null>(null) // FileService.Desktop(): null until it answers
  const sqlInput = useRef<HTMLInputElement>(null)
  const openSqlFileRef = useRef<(file: SqlFile) => void>(() => {})
  const fileActionRef = useRef<(action: FileAction) => void>(() => {})
  const lastFileAction = useRef<{ action: FileAction; at: number } | null>(null)
  const dialogOpen = useRef(false) // the Open dialog for a SQL file is on screen
  useEffect(() => {
    FileService.Desktop().then((yes) => { desktop.current = yes; setDesktopBuild(yes) }, () => { desktop.current = false; setDesktopBuild(false) })
    Files.CanSearchFiles().then(setCanSearchFiles, () => setCanSearchFiles(false))
  }, [])

  const loadSavedQueries = useCallback(async () => {
    setQueriesLoading(true)
    try {
      setSavedQueries((await DBService.SavedQueries()) ?? [])
      setQueriesError(null)
    } catch (err) {
      setQueriesError(errorMessage(err))
    } finally {
      setQueriesLoading(false)
    }
  }, [])

  useEffect(() => {
    loadSavedQueries()
  }, [loadSavedQueries])

  const loadLists = useCallback(async () => {
    try {
      setLists(await DBService.SavedConnections())
      setListsError(null)
    } catch (err) {
      setListsError(errorMessage(err))
    }
  }, [])

  const loadChLists = useCallback(async () => {
    try {
      setChLists(await ClickHouse.SavedConnections())
      setChListsError(null)
    } catch (err) {
      setChListsError(errorMessage(err))
    }
  }, [])

  // The connect screen (the shown database isn't connected) lists every
  // database's saved connections: reload them on every return to it.
  const onConnectScreen = (engine === 'postgres' && !connection) || (engine === 'dynamo' && !dynamo) || (engine === 'clickhouse' && !clickhouse) || (engine === 'mongo' && !mongo) || (engine === 'redis' && !redis) || (engine === 'files' && !files)
  useEffect(() => {
    if (onConnectScreen) {
      loadLists()
      loadChLists()
    }
  }, [onConnectScreen, loadLists, loadChLists])

  const loadSchemas = useCallback(async () => {
    setSchemasLoading(true)
    // Columns come separately; autocomplete without them still knows keywords.
    DBService.ListColumns()
      .then((tables) => setCompletion(completionSchema(tables ?? [])))
      .catch(() => setCompletion(undefined))
    try {
      setSchemas((await DBService.ListTables()) ?? [])
      setSchemasError(null)
    } catch (err) {
      setSchemasError(errorMessage(err))
    } finally {
      setSchemasLoading(false)
    }
  }, [])

  useEffect(() => {
    if (connection) loadSchemas()
  }, [connection, loadSchemas])

  const loadChSchemas = useCallback(async () => {
    setChSchemasLoading(true)
    clickhouseApi.ListColumns()
      .then((tables) => setChCompletion(completionSchema(tables ?? [])))
      .catch(() => setChCompletion(undefined))
    try {
      setChSchemas((await clickhouseApi.ListTables()) ?? [])
      setChSchemasError(null)
    } catch (err) {
      setChSchemasError(errorMessage(err))
    } finally {
      setChSchemasLoading(false)
    }
  }, [])

  useEffect(() => {
    if (clickhouse) loadChSchemas()
  }, [clickhouse, loadChSchemas])

  // The Files workspace's tables (and the files they read), as ClickHouse's above.
  const loadFileSchemas = useCallback(async () => {
    setFileSchemasLoading(true)
    duckdbApi.ListColumns()
      .then((tables) => setFileCompletion(completionSchema(tables ?? [])))
      .catch(() => setFileCompletion(undefined))
    try {
      setFileSchemas((await duckdbApi.ListTables()) ?? [])
      setFileSchemasError(null)
    } catch (err) {
      setFileSchemasError(errorMessage(err))
    } finally {
      setFileSchemasLoading(false)
    }
  }, [])
  useEffect(() => {
    if (files) loadFileSchemas()
  }, [files, loadFileSchemas])
  const loadRecentFiles = useCallback(async () => {
    try {
      setRecentFiles((await Files.RecentFiles()) ?? [])
      setRecentFilesError(null)
    } catch (err) {
      setRecentFilesError(errorMessage(err))
    }
  }, [])
  useEffect(() => { if (onConnectScreen) loadRecentFiles() }, [onConnectScreen, loadRecentFiles])
  // A workspace a window reload left open comes back.
  useEffect(() => { Files.ActiveConnection().then((info) => { if (info) setFiles(info) }, () => {}) }, [])

  const loadDynamoTables = useCallback(async () => {
    setDynamoTablesLoading(true)
    try {
      setDynamoTables((await Dynamo.ListTableSummaries()) ?? [])
      setDynamoTablesError(null)
    } catch (err) {
      setDynamoTablesError(errorMessage(err))
    } finally {
      setDynamoTablesLoading(false)
    }
  }, [])

  useEffect(() => {
    setDynamoTables(null)
    if (dynamo) loadDynamoTables()
  }, [dynamo, loadDynamoTables])

  const loadMongoLists = useCallback(async () => {
    try {
      setMongoLists(await Mongo.SavedConnections())
      setMongoListsError(null)
    } catch (err) {
      setMongoListsError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    if (onConnectScreen) loadMongoLists()
  }, [onConnectScreen, loadMongoLists])

  // Every database's collections, for ⌘P and the sidebar filter on MongoDB:
  // read when either asks (Go reads 4 databases at a time, each with its own
  // time limit; no documents are read), one call at a time. A list of an
  // earlier connection isn't shown (mongoAll.conn).
  const mongoAllCall = useRef<Promise<unknown> | null>(null)
  const mongoConn = mongo?.conn
  const loadAllCollections = useCallback(() => {
    if (mongoConn === undefined || mongoAllCall.current) return
    setMongoAllState({ loading: true, error: null })
    const call = Mongo.ListAllCollections().then((list) => {
      setMongoAll({ conn: mongoConn, list: list ?? [] })
      setMongoAllState({ loading: false, error: null })
    }, (err) => setMongoAllState({ loading: false, error: errorMessage(err) }))
      .finally(() => { if (mongoAllCall.current === call) mongoAllCall.current = null })
    mongoAllCall.current = call
  }, [mongoConn])
  useEffect(() => { if (paletteOpen && engine === 'mongo') loadAllCollections() }, [paletteOpen, engine, loadAllCollections])

  const loadMongoCollections = useCallback(async () => {
    setMongoCollectionsLoading(true)
    try {
      setMongoCollections((await Mongo.ListCollections()) ?? [])
      setMongoCollectionsError(null)
    } catch (err) {
      setMongoCollectionsError(errorMessage(err))
    } finally {
      setMongoCollectionsLoading(false)
    }
  }, [])

  useEffect(() => {
    setMongoCollections(null)
    if (mongo) loadMongoCollections()
  }, [mongo, loadMongoCollections])

  // While the shown engine is connected: ⌘P / Ctrl+P opens its table
  // switcher, ⌘T / Ctrl+T a new query tab (SQL, PartiQL in DynamoDB, or a
  // MongoDB query),
  // ⌘R / Ctrl+R (with Shift too) reloads the open table tab's rows instead
  // of the whole window; so does F5 on Windows, where that's the key for it
  // (the window itself never reloads: Wails turns WebView2's off).
  useEffect(() => {
    if (!shownPostgres && !shownDynamo && !shownClickHouse && !shownMongo && !shownRedis && !filesScreen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (recordingKeys.current) return
      if (isWindows && e.key === 'F5') {
        e.preventDefault()
        refreshActive.current()
        return
      }
      const b = keys.current
      if (matches(e, b.refresh, isMac)) {
        e.preventDefault()
        refreshActive.current()
      } else if (matches(e, b.palette, isMac)) {
        if (shownRedis) return // Redis's sidebar puts the cursor in its key search
        e.preventDefault()
        setPaletteOpen(true)
      } else if (!shownFiles && filesScreen) {
        return // the Files screen without a workspace: only ⌘P (its file search)
      } else if (matches(e, b.newQuery, isMac)) {
        e.preventDefault()
        if (shownRedis) redisTools.current('console')
        else if (shownDynamo) newPartiqlTab()
        else if (shownMongo) newMongoQueryTab()
        else newQueryTab()
      } else if (matches(e, b.closeTab, isMac)) {
        e.preventDefault()
        closeActive.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [shownPostgres, shownDynamo, shownClickHouse, shownMongo, shownRedis, shownFiles, filesScreen])

  // The shown engine's tabs. DynamoDB's belong to the profile and region they
  // were opened in; ClickHouse's are named apart from a Postgres server on
  // the same host and port; MongoDB's belong to the server, user and database.
  const workspace = shownPostgres ? targetKey(shownPostgres)
    : shownDynamo ? `dynamo|${shownDynamo.connection.profile}|${shownDynamo.connection.region}`
    : shownClickHouse ? `clickhouse|${targetKey(shownClickHouse)}`
    : shownMongo ? mongoWorkspace(shownMongo)
    : shownFiles ? filesWorkspace(shownFiles)
    : null
  const workspaceTabs = tabs.filter((t) => t.workspace === workspace)
  const activeTab = (workspace && activeTabs[workspace]) || ''
  const setActiveTab = (id: string) => {
    if (workspace) setActiveTabs((current) => ({ ...current, [workspace]: id }))
  }

  // A tab dragged to another place among its workspace's tabs: before
  // beforeId, or last. Other workspaces' tabs keep their order.
  const reorderTab = (id: string, beforeId: string | null) => {
    setTabs((current) => {
      const moving = current.find((t) => t.id === id)
      if (!moving || id === beforeId) return current
      const rest = current.filter((t) => t.id !== id)
      let at = beforeId ? rest.findIndex((t) => t.id === beforeId) : -1
      if (at < 0) { // last among its workspace's tabs
        at = rest.length
        for (let i = rest.length - 1; i >= 0; i--) if (rest[i].workspace === moving.workspace) { at = i + 1; break }
      }
      return [...rest.slice(0, at), moving, ...rest.slice(at)]
    })
  }

  // Shows another engine; the one shown so far stays connected.
  const showEngine = (next: Engine) => {
    setEngine(next)
    setPaletteOpen(false)
  }

  // Disconnecting keeps every workspace's tabs; reconnecting to the same
  // connection brings them back.
  // The first connection through an SSH server: the key SpyDB keeps for it
  // (it refuses a different one later). Long enough on screen to read.
  const sayHostKey = (next: { ssh?: string; hostKey?: string } | null) => {
    if (next?.hostKey) setNotice({ text: `First connection to ${sshHostOf(next.ssh ?? '')}: SpyDB keeps its SSH key ${next.hostKey} and refuses a different one later.`, error: false, ms: 9000 })
  }
  const changeConnection = (next: ConnectionInfo | null) => {
    setConnection(next)
    sayHostKey(next)
    if (!next) {
      setSchemas(null)
      setPaletteOpen(false)
    }
  }

  const pickConnection = (c: SavedConnection, saved: boolean, connect: boolean) => {
    setSelectedSaved(saved ? c.id : null)
    setFormRequest((r) => ({ config: c.config, savedId: saved ? c.id : null, name: saved ? c.name : '', connect, seq: (r?.seq ?? 0) + 1 }))
  }

  const newConnection = async () => {
    setSelectedSaved(null)
    let config = withPgSecurity({ host: 'localhost', port: 5432, user: '', password: '', database: '' })
    try {
      config = withPgSecurity(await DBService.DefaultConfig())
    } catch { /* keep the blank form */ }
    setFormRequest((r) => ({ config, savedId: null, name: '', connect: false, seq: (r?.seq ?? 0) + 1 }))
  }

  const deleteSaved = async (id: string) => {
    try {
      await DBService.DeleteConnection(id)
      if (id === selectedSaved) setSelectedSaved(null)
    } catch (err) {
      setListsError(errorMessage(err))
    }
    loadLists()
  }

  // The same for ClickHouse's connect screen: its own saved connections and form.
  const pickChConnection = (c: ClickHouseSaved, saved: boolean, connect: boolean) => {
    setChSelectedSaved(saved ? c.id : null)
    setChFormRequest((r) => ({ config: c.config, savedId: saved ? c.id : null, name: saved ? c.name : '', connect, seq: (r?.seq ?? 0) + 1 }))
  }
  const newChConnection = () => {
    setChSelectedSaved(null)
    setChFormRequest((r) => ({ config: { ...CLICKHOUSE_DEFAULTS }, savedId: null, name: '', connect: false, seq: (r?.seq ?? 0) + 1 }))
  }
  const deleteChSaved = async (id: string) => {
    try {
      await ClickHouse.DeleteConnection(id)
      if (id === chSelectedSaved) setChSelectedSaved(null)
    } catch (err) {
      setChListsError(errorMessage(err))
    }
    loadChLists()
  }

  // A connection picked in the connect screen's sidebar: its database's form shows it.
  const pickFromSidebar = {
    postgres: (c: SavedConnection, connect: boolean) => { showEngine('postgres'); pickConnection(c, true, connect) },
    dynamo: (name: string, connect: boolean) => { showEngine('dynamo'); setDynamoProfile(name); setDynamoSelectedKeys(null); setDynamoPick((p) => ({ name, connect, seq: (p?.seq ?? 0) + 1 })) },
    dynamoKeys: (id: string, connect: boolean) => { showEngine('dynamo'); setDynamoSelectedKeys(id); setDynamoPick((p) => ({ keys: id, connect, seq: (p?.seq ?? 0) + 1 })) },
    clickhouse: (c: ClickHouseSaved, connect: boolean) => { showEngine('clickhouse'); pickChConnection(c, true, connect) },
    mongo: (c: MongoSavedConnection, connect: boolean) => { showEngine('mongo'); pickMongoConnection(c, true, connect) },
    redis: (c: RedisSavedConnection, connect: boolean) => {
      showEngine('redis'); setRedisSelected(c.id)
      setRedisFormRequest((r) => ({ config: c.config, savedId: c.id, name: c.name, connect, seq: (r?.seq ?? 0) + 1 }))
    },
    file: (path: string, open: boolean) => {
      showEngine('files'); setPickedFile(path)
      if (open) Files.OpenFile(path).then((o) => filesOpenedRef.current(o), (err) => say(errorMessage(err), true))
    },
  }
  const forgetFile = async (path: string) => {
    try { await Files.ForgetRecent(path) } catch (err) { setRecentFilesError(errorMessage(err)) }
    loadRecentFiles()
  }
  const deleteDynamoKeys = async (id: string) => {
    try {
      await Dynamo.DeleteSavedKeys(id)
      setDynamoKeys((list) => list.filter((k) => k.id !== id))
      if (id === dynamoSelectedKeys) setDynamoSelectedKeys(null)
    } catch (err) {
      setDynamoProfilesError(errorMessage(err))
    }
  }
  const newForEngine = () => (engine === 'postgres' ? newConnection() : engine === 'clickhouse' ? newChConnection()
    : engine === 'mongo' ? newMongoConnection() : engine === 'redis' ? newRedisConnection() : engine === 'files' ? chooseFiles() : showEngine('dynamo'))
  // Redis's connect screen: its lists, a new form, a delete; its switch of database and its disconnect.
  const loadRedisLists = useCallback(async () => {
    try { setRedisLists(await Redis.SavedConnections()); setRedisListsError(null) } catch (err) { setRedisListsError(errorMessage(err)) }
  }, [])
  useEffect(() => { if (onConnectScreen) loadRedisLists() }, [onConnectScreen, loadRedisLists])
  const newRedisConnection = async () => {
    setRedisSelected(null)
    const config = await Redis.DefaultConfig()
    setRedisFormRequest((r) => ({ config, savedId: null, name: '', connect: false, seq: (r?.seq ?? 0) + 1 }))
  }
  const deleteRedisSaved = async (id: string) => {
    try { await Redis.DeleteConnection(id); if (id === redisSelected) setRedisSelected(null) } catch (err) { setRedisListsError(errorMessage(err)) }
    loadRedisLists()
  }
  const switchRedisDatabase = async (db: number) => { setRedis(await Redis.SwitchDatabase(db)) }
  const disconnectRedis = async () => {
    setDisconnecting(true)
    try { await Redis.Disconnect(); setRedis(null) } finally { setDisconnecting(false) }
  }

  // After switching database or server. The old connection's tabs stay in
  // their workspace; this one's (if any) come back.
  const reconnected = (info: ConnectionInfo) => {
    setSchemas(null)
    setPaletteOpen(false)
    setConnection(info) // a new object, so the schema list reloads
  }

  // Reconnect to another database on the same server. Throws (and keeps
  // everything) if it fails.
  const switchDatabase = async (database: string) => {
    reconnected(await DBService.SwitchDatabase(database))
  }

  // Connect to a saved connection while connected: Connect opens the new one
  // before closing this one, so a failure keeps everything.
  const switchConnection = async (c: SavedConnection) => {
    reconnected(await DBService.Connect(c.config))
    // The connect screen shows this connection (with its password) after a disconnect.
    setSelectedSaved(c.id)
    setFormRequest((r) => ({ config: c.config, savedId: c.id, name: c.name, connect: false, seq: (r?.seq ?? 0) + 1 }))
  }

  const disconnect = async () => {
    setDisconnecting(true)
    try {
      await DBService.Disconnect()
      changeConnection(null)
    } finally {
      setDisconnecting(false)
    }
  }

  // Back to the DynamoDB sign-in screen.
  const disconnectDynamo = async () => {
    setDisconnecting(true)
    try {
      await Dynamo.Disconnect()
      setDynamo(null)
      setPaletteOpen(false)
    } finally {
      setDisconnecting(false)
    }
  }

  // MongoDB's connect screen: a connection picked in its sidebar, a new one,
  // deleting a saved one, clearing Recent.
  const pickMongoConnection = (c: MongoSavedConnection, saved: boolean, connect: boolean) => {
    setMongoSelected(saved ? c.id : null)
    setMongoFormRequest((r) => ({ config: c.config, savedId: saved ? c.id : null, name: saved ? c.name : '', connect, seq: (r?.seq ?? 0) + 1 }))
  }
  const newMongoConnection = async () => {
    setMongoSelected(null)
    let config = { uri: '', host: 'localhost', port: 27017, user: '', password: '', database: '', authSource: '', tls: false }
    try {
      config = await Mongo.DefaultConfig()
    } catch { /* keep the blank form */ }
    setMongoFormRequest((r) => ({ config, savedId: null, name: '', connect: false, seq: (r?.seq ?? 0) + 1 }))
  }
  const deleteMongoSaved = async (id: string) => {
    try {
      await Mongo.DeleteConnection(id)
      if (id === mongoSelected) setMongoSelected(null)
    } catch (err) {
      setMongoListsError(errorMessage(err))
    }
    loadMongoLists()
  }
  // Another database on the same server: the same connection, so it's
  // instant; each database keeps its own tabs.
  const switchMongoDatabase = async (name: string) => {
    const info = await Mongo.SwitchDatabase(name)
    setPaletteOpen(false)
    setMongo(info)
  }
  // A saved connection while connected: Connect opens the new one before
  // closing this one, so a failure keeps everything.
  const switchMongoConnection = async (c: MongoSavedConnection) => {
    const info = await Mongo.Connect(c.config)
    setPaletteOpen(false)
    setMongo(info)
    setMongoSelected(c.id)
    setMongoFormRequest((r) => ({ config: c.config, savedId: c.id, name: c.name, connect: false, seq: (r?.seq ?? 0) + 1 }))
  }
  // Back to MongoDB's connect screen; its tabs stay for when you reconnect.
  const disconnectMongo = async () => {
    setDisconnecting(true)
    try {
      await Mongo.Disconnect()
      setMongo(null)
      setPaletteOpen(false)
    } finally {
      setDisconnecting(false)
    }
  }

  // ClickHouse's connection, as Postgres's above: disconnecting keeps its
  // workspaces' tabs, a switch gives the sidebar a new connection to list.
  const changeClickHouse = (next: ClickHouseConnection | null) => {
    setClickhouse(next)
    sayHostKey(next)
    if (!next) {
      setChSchemas(null)
      setPaletteOpen(false)
    }
  }
  const reconnectedCh = (info: ClickHouseConnection) => {
    setChSchemas(null)
    setPaletteOpen(false)
    setClickhouse(info)
  }
  const switchChDatabase = async (database: string) => {
    reconnectedCh(await ClickHouse.SwitchDatabase(database))
  }
  const switchChConnection = async (c: ClickHouseSaved) => {
    reconnectedCh(await ClickHouse.Connect(c.config))
    setChSelectedSaved(c.id)
    setChFormRequest((r) => ({ config: c.config, savedId: c.id, name: c.name, connect: false, seq: (r?.seq ?? 0) + 1 }))
  }
  const disconnectClickHouse = async () => {
    setDisconnecting(true)
    try {
      await ClickHouse.Disconnect()
      changeClickHouse(null)
    } finally {
      setDisconnecting(false)
    }
  }

  // ----- Files (the DuckDB workspace) -----
  // A workspace in memory has nothing to come back to once closed or
  // replaced: its tabs go with it.
  const changeFiles = (next: FilesConnection | null) => {
    const before = files
    if (before && !before.path && before.conn !== next?.conn) {
      const gone = filesWorkspace(before)
      setTabs((current) => current.filter((t) => t.workspace !== gone))
    }
    setFiles(next)
    setFileSchemas(null)
    if (!next) setPaletteOpen(false)
  }
  // Files opened (the Files screen, Add files, Open with SpyDB, a recent
  // file): the workspace they are in shows, with a tab for each new table.
  // show false: the database shown stays (the start reopening the workspace).
  const filesOpened = (o: FilesOpened, show = true) => {
    changeFiles(o.info)
    if (show) {
      setEngine('files')
      setPaletteOpen(false)
    }
    const ws = filesWorkspace(o.info)
    const opened = (o.tables ?? []).map((t) => fileTableTab(ws, t))
    if (opened.length > 0) {
      setTabs((current) => [...current, ...opened.filter((t) => !current.some((c) => c.id === t.id))])
      setActiveTabs((current) => ({ ...current, [ws]: opened[0].id }))
    }
    const problems = o.problems ?? []
    const notes = [...problems, ...(o.notes ?? [])]
    if (notes.length > 0) say(notes.join(' '), problems.length > 0)
  }
  const filesOpenedRef = useRef(filesOpened)
  filesOpenedRef.current = filesOpened
  const fileTableTab = (ws: string, t: FileTableRef): Tab => {
    const table = { schema: t.schema, name: t.name, kind: t.kind, qualifiedName: t.qualifiedName, estimatedRows: null } as TableInfo
    return { id: `${ws}|table:${table.qualifiedName}`, workspace: ws, kind: 'table', engine: 'duckdb', title: table.name, table }
  }
  // ⌘P's file search: the file picked opens in the workspace (or one in memory).
  const openFoundFile = async (f: { path: string }) => {
    setPaletteOpen(false)
    try {
      filesOpened(await Files.OpenFile(f.path))
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  // The rail's Open files… on the Files screen (and New connection there).
  const chooseFiles = async () => {
    if (desktop.current === false) return say('Type the file’s full path in the box, then click Open.')
    try {
      const paths = (await Files.ChooseFiles()) ?? []
      if (paths.length > 0) filesOpened(await Files.AddFiles(paths))
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  // Files the system asked SpyDB to open (Open with SpyDB, a file on the
  // command line): taken at the start and whenever Go says more came.
  useEffect(() => {
    let taking = false
    const take = async () => {
      if (taking) return
      taking = true
      try {
        const paths = (await Files.PendingFiles()) ?? []
        if (paths.length > 0) filesOpenedRef.current(await Files.AddFiles(paths))
      } catch (err) {
        setEngine('files')
        setNotice({ text: errorMessage(err), error: true })
      } finally {
        taking = false
      }
    }
    const off = Events.On('spydb:open-files', () => { take() })
    take()
    return off
  }, [])
  // A file's view made a table (right-click → Import as table): its tab
  // reads it again, now with rows to edit.
  const importFileAsTable = async (t: TableInfo) => {
    if (!files) return
    try {
      const made = await Files.ImportAsTable(t.schema, t.name)
      const id = `${filesWorkspace(files)}|table:${made.qualifiedName}`
      setTabs((current) => current.map((tab) => (tab.id === id && tab.kind === 'table' ? { ...tab, table: { ...tab.table, kind: 'table' } } : tab)))
      // A tab not mounted yet reads the table when it first shows.
      if (everShown.current.has(id)) setRefreshes((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }))
      loadFileSchemas()
      say(`${t.name} is a table now, with the file’s rows: edit them there. The file itself doesn’t change.`)
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  const fileTableMenu = (t: TableInfo): MenuItem[] => {
    const file = (t as TableInfo & { file?: string }).file
    const toFile = { label: 'Save to file…', onClick: () => saveTableFileAsk(t.schema, t.name), note: 'CSV, Excel or Parquet' }
    if (t.kind !== 'file') return [toFile]
    return [
      toFile,
      { label: 'Import as table', onClick: () => importFileAsTable(t), disabled: !!files?.readOnly, note: files?.readOnly ? 'the database file is read-only' : 'copies the rows in, to edit them' },
      ...(file ? [{ label: 'Copy file path', onClick: () => { copyText(file).catch(() => {}) } }] : []),
    ]
  }
  // Save as DuckDB database… (a workspace in memory): the system's Save
  // dialog, or a path typed in (the browser build). The tabs move to the
  // database file's workspace.
  const saveFilesAs = async (path: string) => {
    if (!files) return
    const from = filesWorkspace(files)
    const info = await Files.SaveAs(path)
    const to = filesWorkspace(info)
    setTabs((current) => current.map((t) => (t.workspace !== from ? t
      : t.kind === 'table' ? { ...t, workspace: to, id: `${to}|table:${t.table.qualifiedName}` } : { ...t, workspace: to })))
    setActiveTabs((current) => {
      const a = current[from]
      return { ...current, [to]: a?.startsWith(`${from}|`) ? `${to}${a.slice(from.length)}` : a ?? '' }
    })
    setFiles(info)
    setFileSchemas(null)
    setSaveAsOpen(false)
    say(`Saved as ${info.path}. This workspace is that file now: changes stay in it.`)
  }
  // Save to file… (the table menu), and each save of a table's rows in a
  // workspace in memory: the rows go to a CSV, Excel or Parquet file. The
  // first time, the system's Save dialog asks where (a path typed in, in the
  // browser build); later saves go to the same file without asking. A
  // .duckdb file saves the whole workspace instead (Save as DuckDB database).
  const saveTableToFile = async (schema: string, table: string, path: string) => {
    if (/\.(duckdb|ddb)$/i.test(path)) {
      setSaveFileAsk(null)
      return saveFilesAs(path)
    }
    const r = await Files.SaveTableFile(schema, table, path)
    setSaveFileAsk(null)
    say(`Saved ${table} to ${r.path} (${r.rows.toLocaleString()} row${r.rows === 1 ? '' : 's'}).`)
  }
  const saveTableFileAsk = async (schema: string, table: string, afterEdit = false) => {
    try {
      if (afterEdit) {
        // A table tab's edits: the file it was last saved to, or the file it came from, without asking.
        const same = await Files.SameFile(schema, table)
        if (same) return await saveTableToFile(schema, table, same)
      }
      if (desktop.current === false) {
        return setSaveFileAsk({ schema, table, initial: await Files.SuggestedTableFile(schema, table) })
      }
      const path = await Files.ChooseTableFile(schema, table)
      if (path) await saveTableToFile(schema, table, path)
      else if (afterEdit) say(`Saved in this workspace only, which is in memory. To keep ${table} on disk, right-click it in the sidebar → Save to file…`)
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  const saveTableFileAskRef = useRef(saveTableFileAsk)
  saveTableFileAskRef.current = saveTableFileAsk
  const filesRef = useRef(files)
  filesRef.current = files
  // Edits in a query result: its rows go to a file of their own, asked for
  // the first time (never the table's own file); later saves of the same
  // query go there too.
  const queryFiles = useRef(new Map<string, string>())
  const saveQueryToFile = async (q: QueryFileAsk, path: string) => {
    const r = await Files.SaveQueryFile(q.query, path)
    queryFiles.current.set(`${q.conn}|${q.query}`, r.path)
    setSaveQueryAsk(null)
    say(`Saved the query’s ${r.rows.toLocaleString()} row${r.rows === 1 ? '' : 's'} to ${r.path}. ${q.table}’s own file is unchanged.`)
  }
  const saveQueryAfterEdit = async (q: QueryFileAsk) => {
    try {
      const linked = queryFiles.current.get(`${q.conn}|${q.query}`)
      if (linked) return await saveQueryToFile(q, linked)
      if (desktop.current === false) return setSaveQueryAsk({ ...q, initial: await Files.SuggestedQueryFile(q.schema, q.table) })
      const path = await Files.ChooseQueryFile(q.schema, q.table)
      if (path) await saveQueryToFile(q, path)
      else say(`Saved in this workspace only, which is in memory. Its file is unchanged.`)
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  const saveQueryAfterEditRef = useRef(saveQueryAfterEdit)
  saveQueryAfterEditRef.current = saveQueryAfterEdit
  useEffect(() => onDuckDBSaved((t) => {
    const ws = filesRef.current
    if (!ws || ws.path || ws.readOnly || t.conn !== ws.conn) return
    if (t.query) saveQueryAfterEditRef.current({ conn: t.conn, schema: t.schema, table: t.table, query: t.query, initial: '' })
    else saveTableFileAskRef.current(t.schema, t.table, true)
  }), [])
  // The Files sidebar's Save: what the active tab shows (a query's result, a
  // table's rows) as CSV or Excel, or, for a workspace in memory, the whole
  // workspace as a DuckDB database.
  const saveResult = async (ex: ResultExport, format: ResultFormat, typed?: string) => {
    let path = typed
    if (path === undefined) {
      if (desktop.current === false) return setSaveResultAsk(ex)
      path = await DBService.ChooseExportFile(ex.fileName, format)
      if (!path) return
    }
    const rows = await ex.run(path, format)
    setSaveResultAsk(null)
    say(`Saved ${rows.toLocaleString()} row${rows === 1 ? '' : 's'} to ${path}.`)
  }
  const openFilesSaveMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const ex = resultExport(activeTab)
    const inMemory = !!files && !files.path
    if (!ex && inMemory) return saveFilesAsAsk()
    const run = (format: ResultFormat) => () => { saveResult(ex!, format).catch((err) => say(errorMessage(err), true)) }
    const items: MenuItem[] = ex
      ? [{ label: `${ex.label} as CSV…`, onClick: run('csv') }, { label: `${ex.label} as Excel…`, onClick: run('xlsx') }]
      : [{ label: 'Nothing to save here', onClick: () => {}, disabled: true, note: 'run a query or open a table first' }]
    if (inMemory) items.push('separator', { label: 'Whole workspace as DuckDB database…', onClick: saveFilesAsAsk, note: 'every table and file, in one .duckdb file' })
    const r = e.currentTarget.getBoundingClientRect()
    setSaveMenu({ x: r.left, y: r.top - 4, items })
  }
  const saveFilesAsAsk = async () => {
    if (desktop.current === false) return setSaveAsOpen(true)
    try {
      const path = await Files.ChooseNewDatabase('Save the workspace as a DuckDB database')
      if (path) await saveFilesAs(path)
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  // Close workspace: a workspace in memory with tables of its own asks
  // first, as they go with it.
  const closeFiles = async (asked = false) => {
    if (!asked && files && !files.path && (await Files.UnsavedTables().catch(() => 0)) > 0) return setCloseFilesAsk(true)
    setCloseFilesAsk(false)
    setDisconnecting(true)
    try {
      await Files.Close()
      changeFiles(null)
    } finally {
      setDisconnecting(false)
    }
  }

  // Opens a tab, or switches to it if it's already open.
  const openTab = (tab: Tab) => {
    setTabs((current) => (current.some((t) => t.id === tab.id) ? current : [...current, tab]))
    setActiveTab(tab.id)
  }
  // Ids include the workspace, so the same table on two servers gets two tabs
  // (and two result stores on the Go side). The tab keeps the engine shown.
  const openTable = (table: TableInfo) => {
    if (workspace) openTab({ id: `${workspace}|table:${table.qualifiedName}`, workspace, kind: 'table', engine: sqlEngine ?? 'postgres', title: table.name, table })
  }
  // A foreign key value clicked in a grid: open the table it points at (or
  // switch to its tab) filtered to that row. A table the sidebar doesn't list
  // (a partition) opens all the same.
  const presetSeq = useRef(0)
  const followKey = ({ schema, table: name, qualifiedName, filters }: FollowTarget) => {
    if (!workspace) return
    const table = schemas?.find((s) => s.name === schema)?.tables?.find((t) => t.name === name)
      ?? { schema, name, kind: 'table', qualifiedName, estimatedRows: null }
    const id = `${workspace}|table:${table.qualifiedName}`
    const preset = { filters, seq: ++presetSeq.current }
    setTabs((current) => current.some((t) => t.id === id)
      ? current.map((t) => (t.id === id && t.kind === 'table' ? { ...t, preset } : t))
      : [...current, { id, workspace, kind: 'table', engine: sqlEngine ?? 'postgres', title: table.name, table, preset }])
    setActiveTab(id)
  }
  const openDynamoTable = (table: string) => {
    if (workspace) openTab({ id: `${workspace}|dynamo:${table}`, workspace, kind: 'dynamo-table', title: table, table })
  }
  const openConnections = () => {
    if (!connection || !workspace) return
    const config = withPgSecurity({ host: connection.host, port: connection.port, user: connection.user, password: '', database: connection.database })
    openTab({ id: `${workspace}|connections`, workspace, kind: 'connections', title: 'Connections', config })
  }
  const newQueryTab = () => {
    if (!workspace || !sqlEngine) return
    queryNumber.current += 1
    openTab({ id: `query-${queryNumber.current}`, workspace, kind: 'query', engine: sqlEngine, title: `Query ${queryNumber.current}` })
  }
  const openMonitor = () => {
    if (workspace && shownPostgres) openTab({ id: `${workspace}|monitor`, workspace, kind: 'monitor', title: 'Monitor' })
  }
  // A schema's ER diagram: one tab per connection. Opened again for another
  // schema, that tab draws it; for a table (Show in ER diagram), it goes there.
  const diagramSeq = useRef(0)
  const openDiagram = (schema: string, table?: string) => {
    if (!workspace || !shownPostgres) return
    const id = `${workspace}|diagram`
    const focus = table ? { table: `${schema}.${table}`, seq: ++diagramSeq.current } : undefined
    setTabs((current) => {
      const there = current.find((t) => t.id === id)
      if (!there || there.kind !== 'diagram') return [...current, { id, workspace, kind: 'diagram', title: diagramTitle([schema]), schemas: [schema], focus }]
      const schemas = there.schemas.includes(schema) ? there.schemas : [schema]
      return current.map((t) => (t.id === id ? { ...there, schemas, title: diagramTitle(schemas), focus: focus ?? there.focus } : t))
    })
    setActiveTab(id)
  }
  const openTableByName = (schema: string, name: string) => {
    const table = schemas?.find((s) => s.name === schema)?.tables?.find((t) => t.name === name)
      ?? { schema, name, kind: 'table', qualifiedName: `${schema}.${name}`, estimatedRows: null } as TableInfo
    openTable(table)
  }
  // Open in new tab, on a query sent from nearby: show its engine; the
  // effect below opens the tab when that engine is connected.
  const acceptOffer = (o: Offer) => {
    const want = o.engine as SqlEngine
    const appEngine: Engine = want === 'duckdb' ? 'files' : want
    setSharedSql({ sql: o.sql, title: `From ${firstName(o.from.name)}`, engine: want })
    showEngine(appEngine)
    if (!connectedTo[appEngine]) {
      const label = want === 'postgres' ? 'PostgreSQL' : want === 'clickhouse' ? 'ClickHouse' : 'Files'
      setNotice({ text: `Connect to ${label}: the query opens in a new tab when you do.`, error: false })
    }
  }
  useEffect(() => {
    if (!sharedSql || !workspace || sqlEngine !== sharedSql.engine) return
    queryNumber.current += 1
    openTab({ id: `query-${queryNumber.current}`, workspace, kind: 'query', engine: sqlEngine, title: sharedSql.title, initialSql: sharedSql.sql })
    setSharedSql(null)
  }, [sharedSql, workspace, sqlEngine]) // eslint-disable-line react-hooks/exhaustive-deps
  // A query's text (the Monitor's top queries) in a new query tab.
  const openSqlInTab = (sql: string) => {
    if (!workspace || !sqlEngine) return
    queryNumber.current += 1
    openTab({ id: `query-${queryNumber.current}`, workspace, kind: 'query', engine: sqlEngine, title: `Query ${queryNumber.current}`, initialSql: sql })
  }
  // A collection of the sidebar's database, or (from ⌘P) of another one: it
  // opens in this window, reading from its own database; its title names
  // that database when it isn't the sidebar's.
  const openMongoCollection = (name: string, database = shownMongo?.database ?? '') => {
    if (!workspace || !shownMongo || !database) return
    const title = database === shownMongo.database ? name : `${database}.${name}`
    openTab({ id: collectionTabId(workspace, database, name), workspace, kind: 'mongo-collection', title, database, collection: name })
  }
  // A new MongoDB query tab starts with a find() on the open collection, if any.
  const queryCollection = useRef('collection') // set below, once the active tab is known
  const newMongoQueryTab = () => {
    if (!workspace || !shownMongo) return
    queryNumber.current += 1
    openTab({ id: `query-${queryNumber.current}`, workspace, kind: 'mongo-query', title: `Query ${queryNumber.current}`, database: shownMongo.database, initialText: `${collectionRef(queryCollection.current)}.find({})` })
  }
  const newPartiqlTab = () => {
    if (!workspace) return
    queryNumber.current += 1
    openTab({ id: `query-${queryNumber.current}`, workspace, kind: 'dynamo-query', title: `PartiQL ${queryNumber.current}` })
  }

  // A saved query opens in a query tab, or switches to the one already showing it.
  const openSavedQuery = (q: SavedQuery) => {
    if (!workspace || !sqlEngine) return
    const open = workspaceTabs.find((t) => t.kind === 'query' && t.savedQueryId === q.id)
    if (open) return setActiveTab(open.id)
    queryNumber.current += 1
    openTab({ id: `query-${queryNumber.current}`, workspace, kind: 'query', engine: sqlEngine, title: q.name, savedQueryId: q.id, initialSql: q.sql })
  }

  // Save from a query tab: name null updates the saved query the tab belongs
  // to; a name creates a new one. Either way the tab takes its name.
  const saveQueryFromTab = async (tabId: string, sql: string, name: string | null) => {
    const tab = tabs.find((t) => t.id === tabId)
    if (!tab || tab.kind !== 'query') return
    const linked = name === null ? savedQueries?.find((q) => q.id === tab.savedQueryId) : undefined
    const saved = await DBService.SaveQuery({
      id: linked?.id ?? '',
      name: name ?? linked?.name ?? tab.title,
      sql,
      database: '',
      host: '',
      updatedAt: 0,
    })
    setSavedQueries((current) => upsertQuery(current ?? [], saved))
    setTabs((current) => current.map((t) => (t.id === tabId ? { ...t, title: saved.name, savedQueryId: saved.id } : t)))
  }

  const renameSavedQuery = async (id: string, name: string) => {
    const renamed = await DBService.RenameQuery(id, name)
    setSavedQueries((current) => upsertQuery(current ?? [], renamed))
    setTabs((current) => current.map((t) => (t.kind === 'query' && t.savedQueryId === id ? { ...t, title: renamed.name } : t)))
  }

  // Its open tabs stay, no longer linked: Save in them asks for a name again.
  const deleteSavedQuery = async (id: string) => {
    await DBService.DeleteQuery(id)
    setSavedQueries((current) => (current ?? []).filter((q) => q.id !== id))
    setTabs((current) => current.map((t) => (t.kind === 'query' && t.savedQueryId === id ? { ...t, savedQueryId: undefined } : t)))
  }

  const setTabDirty = (id: string, dirty: boolean) =>
    setDirtyTabs((current) => {
      if (current.has(id) === dirty) return current
      const next = new Set(current)
      if (dirty) next.add(id)
      else next.delete(id)
      return next
    })

  // Closes tabs of this workspace. If the active one goes, the tab the command
  // was used on (from) takes over, else the one to its left (tabActions.ts).
  const closeTabs = (ids: string[], from?: string) => {
    const next = activeAfterClose(workspaceTabs.map((t) => t.id), ids, activeTab, from)
    const gone = new Set(ids)
    setTabs((current) => current.filter((t) => !gone.has(t.id)))
    for (const id of ids) {
      setTabDirty(id, false)
      delete tabState.current[id]
    }
    if (next !== activeTab) setActiveTab(next)
  }
  // The tab bar's ✕, middle-click and Close commands: tabs with unsaved
  // edits close only once the user says so.
  const requestClose = (id: string, command: CloseCommand) => {
    const ids = tabsToClose(workspaceTabs.map((t) => t.id), id, command)
    const from = command === 'close' ? undefined : id
    if (ids.some((x) => dirtyTabs.has(x))) setClosing({ ids, from })
    else if (ids.length > 0) closeTabs(ids, from)
  }

  // A second tab like this one, right after it: a table with the same
  // filters, a query with the same SQL (not linked to its saved query), a
  // DynamoDB table from its first page, a PartiQL tab with the same text, a
  // MongoDB collection with the same filters or query with the same command.
  // A SQL tab's copy talks to the same engine.
  const duplicateTab = (id: string) => {
    const tab = workspaceTabs.find((t) => t.id === id)
    if (!tab || !workspace) return
    const state = tabState.current[id]
    let copy: Tab
    if (tab.kind === 'table') {
      duplicateSeq.current += 1
      copy = {
        id: `${tab.id}#${duplicateSeq.current}`, workspace, kind: 'table', engine: tab.engine, title: tab.title, table: tab.table,
        preset: { filters: state?.filters ?? tab.preset?.filters ?? [], seq: ++presetSeq.current },
      }
    } else if (tab.kind === 'query') {
      queryNumber.current += 1
      copy = { id: `query-${queryNumber.current}`, workspace, kind: 'query', engine: tab.engine, title: `${tab.title} (copy)`, initialSql: state?.sql ?? tab.initialSql ?? '' }
    } else if (tab.kind === 'dynamo-table') {
      duplicateSeq.current += 1
      copy = { id: `${tab.id}#${duplicateSeq.current}`, workspace, kind: 'dynamo-table', title: tab.title, table: tab.table }
    } else if (tab.kind === 'mongo-collection') {
      duplicateSeq.current += 1
      copy = {
        id: `${tab.id}#${duplicateSeq.current}`, workspace, kind: 'mongo-collection', title: tab.title, database: tab.database, collection: tab.collection,
        preset: { filters: state?.mongoFilters ?? tab.preset?.filters ?? [], seq: ++presetSeq.current },
      }
    } else if (tab.kind === 'mongo-query') {
      queryNumber.current += 1
      copy = { id: `query-${queryNumber.current}`, workspace, kind: 'mongo-query', title: `${tab.title} (copy)`, database: tab.database, initialText: state?.sql ?? tab.initialText ?? '' }
    } else if (tab.kind === 'dynamo-query') {
      queryNumber.current += 1
      copy = { id: `query-${queryNumber.current}`, workspace, kind: 'dynamo-query', title: `${tab.title} (copy)`, initialStatement: state?.sql ?? tab.initialStatement ?? '' }
    } else if (tab.kind === 'compare') {
      duplicateSeq.current += 1
      copy = { ...tab, id: `${workspace}|compare#${duplicateSeq.current}` }
    } else {
      return
    }
    setTabs((current) => {
      const at = current.findIndex((t) => t.id === id)
      return [...current.slice(0, at + 1), copy, ...current.slice(at + 1)]
    })
    setActiveTab(copy.id)
  }

  // Compare: a table tab's table on both sides of a new tab, after it; both
  // sides start with the filters it has applied.
  const compareTab = (id: string) => {
    const tab = workspaceTabs.find((t) => t.id === id)
    if (!tab || !workspace) return
    let copy: Tab
    duplicateSeq.current += 1
    const newId = `${workspace}|compare#${duplicateSeq.current}`
    if (tab.kind === 'table') {
      const filters = tabState.current[id]?.filters ?? tab.preset?.filters ?? []
      const presets = filters.length > 0 ? { left: { filters, seq: ++presetSeq.current }, right: { filters, seq: ++presetSeq.current } } : undefined
      copy = { id: newId, workspace, kind: 'compare', engine: tab.engine, title: compareTitle(tab.table, tab.table), left: tab.table, right: tab.table, presets }
    } else if (tab.kind === 'dynamo-table') {
      const table = dynamoTableInfo(tab.table)
      copy = { id: newId, workspace, kind: 'compare', engine: 'dynamo', title: compareTitle(table, table), left: table, right: table }
    } else if (tab.kind === 'mongo-collection') {
      // The same collection on both sides; each starts with the filters the tab has applied.
      const table = mongoTableInfo(tab.database, tab.collection)
      const filters = tabState.current[id]?.mongoFilters ?? tab.preset?.filters ?? []
      const mongoPresets = filters.length > 0 ? { left: { filters, seq: ++presetSeq.current }, right: { filters, seq: ++presetSeq.current } } : undefined
      copy = { id: newId, workspace, kind: 'compare', engine: 'mongo', title: compareTitle(table, table), left: table, right: table, mongoPresets }
    } else {
      return
    }
    setTabs((current) => {
      const at = current.findIndex((t) => t.id === id)
      return [...current.slice(0, at + 1), copy, ...current.slice(at + 1)]
    })
    setActiveTab(copy.id)
  }
  // A compare side shows another table: the tab's name follows, and that
  // side's starting filters (for the table before) are dropped.
  const pickCompareSide = (id: string, side: Side, table: TableInfo) => {
    setTabs((current) => current.map((t) => {
      if (t.id !== id || t.kind !== 'compare') return t
      const pair = withSide(t, side, table)
      return { ...t, ...pair, title: compareTitle(pair.left, pair.right), presets: { ...t.presets, [side]: undefined }, mongoPresets: { ...t.mongoPresets, [side]: undefined } }
    }))
  }
  // The tables a compare side can show: the connection's, as the sidebar lists them.
  const compareTables = (engine: SqlEngine | 'dynamo' | 'mongo'): TableInfo[] =>
    engine === 'dynamo' ? (dynamoTables ?? []).map((t) => dynamoTableInfo(t.name, t.itemCount))
    : engine === 'mongo' ? (mongoCollections ?? []).filter((c) => c.kind !== 'view').map((c) => mongoTableInfo(mongo?.database ?? '', c.name, c.count))
    : ((engine === 'clickhouse' ? chSchemas : engine === 'duckdb' ? fileSchemas : schemas) ?? []).flatMap((s) => s.tables ?? [])

  // ===== Query history and the tabs kept for the next start (history.ts, session.ts, useKeptTabs.ts) =====
  const kept = useKeptTabs({ tabs, setTabs, activeTabs, setActiveTabs, tabState, queryNumber, seq: duplicateSeq, presetSeq })
  const [historyVersion, setHistoryVersion] = useState(0) // a run was kept: the History panel reads again
  // The connections as the history and the kept tabs know them: no password.
  const sqlTarget = (engine: 'postgres' | 'clickhouse', c: { host: string; port: number; user: string; database: string }): ConnectionTarget =>
    ({ engine, host: c.host, port: c.port, user: c.user, database: c.database })
  const dynamoOf = (d: { connection: DynamoConnection; identity: AWSIdentity }) => dynamoTarget(d.connection.profile, d.connection.region, d.identity.account)
  const shownTarget = shownPostgres ? sqlTarget('postgres', shownPostgres) : shownClickHouse ? sqlTarget('clickhouse', shownClickHouse) : shownDynamo ? dynamoOf(shownDynamo)
    : shownFiles ? duckdbTarget(shownFiles.path, shownFiles.database) : null
  // A connection made (any way: the form, a saved connection, a URL, a
  // switch): its kept tabs come back when none of its tabs are open here.
  useEffect(() => {
    if (!connection) return
    const target = sqlTarget('postgres', connection)
    kept.connected({
      workspace: targetKey(connection), key: connectionKey(target), label: connectionLabel(target), engine: 'postgres',
      tables: async () => ((await DBService.ListTables()) ?? []).flatMap((s) => s.tables ?? []),
      probe: postgresTableThere,
      config: withPgSecurity({ host: connection.host, port: connection.port, user: connection.user, password: '', database: connection.database }),
    })
  }, [connection])
  useEffect(() => {
    if (!clickhouse) return
    const target = sqlTarget('clickhouse', clickhouse)
    kept.connected({
      workspace: `clickhouse|${targetKey(clickhouse)}`, key: connectionKey(target), label: connectionLabel(target), engine: 'clickhouse',
      tables: async () => ((await clickhouseApi.ListTables()) ?? []).flatMap((s) => s.tables ?? []),
    })
  }, [clickhouse])
  // A DuckDB database file keeps its tabs as a server does; a workspace in
  // memory (its tables gone once closed) only its query history.
  const historyOnly = useRef(new Map<string, { key: string; label: string; engine: HistoryEngine }>())
  useEffect(() => {
    if (!files) return
    const target = duckdbTarget(files.path, files.database)
    const ws = filesWorkspace(files)
    if (!files.path) {
      historyOnly.current.set(ws, { key: connectionKey(target), label: connectionLabel(target), engine: 'duckdb' })
      return
    }
    kept.connected({
      workspace: ws, key: connectionKey(target), label: connectionLabel(target), engine: 'duckdb',
      tables: async () => ((await duckdbApi.ListTables()) ?? []).flatMap((s) => s.tables ?? []),
    })
  }, [files])
  useEffect(() => {
    if (!dynamo) return
    const target = dynamoOf(dynamo)
    kept.connected({
      workspace: `dynamo|${dynamo.connection.profile}|${dynamo.connection.region}`, key: connectionKey(target), label: connectionLabel(target), engine: 'dynamo',
      tables: async () => ((await Dynamo.ListTableSummaries()) ?? []).map((t) => dynamoTableInfo(t.name, t.itemCount)),
    })
  }, [dynamo])
  // Each tab records its runs under its own connection, shown or not.
  const recorders = useRef(new Map<string, (run: RunRecord) => void>())
  const recorderFor = (ws: string) => {
    let record = recorders.current.get(ws)
    if (!record) {
      record = (run) => {
        const c = kept.connectionOf(ws) ?? historyOnly.current.get(ws)
        if (!c) return
        HistoryService.AddHistory({ id: '', key: c.key, label: c.label, engine: c.engine, at: 0, cut: false, ...run })
          .then(() => setHistoryVersion((v) => v + 1), () => { /* not kept: the run itself is not changed */ })
      }
      recorders.current.set(ws, record)
    }
    return record
  }
  // An entry of the History panel: a new query tab with its SQL (a PartiQL tab in DynamoDB).
  const openFromHistory = (entry: HistoryEntry) => {
    if (!workspace || (!sqlEngine && !shownDynamo)) return
    queryNumber.current += 1
    const id = `query-${queryNumber.current}`
    if (sqlEngine) openTab({ id, workspace, kind: 'query', engine: sqlEngine, title: `Query ${queryNumber.current}`, initialSql: entry.sql })
    else openTab({ id, workspace, kind: 'dynamo-query', title: `PartiQL ${queryNumber.current}`, initialStatement: entry.sql })
  }
  const historyPanel = shownTarget && sidebarView === 'history' && (
    <HistoryPanel connectionKey={connectionKey(shownTarget)} connectionLabel={connectionLabel(shownTarget)}
                  version={historyVersion} onOpen={openFromHistory} />
  )
  const leftOut = (workspace && kept.leftOut[workspace]) || []
  // ===== end of the query history and kept tabs =====

  const active = workspaceTabs.find((t) => t.id === activeTab)
  // For ⌘T, whose key handler outlives this render: which collection a new MongoDB query starts on.
  queryCollection.current = active?.kind === 'mongo-collection' ? active.collection : mongoCollections?.[0]?.name ?? 'collection'

  // Reload the open tab's rows, if it's a table tab (Postgres or DynamoDB)
  // or a MongoDB collection:
  // never the window (which closed every tab), and never a query tab's SQL
  // (it could change data again). The macOS menu's View → Reload asks the
  // same (menu_darwin.go); the key and the menu both firing for one ⌘R
  // counts once.
  refreshActive.current = () => {
    const now = Date.now()
    if (shownRedis) { // Redis: the key on screen and the key list read again
      if (recordingKeys.current || now - lastRefresh.current < 300) return
      lastRefresh.current = now
      redisWs.setRefresh((r) => r + 1); redisWs.reload()
      return
    }
    if (recordingKeys.current || now - lastRefresh.current < 300 || (active?.kind !== 'table' && active?.kind !== 'dynamo-table' && active?.kind !== 'compare' && active?.kind !== 'mongo-collection')) return
    lastRefresh.current = now
    setRefreshes((current) => ({ ...current, [active.id]: (current[active.id] ?? 0) + 1 }))
  }
  useEffect(() => Events.On('spydb:refresh-tab', () => refreshActive.current()), [])

  // ⌘W / Ctrl+W (and the macOS menu's File → Close Tab): close the active
  // tab, one per press; a tab with unsaved edits asks first (requestClose).
  // The key and the menu both firing for one press counts once.
  closeActive.current = () => {
    const now = Date.now()
    if (shownRedis) { // Redis's own tabs: a key, the Console, the Monitor
      if (recordingKeys.current || now - lastClose.current < 250 || !redisWs.active) return
      lastClose.current = now
      redisWs.closeTab(redisWs.active)
      return
    }
    if (recordingKeys.current || now - lastClose.current < 250 || !activeTab || closing) return
    lastClose.current = now
    requestClose(activeTab, 'close')
  }
  useEffect(() => Events.On('spydb:close-tab', () => closeActive.current()), [])

  // The Keyboard shortcuts panel's own key (⌘/ by default): anywhere, connected or not.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!recordingKeys.current && matches(e, keys.current.shortcuts, isMac)) {
        e.preventDefault()
        setShortcutsOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // ----- The File actions: the rail's More menu, the macOS File menu
  // (fileActionEvent in Go) and ⌘⇧N / ⌘O (Ctrl+Shift+N / Ctrl+O). Each one
  // works on the database on screen (fileActions.ts, connectionString.ts).
  const shownEngine: ShownEngine = shownPostgres ? 'postgres' : shownClickHouse ? 'clickhouse' : shownFiles ? 'duckdb' : shownDynamo ? 'dynamo' : null
  const copyTarget: CopyTarget = shownPostgres ? { engine: 'postgres', info: shownPostgres }
    : shownClickHouse ? { engine: 'clickhouse', info: shownClickHouse }
    : shownDynamo ? { engine: 'dynamo' } : shownFiles ? { engine: 'files' } : null
  const say = (text: string, error = false) => setNotice({ text, error })
  // ----- The connections open when SpyDB quit, opened again at its start -----
  // Go keeps them (reopen/, SessionService.Reopening), passwords and all,
  // and each database's service opens its own; their kept tabs then come
  // back (useKeptTabs). The database shown last shows again. One that fails
  // (a server down, a VPN off) says why, and the next start tries again; a
  // connection made by hand meanwhile stays.
  const [reopenNote, setReopenNote] = useState<{ waiting: Engine[]; failed: string[] }>({ waiting: [], failed: [] })
  const shownRead = useRef(false) // the start read the database shown last: from now on a change is kept
  useEffect(() => {
    if (reopenStarted) { shownRead.current = true; return } // React's second run of effects in development
    reopenStarted = true
    const reopenOne = async (e: Engine) => {
      switch (e) {
        case 'postgres': { const info = await DBService.Reopen(); if (info) setConnection((cur) => cur ?? info); break }
        case 'clickhouse': { const info = await ClickHouse.Reopen(); if (info) setClickhouse((cur) => cur ?? info); break }
        case 'mongo': { const info = await Mongo.Reopen(); if (info) setMongo((cur) => cur ?? info); break }
        case 'redis': { const info = await Redis.Reopen(); if (info) setRedis((cur) => cur ?? info); break }
        case 'dynamo': { const r = await Dynamo.Reopen(); if (r) setDynamo((cur) => cur ?? { connection: r.connection, identity: r.identity }); break }
        case 'files': { const o = await Files.Reopen(); if (o) filesOpenedRef.current(o, false); break }
      }
    }
    const reopenAll = async () => {
      const r = await SessionService.Reopening()
      const known = (id: string): id is Engine => ENGINES.some((e) => e.id === id)
      if (r.shown && known(r.shown)) setEngine(r.shown)
      shownRead.current = true
      const engines = (r.engines ?? []).filter(known)
      setReopenNote({ waiting: engines, failed: [] })
      await Promise.all(engines.map(async (e) => {
        let failed: string | null = null
        try { await reopenOne(e) } catch (err) { failed = errorMessage(err) }
        setReopenNote((n) => ({ waiting: n.waiting.filter((w) => w !== e), failed: failed ? [...n.failed, failed] : n.failed }))
      }))
    }
    reopenAll().catch(() => { shownRead.current = true }) // no SessionService (an old Go side): nothing to reopen
  }, [])
  useEffect(() => { if (shownRead.current) SessionService.SetShown(engine).catch(() => {}) }, [engine])
  // A SQL file picked: a new query tab (PartiQL in DynamoDB) named after it, with its text.
  const openSqlFile = (file: SqlFile) => {
    queryNumber.current += 1
    const tab = sqlFileTab(shownEngine, workspace, `query-${queryNumber.current}`, file)
    if ('error' in tab) say(tab.error, true)
    else openTab(tab)
  }
  openSqlFileRef.current = openSqlFile
  const importSqlFile = async () => {
    if (!shownEngine || !workspace) return say(NOT_CONNECTED, true)
    // The server build has no native dialog: the page's own file input picks the file (onSqlFilePicked).
    if (desktop.current === false) return sqlInput.current?.click()
    if (dialogOpen.current) return // a second ⌘O while the dialog is open
    dialogOpen.current = true
    try {
      const file = await FileService.OpenSQLFile()
      if (file) openSqlFileRef.current(file) // the screen as it is after the dialog
    } catch (err) {
      say(errorMessage(err), true)
    } finally {
      dialogOpen.current = false
      // The macOS menu's copy of the same ⌘O can come when the dialog closes: it is not a new press.
      lastFileAction.current = { action: 'import-sql', at: Date.now() }
    }
  }
  const onSqlFilePicked = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget
    const picked = input.files?.[0]
    input.value = '' // so that the same file picked again is a new pick
    if (!picked) return
    try {
      openSqlFileRef.current(await readSqlFile(picked))
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  const copyConnection = async (withPassword: boolean) => {
    const state = copyState(copyTarget)
    if (state.off || !copyTarget || copyTarget.engine === 'dynamo' || copyTarget.engine === 'files') return say(state.off ?? NOT_CONNECTED, true)
    if (withPassword && !state.password) return say(NO_PASSWORD, true)
    try {
      // The password is not in the page's state: Go gives it for this copy only.
      const password = !withPassword ? '' : copyTarget.engine === 'postgres' ? await DBService.ConnectionPassword() : await ClickHouse.ConnectionPassword()
      await copyText(connectionString(copyTarget, password))
      say(withPassword ? 'Copied the connection string. The password is in it.' : 'Copied the connection string.')
    } catch (err) {
      say(`Couldn’t copy: ${errorMessage(err)}`, true)
    }
  }
  const newWindow = async () => {
    try {
      await FileService.NewWindow()
      say('Opening a new window…')
    } catch (err) {
      say(errorMessage(err), true)
    }
  }
  fileActionRef.current = (action: FileAction) => {
    const now = Date.now()
    if (isRepeat(lastFileAction.current, action, now)) return // the key and the macOS menu, for one press
    lastFileAction.current = { action, at: now }
    setMoreMenu(null)
    if (action === 'new-window') newWindow()
    else if (action === 'import-sql') importSqlFile()
    else if (action === 'copy-connection') copyConnection(false)
    else if (action === 'copy-connection-password') copyConnection(true)
  }
  useEffect(() => Events.On('spydb:file-action', (ev) => {
    if (recordingKeys.current) return // the Keyboard shortcuts panel is waiting for keys: a menu key is for it
    if (typeof ev.data === 'string' && FILE_ACTIONS.includes(ev.data as FileAction)) fileActionRef.current(ev.data as FileAction)
  }), [])
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (recordingKeys.current) return
      const action = fileShortcut(e, { newWindow: keys.current.newWindow, importSql: keys.current.importSql, mac: isMac })
      if (!action || e.defaultPrevented) return // an editor used the key itself (Ctrl+O in CodeMirror on macOS)
      e.preventDefault()
      fileActionRef.current(action)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), notice.ms ?? 3000)
    return () => clearTimeout(timer)
  }, [notice])
  const copy = copyState(copyTarget)
  // DynamoDB shows both copy items off; a connection without a password, only the first.
  const showPasswordItem = copy.password || copyTarget?.engine === 'dynamo' || copyTarget?.engine === 'files'
  const moreItems: MenuItem[] = [
    { label: 'New window', shortcut: keyLabel(bindings.newWindow, isMac), onClick: () => fileActionRef.current('new-window') },
    { label: 'Import SQL file…', shortcut: keyLabel(bindings.importSql, isMac), onClick: () => fileActionRef.current('import-sql') },
    { label: 'Keyboard shortcuts…', shortcut: keyLabel(bindings.shortcuts, isMac), onClick: () => { setMoreMenu(null); setShortcutsOpen(true) } },
    'separator',
    { label: 'Copy connection string', onClick: () => fileActionRef.current('copy-connection'), disabled: !!copy.off, note: showPasswordItem ? undefined : copy.off ?? undefined },
    ...(showPasswordItem ? [{ label: 'Copy connection string with password', onClick: () => fileActionRef.current('copy-connection-password'), disabled: !!copy.off, note: copy.off ?? undefined }] : []),
  ]

  const activeTable = active?.kind === 'table' ? active.table.qualifiedName : null
  const activeDynamoTable = active?.kind === 'dynamo-table' ? active.table : null
  // The sidebar marks the open collection only when it is of the sidebar's database.
  const activeCollection = active?.kind === 'mongo-collection' && active.database === shownMongo?.database ? active.collection : null
  const collectionNames = (mongoCollections ?? []).map((c) => c.name)

  // ----- Find a value in every table (FindValueDialog.tsx) -----
  // ⇧⌘F / Ctrl+Shift+F or the sidebar's button opens it for the connection
  // shown. Closed, it keeps its results until another connection is shown.
  // A hit clicked opens its table filtered on that column (or key).
  const [finder, setFinder] = useState<{ workspace: string; shown: boolean } | null>(null)
  const findEngine: FindEngine | null = shownPostgres ? 'postgres' : shownClickHouse ? 'clickhouse' : shownDynamo ? 'dynamo' : null
  const openFinder = () => { if (workspace) setFinder({ workspace, shown: true }) }
  useEffect(() => setFinder((f) => (f && f.workspace !== workspace ? null : f)), [workspace])
  useEffect(() => {
    if (!workspace) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (!recordingKeys.current && matches(e, keys.current.findValue, isMac)) {
        e.preventDefault()
        setFinder({ workspace, shown: true })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [workspace])
  const openFound = (o: Outcome, hit: Hit, value: string, part: boolean) => {
    setFinder((f) => f && { ...f, shown: false })
    if (!workspace) return
    if (shownDynamo) {
      const id = `${workspace}|dynamo:${o.table}`
      const preset = { filters: [dynamoFilter(hit, value)], seq: ++presetSeq.current }
      setTabs((current) => current.some((t) => t.id === id)
        ? current.map((t) => (t.id === id && t.kind === 'dynamo-table' ? { ...t, preset } : t))
        : [...current, { id, workspace, kind: 'dynamo-table', title: o.table, table: o.table, preset }])
      setActiveTab(id)
      return
    }
    const table = ((sqlEngine === 'clickhouse' ? chSchemas : schemas) ?? []).find((s) => s.name === o.schema)?.tables?.find((t) => t.name === o.table)
      ?? { schema: o.schema, name: o.table, kind: 'table', qualifiedName: o.qualifiedName, estimatedRows: o.estimatedRows }
    const id = `${workspace}|table:${table.qualifiedName}`
    const preset = { filters: [sqlFilter(hit, value, part)], seq: ++presetSeq.current }
    setTabs((current) => current.some((t) => t.id === id)
      ? current.map((t) => (t.id === id && t.kind === 'table' ? { ...t, preset } : t))
      : [...current, { id, workspace, kind: 'table', engine: sqlEngine ?? 'postgres', title: table.name, table, preset }])
    setActiveTab(id)
  }

  return (
    <ShortcutsContext.Provider value={shortcutsState}>
    <MarksProvider value={marksState}>
    <NearbyProvider value={nearby}>
    <div className={`app${shownMarkHex ? ' marked' : ''}${shownMark?.production ? ' production' : ''}`}
         style={shownMarkHex ? { ['--mark' as string]: shownMarkHex } : undefined}>
      {/* Sits under the macOS traffic lights; drags the window. */}
      <header className="titlebar">
        <span className="titlebar-title">SpyDB</span>
        {shownPostgres && (
          <span className="titlebar-status">
            {shownMark?.production ? <span className="titlebar-prod"><ShieldIcon /> Production</span> : <span className="status-dot" aria-hidden="true" />}
            {shownPostgres.database}
          </span>
        )}
        {shownDynamo && (
          <span className="titlebar-status">
            {shownMark?.production ? <span className="titlebar-prod"><ShieldIcon /> Production</span> : <span className="status-dot" aria-hidden="true" />}
            {shownDynamo.connection.profile} · {shownDynamo.connection.region}
          </span>
        )}
        {shownClickHouse && (
          <span className="titlebar-status">
            {shownMark?.production ? <span className="titlebar-prod"><ShieldIcon /> Production</span> : <span className="status-dot" aria-hidden="true" />}
            {shownClickHouse.database}
          </span>
        )}
        {shownMongo && (
          <span className="titlebar-status">
            {shownMark?.production ? <span className="titlebar-prod"><ShieldIcon /> Production</span> : <span className="status-dot" aria-hidden="true" />}
            {shownMongo.database}
          </span>
        )}
        {shownFiles && (
          <span className="titlebar-status">
            {shownMark?.production ? <span className="titlebar-prod"><ShieldIcon /> Production</span> : <span className="status-dot" aria-hidden="true" />}
            {shownFiles.database}
          </span>
        )}
      </header>

      <div className="workspace">
        <nav className="rail" aria-label="Sidebar">
            {ENGINES.map(({ id, label, short, logo }) => (
              <button key={id} type="button" className={`rail-btn rail-engine rail-engine-${id}${engine === id ? ' active' : ''}`}
                      onClick={() => showEngine(id)} aria-pressed={engine === id} aria-label={label}
                      title={`${label}${connectedTo[id] ? ' · connected' : ''}${engine === id ? ' · shown' : ''}`}>
                <span className="rail-engine-logo">{logo()}</span>
                <span className="rail-engine-short">{short}</span>
                {connectedTo[id] && <span className="rail-engine-dot" aria-label="connected" style={railDot(id)} />}
              </button>
            ))}
            {(sqlEngine || shownDynamo) && <span className="rail-sep" aria-hidden="true" />}
            {(sqlEngine || shownDynamo) && (
              <>
                <button type="button" className={sidebarView === 'tables' || (shownDynamo && sidebarView === 'queries') ? 'rail-btn active' : 'rail-btn'}
                        onClick={() => setSidebarView('tables')} aria-pressed={sidebarView === 'tables'} title={shownDynamo ? 'Tables' : 'Tables & views'}>
                  <TableIcon />
                </button>
                {sqlEngine && (
                  <button type="button" className={sidebarView === 'queries' ? 'rail-btn active' : 'rail-btn'}
                          onClick={() => setSidebarView('queries')} aria-pressed={sidebarView === 'queries'} title="Saved queries">
                    <CodeIcon />
                  </button>
                )}
                <button type="button" className={sidebarView === 'history' ? 'rail-btn rail-history active' : 'rail-btn rail-history'}
                        onClick={() => setSidebarView('history')} aria-pressed={sidebarView === 'history'} aria-label="History" title="History: the queries you ran">
                  <ClockIcon />
                </button>
              </>
            )}
            <NearbyButton />
            <button type="button" className="rail-btn rail-more" aria-label="More" aria-haspopup="menu" aria-expanded={!!moreMenu}
                    title="More: new window, import a SQL file, copy the connection string"
                    onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMoreMenu({ x: r.right + 6, y: r.bottom }) }}>
              <MoreIcon />
            </button>
            <button type="button" className="rail-btn rail-theme" onClick={() => setThemePickerOpen(true)}
                    aria-label="Theme" title={`Theme: ${themeById(theme).name}`}>
              <PaletteIcon />
            </button>
          </nav>
        {onConnectScreen && (
          <ConnectionsSidebar
            engine={engine}
            postgres={{ lists, error: listsError, selectedId: selectedSaved }}
            dynamo={{ profiles: dynamoProfiles, keys: dynamoKeys, error: dynamoProfilesError, selected: dynamoProfile, selectedKeys: dynamoSelectedKeys }}
            clickhouse={{ lists: chLists, error: chListsError, selectedId: chSelectedSaved }}
            mongo={{ lists: mongoLists, error: mongoListsError, selectedId: mongoSelected }}
            redis={{ lists: redisLists, error: redisListsError, selectedId: redisSelected }}
            files={{ recent: recentFiles, error: recentFilesError, selected: pickedFile }}
            onPickFile={pickFromSidebar.file}
            onForgetFile={forgetFile}
            onPickRedis={pickFromSidebar.redis}
            onDeleteRedis={deleteRedisSaved}
            onNew={newForEngine}
            onPickPostgres={pickFromSidebar.postgres}
            onPickDynamo={pickFromSidebar.dynamo}
            onPickDynamoKeys={pickFromSidebar.dynamoKeys}
            onPickClickHouse={pickFromSidebar.clickhouse}
            onPickMongo={pickFromSidebar.mongo}
            onDeleteDynamoKeys={deleteDynamoKeys}
            onDeletePostgres={deleteSaved}
            onDeleteClickHouse={deleteChSaved}
            onDeleteMongo={deleteMongoSaved}
          />
        )}
        {shownPostgres && (
          <SchemaSidebar
            content={sidebarView === 'queries' ? (
              <SavedQueriesPanel
                queries={savedQueries}
                error={queriesError}
                loading={queriesLoading}
                currentDatabase={shownPostgres.database}
                onRefresh={loadSavedQueries}
                onOpen={openSavedQuery}
                onRename={renameSavedQuery}
                onDelete={deleteSavedQuery}
              />
            ) : historyPanel || undefined}
            contentLabel={sidebarView === 'history' ? 'History' : undefined}
            databasePicker={<DatabasePicker connection={shownPostgres} lists={DBService} onSwitchDatabase={switchDatabase} onSwitchConnection={switchConnection} />}
            schemas={schemas}
            loading={schemasLoading}
            error={schemasError}
            onRefresh={loadSchemas}
            onImportFile={() => setImportOpen(true)}
            onNewTable={() => setNewTableOpen(true)}
            activeTable={activeTable}
            onOpenTable={openTable}
            onTableDetails={(table) => setDetails({ engine: 'postgres', table })}
            onOpenPalette={() => setPaletteOpen(true)}
            onFindValue={openFinder}
            connection={shownPostgres}
            markKey={markKeyOf.postgres ?? undefined}
            onShowConnections={openConnections}
            onShowMonitor={openMonitor}
            onShowDiagram={(schema) => openDiagram(schema)}
            tableMenu={(t) => [{ label: 'Show in ER diagram', onClick: () => openDiagram(t.schema, t.name) }]}
            onDisconnect={disconnect}
            disconnecting={disconnecting}
          />
        )}
        {shownClickHouse && (
          <SchemaSidebar
            content={sidebarView === 'queries' ? (
              <SavedQueriesPanel
                queries={savedQueries}
                error={queriesError}
                loading={queriesLoading}
                currentDatabase={shownClickHouse.database}
                onRefresh={loadSavedQueries}
                onOpen={openSavedQuery}
                onRename={renameSavedQuery}
                onDelete={deleteSavedQuery}
              />
            ) : historyPanel || undefined}
            contentLabel={sidebarView === 'history' ? 'History' : undefined}
            databasePicker={<DatabasePicker connection={shownClickHouse} lists={ClickHouse} onSwitchDatabase={switchChDatabase} onSwitchConnection={switchChConnection} />}
            schemas={chSchemas}
            loading={chSchemasLoading}
            error={chSchemasError}
            onRefresh={loadChSchemas}
            activeTable={activeTable}
            onOpenTable={openTable}
            onTableDetails={(table) => setDetails({ engine: 'clickhouse', table })}
            onOpenPalette={() => setPaletteOpen(true)}
            onFindValue={openFinder}
            connection={shownClickHouse}
            markKey={markKeyOf.clickhouse ?? undefined}
            server={{ label: 'ClickHouse', short: 'CH' }}
            onDisconnect={disconnectClickHouse}
            disconnecting={disconnecting}
          />
        )}
        {shownFiles && (
          <SchemaSidebar
            content={sidebarView === 'queries' ? (
              <SavedQueriesPanel
                queries={savedQueries}
                error={queriesError}
                loading={queriesLoading}
                currentDatabase={shownFiles.database}
                onRefresh={loadSavedQueries}
                onOpen={openSavedQuery}
                onRename={renameSavedQuery}
                onDelete={deleteSavedQuery}
              />
            ) : historyPanel || undefined}
            contentLabel={sidebarView === 'history' ? 'History' : undefined}
            databasePicker={null}
            schemas={fileSchemas}
            loading={fileSchemasLoading}
            error={fileSchemasError}
            onRefresh={loadFileSchemas}
            onImportFile={shownFiles.readOnly ? undefined : () => setAddFilesOpen(true)}
            importText={{ label: 'Add files', title: 'Add CSV, Excel, Parquet or JSON files to this workspace' }}
            activeTable={activeTable}
            onOpenTable={openTable}
            tableMenu={fileTableMenu}
            onOpenPalette={() => setPaletteOpen(true)}
            connection={shownFiles}
            server={{ label: 'DuckDB', short: 'DuckDB' }}
            footerHost={{
              text: `${shownFiles.path ? 'DuckDB file' : 'Not saved to a file'}${shownFiles.readOnly ? ' · read-only' : ''} · DuckDB ${shownFiles.serverVersion}`,
              title: shownFiles.path ? `${shownFiles.path}${shownFiles.readOnly ? ' (read-only: the file can’t be written)' : ''}` : 'A workspace in memory: its tables go when it closes, unless saved as a DuckDB database',
            }}
            footerButtons={(
              <button type="button" className="sidebar-icon-btn" onClick={openFilesSaveMenu}
                      aria-label="Save" title={shownFiles.path ? 'Save the rows shown (a query result, a table) as CSV or Excel' : 'Save the rows shown as CSV or Excel, or the whole workspace as a DuckDB database'}>
                <SaveIcon />
              </button>
            )}
            disconnectLabel="Close workspace"
            onDisconnect={() => closeFiles()}
            disconnecting={disconnecting}
          />
        )}
        {shownMongo && (
          <MongoSidebar connection={shownMongo} collections={mongoCollections} loading={mongoCollectionsLoading}
                        error={mongoCollectionsError} onRefresh={loadMongoCollections}
                        activeCollection={activeCollection} onOpenCollection={(name, database) => openMongoCollection(name, database)}
                        others={otherDatabases(shownMongo.database, mongoAll?.conn === shownMongo.conn ? mongoAll.list : null)}
                        othersNote={paletteNote(mongoAll?.conn === shownMongo.conn ? mongoAll.list : null, mongoAllState.loading, mongoAllState.error)}
                        onWantOthers={loadAllCollections}
                        onOpenPalette={() => setPaletteOpen(true)}
                        onSwitchDatabase={switchMongoDatabase} onSwitchConnection={switchMongoConnection}
                        onDisconnect={disconnectMongo} disconnecting={disconnecting} />
        )}
        {shownRedis && <RedisSidebar ws={redisWs} onSwitchDatabase={switchRedisDatabase} onDisconnect={disconnectRedis} disconnecting={disconnecting} />}
        {shownDynamo && (
          <DynamoSidebar content={historyPanel || undefined} connection={shownDynamo.connection} identity={shownDynamo.identity}
                         tables={dynamoTables} loading={dynamoTablesLoading} error={dynamoTablesError}
                         onRefresh={loadDynamoTables} onOpenPalette={() => setPaletteOpen(true)} onFindValue={openFinder}
                         activeTable={activeDynamoTable} onOpenTable={openDynamoTable} onTableDetails={(table) => setDetails({ engine: 'dynamo', table })}
                         onDisconnect={disconnectDynamo} disconnecting={disconnecting} />
        )}
        <SqlSchemaContext.Provider value={completion}>
        <main className={shownPostgres || shownDynamo || shownClickHouse || shownMongo || shownRedis || shownFiles ? 'main-area' : 'content'}>
          {/* Stays mounted (and renders nothing) while connected or on another engine, so the form keeps its values. */}
          <ConnectionForm
            connection={connection}
            onConnectionChange={changeConnection}
            request={formRequest}
            onSaved={(c) => { setSelectedSaved(c.id); loadLists() }}
            hidden={engine !== 'postgres'}
          />
          <ClickHouseConnectionForm
            connection={clickhouse}
            onConnectionChange={changeClickHouse}
            request={chFormRequest}
            onSaved={(c) => { setChSelectedSaved(c.id); loadChLists() }}
            hidden={engine !== 'clickhouse'}
          />
          {/* Mounted like Postgres's form, so it keeps its values and picks up a connection a window reload left open. */}
          <MongoConnectForm
            connection={mongo}
            onConnectionChange={setMongo}
            request={mongoFormRequest}
            onSaved={(c) => { setMongoSelected(c.id); loadMongoLists() }}
            hidden={engine !== 'mongo'}
          />
          <RedisConnectForm
            connection={redis}
            onConnectionChange={setRedis}
            request={redisFormRequest}
            onSaved={(c) => { setRedisSelected(c.id); loadRedisLists() }}
            hidden={engine !== 'redis'}
          />
          {shownRedis && <RedisMain ws={redisWs} />}
          <FilesStart hidden={engine !== 'files' || !!files} desktop={desktopBuild} path={pickedFile} onOpened={filesOpened}
                      onSearch={canSearchFiles ? () => setPaletteOpen(true) : undefined} searchKeys={keyLabel(bindings.palette, isMac)} />
          {/* Mounted whenever DynamoDB is signed out (hidden behind another database's form), so the
              sidebar's DynamoDB list has its profiles and a pick there lands in it. */}
          {!dynamo && (
            <div hidden={engine !== 'dynamo'}>
              <DynamoSignIn onConnect={(connection, identity) => { setDynamo({ connection, identity }); setDynamoPick(null) }} pick={dynamoPick}
                            onProfiles={(list, error) => { setDynamoProfiles(list); setDynamoProfilesError(error) }}
                            onSavedKeys={setDynamoKeys} onProfileChange={setDynamoProfile} />
            </div>
          )}
          {reopenNote.waiting.length > 0 && (
            <div className="session-note reopen-note" role="status">
              <span>Reconnecting to {reopenNote.waiting.map((e) => ENGINES.find((x) => x.id === e)?.label ?? e).join(', ')}, as open when SpyDB closed…</span>
            </div>
          )}
          {reopenNote.waiting.length === 0 && reopenNote.failed.length > 0 && (
            <div className="session-note reopen-note error" role="alert">
              <span>{reopenNote.failed.join(' ')}</span>
              <button type="button" className="sidebar-icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => setReopenNote({ waiting: [], failed: [] })}><XIcon /></button>
            </div>
          )}
          {workspace && leftOut.length > 0 && (
            <div className="session-note" role="status">
              <span>
                SpyDB left out the {leftOut.length === 1 ? 'tab of 1 table that no longer exists' : `tabs of ${leftOut.length} tables that no longer exist`}: {leftOut.join(', ')}
              </span>
              <button type="button" className="sidebar-icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => kept.dismissLeftOut(workspace)}><XIcon /></button>
            </div>
          )}
          {shownDynamo && workspaceTabs.length === 0 && (
            <div className="workspace-empty">
              <span className="workspace-empty-icon"><TableIcon /></span>
              <p className="workspace-empty-title">DynamoDB · {shownDynamo.connection.region}</p>
              <p className="workspace-empty-text">
                Signed in as {shownDynamo.identity.arn.split('/').pop()} (account {shownDynamo.identity.account}) with the profile “{shownDynamo.connection.profile}”.
                Pick a table on the left to see its items, or <button type="button" className="link-btn" onClick={() => setPaletteOpen(true)}>search tables</button> with <span className="keys"><kbd>{keyLabel(bindings.palette, isMac)}</kbd></span>.
                Press <span className="keys"><kbd>{keyLabel(bindings.newQuery, isMac)}</kbd></span> for a PartiQL tab, or click <kbd>&lt;/&gt;</kbd> in a table.
              </p>
            </div>
          )}
          {shownMongo && workspaceTabs.length === 0 && (
            <div className="workspace-empty">
              <span className="workspace-empty-icon"><TableIcon /></span>
              <p className="workspace-empty-title">MongoDB · {shownMongo.database}</p>
              <p className="workspace-empty-text">
                Connected to {shownMongo.host}{shownMongo.user ? ` as ${shownMongo.user}` : ''} (MongoDB {shownMongo.serverVersion}, {shownMongo.topology}).
                Pick a collection on the left, or <button type="button" className="link-btn" onClick={() => setPaletteOpen(true)}>search collections</button> with <span className="keys"><kbd>{keyLabel(bindings.palette, isMac)}</kbd></span>.
                Press <span className="keys"><kbd>{keyLabel(bindings.newQuery, isMac)}</kbd></span> for a query tab, or click <kbd>&lt;/&gt;</kbd> in a collection.
              </p>
            </div>
          )}
          {shownFiles && workspaceTabs.length === 0 && (
            <div className="workspace-empty">
              <span className="workspace-empty-icon"><TableIcon /></span>
              <p className="workspace-empty-title">{shownFiles.database}</p>
              <p className="workspace-empty-text">
                Pick a table or file on the left{shownFiles.readOnly ? '' : <>, or <button type="button" className="link-btn" onClick={() => setAddFilesOpen(true)}>add files</button></>}.
                Press <span className="keys"><kbd>{keyLabel(bindings.newQuery, isMac)}</kbd></span> for SQL: DuckDB reads files itself too, e.g. <code>SELECT * FROM 'data.csv'</code>.
              </p>
            </div>
          )}
          {sqlEngine && !shownFiles && workspaceTabs.length === 0 && (
            <div className="workspace-empty">
              <span className="workspace-empty-icon"><TableIcon /></span>
              <p className="workspace-empty-title">Open a table</p>
              <p className="workspace-empty-text">
                Pick one from the sidebar, or <button type="button" className="link-btn" onClick={() => setPaletteOpen(true)}>search tables</button> with <span className="keys"><kbd>{keyLabel(bindings.palette, isMac)}</kbd></span>.
                Press <span className="keys"><kbd>{keyLabel(bindings.newQuery, isMac)}</kbd></span> for a new query, or click <kbd>&lt;/&gt;</kbd> in a table to write SQL.
              </p>
            </div>
          )}
          {workspace && workspaceTabs.length > 0 && (
            <TabBar tabs={workspaceTabs} activeId={activeTab} onSelect={setActiveTab} onClose={requestClose} onReorder={reorderTab}
                    onDuplicate={duplicateTab} onCompare={compareTab} dirtyIds={dirtyTabs} onNewQuery={sqlEngine ? newQueryTab : shownMongo ? newMongoQueryTab : newPartiqlTab}
                    end={shownMark?.production ? <ProdPill /> : undefined} />
          )}
          {/* A tab mounts the first time it shows, then stays mounted, other connections' and while
              disconnected too (hidden), so coming back keeps its page, filters, SQL, results and
              unsaved edits. One never shown yet reads nothing (see everShown). */}
          {tabs.map((tab) => {
            const shown = tab.workspace === workspace && tab.id === activeTab
            if (shown) everShown.current.add(tab.id)
            if (!everShown.current.has(tab.id)) return null
            // A SQL tab's engine: its calls, its sidebar to reload, and its autocomplete (ClickHouse's columns over Postgres's).
            const ch = (tab.kind === 'table' || tab.kind === 'query' || tab.kind === 'compare') && tab.engine === 'clickhouse'
            const duck = (tab.kind === 'table' || tab.kind === 'query' || tab.kind === 'compare') && tab.engine === 'duckdb'
            const onSchemaChange = tab.kind === 'compare' && tab.engine === 'dynamo' ? loadDynamoTables
              : tab.kind === 'compare' && tab.engine === 'mongo' ? loadMongoCollections : ch ? loadChSchemas : duck ? loadFileSchemas : loadSchemas
            const panel = (
              <div key={tab.id} role="tabpanel" className={`tab-panel tab-panel-${tab.kind}`} hidden={!shown}>
                {tab.kind === 'table' && (
                  <TableTab api={apiFor(tab.engine)} table={tab.table} tabId={tab.id} preset={tab.preset} onSchemaChange={onSchemaChange}
                            onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)} onFollow={followKey}
                            onFiltersChange={(filters) => { tabState.current[tab.id] = { ...tabState.current[tab.id], filters }; kept.schedule() }}
                            onViewChange={(view) => { tabState.current[tab.id] = { ...tabState.current[tab.id], ...view }; kept.schedule() }}
                            refreshSignal={refreshes[tab.id]} onOpenSql={openSqlInTab} production={productionOf(tab.engine)} />
                )}
                {tab.kind === 'query' && (
                  <QueryTab api={apiFor(tab.engine)} tabId={tab.id} title={tab.title} initialSql={tab.initialSql ?? ''} linked={!!tab.savedQueryId}
                            database={(ch ? clickhouse?.database : duck ? files?.database : connection?.database) ?? ''} active={shown} onSchemaChange={onSchemaChange}
                            onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)}
                            onSaveQuery={(sql, name) => saveQueryFromTab(tab.id, sql, name)}
                            onSqlChange={(sql) => { tabState.current[tab.id] = { ...tabState.current[tab.id], sql }; kept.schedule() }}
                            production={productionOf(tab.engine)}
                            onSend={(sql, selection) => nearby.openCompose({ sql, selection, engine: tab.engine, database: (ch ? clickhouse?.database : duck ? files?.database : connection?.database) ?? '' })} />
                )}
                {tab.kind === 'connections' && (
                  <ServerConnectionsPanel config={tab.config} temporary={false} />
                )}
                {tab.kind === 'monitor' && <MonitorTab shown={shown} onOpenSql={openSqlInTab} />}
                {tab.kind === 'diagram' && (
                  <DiagramTab schemas={tab.schemas} level={tab.level} moved={tab.moved} focus={tab.focus} shown={shown}
                              allSchemas={tab.workspace === workspace ? (schemas ?? []).map((x) => x.name) : tab.schemas}
                              onOpenTable={openTableByName}
                              onStateChange={(d) => {
                                tabState.current[tab.id] = { ...tabState.current[tab.id], diagram: d }
                                kept.schedule()
                                const title = diagramTitle(d.schemas)
                                setTabs((current) => current.map((t) => (t.id === tab.id && t.kind === 'diagram' && t.title !== title ? { ...t, title, schemas: d.schemas } : t)))
                              }} />
                )}
                {tab.kind === 'dynamo-table' && (
                  <DynamoTableTab table={tab.table} preset={tab.preset} refreshSignal={refreshes[tab.id]} onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)} />
                )}
                {tab.kind === 'compare' && (
                  <CompareTab tabId={tab.id} engine={tab.engine} left={tab.left} right={tab.right} presets={tab.presets}
                              mongo={{ conn: mongo?.conn ?? 0, shown, collections: collectionNames, presets: tab.mongoPresets }}
                              tables={compareTables(tab.engine)} refreshSignal={refreshes[tab.id]}
                              onPick={(side, table) => pickCompareSide(tab.id, side, table)} onSchemaChange={onSchemaChange}
                              onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)} onFollow={followKey} />
                )}
                {tab.kind === 'mongo-collection' && (
                  <MongoCollectionTab database={tab.database} collection={tab.collection} tabId={tab.id} conn={mongo?.conn ?? 0} shown={shown}
                                      collections={collectionNames} preset={tab.preset}
                                      onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)}
                                      onFiltersChange={(filters) => { tabState.current[tab.id] = { ...tabState.current[tab.id], mongoFilters: filters } }}
                                      onCollectionsChange={loadMongoCollections} refreshSignal={refreshes[tab.id]} />
                )}
                {tab.kind === 'mongo-query' && (
                  <MongoQueryTab tabId={tab.id} database={tab.database} initialText={tab.initialText ?? ''} active={shown} collections={collectionNames}
                                 onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)} onRan={loadMongoCollections}
                                 onTextChange={(sql) => { tabState.current[tab.id] = { ...tabState.current[tab.id], sql } }} />
                )}
                {tab.kind === 'dynamo-query' && (
                  <DynamoQueryTab initialStatement={tab.initialStatement ?? ''} active={shown}
                                  onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)}
                                  onStatementChange={(sql) => { tabState.current[tab.id] = { ...tabState.current[tab.id], sql }; kept.schedule() }} />
                )}
              </div>
            )
            const filterWorkspace = tab.workspace.startsWith('dynamo|') && dynamo
              ? connectionKey(dynamoOf(dynamo)) : tab.workspace
            const recorded = (
              <HistoryContext.Provider key={tab.id} value={recorderFor(tab.workspace)}>
                <FilterWorkspace.Provider value={filterWorkspace}>{panel}</FilterWorkspace.Provider>
              </HistoryContext.Provider>
            )
            return ch ? <SqlSchemaContext.Provider key={tab.id} value={chCompletion}>{recorded}</SqlSchemaContext.Provider>
              : duck ? <SqlSchemaContext.Provider key={tab.id} value={fileCompletion}>{recorded}</SqlSchemaContext.Provider> : recorded
          })}
        </main>
        </SqlSchemaContext.Provider>
      </div>

      {closing && (() => {
        const dirty = tabs.filter((t) => closing.ids.includes(t.id) && dirtyTabs.has(t.id)).map((t) => t.title)
        const n = closing.ids.length
        return (
          <ConfirmDialog
            title="Discard unsaved changes?"
            message={<>{dirty.length === 1 ? <strong>{dirty[0]}</strong> : <><strong>{dirty.length} tabs</strong> ({dirty.join(', ')})</>}{' '}
              {dirty.length === 1 ? 'has' : 'have'} unsaved changes. Closing {n === 1 ? 'it' : `these ${n} tabs`} throws them away.</>}
            confirmLabel={n === 1 ? 'Close and discard' : `Close ${n} tabs and discard`}
            onConfirm={() => { closeTabs(closing.ids, closing.from); setClosing(null) }}
            onCancel={() => setClosing(null)}
          />
        )
      })()}

      {connection && newTableOpen && (
        <CreateTableDialog
          schemas={schemas ?? []}
          schema={completion}
          defaultSchema={schemas?.some((s) => s.name === 'public') ? 'public' : schemas?.[0]?.name ?? 'public'}
          onClose={() => setNewTableOpen(false)}
          onCreated={async (schema, name) => {
            setNewTableOpen(false)
            // The sidebar again, with the new table in it, and the table opened.
            const list = (await DBService.ListTables()) ?? []
            setSchemas(list)
            const made = list.find((s) => s.name === schema)?.tables?.find((t) => t.name === name)
            if (made) openTable(made)
          }}
        />
      )}
      {connection && importOpen && (
        <ImportDialog
          mode="new"
          schema={schemas?.some((s) => s.name === 'public') ? 'public' : schemas?.[0]?.name ?? 'public'}
          schemas={(schemas ?? []).map((s) => s.name)}
          onClose={() => setImportOpen(false)}
          onImported={(r) => {
            loadSchemas()
            const quote = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`)
            openTable({ schema: r.schema, name: r.table, kind: 'table', qualifiedName: `${quote(r.schema)}.${quote(r.table)}`, estimatedRows: r.rows })
          }}
        />
      )}
      {details && <TableDetails target={details} onClose={() => setDetails(null)} />}
      {saveMenu && <ContextMenu x={saveMenu.x} y={saveMenu.y} items={saveMenu.items} onClose={() => setSaveMenu(null)} />}
      {files && saveQueryAsk && (
        <SaveAsDialog key={saveQueryAsk.query} title="Save the query’s rows to a file"
                      note={`Your edits are saved in ${saveQueryAsk.table}. Type a path for the query’s rows: .csv, .xlsx or .parquet. ${saveQueryAsk.table}’s own file stays as it is.`}
                      placeholder="/path/to/query.csv" label="Query file" initial={saveQueryAsk.initial}
                      onSave={(p) => saveQueryToFile(saveQueryAsk, p)} onClose={() => setSaveQueryAsk(null)} />
      )}
      {files && saveResultAsk && (
        <SaveAsDialog title={`Save ${saveResultAsk.label.charAt(0).toLowerCase()}${saveResultAsk.label.slice(1)}`}
                      note="Type the file’s full path, ending in .csv or .xlsx. A file there is replaced."
                      placeholder="/path/to/result.csv" label="Result file"
                      onSave={(p) => saveResult(saveResultAsk, /\.xlsx$/i.test(p) ? 'xlsx' : 'csv', /\.(csv|xlsx)$/i.test(p) ? p : `${p}.csv`)}
                      onClose={() => setSaveResultAsk(null)} />
      )}
      {moreMenu && <ContextMenu x={moreMenu.x} y={moreMenu.y} items={moreItems} onClose={() => setMoreMenu(null)} />}
      <input ref={sqlInput} type="file" accept=".sql,.txt,text/plain" className="sql-file-input" hidden
             aria-label="SQL file to import" onChange={onSqlFilePicked} />
      {notice && <div className={notice.error ? 'copy-toast app-toast error' : 'copy-toast app-toast'} role="status">{notice.text}</div>}
      {themePickerOpen && (
        <ThemePicker currentId={theme} onPreview={applyTheme}
                     onPick={(t) => { keepTheme(t.id); setThemePickerOpen(false) }}
                     onClose={() => { applyTheme(themeById(theme)); setThemePickerOpen(false) }} />
      )}
      {finder && findEngine && finder.workspace === workspace && (
        <FindValueDialog key={finder.workspace} engine={findEngine} shown={finder.shown}
                     onClose={() => setFinder({ ...finder, shown: false })} onOpen={openFound} />
      )}
      {shownPostgres && paletteOpen && (
        <TablePalette
          schemas={schemas ?? []}
          onOpen={(table) => { openTable(table); setPaletteOpen(false) }}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {shownClickHouse && paletteOpen && (
        <TablePalette
          schemas={chSchemas ?? []}
          onOpen={(table) => { openTable(table); setPaletteOpen(false) }}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {filesScreen && paletteOpen && (
        <TablePalette
          schemas={shownFiles ? fileSchemas ?? [] : []}
          onOpen={(table) => { openTable(table); setPaletteOpen(false) }}
          onOpenFile={canSearchFiles ? openFoundFile : undefined}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {files && addFilesOpen && (
        <AddFilesDialog desktop={desktopBuild} onClose={() => setAddFilesOpen(false)}
                        onAdded={(o) => { setAddFilesOpen(false); filesOpened(o) }} />
      )}
      {files && saveAsOpen && <SaveAsDialog onSave={saveFilesAs} onClose={() => setSaveAsOpen(false)} />}
      {files && saveFileAsk && (
        <SaveAsDialog key={`${saveFileAsk.schema}.${saveFileAsk.table}`} title={`Save ${saveFileAsk.table} to a file`}
                      note="Type the file’s full path: .csv, .xlsx or .parquet. A file there is replaced. A path ending in .duckdb saves the whole workspace instead."
                      placeholder="/path/to/table.csv" label="Table file" initial={saveFileAsk.initial}
                      onSave={(p) => saveTableToFile(saveFileAsk.schema, saveFileAsk.table, p)} onClose={() => setSaveFileAsk(null)} />
      )}
      {files && closeFilesAsk && (
        <ConfirmDialog
          title="Close the workspace?"
          message={<>Some tables are in memory only (made in SQL, or changed since they were read from a file): they go when it closes. The files you opened stay as they were last saved. To keep the tables, cancel and save them: the Save button at the bottom of the sidebar.</>}
          confirmLabel="Close and lose its tables"
          onConfirm={() => closeFiles(true)}
          onCancel={() => setCloseFilesAsk(false)}
        />
      )}
      {shownMongo && paletteOpen && (
        <TablePalette
          // Every database's collections, "database.collection"; the sidebar's database first.
          schemas={paletteGroups(shownMongo.database, mongoCollections, mongoAll?.conn === shownMongo.conn ? mongoAll.list : null)}
          firstSchema={shownMongo.database}
          noun="collection"
          note={paletteNote(mongoAll?.conn === shownMongo.conn ? mongoAll.list : null, mongoAllState.loading, mongoAllState.error)}
          onOpen={(table) => { openMongoCollection(table.name, table.schema); setPaletteOpen(false) }}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {shownDynamo && paletteOpen && (
        <TablePalette
          // DynamoDB has no schemas: one nameless group, shown without a "schema." prefix.
          schemas={[{ name: '', tables: (dynamoTables ?? []).map((t) => ({ schema: '', name: t.name, kind: 'table', qualifiedName: t.name, estimatedRows: t.itemCount ?? null })) }]}
          onOpen={(table) => { openDynamoTable(table.name); setPaletteOpen(false) }}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {shortcutsOpen && (
        <KeyboardShortcutsDialog bindings={bindings} onChange={changeBindings} recording={recordingKeys} onClose={() => setShortcutsOpen(false)} />
      )}
      {nearby.compose && <SendDialog />}
      <NearbyCorner onOpen={acceptOffer} />
      <Tooltips />
    </div>
    </NearbyProvider>
    </MarksProvider>
    </ShortcutsContext.Provider>
  )
}

// The Files workspace's tabs: a database file's are its own (they come back
// when it opens again); each workspace in memory has its own.
const filesWorkspace = (f: { path: string; conn: number }) => `files|${f.path || `memory#${f.conn}`}`

// A MongoDB collection as Compare takes it: its database as the schema, its name for both names.
const mongoTableInfo = (database: string, name: string, count?: number | null): TableInfo =>
  ({ schema: database, name, kind: 'table', qualifiedName: name, estimatedRows: count ?? null } as TableInfo)

// A DynamoDB table as the table lists and Compare take it: no schema, its name for both names.
const dynamoTableInfo = (name: string, items?: number | null): TableInfo =>
  ({ schema: '', name, kind: 'table', qualifiedName: name, estimatedRows: items ?? null } as TableInfo)

// A Postgres table that the sidebar's list doesn't have (a partition, opened
// from a foreign key): it is there if a page of one row reads.
const postgresTableThere = (t: StoredTable): Promise<TableInfo | null> => {
  const quote = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`)
  return postgresApi.TableData({ schema: t.schema, table: t.name, page: 0, pageSize: 1, sortBy: '', sortDesc: false, filters: [] })
    .then(() => ({ schema: t.schema, name: t.name, kind: 'table', qualifiedName: `${quote(t.schema)}.${quote(t.name)}`, estimatedRows: null } as TableInfo), () => null)
}

const THEME_KEY = 'spydb-theme'

// The actions that the macOS File menu sends (fileActionEvent in Go).
const FILE_ACTIONS: FileAction[] = ['new-window', 'import-sql', 'copy-connection', 'copy-connection-password']

// The remembered theme's id, else SpyDB Dark (older copies kept "dark" or "light", which are ids still).
function readTheme(): string {
  try {
    return themeById(localStorage.getItem(THEME_KEY)).id
  } catch {
    return DEFAULT_THEME.id
  }
}


export default App
