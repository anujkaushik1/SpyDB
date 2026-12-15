import { useEffect, useState, type MutableRefObject } from 'react'
import { errorMessage } from './Banner'
import { XIcon } from './icons'
import { isMac } from './platform'
import { ACTIONS, clashes, comboOf, DEFAULTS, label, scopeLabel, usable, type ActionId, type Bindings, type Scope } from './shortcuts'

type Props = {
  bindings: Bindings
  onChange: (next: Bindings) => Promise<void> // keeps them (Go writes shortcuts.json)
  recording: MutableRefObject<boolean> // set while waiting for keys: App's actions don't run then
  onClose: () => void
}

// Keyboard shortcuts: each action with its key. Change: press the new keys
// (Esc cancels). A key another action has is offered with a warning, and
// taking it leaves that action with none; system keys (⌘C, ⌘Q…) are
// refused. Every change is kept at once.
export default function KeyboardShortcutsDialog({ bindings, onChange, recording, onClose }: Props) {
  const [waiting, setWaiting] = useState<ActionId | null>(null)
  const [pending, setPending] = useState<{ id: ActionId; combo: string; clash: ActionId[] } | null>(null)
  const [problem, setProblem] = useState<{ id: ActionId; text: string } | null>(null)
  const [saved, setSaved] = useState('')
  const [filter, setFilter] = useState('')

  useEffect(() => {
    recording.current = waiting !== null
    return () => { recording.current = false }
  }, [waiting])

  const keep = async (next: Bindings, text: string) => {
    try {
      await onChange(next)
      setSaved(text)
    } catch (err) {
      setProblem({ id: waiting ?? 'palette', text: `Couldn’t keep it: ${errorMessage(err)}` })
    }
  }
  const nameOf = (id: ActionId) => ACTIONS.find((a) => a.id === id)?.label ?? id

  // While waiting: the next key combination pressed is the action's new key.
  useEffect(() => {
    if (!waiting) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) { setWaiting(null); return }
      const combo = comboOf(e, isMac)
      if (!combo) return // a modifier alone: wait for the key
      const why = usable(combo)
      if (why) { setProblem({ id: waiting, text: why }); return }
      setProblem(null)
      setWaiting(null)
      if (combo === bindings[waiting]) return
      const clash = clashes(bindings, waiting, combo)
      if (clash.length > 0) { setPending({ id: waiting, combo, clash }); return }
      keep({ ...bindings, [waiting]: combo }, `${nameOf(waiting)}: ${label(combo, isMac)}.`)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [waiting, bindings])

  const takeAnyway = () => {
    if (!pending) return
    const next = { ...bindings, [pending.id]: pending.combo }
    for (const other of pending.clash) next[other] = ''
    setPending(null)
    keep(next, `${nameOf(pending.id)}: ${label(pending.combo, isMac)}. ${pending.clash.map(nameOf).join(', ')}: no key now.`)
  }
  const changed = ACTIONS.some((a) => bindings[a.id] !== a.def)
  const q = filter.trim().toLowerCase()
  const shown = ACTIONS.filter((a) => !q || a.label.toLowerCase().includes(q) || label(bindings[a.id], isMac).toLowerCase().includes(q))
  const scopes = [...new Set(shown.map((a) => a.scope))] as Scope[]

  return (
    <div className="palette-backdrop centered" onMouseDown={() => { if (!waiting) onClose() }}>
      <div className="details-dialog keys-dialog" role="dialog" aria-label="Keyboard shortcuts" onMouseDown={(e) => e.stopPropagation()}
           onKeyDown={(e) => { if (e.key === 'Escape' && !waiting && !pending) { e.preventDefault(); onClose() } }} tabIndex={-1} ref={(el) => { if (el && !el.contains(document.activeElement)) el.focus() }}>
        <header className="details-head">
          <div>
            <p className="details-title">Keyboard shortcuts</p>
            <p className="details-subtitle">Click a key to change it, then press the new keys. Changes are kept at once.</p>
          </div>
          {saved && <span className="keys-saved" role="status">{saved}</span>}
          <button type="button" className="sidebar-icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)"><XIcon /></button>
        </header>
        <div className="keys-tools">
          <input className="keys-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search actions or keys" aria-label="Search actions or keys" spellCheck={false} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={!changed} onClick={() => keep({ ...DEFAULTS }, 'Every key is back to its default.')}>Reset all</button>
        </div>
        <div className="keys-body">
          {scopes.map((scope) => (
            <section key={scope} className="keys-group" aria-label={scopeLabel(scope)}>
              <p className="keys-group-title">{scopeLabel(scope)}</p>
              {shown.filter((a) => a.scope === scope).map((a) => {
                const isWaiting = waiting === a.id
                const isDefault = bindings[a.id] === a.def
                return (
                  <div key={a.id} className={isWaiting ? 'keys-row waiting' : 'keys-row'} data-action={a.id}>
                    <span className="keys-label">{a.label}{a.note && <span className="keys-note">{a.note}</span>}</span>
                    {pending?.id === a.id ? (
                      <span className="keys-clash" role="alert">
                        <span>{label(pending.combo, isMac)} is <b>{pending.clash.map(nameOf).join(', ')}</b>’s key.</span>
                        <button type="button" className="btn btn-primary btn-sm" onClick={takeAnyway}>Use it here</button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPending(null)}>Cancel</button>
                      </span>
                    ) : (
                      <>
                        {problem?.id === a.id && <span className="keys-problem" role="alert">{problem.text}</span>}
                        <button type="button" className="keys-key" aria-label={`Change the key of ${a.label}`} onClick={() => { setProblem(null); setPending(null); setWaiting(isWaiting ? null : a.id) }}>
                          {isWaiting ? 'Press the keys… (Esc cancels)' : bindings[a.id] ? <kbd>{label(bindings[a.id], isMac)}</kbd> : <span className="keys-none">No key</span>}
                        </button>
                        <span className="keys-row-actions">
                          {!isDefault && <button type="button" className="link-btn" title={`Back to ${label(a.def, isMac)}`} onClick={() => keep({ ...bindings, [a.id]: a.def }, `${a.label}: ${label(a.def, isMac)} again.`)}>Reset</button>}
                          {bindings[a.id] && <button type="button" className="link-btn" onClick={() => keep({ ...bindings, [a.id]: '' }, `${a.label}: no key now.`)}>Remove</button>}
                        </span>
                      </>
                    )}
                  </div>
                )
              })}
            </section>
          ))}
          {shown.length === 0 && <p className="details-note">No action or key matches “{filter.trim()}”.</p>}
        </div>
        <p className="keys-footer">{isMac ? '⌘ is Mod. On Windows and Linux, the same keys use Ctrl.' : 'Ctrl is Mod. On macOS, the same keys use ⌘.'} Copy, paste, undo and Quit keep their keys.</p>
      </div>
    </div>
  )
}
