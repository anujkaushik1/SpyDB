import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { DBService, type NewTable, type SchemaInfo } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import Banner, { errorDetail, errorMessage } from './Banner'
import { mergeParsed, problemText, upToDate, type Check, type Column, type Described, type ForeignKey, type ParseProblem, type Source, type Unique } from './createTableSync'
import { PlusIcon, Spinner, XIcon } from './icons'
import type { CompletionSchema } from './sqlCompletion'
import SqlCodeEditor from './SqlCodeEditor'

// New table: a form on the left (columns with their types, NOT NULL, defaults,
// the primary key, uniques, checks and identities; foreign keys to other
// tables with their actions; uniques over several columns; row checks; a
// comment) and the SQL on the right, in step both ways. A form change makes
// Go write the SQL again (DBService.CreateTableSQL); an edit in the SQL makes
// Go read it back into the form (DBService.ReadCreateTable), and the SQL text
// stays as typed. Create table runs the form (DBService.CreateTable).

// Types offered as you type; any other goes in as typed.
const TYPES = ['integer', 'bigint', 'smallint', 'numeric', 'numeric(12,2)', 'real', 'double precision', 'text', 'varchar(255)', 'boolean',
  'date', 'timestamp', 'timestamptz', 'time', 'interval', 'uuid', 'jsonb', 'json', 'bytea', 'inet', 'text[]', 'integer[]']
const ACTIONS: [string, string][] = [['', 'no action'], ['RESTRICT', 'restrict'], ['CASCADE', 'cascade'], ['SET NULL', 'set null'], ['SET DEFAULT', 'set default']]
const INTEGER_TYPE = /^(small|big)?int(eger)?$/i // an identity needs one of these
const SYNC_DELAY = 150 // ms after the last keystroke before Go is asked, either way

type Props = {
  schemas: SchemaInfo[]
  defaultSchema: string
  schema?: CompletionSchema // tables and columns for the SQL pane's autocomplete
  onClose: () => void
  onCreated: (schema: string, name: string) => void
}

export default function CreateTableDialog({ schemas, defaultSchema, schema: completion, onClose, onCreated }: Props) {
  const nextKey = useRef(1)
  const key = () => nextKey.current++
  const [schema, setSchemaState] = useState(defaultSchema)
  const [name, setNameState] = useState('')
  const [comment, setCommentState] = useState('')
  // A table nearly always wants an id: it's there to start with, and can go.
  const [columns, setColumnsState] = useState<Column[]>(() => [
    { key: key(), name: 'id', type: 'bigint', notNull: true, default: '', primary: true, unique: false, identity: 'by default', check: '' },
  ])
  const [uniques, setUniquesState] = useState<Unique[]>([])
  const [checks, setChecksState] = useState<Check[]>([])
  const [fks, setFksState] = useState<ForeignKey[]>([])
  const [sql, setSql] = useState('') // the SQL pane's text
  const [problem, setProblem] = useState<string | null>(null) // what the form still needs
  const [parse, setParse] = useState<ParseProblem | null>(null) // what is wrong with the SQL
  const [checkedSpec, setCheckedSpec] = useState('') // the form (as JSON) that CreateTableSQL last answered for
  const [readSql, setReadSql] = useState<string | null>(null) // the SQL that ReadCreateTable last answered for
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  // Which side changed last. A ref, set in the handlers before their state
  // change, so the effects and the replies that follow read the newest value.
  const source = useRef<Source>('form')
  // The rows as last rendered, for a parse reply that arrives later.
  const rows = useRef({ columns, uniques, checks, fks })
  rows.current = { columns, uniques, checks, fks }
  // The tables a foreign key points at, once read, and those asked for from
  // the SQL side: each one is read once.
  const described = useRef(new Map<string, Described>())
  const asked = useRef(new Set<string>())

  // A setter for the form's handlers: the change comes from the form, so the SQL follows it.
  const fromForm = <T,>(set: Dispatch<SetStateAction<T>>) => (v: SetStateAction<T>) => {
    source.current = 'form'
    setParse(null)
    setReadSql(null) // the form is no longer what that SQL gave
    set(v)
  }
  const setSchema = fromForm(setSchemaState)
  const setName = fromForm(setNameState)
  const setComment = fromForm(setCommentState)
  const setColumns = fromForm(setColumnsState)
  const setUniques = fromForm(setUniquesState)
  const setChecks = fromForm(setChecksState)
  const setFks = fromForm(setFksState)

  const spec = (): NewTable => ({
    schema, name, comment,
    columns: columns.map(({ key: _key, ...c }) => c),
    uniques: uniques.map((u) => u.columns).filter((u) => u.length > 0),
    checks: checks.map((c) => c.text).filter((t) => t.trim() !== ''),
    foreignKeys: fks.map(({ key: _key, refCols: _refCols, ...fk }) => fk),
  })
  const specJson = JSON.stringify(spec())

  // Form → SQL: what Go will run, or what the form still needs. After an edit
  // in the SQL pane only the problem is taken: the text stays as typed. While
  // the form has a problem the SQL pane keeps its last text (an empty pane at
  // each half-filled row would jump about); the footer says what the form needs.
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      const call = DBService.CreateTableSQL(JSON.parse(specJson))
      call.then((p) => {
        if (!live) return
        setProblem(p.problem || null)
        setCheckedSpec(specJson)
        if (source.current === 'form' && p.sql) setSql(p.sql)
      }, (err) => {
        if (!live) return
        setProblem(errorMessage(err))
        setCheckedSpec(specJson)
      })
    }, SYNC_DELAY)
    return () => { live = false; clearTimeout(timer) }
  }, [specJson])

  // SQL → form: Go reads the SQL; the form takes what it says, row keys kept
  // by position so the inputs stay put. While the SQL does not read, the form
  // keeps its last state and the footer says what is wrong and where.
  useEffect(() => {
    if (source.current !== 'sql') return
    let live = true
    const timer = setTimeout(() => {
      const text = sql
      const call = DBService.ReadCreateTable(text)
      call.then((r) => {
        if (!live || source.current !== 'sql') return // the form was edited meanwhile: it wins
        setReadSql(text)
        if (r.problem) {
          setParse({ message: r.problem, line: r.line, column: r.column })
          return
        }
        setParse(null)
        takeParsed(r.table)
      }, (err) => {
        if (!live) return
        setReadSql(text)
        setParse({ message: errorMessage(err), line: 0, column: 0 })
      })
    }, SYNC_DELAY)
    return () => { live = false; clearTimeout(timer) }
  }, [sql])

  const tables = schemas.flatMap((s) => (s.tables ?? []).map((t) => ({ schema: s.name, name: t.name, label: `${s.name}.${t.name}` })))

  // The columns and the primary key of a table a foreign key points at
  // (DescribeTable), read once per table. null when Go cannot read it.
  const describe = async (refSchema: string, refTable: string): Promise<Described | null> => {
    const label = `${refSchema}.${refTable}`
    const known = described.current.get(label)
    if (known) return known
    try {
      const d = await DBService.DescribeTable(refSchema, refTable)
      const read = { cols: (d.columns ?? []).map((c) => c.name), pk: (d.columns ?? []).filter((c) => c.primaryKey).map((c) => c.name) }
      described.current.set(label, read)
      return read
    } catch {
      return null // the chips stay empty; the footer says the columns are still to pick
    }
  }

  // The form from a table read out of the SQL. A foreign key gets the columns
  // of the table it points at for its chips; the columns the SQL named stay
  // picked, and when it named none, the primary key is picked (as Postgres
  // does). Only tables in the sidebar's list are read, so a name half typed
  // in the SQL does not send a DescribeTable that fails.
  const takeParsed = (t: NewTable) => {
    const ownSchema = t.schema || schema
    if (t.schema) setSchemaState(t.schema) // no schema in the SQL: the form keeps its own
    setNameState(t.name)
    setCommentState(t.comment)
    const merged = mergeParsed(rows.current, t, key, tables, ownSchema, (s, n) => described.current.get(`${s}.${n}`))
    setColumnsState(merged.columns)
    setUniquesState(merged.uniques)
    setChecksState(merged.checks)
    setFksState(merged.fks)
    for (const fk of merged.fks) {
      const label = `${fk.refSchema}.${fk.refTable}`
      if (!tables.some((x) => x.label === label) || described.current.has(label) || asked.current.has(label)) continue
      asked.current.add(label)
      describe(fk.refSchema, fk.refTable).then((d) => {
        if (!d) return
        // Not a form edit (the SQL stays as typed): the chips, and the key when the SQL named no columns.
        setFksState((all) => all.map((x) => (x.refSchema === fk.refSchema && x.refTable === fk.refTable
          ? { ...x, refCols: d.cols, refColumns: (x.refColumns ?? []).length === 0 && source.current === 'sql' ? d.pk : x.refColumns }
          : x)))
      })
    }
  }

  // Esc closes, unless the table is being made.
  useEffect(() => {
    // Not an Esc that the SQL pane used (to close its suggestions or its search).
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented && !creating) { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [creating, onClose])

  const shownProblem = problemText(source.current, parse, problem)
  const canCreate = upToDate(source.current, specJson, checkedSpec, sql, readSql) && !shownProblem && sql.trim() !== '' && !creating

  const close = () => { if (!creating) onClose() }
  const create = async () => {
    if (!canCreate) return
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

  // A foreign key points at a table: its columns are read (DescribeTable),
  // and its primary key is picked to start with.
  const pointAt = async (k: number, label: string) => {
    const t = tables.find((x) => x.label === label)
    setFks((all) => all.map((fk) => (fk.key === k ? { ...fk, refSchema: t?.schema ?? '', refTable: t?.name ?? '', refColumns: [], refCols: [] } : fk)))
    if (!t) return
    const d = await describe(t.schema, t.name)
    if (d) setFks((all) => all.map((fk) => (fk.key === k && fk.refTable === t.name && fk.refSchema === t.schema ? { ...fk, refCols: d.cols, refColumns: d.pk } : fk)))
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
  // A foreign key's referenced-column chips: the SQL can name columns that the chips do not list yet.
  const refChips = (fk: ForeignKey) => {
    const picked = fk.refColumns ?? []
    const names = [...fk.refCols, ...picked.filter((c) => !fk.refCols.includes(c))]
    return chips(names, picked, (next) => setFks((all) => all.map((x) => (x.key === fk.key ? { ...x, refColumns: next } : x))), 'ref', !fk.refTable)
  }

  return (
    <div className="palette-backdrop import-backdrop" onMouseDown={close}>
      <div className="import-dialog create-table" role="dialog" aria-label="New table" onMouseDown={(e) => e.stopPropagation()}>
        <header className="import-header">
          <span className="import-title">New table</span>
          <button type="button" className="json-modal-close" onClick={close} disabled={creating} aria-label="Close" title="Close">
            <XIcon />
          </button>
        </header>

        <div className="ct-body">
        <div className="import-body ct-form">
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
                  {fk.refTable && !tables.some((t) => t.label === `${fk.refSchema}.${fk.refTable}`) && (
                    <option value={`${fk.refSchema}.${fk.refTable}`}>{fk.refSchema ? `${fk.refSchema}.${fk.refTable}` : fk.refTable}</option>
                  )}
                  {tables.map((t) => <option key={t.label} value={t.label}>{t.label}</option>)}
                </select>
                {refChips(fk)}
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

          {error && <Banner tone="error" title="Postgres didn’t make it" message={error.message} detail={error.detail} />}
        </div>

        <div className="ct-sql-pane">
          <div className="ct-sql-head">
            <h3 className="ct-heading">SQL</h3>
            <span className="ct-sql-hint">Edit the form or the SQL: the other follows.</span>
          </div>
          <SqlCodeEditor
            className="ct-sql"
            initialValue=""
            value={sql}
            wrap
            placeholderText="CREATE TABLE …"
            schema={completion}
            label="CREATE TABLE SQL"
            onChange={(text) => { source.current = 'sql'; setSql(text) }}
            onSelectionChange={() => {}}
            onRun={create}
            onRunCurrent={create}
            onEscape={() => false}
          />
        </div>
        </div>

        <footer className="import-footer">
          <span className="import-muted ct-footer-note">{creating ? <><Spinner /> Creating…</> : shownProblem ?? 'One transaction: the whole table, or nothing.'}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={close} disabled={creating}>Cancel</button>
          <button type="button" className="btn btn-primary btn-sm ct-create" onClick={create} disabled={!canCreate}>Create table</button>
        </footer>
      </div>
    </div>
  )
}
