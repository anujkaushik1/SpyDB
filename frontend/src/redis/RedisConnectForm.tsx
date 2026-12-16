import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import { Service as Redis, type Config, type ConnectionInfo, type SavedConnection } from '../../bindings/github.com/anujkaushik1/SpyDB/redisdb'
import Banner, { errorDetail, errorMessage, type Notice } from '../Banner'
import { DatabaseIcon, EyeIcon, EyeOffIcon, Spinner } from '../icons'
import { isMac } from '../platform'
import { redisLabel } from './redisKeys'
import { MarkPicker } from '../MarkPicker'
import { markKeys } from '../marks'

type FieldName = 'host' | 'port' | 'username' | 'password' | 'db' | 'sshHost' | 'sshPort' | 'sshUser' | 'sshPassword' | 'keyFile' | 'keyPassphrase'
type FormValues = Record<FieldName, string> & { ssh: boolean }
type Busy = 'testing' | 'connecting' | null

const initial: FormValues = { host: 'localhost', port: '6379', username: '', password: '', db: '0', ssh: false, sshHost: '', sshPort: '22', sshUser: '', sshPassword: '', keyFile: '', keyPassphrase: '' }

const fromConfig = (c: Config): FormValues => ({
  host: c.host, port: String(c.port || 6379), username: c.username, password: c.password, db: String(c.db ?? 0),
  ssh: c.ssh.enabled, sshHost: c.ssh.host, sshPort: String(c.ssh.port || 22), sshUser: c.ssh.user, sshPassword: c.ssh.password, keyFile: c.ssh.keyFile, keyPassphrase: c.ssh.keyPassphrase,
})
const toConfig = (v: FormValues): Config => ({
  host: v.host.trim(), port: Number(v.port), username: v.username.trim(), password: v.password, db: Number(v.db || 0),
  ssh: { enabled: v.ssh, host: v.sshHost.trim(), port: Number(v.sshPort || 22), user: v.sshUser.trim(), password: v.sshPassword, keyFile: v.keyFile.trim(), keyPassphrase: v.keyPassphrase },
})

// A connection picked in the sidebar (connect: a double-click).
export type RedisFormRequest = { config: Config; savedId: string | null; name: string; connect: boolean; seq: number }

type Props = {
  connection: ConnectionInfo | null
  onConnectionChange: (c: ConnectionInfo | null) => void
  request: RedisFormRequest | null
  onSaved: (c: SavedConnection) => void
  hidden?: boolean
}

// Redis's connect screen: host, port, an ACL user and password, the
// database number, and an SSH tunnel (password, a key file, or the keys in
// ~/.ssh and the SSH agent); Test, Connect, and the connection kept in the
// sidebar by itself.
export default function RedisConnectForm({ connection, onConnectionChange, request, onSaved, hidden }: Props) {
  const [values, setValues] = useState<FormValues>(initial)
  const [submitted, setSubmitted] = useState(false)
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [savedId, setSavedId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [saveState, setSaveState] = useState<{ kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string } | null>(null)
  const inputs = useRef<Partial<Record<FieldName, HTMLInputElement | null>>>({})

  useEffect(() => {
    Redis.ActiveConnection().then((active) => { if (active) onConnectionChange(active) }).catch(() => {})
  }, [])

  const errors: Partial<Record<FieldName, string>> = {}
  if (!values.host.trim()) errors.host = 'Host is required'
  if (!values.port || Number(values.port) < 1 || Number(values.port) > 65535) errors.port = 'Use 1–65535'
  if (!/^\d+$/.test(values.db)) errors.db = 'A number, 0 or more'
  if (values.ssh) {
    if (!values.sshHost.trim()) errors.sshHost = 'The SSH server is required'
    if (!values.sshUser.trim()) errors.sshUser = 'The SSH user is required'
    if (!values.sshPort || Number(values.sshPort) < 1 || Number(values.sshPort) > 65535) errors.sshPort = 'Use 1–65535'
  }
  const visible = (f: FieldName) => (submitted ? errors[f] : undefined)
  const update = (f: FieldName) => (e: ChangeEvent<HTMLInputElement>) => {
    const v = f === 'port' || f === 'sshPort' || f === 'db' ? e.target.value.replace(/\D/g, '') : e.target.value
    setValues((x) => ({ ...x, [f]: v }))
    setNotice(null)
  }
  const valid = (): Config | null => {
    setSubmitted(true)
    const first = (Object.keys(errors) as FieldName[])[0]
    if (first) { inputs.current[first]?.focus(); return null }
    return toConfig(values)
  }

  const test = async () => {
    const cfg = valid()
    if (!cfg) return
    setBusy('testing'); setNotice(null)
    const started = performance.now()
    try {
      const message = await Redis.TestConnection(cfg)
      setNotice({ tone: 'ok', title: 'Connection successful', message: `${message} · ${Math.round(performance.now() - started)} ms` })
    } catch (err) {
      setNotice({ tone: 'error', title: 'Connection failed', message: errorMessage(err), detail: errorDetail(err) })
    } finally {
      setBusy(null)
    }
  }
  const keep = async (cfg: Config) => {
    try {
      const stored = await Redis.SaveConnection({ id: savedId ?? '', name: name.trim(), config: cfg, lastUsed: 0 })
      setSavedId(stored.id); setName(stored.name); onSaved(stored)
    } catch { /* the connection is open all the same */ }
  }
  const connectWith = async (cfg: Config) => {
    setBusy('connecting'); setNotice(null)
    try {
      const info = await Redis.Connect(cfg)
      await keep(cfg)
      onConnectionChange(info)
    } catch (err) {
      setNotice({ tone: 'error', title: 'Couldn’t connect', message: errorMessage(err), detail: errorDetail(err) })
    } finally {
      setBusy(null)
    }
  }
  const connect = (e: FormEvent) => {
    e.preventDefault()
    if (connection || busy) return
    const cfg = valid()
    if (cfg) connectWith(cfg)
  }
  const previous = useRef<ConnectionInfo | null>(null)
  useEffect(() => {
    if (previous.current && !connection) setNotice({ tone: 'info', title: 'Disconnected', message: `Closed the connection to ${previous.current.host}.` })
    previous.current = connection
  }, [connection])
  useEffect(() => {
    if (!request) return
    setValues(fromConfig(request.config)); setSavedId(request.savedId); setName(request.name)
    setSaveState(null); setNotice(null); setSubmitted(false)
    if (request.connect && !connection && !busy) connectWith(request.config)
  }, [request?.seq])

  const defaultName = redisLabel(toConfig(values))
  const save = async () => {
    const cfg = valid()
    if (!cfg) return
    setSaveState({ kind: 'saving' })
    try {
      const stored = await Redis.SaveConnection({ id: savedId ?? '', name: name.trim() || defaultName, config: cfg, lastUsed: 0 })
      setSavedId(stored.id); setName(stored.name); setSaveState({ kind: 'saved' }); onSaved(stored)
    } catch (err) {
      setSaveState({ kind: 'error', message: errorMessage(err) })
    }
  }

  const props = (f: FieldName) => ({
    id: `redis-${f}`, name: f, className: 'input', value: values[f], onChange: update(f),
    ref: (el: HTMLInputElement | null) => { inputs.current[f] = el },
    'aria-invalid': visible(f) ? true : undefined, autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false,
  })
  const toggle = (
    <button type="button" className="icon-btn" onClick={() => setShow((s) => !s)} aria-label={show ? 'Hide passwords' : 'Show passwords'} aria-pressed={show}>
      {show ? <EyeOffIcon /> : <EyeIcon />}
    </button>
  )

  if (connection || hidden) return null
  return (
    <form className="card" onSubmit={connect} noValidate aria-label="Redis connection">
      <header className="card-header">
        <span className="db-badge db-badge-redis"><DatabaseIcon /></span>
        <div className="card-heading">
          <h1 className="card-title">{savedId ? name || 'Saved connection' : 'New connection'}</h1>
          <p className="card-subtitle">Redis</p>
        </div>
      </header>
      <fieldset className="fields" disabled={busy !== null}>
        <Field id="host" label="Host" error={visible('host')} className="col-host"><input {...props('host')} placeholder="localhost" /></Field>
        <Field id="port" label="Port" error={visible('port')} className="col-port"><input {...props('port')} inputMode="numeric" maxLength={5} placeholder="6379" /></Field>
        <Field id="username" label="User"><input {...props('username')} placeholder="None: the default user" /></Field>
        <Field id="password" label="Password">
          <div className="input-group"><input {...props('password')} type={show ? 'text' : 'password'} placeholder="None" />{toggle}</div>
        </Field>
        <Field id="db" label="Database" error={visible('db')}><input {...props('db')} inputMode="numeric" maxLength={4} placeholder="0" /></Field>
        <label className="mongo-tls col-full">
          <input type="checkbox" checked={values.ssh} onChange={(e) => { setValues((v) => ({ ...v, ssh: e.target.checked })); setNotice(null) }} />
          Through an SSH tunnel (Redis reachable only from a server you SSH into)
        </label>
        {values.ssh && (
          <>
            <Field id="sshHost" label="SSH server" error={visible('sshHost')} className="col-host"><input {...props('sshHost')} placeholder="bastion.example.com" /></Field>
            <Field id="sshPort" label="SSH port" error={visible('sshPort')} className="col-port"><input {...props('sshPort')} inputMode="numeric" maxLength={5} placeholder="22" /></Field>
            <Field id="sshUser" label="SSH user" error={visible('sshUser')}><input {...props('sshUser')} placeholder="ubuntu" /></Field>
            <Field id="sshPassword" label="SSH password">
              <div className="input-group"><input {...props('sshPassword')} type={show ? 'text' : 'password'} placeholder="None: use a key" />{toggle}</div>
            </Field>
            <Field id="keyFile" label="Private key file"><input {...props('keyFile')} placeholder="None: ~/.ssh keys and the SSH agent" /></Field>
            <Field id="keyPassphrase" label="Key passphrase"><input {...props('keyPassphrase')} type={show ? 'text' : 'password'} placeholder="None" /></Field>
            <p className="redis-ssh-note col-full">Host is Redis as the SSH server sees it: often localhost, or a private address.</p>
          </>
        )}
      </fieldset>
      <MarkPicker markKey={markKeys.redis(values.host, Number(values.port), values.ssh ? values.sshHost : '')} />
      <div className="result-slot" aria-live="polite">{notice && <Banner {...notice} />}</div>
      <footer className="card-footer">
        <span className="hint"><kbd>↵</kbd> to connect</span>
        <div className="actions">
          <button type="button" className="btn btn-secondary" onClick={test} disabled={busy !== null}>{busy === 'testing' ? <><Spinner /> Testing…</> : 'Test'}</button>
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>{busy === 'connecting' ? <><Spinner /> Connecting…</> : 'Connect'}</button>
        </div>
      </footer>
      <div className="save-connection">
        <label className="label" htmlFor="redis-connection-name">{savedId ? 'Saved connection' : 'Save connection'}</label>
        <div className="save-connection-row">
          <input id="redis-connection-name" className="input" value={name} placeholder={defaultName}
                 onChange={(e) => { setName(e.target.value); setSaveState(null) }}
                 onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save() } }} spellCheck={false} autoComplete="off" />
          <button type="button" className="btn btn-secondary" onClick={save} disabled={saveState?.kind === 'saving'}>
            {saveState?.kind === 'saving' ? <><Spinner /> Saving…</> : savedId ? 'Save changes' : 'Save'}
          </button>
        </div>
        <p className={saveState?.kind === 'error' ? 'save-connection-note error' : 'save-connection-note'}>
          {saveState?.kind === 'saved' ? '✓ Saved. It’s in the sidebar under Redis.'
            : saveState?.kind === 'error' ? saveState.message
            : `Saved connections, with their passwords, are kept on this ${isMac ? 'Mac' : 'computer'}, readable only by your user.`}
        </p>
      </div>
    </form>
  )
}

function Field({ id, label, error, className, children }: { id: FieldName; label: string; error?: string; className?: string; children: ReactNode }) {
  return (
    <div className={className ? `field ${className}` : 'field'}>
      <label className="label" htmlFor={`redis-${id}`}>{label}</label>
      {children}
      {error && <p className="field-error">{error}</p>}
    </div>
  )
}
