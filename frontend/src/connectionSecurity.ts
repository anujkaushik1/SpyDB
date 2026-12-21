// SSL and the SSH tunnel in the Postgres and ClickHouse connect forms:
// their defaults, the form's text fields, and the words each choice shows.
// No React or Wails imports, so the unit tests can load it.

// The same shape as the bindings' sshtunnel.Config, written out here so
// this file needs nothing from Wails.
export type SshConfig = { enabled: boolean; host: string; port: number; user: string; password: string; keyFile: string; keyPassphrase: string }

// The form keeps the port as text while it's typed.
export type SshValues = Omit<SshConfig, 'port'> & { port: string }
export type SshField = 'host' | 'port' | 'user'

export const SSH_PORT = 22
export const SSH_OFF: SshConfig = { enabled: false, host: '', port: SSH_PORT, user: '', password: '', keyFile: '', keyPassphrase: '' }

// A saved connection from before the tunnel has no ssh at all.
export const sshValues = (c: SshConfig | null | undefined): SshValues => {
  const s = { ...SSH_OFF, ...(c ?? {}) }
  return { ...s, port: String(s.port || SSH_PORT) }
}

export const sshConfig = (v: SshValues): SshConfig => ({
  enabled: v.enabled, host: v.host.trim(), port: Number(v.port || SSH_PORT), user: v.user.trim(),
  password: v.password, keyFile: v.keyFile.trim(), keyPassphrase: v.keyPassphrase,
})

// What's missing in an enabled tunnel; nothing for one that's off.
export function sshErrors(v: SshValues): Partial<Record<SshField, string>> {
  if (!v.enabled) return {}
  const errors: Partial<Record<SshField, string>> = {}
  if (!v.host.trim()) errors.host = 'The SSH server is required'
  const port = Number(v.port)
  if (!v.port || port < 1 || port > 65535) errors.port = 'Use 1–65535'
  if (!v.user.trim()) errors.user = 'The SSH user is required'
  return errors
}

// The tunnel's host as a mark key and a label take it: "" when off.
export const sshHostOfConfig = (c: { enabled: boolean; host: string } | null | undefined) =>
  c?.enabled ? c.host.trim().toLowerCase() : ''

// ----- Postgres: SSL modes, as libpq names them -----

export type SslMode = 'prefer' | 'require' | 'verify-ca' | 'verify-full' | 'disable'

export const PG_SSL_MODES: { id: SslMode; label: string; note: string }[] = [
  { id: 'prefer', label: 'Prefer', note: 'Encrypted when possible. The certificate isn’t checked.' },
  { id: 'require', label: 'Require', note: 'Always encrypted. Checked only with a CA file.' },
  { id: 'verify-ca', label: 'Verify CA', note: 'Always encrypted, by a certificate your CA signed.' },
  { id: 'verify-full', label: 'Verify full', note: 'As Verify CA, and it must name this host.' },
  { id: 'disable', label: 'Off', note: 'Never encrypted.' },
]

// The form's mode for a saved one: "" (from before SSL) is prefer, as is
// libpq's allow (both encrypt only when they can).
export function pgSslMode(mode: string | null | undefined): SslMode {
  const m = (mode ?? '').trim().toLowerCase()
  return PG_SSL_MODES.some((x) => x.id === m) ? (m as SslMode) : 'prefer'
}

// The modes that check (or can check) the server's certificate: the form
// shows the certificate files for them.
export const sslUsesCertificates = (mode: SslMode) => mode === 'require' || mode === 'verify-ca' || mode === 'verify-full'

// ----- Defaults for a whole config, from one with fields missing -----

export type PgSecurity = { sslMode: string; sslRootCert: string; sslCert: string; sslKey: string; ssh: SshConfig }
export type ChSecurity = { caCert: string; clientCert: string; clientKey: string; skipVerify: boolean; ssh: SshConfig }

export const PG_SECURITY: PgSecurity = { sslMode: '', sslRootCert: '', sslCert: '', sslKey: '', ssh: SSH_OFF }
export const CH_SECURITY: ChSecurity = { caCert: '', clientCert: '', clientKey: '', skipVerify: false, ssh: SSH_OFF }

// A Postgres config with SSL off-the-shelf (prefer) and no tunnel where
// the parts don't say: a Connections tab's, a kept tab's, a new form's.
export const withPgSecurity = <T extends object>(c: T): T & PgSecurity => ({ ...PG_SECURITY, ...c, ssh: { ...SSH_OFF, ...((c as Partial<PgSecurity>).ssh ?? {}) } })
export const withChSecurity = <T extends object>(c: T): T & ChSecurity => ({ ...CH_SECURITY, ...c, ssh: { ...SSH_OFF, ...((c as Partial<ChSecurity>).ssh ?? {}) } })

// The certificate pair: both files or neither.
export function pairError(cert: string, key: string): { cert?: string; key?: string } {
  if (cert.trim() && !key.trim()) return { key: 'Choose the key for this certificate' }
  if (key.trim() && !cert.trim()) return { cert: 'Choose the certificate for this key' }
  return {}
}

// The SSH row's words: what it does when off, and how Host reads when on.
export const sshNote = (v: SshValues) =>
  v.enabled
    ? `Through ${v.host.trim() || 'the SSH server'}. Host is the database as that server sees it, often localhost.`
    : 'For a database only a server you can SSH into can reach.'
