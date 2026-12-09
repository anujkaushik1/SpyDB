// The ClickHouse connect form's defaults and the small rules it follows.
// No React or Wails imports, so the unit tests can load it.

// The same shape as the binding's Config (clickhouse/models.ts), written out
// here so this file needs nothing from Wails.
export type ClickHouseConfig = { host: string; port: number; user: string; password: string; database: string; secure: boolean }

// ClickHouse's HTTP interface, plain and over TLS (ClickHouse Cloud).
export const HTTP_PORT = 8123
export const HTTPS_PORT = 8443

export const DEFAULT_CONFIG: ClickHouseConfig = { host: 'localhost', port: HTTP_PORT, user: '', password: '', database: '', secure: false }

// The port to show after the Secure box is toggled. The two default ports
// follow the box; a port the user typed is theirs and stays.
export function portForSecure(port: string, secure: boolean): string {
  if (secure) return port === '' || port === String(HTTP_PORT) ? String(HTTPS_PORT) : port
  return port === '' || port === String(HTTPS_PORT) ? String(HTTP_PORT) : port
}

// The name a saved connection gets when none is typed: "analytics @ ch.example.com".
export function suggestedName(values: { host: string; user: string; database: string }): string {
  return `${values.database || values.user || 'clickhouse'} @ ${values.host || 'localhost'}`
}
