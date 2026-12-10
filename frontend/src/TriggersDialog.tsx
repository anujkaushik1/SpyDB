import { useEffect, useState } from 'react'
import { DBService, type Trigger, type TriggerChange, type TriggerPlan } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'
import Banner, { errorMessage } from './Banner'
import { PlusIcon, Spinner, XIcon } from './icons'
import SqlCodeEditor from './SqlCodeEditor'
import { changeVerb, firesWhen, level, newTrigger, stateLabel } from './triggers'

type Props = {
  schema: string
  table: string
  onChanged: (triggers: Trigger[]) => void // after a change: the table's triggers now
  onClose: () => void
}

const NEW = -1 // the "New trigger" item
// What the panel says after a change.
const DONE: Record<string, string> = { enable: 'Enabled.', disable: 'Disabled.', drop: 'Deleted.', create: 'Created.', 'edit-trigger': 'Trigger saved.', 'edit-function': 'Function saved.' }

// The Triggers panel of a Postgres table: each trigger, when it fires, what
// it runs and that function's code; enable, disable, delete, edit the
// trigger or its function, or make a new one. Every change shows its SQL
// first; Go runs it in one transaction, checked against what was loaded.
export default function TriggersDialog({ schema, table, onChanged, onClose }: Props) {
  const [triggers, setTriggers] = useState<Trigger[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<number | null>(null) // a trigger's OID, or NEW
  // Unsaved text, per trigger: its CREATE TRIGGER and its function's code.
  const [drafts, setDrafts] = useState<Record<number, { trigger?: string; fn?: string }>>({})
  const [confirm, setConfirm] = useState<{ change: TriggerChange; plan: TriggerPlan | null; error: string | null; running: boolean } | null>(null)
  const [saved, setSaved] = useState<string | null>(null)

  const load = () => {
    setError(null)
    DBService.TableTriggers(schema, table).then((list) => {
      const all = list ?? []
      setTriggers(all)
      setPicked((p) => (p === NEW || all.some((t) => t.oid === p) ? p : all[0]?.oid ?? NEW))
    }, (err) => setError(errorMessage(err)))
  }
  useEffect(load, [schema, table])
  useEffect(() => {
    if (!saved) return
    const timer = setTimeout(() => setSaved(null), 2500)
    return () => clearTimeout(timer)
  }, [saved])

  const current = triggers?.find((t) => t.oid === picked) ?? null
  const template = newTrigger(schema, table)
  const draft = drafts[picked ?? 0] ?? {}
  const setDraft = (part: 'trigger' | 'fn', text: string) => setDrafts((d) => ({ ...d, [picked ?? 0]: { ...d[picked ?? 0], [part]: text } }))
  const dirty = (t: Trigger) => (drafts[t.oid]?.trigger ?? t.definition) !== t.definition || (drafts[t.oid]?.fn ?? t.code) !== t.code

  // A change: its plan (the SQL and the warnings) first, in the confirm box.
  const ask = (change: { action: string; sql?: string; functionSql?: string }, of: Trigger | null) => {
    const full: TriggerChange = {
      schema, table, trigger: of?.oid ?? 0, name: of?.name ?? '', definition: of?.definition ?? '', function: of?.functionOid ?? 0, code: of?.code ?? '',
      action: change.action, sql: change.sql ?? '', functionSql: change.functionSql ?? '',
    }
    setConfirm({ change: full, plan: null, error: null, running: false })
    DBService.PlanTriggerChange(full).then(
      (plan) => setConfirm((c) => (c && c.change === full ? { ...c, plan } : c)),
      (err) => setConfirm((c) => (c && c.change === full ? { ...c, error: errorMessage(err) } : c)))
  }
  const run = async () => {
    if (!confirm?.plan) return
    const { change } = confirm
    setConfirm({ ...confirm, running: true, error: null })
    try {
      const list = (await DBService.ChangeTrigger(change)) ?? []
      setTriggers(list)
      onChanged(list)
      // The edited trigger's drafts go; a new or re-made trigger is picked by its name.
      setDrafts((d) => { const next = { ...d }; delete next[change.action === 'create' ? NEW : change.trigger]; return next })
      const named = change.action === 'drop' ? null : list.find((t) => t.name === (change.action === 'create' || change.action === 'edit-trigger' ? newName(change.sql) ?? change.name : change.name))
      setPicked(named?.oid ?? list[0]?.oid ?? NEW)
      setConfirm(null)
      setSaved(DONE[change.action] ?? 'Done.')
    } catch (err) {
      setConfirm((c) => (c ? { ...c, running: false, error: errorMessage(err) } : c))
    }
  }

  return (
    <div className="palette-backdrop centered" onMouseDown={onClose}>
      <div className="details-dialog triggers-dialog" role="dialog" aria-label={`Triggers on ${schema}.${table}`} onMouseDown={(e) => e.stopPropagation()}
           onKeyDown={(e) => { if (e.key === 'Escape' && !confirm) { e.preventDefault(); onClose() } }} tabIndex={-1} ref={(el) => { if (el && !el.contains(document.activeElement)) el.focus() }}>
        <header className="details-head">
          <div>
            <p className="details-title">Triggers on {schema}.{table}</p>
            <p className="details-subtitle">What runs when rows of this table change. Each change shows its SQL before it runs.</p>
          </div>
          {saved && <span className="trg-saved" role="status">{saved}</span>}
          <button type="button" className="sidebar-icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)"><XIcon /></button>
        </header>
        <div className="trg-body">
          <nav className="trg-list" aria-label="Triggers">
            {error && <p className="details-error">{error}</p>}
            {!triggers && !error && <p className="details-note">Reading…</p>}
            {triggers?.length === 0 && <p className="details-note">No triggers yet.</p>}
            {triggers?.map((t) => (
              <button key={t.oid} type="button" className={t.oid === picked ? 'trg-item active' : 'trg-item'} onClick={() => setPicked(t.oid)} aria-current={t.oid === picked}>
                <span className="trg-item-top">
                  <span className={t.enabled === 'disabled' ? 'trg-dot off' : 'trg-dot'} aria-hidden="true" />
                  <code className="trg-item-name">{t.name}</code>
                  {dirty(t) && <span className="trg-dirty" title="Unsaved changes">●</span>}
                </span>
                <span className="trg-item-when">{firesWhen(t)}</span>
                {stateLabel(t) && <span className="trg-pill">{stateLabel(t)}</span>}
              </button>
            ))}
            <button type="button" className={picked === NEW ? 'trg-item trg-new active' : 'trg-item trg-new'} onClick={() => setPicked(NEW)}>
              <span className="trg-item-top"><PlusIcon /> New trigger</span>
            </button>
          </nav>

          <section className="trg-detail" aria-label={current ? `Trigger ${current.name}` : 'New trigger'}>
            {picked === NEW ? (
              <>
                <p className="trg-help">A new trigger on {schema}.{table}. Write its function (or empty the box to run a function that exists), then the trigger.</p>
                <CodeBox key="new-fn" label="Function (new)" value={draft.fn ?? template.functionSql} onChange={(v) => setDraft('fn', v)} />
                <CodeBox key="new-trigger" wrap label="Trigger" value={draft.trigger ?? template.triggerSql} onChange={(v) => setDraft('trigger', v)} />
                <div className="trg-actions">
                  <button type="button" className="btn btn-primary btn-sm" disabled={!(draft.trigger ?? template.triggerSql).trim()}
                          onClick={() => ask({ action: 'create', sql: draft.trigger ?? template.triggerSql, functionSql: draft.fn ?? template.functionSql }, null)}>
                    Create trigger…
                  </button>
                </div>
              </>
            ) : current && (
              <>
                <div className="trg-head">
                  <code className="trg-name">{current.name}</code>
                  {stateLabel(current) && <span className="trg-pill">{stateLabel(current)}</span>}
                  {current.constraint && <span className="trg-pill">constraint trigger</span>}
                  <span className="trg-head-actions">
                    {current.enabled === 'disabled'
                      ? <button type="button" className="btn btn-secondary btn-sm" disabled={!!current.inherited} onClick={() => ask({ action: 'enable' }, current)}>Enable…</button>
                      : <button type="button" className="btn btn-secondary btn-sm" disabled={!!current.inherited} onClick={() => ask({ action: 'disable' }, current)}>Disable…</button>}
                    <button type="button" className="btn btn-danger btn-sm" disabled={!!current.inherited} onClick={() => ask({ action: 'drop' }, current)}>Delete…</button>
                  </span>
                </div>
                <dl className="trg-facts">
                  <div><dt>Fires</dt><dd><code>{firesWhen(current)}</code>, {level(current)}</dd></div>
                  {current.when && <div><dt>Only when</dt><dd><code>{current.when}</code></dd></div>}
                  <div><dt>Runs</dt><dd><code>{current.function.replace(/\(.*\)$/, '')}({current.arguments})</code> · {current.language}</dd></div>
                  {(current.usedBy ?? []).length > 0 && <div><dt>Same function</dt><dd>also runs for {(current.usedBy ?? []).join(', ')}</dd></div>}
                  {current.comment && <div><dt>Comment</dt><dd>{current.comment}</dd></div>}
                </dl>
                {current.inherited && (
                  <Banner tone="info" title="A partition’s copy" message={`This trigger comes from ${current.inherited}: change it there, and every partition follows.`} />
                )}
                <CodeBox key={`${current.oid}-trigger`} wrap label="Trigger" value={draft.trigger ?? current.definition} readOnly={!!current.inherited} onChange={(v) => setDraft('trigger', v)}
                         changed={(draft.trigger ?? current.definition) !== current.definition}
                         onDiscard={() => setDraft('trigger', current.definition)}
                         onSave={() => ask({ action: 'edit-trigger', sql: draft.trigger ?? current.definition }, current)} saveLabel="Save trigger…" />
                <CodeBox key={`${current.oid}-fn`} label={`Function ${current.function}`} value={draft.fn ?? current.code} readOnly={!!current.inherited || current.language === 'c' || current.language === 'internal'} onChange={(v) => setDraft('fn', v)}
                         changed={(draft.fn ?? current.code) !== current.code}
                         onDiscard={() => setDraft('fn', current.code)}
                         onSave={() => ask({ action: 'edit-function', sql: draft.fn ?? current.code }, current)} saveLabel="Save function…"
                         note={(current.usedBy ?? []).length > 0 ? `Other triggers run this function too: a change applies to them as well.` : undefined} />
              </>
            )}
          </section>
        </div>

        {confirm && (
          <div className="trg-confirm-backdrop" onMouseDown={() => !confirm.running && setConfirm(null)}>
            <div className="trg-confirm" role="dialog" aria-label="Confirm the change" onMouseDown={(e) => e.stopPropagation()}
                 onKeyDown={(e) => { if (e.key === 'Escape' && !confirm.running) { e.preventDefault(); e.stopPropagation(); setConfirm(null) } }}>
              <p className="trg-confirm-title">{changeVerb(confirm.change.action)} on {schema}.{table}?</p>
              {!confirm.plan && !confirm.error && <p className="details-note"><Spinner /> Checking…</p>}
              {confirm.plan && (
                <>
                  <p className="trg-confirm-label">SpyDB runs this, in one transaction:</p>
                  <pre className="trg-confirm-sql">{confirm.plan.statements?.map((s) => `${s};`).join('\n\n')}</pre>
                  {(confirm.plan.warnings ?? []).length > 0 && <ul className="trg-warnings">{confirm.plan.warnings?.map((w) => <li key={w}>{w}</li>)}</ul>}
                </>
              )}
              {confirm.error && <div className="trg-confirm-error"><Banner tone="error" title="Not changed" message={confirm.error} /></div>}
              <div className="trg-confirm-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirm(null)} disabled={confirm.running} autoFocus>Cancel</button>
                <button type="button" className={confirm.change.action === 'drop' ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm'} onClick={run}
                        disabled={!confirm.plan || confirm.running}>
                  {confirm.running ? <><Spinner /> Running…</> : changeVerb(confirm.change.action)}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// newName is the name a CREATE TRIGGER gives its trigger (to pick it after the change).
function newName(sql: string): string | null {
  const m = /create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)/i.exec(sql)
  if (!m) return null
  return m[1].startsWith('"') ? m[1].slice(1, -1).replace(/""/g, '"') : m[1].toLowerCase()
}

type CodeBoxProps = {
  label: string
  value: string
  onChange: (value: string) => void
  readOnly?: boolean
  changed?: boolean
  onDiscard?: () => void
  onSave?: () => void
  saveLabel?: string
  note?: string
  wrap?: boolean // long lines wrap (a CREATE TRIGGER is one long line)
}

// One SQL text to read or edit: the trigger's CREATE TRIGGER, or its
// function's code; Save asks to run it (the confirm box), Discard puts back
// what was loaded.
function CodeBox({ label, value, onChange, readOnly, changed, onDiscard, onSave, saveLabel, note, wrap }: CodeBoxProps) {
  return (
    <div className="trg-code">
      <div className="trg-code-head">
        <span className="trg-code-label">{label}</span>
        {changed && onDiscard && <button type="button" className="link-btn" onClick={onDiscard}>Discard</button>}
        {onSave && !readOnly && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={!changed} onClick={onSave}>{saveLabel}</button>
        )}
      </div>
      {note && <p className="trg-code-note">{note}</p>}
      <div className={readOnly ? 'trg-editor read-only' : 'trg-editor'} aria-readonly={readOnly || undefined}>
        <SqlCodeEditor initialValue={value} value={value} readOnly={readOnly} wrap={wrap} placeholderText="" label={label} className="trg-cm"
                       onChange={(v) => { if (!readOnly) onChange(v) }} onSelectionChange={() => {}} onRun={() => {}} onRunCurrent={() => {}}
                       onSave={onSave && !readOnly && changed ? onSave : undefined} onEscape={() => false} />
      </div>
    </div>
  )
}
