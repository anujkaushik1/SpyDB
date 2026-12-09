import { Fragment, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { TableInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import { anyDirty, diffSides, differencesText, NOTHING_DIRTY, pickTable, SIDES, sideLabel, SPLIT_START, splitAfterDrag, splitForKey, tableOptions, type Dirty, type Side } from './compare'
import type { GridView } from './DataGrid'
import ConfirmDialog from './ConfirmDialog'
import DynamoTableTab from './dynamo/DynamoTableTab'
import FieldPicker from './FieldPicker'
import MongoCollectionTab, { type MongoPreset } from './mongo/MongoCollectionTab'
import { dragX } from './resize'
import { apiFor, type SqlEngine } from './sqlApi'
import TableTab, { type FilterPreset, type FollowTarget } from './TableTab'

// What a MongoDB compare needs besides the two collections (schema: the database).
type MongoSides = {
  conn: number // the open connection: a side reads again after a reconnect
  shown: boolean // the compare tab is on screen
  collections: string[] // for the query editors' suggestions
  presets?: Partial<Record<Side, MongoPreset>> // the filters each side starts with
}

type Props = {
  tabId: string
  engine: SqlEngine | 'dynamo' | 'mongo'
  left: TableInfo
  right: TableInfo
  presets?: Partial<Record<Side, FilterPreset>> // the filters each side starts with (those of the tab it came from)
  mongo?: MongoSides
  tables: TableInfo[] // the connection's tables and views, for the pickers
  refreshSignal?: number // ⌘R / Ctrl+R: both sides read their rows again
  onPick: (side: Side, table: TableInfo) => void
  onSchemaChange: () => void
  onDirtyChange: (dirty: boolean) => void
  onFollow: (target: FollowTarget) => void
}

// Two tables side by side: each side is a whole table tab (filters, sort,
// pages, edits, deletes, SQL with </>), kept apart from the other: its own
// rows in Go (tabId|side), its own unsaved edits. A side's picker shows
// another table there; with unsaved edits on that side it asks first.
// The divider drags (or ← → when focused; a double-click halves it). ⌘F
// opens the find bar of the side last clicked or typed in.
export default function CompareTab({ tabId, engine, left, right, presets, mongo, tables, refreshSignal, onPick, onSchemaChange, onDirtyChange, onFollow }: Props) {
  const [split, setSplit] = useState(SPLIT_START)
  const [activeSide, setActiveSide] = useState<Side>('left')
  const [asking, setAsking] = useState<{ side: Side; table: TableInfo } | null>(null)
  const dirty = useRef<Dirty>(NOTHING_DIRTY)
  const root = useRef<HTMLDivElement>(null)
  // Differences: each side tells the rows it has loaded; with the switch on,
  // the rows with no match on the other side and the cells that differ are marked.
  const [views, setViews] = useState<Partial<Record<Side, GridView>>>({})
  const [showDiff, setShowDiff] = useState(false)
  const diff = useMemo(() => (showDiff && views.left && views.right ? diffSides(views.left, views.right) : null), [showDiff, views.left, views.right])
  const viewOf = (side: Side) => (view: GridView) => setViews((current) => ({ ...current, [side]: view }))

  const setDirty = (side: Side, value: boolean) => {
    if (dirty.current[side] === value) return
    const was = anyDirty(dirty.current)
    dirty.current = { ...dirty.current, [side]: value }
    if (anyDirty(dirty.current) !== was) onDirtyChange(anyDirty(dirty.current))
  }
  const tableOf = (side: Side) => (side === 'left' ? left : right)
  const pick = (side: Side, name: string) => {
    const table = pickTable(tables, tableOf(side), name)
    if (!table) return
    if (dirty.current[side]) setAsking({ side, table })
    else onPick(side, table)
  }
  const startDrag = (e: PointerEvent<HTMLDivElement>) => {
    const width = root.current?.getBoundingClientRect().width ?? 0
    const start = split
    dragX(e, (dx) => setSplit(splitAfterDrag(start, dx, width)))
  }

  return (
    <div className="compare-wrap">
    <div className="compare-bar">
      <button type="button" className={showDiff ? 'btn btn-secondary btn-sm compare-diff-toggle on' : 'btn btn-secondary btn-sm compare-diff-toggle'}
              aria-pressed={showDiff} onClick={() => setShowDiff((on) => !on)}
              title="Mark the rows that have no match on the other side, and the cells that differ (among the rows loaded)">
        {showDiff ? 'Hide differences' : 'Show differences'}
      </button>
      {diff && views.left && views.right && (
        <span className="compare-diff-summary" role="status">
          <span className="compare-diff-key changed" aria-hidden="true" />
          <span className="compare-diff-key only" aria-hidden="true" />
          {differencesText(diff, { left: views.left.rows.length, right: views.right.rows.length })}
        </span>
      )}
      {showDiff && (!views.left || !views.right) && <span className="compare-diff-summary">Loading both sides…</span>}
    </div>
    <div className="compare" ref={root} style={{ ['--split' as string]: `${split * 100}%` }}>
      {SIDES.map((side) => {
        const table = tableOf(side)
        return (
          <Fragment key={side}>
            {side === 'right' && (
              <div className="compare-divider" role="separator" aria-orientation="vertical" aria-label="Divider between the two tables"
                   aria-valuenow={Math.round(split * 100)} aria-valuemin={20} aria-valuemax={80} tabIndex={0}
                   title="Drag to resize; double-click for half and half"
                   onPointerDown={startDrag} onDoubleClick={() => setSplit(SPLIT_START)}
                   onKeyDown={(e) => { const next = splitForKey(split, e.key); if (next !== null) { e.preventDefault(); setSplit(next) } }} />
            )}
            <section className={`compare-pane compare-${side}`} data-side={side} data-active={activeSide === side}
                     aria-label={`${sideLabel(side)}: ${table.qualifiedName}`}
                     onFocusCapture={() => setActiveSide(side)} onPointerDownCapture={() => setActiveSide(side)}>
              <div className="compare-head">
                <span className="compare-side">{sideLabel(side)}</span>
                <FieldPicker className="compare-picker" label={`${sideLabel(side)} table`} placeholder="Search tables"
                             value={table.qualifiedName} options={tableOptions(tables, table)} onChange={(name) => pick(side, name)} />
              </div>
              <div className="compare-body">
                {engine === 'dynamo' ? (
                  <DynamoTableTab key={table.qualifiedName} table={table.name} refreshSignal={refreshSignal}
                                  onDirtyChange={(d) => setDirty(side, d)} onView={viewOf(side)} marks={diff?.[side]} />
                ) : engine === 'mongo' ? (
                  // Each side reads, saves and deletes on its own, checked against
                  // exactly what it loaded: a side left stale by the other's save is refused.
                  <MongoCollectionTab key={`${table.schema}.${table.name}`} database={table.schema} collection={table.name}
                                      tabId={`${tabId}|${side}`} conn={mongo?.conn ?? 0} shown={mongo?.shown ?? true}
                                      collections={mongo?.collections ?? []} preset={mongo?.presets?.[side]}
                                      onDirtyChange={(d) => setDirty(side, d)} onCollectionsChange={onSchemaChange}
                                      refreshSignal={refreshSignal} onView={viewOf(side)} marks={diff?.[side]} />
                ) : (
                  <TableTab key={table.qualifiedName} api={apiFor(engine)} table={table} tabId={`${tabId}|${side}`}
                            preset={presets?.[side]} onSchemaChange={onSchemaChange} onDirtyChange={(d) => setDirty(side, d)}
                            onFollow={onFollow} refreshSignal={refreshSignal} onView={viewOf(side)} marks={diff?.[side]} />
                )}
              </div>
            </section>
          </Fragment>
        )
      })}
      {asking && (
        <ConfirmDialog
          title="Discard unsaved changes?"
          message={<>The {asking.side} side has unsaved changes to <strong>{tableOf(asking.side).name}</strong>. Showing <strong>{asking.table.name}</strong> there throws them away.</>}
          confirmLabel={`Show ${asking.table.name} and discard`}
          onConfirm={() => { const { side, table } = asking; setAsking(null); setDirty(side, false); onPick(side, table) }}
          onCancel={() => setAsking(null)}
        />
      )}
    </div>
    </div>
  )
}
