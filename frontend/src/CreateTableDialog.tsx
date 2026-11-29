import { useEffect, useRef, useState } from 'react'
import { DBService, type NewColumn, type NewForeignKey, type NewTable, type SchemaInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import Banner, { errorDetail, errorMessage } from './Banner'
import { PlusIcon, Spinner, XIcon } from './icons'

// New table, without writing the SQL: columns with their types, NOT NULL,
// defaults, the primary key, uniques, checks and identities; foreign keys
// to other tables with their actions; uniques over several columns; row
// checks; a comment. The SQL SpyDB will run shows as you go
// (DBService.CreateTableSQL), and Create table runs it (DBService.CreateTable).

// Types offered as you type; any other goes in as typed.
const TYPES = ['integer', 'bigint', 'smallint', 'numeric', 'numeric(12,2)', 'real', 'double precision', 'text', 'varchar(255)', 'boolean',
  'date', 'timestamp', 'timestamptz', 'time', 'interval', 'uuid', 'jsonb', 'json', 'bytea', 'inet', 'text[]', 'integer[]']
const ACTIONS: [string, string][] = [['', 'no action'], ['RESTRICT', 'restrict'], ['CASCADE', 'cascade'], ['SET NULL', 'set null'], ['SET DEFAULT', 'set default']]
const INTEGER_TYPE = /^(small|big)?int(eger)?$/i // an identity needs one of these

type Column = NewColumn & { key: number }
type ForeignKey = NewForeignKey & { key: number; refCols: string[] } // refCols: the pointed-at table's columns, once read
type Unique = { key: number; columns: string[] }
type Check = { key: number; text: string }

type Props = {
  schemas: SchemaInfo[]
  defaultSchema: string
  onClose: () => void
  onCreated: (schema: string, name: string) => void
}

export default function CreateTableDialog({ schemas, defaultSchema, onClose, onCreated }: Props) {
  const nextKey = useRef(1)
  const key = () => nextKey.current++
  const [schema, setSchema] = useState(defaultSchema)
  const [name, setName] = useState('')
  const [comment, setComment] = useState('')
  // A table nearly always wants an id: it's there to start with, and can go.
  const [columns, setColumns] = useState<Column[]>(() => [
    { key: key(), name: 'id', type: 'bigint', notNull: true, default: '', primary: true, unique: false, identity: 'by default', check: '' },
  ])
  const [uniques, setUniques] = useState<Unique[]>([])
  const [checks, setChecks] = useState<Check[]>([])
  const [fks, setFks] = useState<ForeignKey[]>([])
  const [sql, setSql] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)

  const spec = (): NewTable => ({
    schema, name, comment,
    columns: columns.map(({ key: _key, ...c }) => c),
    uniques: uniques.map((u) => u.columns).filter((u) => u.length > 0),
    checks: checks.map((c) => c.text).filter((t) => t.trim() !== ''),
    foreignKeys: fks.map(({ key: _key, refCols: _refCols, ...fk }) => fk),
  })
  const specJson = JSON.stringify(spec())

  // The SQL as you go: what Go will run, or what the form still needs.
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      const call = DBService.CreateTableSQL(JSON.parse(specJson))
      call.then((p) => { if (live) { setSql(p.sql); setProblem(p.problem || null) } }, (err) => { if (live) { setSql(''); setProblem(errorMessage(err)) } })
    }, 120)
    return () => { live = false; clearTimeout(timer) }
  }, [specJson])

  // Esc closes, unless the table is being made.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !creating) { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [creating, onClose])

  const close = () => { if (!creating) onClose() }
  const create = async () => {
    if (problem || creating) return
    setCreating(true)
    setError(null)
    try {
      await DBService.CreateTable(spec())
      onCreated(schema.trim(), name.trim())
    } catch (err) {
      setError({ message: errorMessage(err), detail: errorDetail(err) })
    } finally {
      setCreating(false)
    }
  }

  const updateColumn = (k: number, change: Partial<Column>) => setColumns((cs) => cs.map((c) => (c.key === k ? { ...c, ...change } : c)))
  const addColumn = () => setColumns((cs) => [...cs, { key: key(), name: '', type: 'text', notNull: false, default: '', primary: false, unique: false, identity: '', check: '' }])
  const columnNames = columns.map((c) => c.name.trim()).filter((n) => n !== '')
  const tables = schemas.flatMap((s) => (s.tables ?? []).map((t) => ({ schema: s.name, name: t.name, label: `${s.name}.${t.name}` })))

  // A foreign key points at a table: its columns are read (DescribeTable),
  // and its primary key is picked to start with.
  const pointAt = async (k: number, label: string) => {
    const t = tables.find((x) => x.label === label)
    setFks((all) => all.map((fk) => (fk.key === k ? { ...fk, refSchema: t?.schema ?? '', refTable: t?.name ?? '', refColumns: [], refCols: [] } : fk)))
    if (!t) return
    try {
      const d = await DBService.DescribeTable(t.schema, t.name)
      const cols = (d.columns ?? []).map((c) => c.name)
      const pk = (d.columns ?? []).filter((c) => c.primaryKey).map((c) => c.name)
      setFks((all) => all.map((fk) => (fk.key === k && fk.refTable === t.name && fk.refSchema === t.schema ? { ...fk, refCols: cols, refColumns: pk } : fk)))
    } catch {
      // the chips stay empty; the SQL preview says the columns are still to pick
    }
  }
  const toggle = (list: string[], item: string) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item])
  const chips = (names: string[], picked: string[], onPick: (next: string[]) => void, kind: string, disabled = false) => (
    <span className={`ct-chips ${kind}`}>
      {names.length === 0 && <span className="ct-label">{disabled ? '…' : 'no columns yet'}</span>}
      {names.map((n) => (
        <button key={n} type="button" className={picked.includes(n) ? 'ct-chip on' : 'ct-chip'} disabled={disabled}
                aria-pressed={picked.includes(n)} onClick={() => onPick(toggle(picked, n))}>{n}</button>
      ))}
    </span>
  )

  return (
    <div className="palette-backdrop import-backdrop" onMouseDown={close}>
      <div className="import-dialog create-table" role="dialog" aria-label="New table" onMouseDown={(e) => e.stopPropagation()}>
        <header className="import-header">
          <span className="import-title">New table</span>
          <button type="button" className="json-modal-close" onClick={close} disabled={creating} aria-label="Close" title="Close">
            <XIcon />
          </button>
        </header>

        <div className="import-body">
          <div className="ct-row">
            <label className="import-option">Schema
              <select className="select" value={schema} aria-label="Schema" onChange={(e) => setSchema(e.target.value)}>
                {!schemas.some((s) => s.name === schema) && <option value={schema}>{schema}</option>}
                {schemas.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
              </select>
            </label>
            <label className="import-option import-grow">Name
              <input className="input" value={name} aria-label="Table name" placeholder="orders" autoFocus spellCheck={false} autoComplete="off"
                     onChange={(e) => setName(e.target.value)} />
            </label>
          </div>

          <section className="ct-section">
            <h3 className="ct-heading">Columns</h3>
            <div className="import-columns">
              <table className="import-table ct-columns">
                <thead>
                  <tr>
                    <th>Name</th><th>Type</th><th title="NOT NULL">Not null</th><th>Default</th><th title="Part of the primary key">Key</th>
                    <th>Unique</th><th title="GENERATED … AS IDENTITY: numbered by Postgres">Identity</th><th title="A CHECK on this column">Check</th><th />
                  </tr>
                </thead>
                <tbody>
                  {columns.map((c) => (
                    <tr key={c.key}>
                      <td><input className="input ct-input mono" data-field="name" value={c.name} placeholder="name" spellCheck={false} autoComplete="off"
                                 onChange={(e) => updateColumn(c.key, { name: e.target.value })} /></td>
                      <td><input className="input ct-input mono" data-field="type" value={c.type} placeholder="text" list="ct-types" spellCheck={false} autoComplete="off"
                                 onChange={(e) => updateColumn(c.key, { type: e.target.value, identity: INTEGER_TYPE.test(e.target.value.trim()) ? c.identity : '' })} /></td>
                      <td className="ct-center"><input type="checkbox" data-field="notNull" checked={c.notNull || c.primary} disabled={c.primary}
                                                       aria-label="Not null" onChange={(e) => updateColumn(c.key, { notNull: e.target.checked })} /></td>
                      <td><input className="input ct-input mono" data-field="default" value={c.default} placeholder={c.identity ? '' : 'now()'} disabled={!!c.identity}
                                 spellCheck={false} autoComplete="off" onChange={(e) => updateColumn(c.key, { default: e.target.value })} /></td>
                      <td className="ct-center"><input type="checkbox" data-field="primary" checked={c.primary} aria-label="Primary key"
                                                       onChange={(e) => updateColumn(c.key, { primary: e.target.checked })} /></td>
                      <td className="ct-center"><input type="checkbox" data-field="unique" checked={c.unique} aria-label="Unique"
                                                       onChange={(e) => updateColumn(c.key, { unique: e.target.checked })} /></td>
                      <td>
                        <select className="select ct-select" data-field="identity" value={c.identity} aria-label="Identity"
                                disabled={!INTEGER_TYPE.test(c.type.trim())} title={INTEGER_TYPE.test(c.type.trim()) ? '' : 'For integer, bigint or smallint'}
                                onChange={(e) => updateColumn(c.key, { identity: e.target.value, default: e.target.value ? '' : c.default })}>
                          <option value="">no</option>
                          <option value="by default">by default</option>
                          <option value="always">always</option>
                        </select>
                      </td>
                      <td><input className="input ct-input mono" data-field="check" value={c.check} placeholder="price >= 0" spellCheck={false} autoComplete="off"
                                 onChange={(e) => updateColumn(c.key, { check: e.target.value })} /></td>
                      <td><button type="button" className="sidebar-icon-btn" aria-label="Remove column" title="Remove column"
                                  onClick={() => setColumns((cs) => cs.filter((x) => x.key !== c.key))}><XIcon /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <datalist id="ct-types">{TYPES.map((t) => <option key={t} value={t} />)}</datalist>
            <button type="button" className="btn btn-secondary btn-sm ct-add ct-add-column" onClick={addColumn}><PlusIcon /> Add column</button>
          </section>

          <section className="ct-section">
            <h3 className="ct-heading">Foreign keys</h3>
            {fks.map((fk, i) => (
              <div key={fk.key} className="ct-fk" aria-label={`Foreign key ${i + 1}`}>
                <span className="ct-label">Columns</span>
                {chips(columnNames, fk.columns ?? [], (next) => setFks((all) => all.map((x) => (x.key === fk.key ? { ...x, columns: next } : x))), 'own')}
                <span className="ct-label">point at</span>
                <select className="select ct-select ct-ref" value={fk.refTable ? `${fk.refSchema}.${fk.refTable}` : ''} aria-label="Referenced table"
                        onChange={(e) => pointAt(fk.key, e.target.value)}>
                  <option value="">a table…</option>
                  {tables.map((t) => <option key={t.label} value={t.label}>{t.label}</option>)}
                </select>
                {chips(fk.refCols, fk.refColumns ?? [], (next) => setFks((all) => all.map((x) => (x.key === fk.key ? { ...x, refColumns: next } : x))), 'ref', !fk.refTable)}
                <label className="ct-label">on delete{' '}
                  <select className="select ct-select" data-field="onDelete" value={fk.onDelete} onChange={(e) => setFks((all) => all.map((x) => (x.key === fk.key ? { ...x, onDelete: e.target.value } : x)))}>
                    {ACTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </label>
                <label className="ct-label">on update{' '}
                  <select className="select ct-select" data-field="onUpdate" value={fk.onUpdate} onChange={(e) => setFks((all) => all.map((x) => (x.key === fk.key ? { ...x, onUpdate: e.target.value } : x)))}>
                    {ACTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </label>
                <button type="button" className="sidebar-icon-btn ct-remove" aria-label="Remove foreign key" title="Remove"
                        onClick={() => setFks((all) => all.filter((x) => x.key !== fk.key))}><XIcon /></button>
              </div>
            ))}
            <button type="button" className="btn btn-secondary btn-sm ct-add ct-add-fk"
                    onClick={() => setFks((all) => [...all, { key: key(), columns: [], refSchema: '', refTable: '', refColumns: [], onDelete: '', onUpdate: '', refCols: [] }])}>
              <PlusIcon /> Add foreign key
            </button>
          </section>

          <section className="ct-section">
            <h3 className="ct-heading">Unique together</h3>
            {uniques.map((u, i) => (
              <div key={u.key} className="ct-unique" aria-label={`Unique ${i + 1}`}>
                {chips(columnNames, u.columns, (next) => setUniques((all) => all.map((x) => (x.key === u.key ? { ...x, columns: next } : x))), 'own')}
                <button type="button" className="sidebar-icon-btn ct-remove" aria-label="Remove unique constraint" title="Remove"
                        onClick={() => setUniques((all) => all.filter((x) => x.key !== u.key))}><XIcon /></button>
              </div>
            ))}
            <button type="button" className="btn btn-secondary btn-sm ct-add ct-add-unique" onClick={() => setUniques((all) => [...all, { key: key(), columns: [] }])}>
              <PlusIcon /> Add unique constraint
            </button>
          </section>

          <section className="ct-section">
            <h3 className="ct-heading">Checks</h3>
            {checks.map((c, i) => (
              <div key={c.key} className="ct-check" aria-label={`Check ${i + 1}`}>
                <input className="input" value={c.text} placeholder="qty > 0 AND (ends_at IS NULL OR ends_at > starts_at)" spellCheck={false} autoComplete="off"
                       onChange={(e) => setChecks((all) => all.map((x) => (x.key === c.key ? { ...x, text: e.target.value } : x)))} />
                <button type="button" className="sidebar-icon-btn ct-remove" aria-label="Remove check" title="Remove"
                        onClick={() => setChecks((all) => all.filter((x) => x.key !== c.key))}><XIcon /></button>
              </div>
            ))}
            <button type="button" className="btn btn-secondary btn-sm ct-add ct-add-check" onClick={() => setChecks((all) => [...all, { key: key(), text: '' }])}>
              <PlusIcon /> Add check
            </button>
          </section>

          <label className="import-option import-grow">Comment
            <input className="input" value={comment} aria-label="Comment" placeholder="What the table holds (optional)" autoComplete="off"
                   onChange={(e) => setComment(e.target.value)} />
          </label>

          <section className="ct-section">
            <h3 className="ct-heading">SQL</h3>
            <pre className={sql ? 'ct-sql' : 'ct-sql problem'}>{sql || problem || '…'}</pre>
          </section>

          {error && <Banner tone="error" title="Postgres didn’t make it" message={error.message} detail={error.detail} />}
        </div>

        <footer className="import-footer">
          <span className="import-muted">{creating ? <><Spinner /> Creating…</> : problem ?? 'One transaction: the whole table, or nothing.'}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={close} disabled={creating}>Cancel</button>
          <button type="button" className="btn btn-primary btn-sm ct-create" onClick={create} disabled={!!problem || !sql || creating}>Create table</button>
        </footer>
      </div>
    </div>
  )
}
