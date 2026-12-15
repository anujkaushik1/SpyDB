import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Service as Redis, type ConsoleResult, type Reply } from '../../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import { errorMessage } from '../Banner'
import { Spinner } from '../icons'

type Entry = { command: string; result?: ConsoleResult; error?: string }

// The console: type a Redis command (as redis-cli takes it), ↵ runs it;
// ↑ / ↓ go through the commands run. A command that can hurt a busy server
// (KEYS, FLUSHDB…) asks first; ones that would hang or change SpyDB's
// connection are refused.
export default function RedisConsole({ active, onRan }: { active: boolean; onRan: () => void }) {
  const [entries, setEntries] = useState<Entry[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [asking, setAsking] = useState<{ command: string; why: string } | null>(null)
  const history = useRef<string[]>([])
  const at = useRef(-1)
  const input = useRef<HTMLInputElement>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { if (active) input.current?.focus() }, [active])
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [entries, asking])

  const runIt = async (command: string, confirmed: boolean) => {
    setBusy(true)
    try {
      const result = await Redis.RunCommand(command, confirmed)
      if (result.confirm) { setAsking({ command, why: result.confirm }); return }
      setEntries((e) => [...e, { command, result }])
      onRan()
    } catch (err) {
      setEntries((e) => [...e, { command, error: errorMessage(err) }])
    } finally {
      setBusy(false)
    }
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && text.trim() && !busy) {
      const command = text.trim()
      history.current = [...history.current.filter((h) => h !== command), command].slice(-200)
      at.current = -1
      setText('')
      setAsking(null)
      runIt(command, false)
    } else if (e.key === 'ArrowUp' && history.current.length) {
      e.preventDefault()
      at.current = at.current < 0 ? history.current.length - 1 : Math.max(0, at.current - 1)
      setText(history.current[at.current])
    } else if (e.key === 'ArrowDown' && at.current >= 0) {
      e.preventDefault()
      at.current = at.current + 1 >= history.current.length ? -1 : at.current + 1
      setText(at.current < 0 ? '' : history.current[at.current])
    }
  }

  return (
    <div className="rc">
      <div className="rc-log" onClick={() => input.current?.focus()}>
        {entries.length === 0 && <p className="rc-hint">Type a command, for example <code>HGETALL user:1</code>, <code>TTL session:abc</code> or <code>INFO memory</code>. ↵ runs it, ↑ goes back.</p>}
        {entries.map((e, i) => (
          <div key={i} className="rc-entry">
            <p className="rc-cmd"><span className="rc-prompt">›</span> {e.result?.command ?? e.command}{e.result && <span className="rc-ms">{e.result.ms} ms</span>}</p>
            {e.error ? <p className="rc-error">{e.error}</p> : e.result && <ReplyView reply={e.result.reply} />}
          </div>
        ))}
        {asking && (
          <div className="rc-ask" role="alert">
            <p><b>{asking.command}</b>: {asking.why}. Run it anyway?</p>
            <button type="button" className="btn btn-danger btn-sm" onClick={() => { const a = asking; setAsking(null); runIt(a.command, true) }}>Run it</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAsking(null)}>Cancel</button>
          </div>
        )}
        <div ref={end} />
      </div>
      <div className="rc-input">
        <span className="rc-prompt">›</span>
        <input ref={input} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder="Redis command" aria-label="Redis command"
               spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" />
        {busy && <Spinner />}
      </div>
    </div>
  )
}

function ReplyView({ reply }: { reply: Reply }) {
  if (reply.kind === 'nil') return <p className="rc-out nil">(nil)</p>
  if (reply.kind === 'error') return <p className="rc-out rc-error">(error) {reply.text}</p>
  if (reply.kind === 'number') return <p className="rc-out num">(integer) {reply.text}</p>
  if (reply.kind === 'list') {
    if (!reply.items?.length) return <p className="rc-out nil">(empty list)</p>
    return (
      <ol className="rc-list" start={1}>
        {reply.items.map((it, i) => <li key={i}><ReplyView reply={it} /></li>)}
      </ol>
    )
  }
  return <pre className="rc-out">{reply.text}</pre>
}
