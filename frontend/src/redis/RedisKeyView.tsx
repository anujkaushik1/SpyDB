import { useEffect, useState } from 'react'
import { Service as Redis, type KeyChange, type KeyValue, type Text } from '../../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import Banner, { errorMessage } from '../Banner'
import ConfirmDialog from '../ConfirmDialog'
import { copyText } from '../clipboard'
import { PlusIcon, RefreshIcon, Spinner, TrashIcon } from '../icons'
import { bytesText, parseTTL, prettyJSON, TYPE_LABEL, ttlText } from './redisKeys'

type Props = {
  name: string
  conn: number // the connection: a new one reads again
  refresh: number // ⌘R
  onGone: () => void // the key was deleted or renamed: close its tab
  onRenamed: (to: string) => void
  onChanged: () => void // the key list may differ (TTL, type…)
}

type Editing = { row: string; text: string } | null

// One key: its type, TTL, size and encoding, and its value page by page by
// type, to read and change. Each change sends the value loaded with it, so
// Go refuses it if someone changed that value meanwhile.
export default function RedisKeyView({ name, conn, refresh, onGone, onRenamed, onChanged }: Props) {
  const [kv, setKv] = useState<KeyValue | null>(null)
  const [more, setMore] = useState<KeyValue[]>([]) // later pages
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<{ title: string; message: string; label: string; run: () => Promise<void> } | null>(null)
  const [adding, setAdding] = useState<{ a: string; b: string } | null>(null)
  const [ttlEdit, setTtlEdit] = useState<string | null>(null)
  const [renameTo, setRenameTo] = useState<string | null>(null)

  const load = async () => {
    setError(null)
    try {
      setKv(await Redis.ReadKey(name, '')); setMore([])
    } catch (err) {
      setError(errorMessage(err)); setKv(null)
    }
  }
  useEffect(() => { load() }, [name, conn, refresh])
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 3500); return () => clearTimeout(t) }, [notice])

  const loadMore = async () => {
    const last = more.length ? more[more.length - 1] : kv
    if (!last?.next) return
    try { const page = await Redis.ReadKey(name, last.next); setMore((m) => [...m, page]) } catch (err) { setNotice({ text: errorMessage(err), error: true }) }
  }
  const all = (pick: (k: KeyValue) => unknown[] | null | undefined) => [kv, ...more].flatMap((k) => (k ? (pick(k) ?? []) : []))
  const hasNext = (more.length ? more[more.length - 1] : kv)?.next

  const run = async (c: Partial<KeyChange> & { action: string }, done: string) => {
    if (!kv) return
    setBusy(true)
    try {
      const change: KeyChange = { key: name, type: kv.type, action: c.action, field: c.field ?? '', old: c.old ?? null, oldScore: c.oldScore ?? null, index: c.index ?? 0, value: c.value ?? '', pairs: c.pairs ?? [] }
      await Redis.ChangeKey(change)
      setNotice({ text: done, error: false }); setEditing(null); setAdding(null)
      await load(); onChanged()
    } catch (err) {
      setNotice({ text: errorMessage(err), error: true })
    } finally {
      setBusy(false)
    }
  }
  const old = (t: Text) => ({ text: t.text, binary: t.binary })

  if (error) return <div className="rk"><Banner tone="error" title="Couldn’t read the key" message={error} /><button type="button" className="btn btn-secondary btn-sm" onClick={load}>Try again</button></div>
  if (!kv) return <div className="rk"><p className="details-note"><Spinner /> Reading…</p></div>

  const editable = (t: Text) => !t.binary && t.size <= 1 << 20
  const cell = (row: string, t: Text, onSave: (text: string) => void) => editing?.row === row ? (
    <span className="rk-edit">
      <textarea value={editing.text} autoFocus rows={Math.min(12, Math.max(1, editing.text.split('\n').length))}
                onChange={(e) => setEditing({ row, text: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Escape') setEditing(null); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSave(editing.text) }} />
      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => onSave(editing.text)}>Save</button>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(null)}>Cancel</button>
    </span>
  ) : (
    <span className={t.binary ? 'rk-val binary' : 'rk-val'} title={t.binary ? 'Not text: shown as hex, read-only' : 'Double-click to edit'}
          onDoubleClick={() => { if (editable(t)) setEditing({ row, text: t.text }) }}>{t.binary ? `0x${t.text}` : t.text}</span>
  )
  const delBtn = (label: string, onRun: () => Promise<void>) => (
    <button type="button" className="sidebar-icon-btn danger" aria-label={label} title={label} onClick={() => setConfirm({ title: `${label}?`, message: `In ${name}. If it changed since you loaded it, nothing is deleted.`, label: 'Delete', run: onRun })}><TrashIcon /></button>
  )

  return (
    <div className="rk">
      <header className="rk-head">
        <span className={`rk-type t-${kv.type}`}>{TYPE_LABEL[kv.type] ?? kv.type}</span>
        <code className="rk-name" title={name}>{name}</code>
        <button type="button" className="sidebar-icon-btn" aria-label="Reload" title="Reload" onClick={load}><RefreshIcon /></button>
        <span className="rk-head-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => copyText(name).then(() => setNotice({ text: 'Key name copied.', error: false }), () => {})}>Copy name</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRenameTo(name)}>Rename…</button>
          <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirm({ title: `Delete ${name}?`, message: 'The whole key goes. If it is of another type now, nothing is deleted.', label: 'Delete key', run: async () => {
            await Redis.DeleteKeys([{ name, type: kv.type }]); onChanged(); onGone()
          } })}>Delete…</button>
        </span>
      </header>
      <dl className="rk-facts">
        <div><dt>Expires</dt><dd>
          {ttlEdit === null ? <button type="button" className="link-btn" onClick={() => setTtlEdit(kv.ttlMs < 0 ? '' : String(Math.round(kv.ttlMs / 1000)) + 's')}>{kv.ttlMs < 0 ? 'never' : `in ${ttlText(kv.ttlMs)}`}</button> : (
            <span className="rk-ttl">
              <input autoFocus value={ttlEdit} placeholder="90s, 15m, 2h, 7d or empty: never" onChange={(e) => setTtlEdit(e.target.value)}
                     onKeyDown={async (e) => {
                       if (e.key === 'Escape') setTtlEdit(null)
                       if (e.key !== 'Enter') return
                       const v = parseTTL(ttlEdit)
                       if (v === null) { setNotice({ text: 'Write it as 90s, 15m, 2h or 7d (empty: never).', error: true }); return }
                       try { await Redis.SetTTL(name, kv.type, v === 'none' ? -1 : v); setTtlEdit(null); setNotice({ text: v === 'none' ? 'It never expires now.' : `It expires in ${ttlText(v)}.`, error: false }); load(); onChanged() } catch (err) { setNotice({ text: errorMessage(err), error: true }) }
                     }} />
              <span className="rk-hint">↵ to set · Esc</span>
            </span>
          )}
        </dd></div>
        <div><dt>Size</dt><dd>{kv.type === 'string' ? bytesText(kv.length) : `${kv.length.toLocaleString()} ${({ hash: 'fields', list: 'items', set: 'members', zset: 'members', stream: 'entries' } as Record<string, string>)[kv.type] ?? ''}`} · {bytesText(kv.memory)} in memory</dd></div>
        {kv.encoding && <div><dt>Encoding</dt><dd>{kv.encoding}</dd></div>}
      </dl>
      {notice && <p className={notice.error ? 'rk-notice error' : 'rk-notice'} role="status">{notice.text}</p>}

      {kv.type === 'string' && kv.string && (() => {
        const t = kv.string
        const pretty = !t.binary ? prettyJSON(t.text) : null
        return editing?.row === 'value' ? cell('value', t, (text) => run({ action: 'set-string', old: old(t), value: text }, 'Saved.')) : (
          <div className="rk-string">
            <pre className={t.binary ? 'binary' : undefined}>{t.binary ? `0x${t.text}` : pretty ?? t.text}</pre>
            <div className="rk-row-actions">
              {editable(t) ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing({ row: 'value', text: pretty ?? t.text })}>Edit</button>
                : <span className="rk-hint">{t.binary ? 'Not text (binary): read-only' : 'Over 1 MB: read-only here'}</span>}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => copyText(t.text).then(() => setNotice({ text: 'Value copied.', error: false }), () => {})}>Copy</button>
            </div>
          </div>
        )
      })()}

      {kv.type === 'hash' && (
        <table className="rk-table">
          <thead><tr><th>Field</th><th>Value</th><th /></tr></thead>
          <tbody>
            {all((k) => k.fields).map((f: any) => (
              <tr key={f.name.text}>
                <td><code>{f.name.binary ? `0x${f.name.text}` : f.name.text}</code></td>
                <td>{cell(`f:${f.name.text}`, f.value, (text) => run({ action: 'set-field', field: f.name.text, old: old(f.value), value: text }, `Field ${f.name.text} saved.`))}</td>
                <td className="rk-x">{delBtn(`Delete field ${f.name.text}`, () => run({ action: 'delete-field', field: f.name.text, old: old(f.value) }, `Field ${f.name.text} deleted.`))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {kv.type === 'list' && (
        <table className="rk-table">
          <thead><tr><th>#</th><th>Item</th><th /></tr></thead>
          <tbody>
            {all((k) => k.items).map((it: any) => (
              <tr key={it.index}>
                <td className="num">{it.index}</td>
                <td>{cell(`i:${it.index}`, it.value, (text) => run({ action: 'set-item', index: it.index, old: old(it.value), value: text }, `Item ${it.index} saved.`))}</td>
                <td className="rk-x">{delBtn(`Delete item ${it.index}`, () => run({ action: 'delete-item', index: it.index, old: old(it.value) }, `Item ${it.index} deleted.`))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {kv.type === 'set' && (
        <table className="rk-table">
          <thead><tr><th>Member</th><th /></tr></thead>
          <tbody>
            {all((k) => k.members).map((m: any) => (
              <tr key={m.text}>
                <td>{cell(`m:${m.text}`, m, (text) => run({ action: 'add-member', old: old(m), value: text }, 'Member changed.'))}</td>
                <td className="rk-x">{delBtn(`Delete ${m.text}`, () => run({ action: 'delete-member', field: m.text }, 'Member deleted.'))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {kv.type === 'zset' && (
        <table className="rk-table">
          <thead><tr><th>Member</th><th>Score</th><th /></tr></thead>
          <tbody>
            {all((k) => k.scored).map((z: any) => (
              <tr key={z.member.text}>
                <td><code>{z.member.text}</code></td>
                <td className="num">{cell(`z:${z.member.text}`, { text: String(z.score), binary: false, size: 0 }, (text) => run({ action: 'set-scored', field: z.member.text, oldScore: z.score, value: text }, 'Score saved.'))}</td>
                <td className="rk-x">{delBtn(`Delete ${z.member.text}`, () => run({ action: 'delete-scored', field: z.member.text, oldScore: z.score }, 'Member deleted.'))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {kv.type === 'stream' && (
        <table className="rk-table">
          <thead><tr><th>Entry</th><th>Fields</th><th /></tr></thead>
          <tbody>
            {all((k) => k.entries).map((e: any) => (
              <tr key={e.id}>
                <td><code>{e.id}</code></td>
                <td>{(e.fields ?? []).map((f: any) => <span key={f.name.text} className="rk-pair"><b>{f.name.text}</b> {f.value.text}</span>)}</td>
                <td className="rk-x">{delBtn(`Delete entry ${e.id}`, () => run({ action: 'delete-entry', field: e.id }, `Entry ${e.id} deleted.`))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="rk-foot">
        {hasNext && <button type="button" className="btn btn-secondary btn-sm" onClick={loadMore}>Load 200 more</button>}
        {kv.type !== 'string' && (adding ? (
          <span className="rk-add">
            {(kv.type === 'hash' || kv.type === 'zset' || kv.type === 'stream') && <input autoFocus placeholder={kv.type === 'hash' ? 'field' : kv.type === 'zset' ? 'member' : 'field'} value={adding.a} onChange={(e) => setAdding({ ...adding, a: e.target.value })} />}
            <input autoFocus={kv.type === 'list' || kv.type === 'set'} placeholder={kv.type === 'zset' ? 'score' : 'value'} value={adding.b} onChange={(e) => setAdding({ ...adding, b: e.target.value })} />
            {kv.type === 'list' ? (
              <>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => run({ action: 'push-head', value: adding.b }, 'Added at the start.')}>Add at start</button>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => run({ action: 'push-tail', value: adding.b }, 'Added at the end.')}>Add at end</button>
              </>
            ) : (
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => run(
                kv.type === 'hash' ? { action: 'set-field', field: adding.a, value: adding.b }
                  : kv.type === 'set' ? { action: 'add-member', value: adding.b }
                  : kv.type === 'zset' ? { action: 'set-scored', field: adding.a, value: adding.b }
                  : { action: 'add-entry', pairs: [adding.a, adding.b] }, 'Added.')}>Add</button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdding(null)}>Cancel</button>
          </span>
        ) : <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdding({ a: '', b: '' })}><PlusIcon /> Add {({ hash: 'field', list: 'item', set: 'member', zset: 'member', stream: 'entry' } as Record<string, string>)[kv.type]}</button>)}
        <span className="rk-hint">Double-click a value to edit it. A change is refused if the value changed since you loaded it.</span>
      </div>

      {renameTo !== null && (
        <div className="palette-backdrop centered" onMouseDown={() => setRenameTo(null)}>
          <div className="save-query" role="dialog" aria-label="Rename key" onMouseDown={(e) => e.stopPropagation()}>
            <p className="details-title">Rename {name}</p>
            <input className="input" autoFocus value={renameTo} onChange={(e) => setRenameTo(e.target.value)}
                   onKeyDown={async (e) => {
                     if (e.key === 'Escape') setRenameTo(null)
                     if (e.key !== 'Enter') return
                     try { await Redis.RenameKey(name, kv.type, renameTo); const to = renameTo; setRenameTo(null); onChanged(); onRenamed(to) } catch (err) { setNotice({ text: errorMessage(err), error: true }); setRenameTo(null) }
                   }} />
            <p className="details-note">↵ to rename. A name another key has is refused (RENAMENX).</p>
          </div>
        </div>
      )}
      {confirm && (
        <ConfirmDialog title={confirm.title} message={confirm.message} confirmLabel={confirm.label} onCancel={() => setConfirm(null)}
                       onConfirm={async () => { const c = confirm; setConfirm(null); try { await c.run() } catch (err) { setNotice({ text: errorMessage(err), error: true }) } }} />
      )}
    </div>
  )
}
