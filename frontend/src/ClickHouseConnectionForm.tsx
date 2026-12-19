import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import { Service as ClickHouse, type Config, type ConnectionInfo, type SavedConnection } from '../bindings/github.com/anujkaushik1/SpyDB/clickhouse'
import Banner, { errorDetail, errorMessage, type Notice } from './Banner'
import { DEFAULT_CONFIG, portForSecure, suggestedName } from './clickhouseForm'
import { DatabaseIcon, EyeIcon, EyeOffIcon, Spinner } from './icons'
import { isMac } from './platform'
import { MarkPicker } from './MarkPicker'
import { markKeys } from './marks'
import { FileField, OptionRow, OptionRows, SshTunnelFields, Switch } from './ConnectionOptions'
import { pairError, sshConfig, sshErrors, sshNote, sshValues, type SshValues } from './connectionSecurity'

type FieldName = 'host' | 'port' | 'user' | 'password' | 'database'

// Port is kept as text while editing and converted when testing. HTTPS
// and its certificates, and the SSH tunnel, sit under the fields.
type FormValues = Record<FieldName, string> & {
  secure: boolean; caCert: string; clientCert: string; clientKey: string; skipVerify: boolean; ssh: SshValues
}

type Busy = 'testing' | 'connecting' | null

const SSH_ID = 'ch-ssh' // the SSH fields' ids: ch-ssh-host, ch-ssh-port, …

const initialValues: FormValues = fromConfig(DEFAULT_CONFIG)

// Errors by the id of the input they belong to, in the form's order.
function validate(v: FormValues): Record<string, string> {
  const errors: Record<string, string> = {}
  if (!v.host.trim()) errors.host = 'Host is required'
  const port = Number(v.port)
  if (!v.port || port < 1 || port > 65535) errors.port = 'Use 1–65535'
  if (v.secure) {
    const pair = pairError(v.clientCert, v.clientKey)
    if (pair.cert) errors.clientCert = pair.cert
    if (pair.key) errors.clientKey = pair.key
  }
  for (const [field, message] of Object.entries(sshErrors(v.ssh))) errors[`${SSH_ID}-${field}`] = message
  return errors
}

function fromConfig(c: Config): FormValues {
  return {
    host: c.host, port: String(c.port), user: c.user, password: c.password, database: c.database, secure: c.secure,
    caCert: c.caCert ?? '', clientCert: c.clientCert ?? '', clientKey: c.clientKey ?? '', skipVerify: !!c.skipVerify, ssh: sshValues(c.ssh),
  }
}

// The certificate settings go only with HTTPS.
const toConfig = (v: FormValues): Config => ({
  host: v.host.trim(), port: Number(v.port), user: v.user.trim(), password: v.password, database: v.database.trim(), secure: v.secure,
  caCert: v.secure ? v.caCert.trim() : '', clientCert: v.secure ? v.clientCert.trim() : '', clientKey: v.secure ? v.clientKey.trim() : '',
  skipVerify: v.secure && v.skipVerify, ssh: sshConfig(v.ssh),
})

// The HTTPS row's words.
const httpsNote = (v: FormValues) =>
  !v.secure ? 'Off: plain HTTP, port 8123.'
    : v.skipVerify ? 'Encrypted, but the certificate isn’t checked.'
      : v.caCert.trim() ? 'Encrypted, checked against your CA file.'
        : 'Encrypted, checked against this computer’s trusted CAs.'

const describe = (c: ConnectionInfo) => `${c.database} on ${c.host}:${c.port} as ${c.user}`

// A connection picked in the sidebar: load it into the form, and connect if asked
// (double-click). `seq` changes on every pick, so picking the same one again works.
export type ClickHouseFormRequest = { config: Config; savedId: string | null; name: string; connect: boolean; seq: number }

type Props = {
  connection: ConnectionInfo | null
  onConnectionChange: (connection: ConnectionInfo | null) => void
  request: ClickHouseFormRequest | null
  onSaved: (connection: SavedConnection) => void // saved or updated; the sidebar reloads
  hidden?: boolean // another database is shown: render nothing, keep the values
}

// The ClickHouse connect screen: host, port, login and database, over HTTP or
// HTTPS. Like the Postgres form, without Active connections (ClickHouse has
// no pg_stat_activity to list) and without Import from URL.
export default function ClickHouseConnectionForm({ connection, onConnectionChange, request, onSaved, hidden }: Props) {
  const [values, setValues] = useState<FormValues>(initialValues)
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({})
  const [submitted, setSubmitted] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  // The saved connection being edited (null for a new one), its name, and the Save outcome.
  const [savedId, setSavedId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [saveState, setSaveState] = useState<{ kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string } | null>(null)
  const inputs = useRef<Partial<Record<FieldName, HTMLInputElement | null>>>({})

  // On load, pick up a connection that is still open on the Go side (a page
  // reload doesn't close it). Otherwise focus the first empty field (the
  // user, as host and port have defaults).
  useEffect(() => {
    const load = async () => {
      const active = await ClickHouse.ActiveConnection()
      if (active) {
        setValues((v) => ({ ...v, host: active.host, port: String(active.port), user: active.user, database: active.database }))
        onConnectionChange(active)
        return
      }
      const firstEmpty = (['host', 'port', 'user', 'database'] as const).find((f) => !initialValues[f])
      if (firstEmpty) requestAnimationFrame(() => inputs.current[firstEmpty]?.focus())
    }
    load().catch((err) => setNotice({ tone: 'error', title: 'Couldn’t load settings', message: errorMessage(err) }))
  }, [])

  const errors = validate(values)
  const visibleError = (f: FieldName) => (touched[f] || submitted ? errors[f] : undefined)
  // HTTPS and SSH: their errors show after the first Test, Connect or Save.
  const optionError = (id: string) => (submitted ? errors[id] : undefined)
  const changeOptions = (patch: Partial<FormValues>) => {
    setValues((v) => ({ ...v, ...patch }))
    setNotice(null)
  }

  const update = (field: FieldName) => (e: ChangeEvent<HTMLInputElement>) => {
    const value = field === 'port' ? e.target.value.replace(/\D/g, '') : e.target.value
    setValues((v) => ({ ...v, [field]: value }))
    setNotice(null) // the last result no longer matches the form
  }

  // HTTPS moves between the two default ports; a port the user typed stays.
  const toggleSecure = (secure: boolean) => {
    setValues((v) => ({ ...v, secure, port: portForSecure(v.port, secure) }))
    setNotice(null)
  }

  // Shows field errors and focuses the first invalid field; returns null if invalid.
  const validConfig = (): Config | null => {
    setSubmitted(true)
    const firstInvalid = Object.keys(errors)[0]
    if (firstInvalid) {
      document.getElementById(firstInvalid)?.focus()
      return null
    }
    return toConfig(values)
  }

  const test = async () => {
    const cfg = validConfig()
    if (!cfg) return
    setBusy('testing')
    setNotice(null)
    const started = performance.now()
    try {
      const message = await ClickHouse.TestConnection(cfg)
      setNotice({ tone: 'ok', title: 'Connection successful', message: `${message} · ${Math.round(performance.now() - started)} ms` })
    } catch (err) {
      setNotice({ tone: 'error', title: 'Connection failed', message: errorMessage(err), detail: errorDetail(err) })
    } finally {
      setBusy(null)
    }
  }

  // The form's submit (Connect button or Enter).
  const connect = (e: FormEvent) => {
    e.preventDefault()
    if (connection || busy) return
    const cfg = validConfig()
    if (cfg) connectWith(cfg)
  }

  // A connection that works is kept in the sidebar by itself: the saved one
  // being edited is updated (name and all, as typed), a new one is saved under
  // the name typed or the suggested one; the same target twice is one entry
  // (Go's SaveConnection). A failed save never fails the connect.
  const keep = async (cfg: Config) => {
    try {
      const stored = await ClickHouse.SaveConnection({ id: savedId ?? '', name: name.trim(), config: cfg, lastUsed: 0 })
      setSavedId(stored.id)
      setName(stored.name)
      onSaved(stored)
    } catch {
      // the connection is open all the same; Save shows what went wrong if tried by hand
    }
  }

  const connectWith = async (cfg: Config) => {
    setBusy('connecting')
    setNotice(null)
    try {
      const info = await ClickHouse.Connect(cfg)
      await keep(cfg)
      onConnectionChange(info)
    } catch (err) {
      setNotice({ tone: 'error', title: 'Couldn’t connect', message: errorMessage(err), detail: errorDetail(err) })
    } finally {
      setBusy(null)
    }
  }

  // Disconnecting happens in the sidebar; when it does, say so here. While
  // connected, keep the form in step with the connection (e.g. after switching
  // database), so it shows where you were when you come back.
  const previous = useRef<ConnectionInfo | null>(null)
  useEffect(() => {
    if (previous.current && !connection) {
      setNotice({ tone: 'info', title: 'Disconnected', message: `Closed the connection to ${describe(previous.current)}.` })
    }
    if (connection) {
      setValues((v) => ({ ...v, host: connection.host, port: String(connection.port), user: connection.user, database: connection.database }))
    }
    previous.current = connection
  }, [connection])

  // A connection picked in the sidebar.
  useEffect(() => {
    if (!request) return
    setValues(fromConfig(request.config))
    setSavedId(request.savedId)
    setName(request.name)
    setSaveState(null)
    setNotice(null)
    setSubmitted(false)
    setTouched({})
    if (request.connect && !connection && !busy) connectWith(request.config)
  }, [request?.seq])

  // Save (or update) the form as a named connection; an empty name uses the suggestion.
  const save = async () => {
    const cfg = validConfig()
    if (!cfg) return
    const finalName = name.trim() || defaultName
    setSaveState({ kind: 'saving' })
    try {
      const stored = await ClickHouse.SaveConnection({ id: savedId ?? '', name: finalName, config: cfg, lastUsed: 0 })
      setSavedId(stored.id)
      setName(stored.name)
      setSaveState({ kind: 'saved' })
      onSaved(stored)
    } catch (err) {
      setSaveState({ kind: 'error', message: errorMessage(err) })
    }
  }
  const defaultName = suggestedName(values)

  const inputProps = (field: FieldName) => {
    const error = visibleError(field)
    return {
      id: field,
      name: field,
      className: 'input',
      value: values[field],
      onChange: update(field),
      onBlur: () => setTouched((t) => ({ ...t, [field]: true })),
      ref: (el: HTMLInputElement | null) => { inputs.current[field] = el },
      'aria-invalid': error ? true : undefined,
      'aria-describedby': error ? `${field}-error` : undefined,
      // Hostnames and identifiers must not be autocorrected or capitalised.
      autoComplete: 'off',
      autoCapitalize: 'off',
      autoCorrect: 'off',
      spellCheck: false,
    }
  }

  // While connected the workspace (sidebar + tabs) takes over, and with
  // another database picked its screen does. Rendering nothing, rather than
  // unmounting, keeps the form's values for when you come back.
  if (connection || hidden) return null

  return (
    <form className="card" onSubmit={connect} noValidate>
      <header className="card-header">
        <span className="db-badge"><DatabaseIcon /></span>
        <div className="card-heading">
          <h1 className="card-title">{savedId ? name || 'Saved connection' : 'New connection'}</h1>
          <p className="card-subtitle">ClickHouse</p>
        </div>
      </header>

      {/* Locked while a request runs. */}
      <fieldset className="fields" disabled={busy !== null}>
        <Field id="host" label="Host" error={visibleError('host')} className="col-host">
          <input {...inputProps('host')} placeholder="localhost" />
        </Field>
        <Field id="port" label="Port" error={visibleError('port')} className="col-port">
          <input {...inputProps('port')} inputMode="numeric" maxLength={5} placeholder="8123" />
        </Field>
        <Field id="user" label="User">
          <input {...inputProps('user')} placeholder="Default: default" />
        </Field>
        <Field id="password" label="Password">
          <div className="input-group">
            <input {...inputProps('password')} type={showPassword ? 'text' : 'password'} />
            <button type="button" className="icon-btn" onClick={() => setShowPassword((s) => !s)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}>
              {showPassword ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          </div>
        </Field>
        <Field id="database" label="Database" className="col-full">
          <input {...inputProps('database')} placeholder="Default: the user's default" />
        </Field>
        <OptionRows>
          <OptionRow title="HTTPS" note={httpsNote(values)} controlId="secure" open={values.secure}
                     control={<Switch id="secure" label="HTTPS" checked={values.secure} onChange={toggleSecure} />}>
            <FileField id="caCert" label="CA certificate" kind="cert" className="col-full" value={values.caCert}
                       onChange={(caCert) => changeOptions({ caCert })} placeholder="None: this computer’s trusted CAs" />
            <FileField id="clientCert" label="Client certificate" kind="cert" value={values.clientCert} error={optionError('clientCert')}
                       onChange={(clientCert) => changeOptions({ clientCert })} placeholder="None" />
            <FileField id="clientKey" label="Client key" kind="cert" value={values.clientKey} error={optionError('clientKey')}
                       onChange={(clientKey) => changeOptions({ clientKey })} placeholder="None" />
            <label className="conn-check col-full" htmlFor="skipVerify">
              <input type="checkbox" id="skipVerify" checked={values.skipVerify} onChange={(e) => changeOptions({ skipVerify: e.target.checked })} />
              <span>Don’t check the certificate <span className="conn-check-note">(a self-signed one)</span></span>
            </label>
          </OptionRow>
          <OptionRow title="SSH tunnel" note={sshNote(values.ssh)} controlId={`${SSH_ID}-on`} open={values.ssh.enabled}
                     control={<Switch id={`${SSH_ID}-on`} label="SSH tunnel" checked={values.ssh.enabled}
                                      onChange={(enabled) => changeOptions({ ssh: { ...values.ssh, enabled } })} />}>
            <SshTunnelFields idPrefix={SSH_ID} values={values.ssh} showErrors={submitted} onChange={(ssh) => changeOptions({ ssh })} />
          </OptionRow>
        </OptionRows>
      </fieldset>
      <MarkPicker markKey={markKeys.clickhouse(values.host, Number(values.port), values.ssh.enabled ? values.ssh.host : '')} />

      <div className="result-slot" aria-live="polite">
        {notice && <Banner {...notice} />}
      </div>

      <footer className="card-footer">
        <span className="hint"><kbd>↵</kbd> to connect</span>
        <div className="actions">
          <button type="button" className="btn btn-secondary" onClick={test} disabled={busy !== null}>
            {busy === 'testing' ? <><Spinner /> Testing…</> : 'Test'}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>
            {busy === 'connecting' ? <><Spinner /> Connecting…</> : 'Connect'}
          </button>
        </div>
      </footer>

      <div className="save-connection">
        <label className="label" htmlFor="connection-name">{savedId ? 'Saved connection' : 'Save connection'}</label>
        <div className="save-connection-row">
          <input
            id="connection-name"
            className="input"
            value={name}
            placeholder={defaultName}
            onChange={(e) => { setName(e.target.value); setSaveState(null) }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save() } }}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="button" className="btn btn-secondary" onClick={save}
                  disabled={saveState?.kind === 'saving'}>
            {saveState?.kind === 'saving' ? <><Spinner /> Saving…</> : savedId ? 'Save changes' : 'Save'}
          </button>
        </div>
        <p className={saveState?.kind === 'error' ? 'save-connection-note error' : 'save-connection-note'}>
          {saveState?.kind === 'saved' ? '✓ Saved. It’s in the sidebar under Saved.'
            : saveState?.kind === 'error' ? saveState.message
            : `Saved connections, including the password, are kept on this ${isMac ? 'Mac' : 'computer'}, readable only by your user.`}
        </p>
      </div>
    </form>
  )
}

function Field({ id, label, error, className, children }: {
  id: FieldName
  label: string
  error?: string
  className?: string
  children: ReactNode
}) {
  return (
    <div className={className ? `field ${className}` : 'field'}>
      <label className="label" htmlFor={id}>{label}</label>
      {children}
      {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
    </div>
  )
}
