// Copy connection string (the rail's More menu, the macOS File menu): the
// connection on screen as a URL that other tools take. No React or Wails
// imports, so the unit tests can load it.

// The parts of the bindings' ConnectionInfo that a connection string uses.
// sslMode: the connection's ("" or none is prefer).
export type PostgresTarget = { host: string; port: number; user: string; database: string; hasPassword: boolean; sslMode?: string }
export type ClickHouseTarget = PostgresTarget & { secure: boolean }

// The connection on screen: Postgres, ClickHouse, DynamoDB (no string), or
// none (a connect screen).
export type CopyTarget =
  | { engine: 'postgres'; info: PostgresTarget }
  | { engine: 'clickhouse'; info: ClickHouseTarget }
  | { engine: 'dynamo' }
  | { engine: 'files' }
  | null

// SpyDB connects to Postgres with pgx's default TLS mode, "prefer" (TLS
// when the server has it, plain otherwise), unless the form chose another
// SSL mode. The copy says which.
export const SPYDB_SSLMODE = 'prefer'

export const NOT_CONNECTED = 'Connect to a database first.'
export const DYNAMO_NO_STRING = 'DynamoDB signs in with an AWS profile or keys, so it has no connection string.'
export const NO_PASSWORD = 'This connection has no password.'
export const FILES_NO_STRING = 'Files open in DuckDB inside SpyDB, so there is no connection string.'

// What the copy items can do for the connection on screen: `off` is why
// both items are off (none connected, DynamoDB); `password` tells if the
// "with password" item has a password to copy.
export function copyState(target: CopyTarget): { off: string | null; password: boolean } {
  if (!target) return { off: NOT_CONNECTED, password: false }
  if (target.engine === 'dynamo') return { off: DYNAMO_NO_STRING, password: false }
  if (target.engine === 'files') return { off: FILES_NO_STRING, password: false }
  return { off: null, password: target.info.hasPassword }
}

// encodeURIComponent leaves ! ' ( ) * as they are; a URL is safer with them
// escaped too, and the parsers decode them the same.
const encode = (part: string) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// user[:password]@, or nothing with no user and no password.
function login(user: string, password: string) {
  if (!user && !password) return ''
  return `${encode(user)}${password ? `:${encode(password)}` : ''}@`
}

// host:port. An IPv6 address goes in brackets ([::1]:5432), with its
// colons as they are; every other special character is %-escaped.
function address(host: string, port: number) {
  const h = host.includes(':') ? `[${encode(host).replace(/%3A/gi, ':')}]` : encode(host)
  return `${h}:${port}`
}

// postgresql://user[:password]@host:port/database?sslmode=prefer: the form
// connectionUrl.ts reads (the connect form's Import from URL), and psql
// and libpq read too. Every part is %-escaped, so a user, password,
// database or host with @ : / ? # % or a space comes back the same.
export function postgresUrl(info: Omit<PostgresTarget, 'hasPassword'>, password = '', sslmode = SPYDB_SSLMODE): string {
  const query = sslmode ? `?sslmode=${encode(sslmode)}` : ''
  return `postgresql://${login(info.user, password)}${address(info.host, info.port)}/${encode(info.database)}${query}`
}

// http(s)://user[:password]@host:port/?database=db: ClickHouse's HTTP
// interface, as SpyDB connects to it (HTTPS when the connection is Secure).
export function clickhouseUrl(info: Omit<ClickHouseTarget, 'hasPassword'>, password = ''): string {
  const query = info.database ? `?database=${encode(info.database)}` : ''
  return `${info.secure ? 'https' : 'http'}://${login(info.user, password)}${address(info.host, info.port)}/${query}`
}

// The string to copy for the connection on screen (Postgres or ClickHouse).
export function connectionString(target: Exclude<CopyTarget, null | { engine: 'dynamo' } | { engine: 'files' }>, password = ''): string {
  return target.engine === 'postgres' ? postgresUrl(target.info, password, target.info.sslMode || SPYDB_SSLMODE) : clickhouseUrl(target.info, password)
}
