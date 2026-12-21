import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clickhouseUrl, connectionString, copyState, DYNAMO_NO_STRING, FILES_NO_STRING, NOT_CONNECTED, postgresUrl, SPYDB_SSLMODE } from '../src/connectionString'
import { parseConnectionUrl } from '../src/connectionUrl'
import { withPgSecurity } from '../src/connectionSecurity'

type Pg = { host: string; port: number; user: string; database: string }

// Build the string, paste it into the connect form's parser: the same connection comes back.
function roundTrip(info: Pg, password = '', sslmode = SPYDB_SSLMODE) {
  const url = postgresUrl(info, password, sslmode)
  const parsed = parseConnectionUrl(url)
  assert.deepEqual(parsed.config, withPgSecurity({ ...info, password, sslMode: sslmode }), url)
  assert.equal(parsed.sslmode, sslmode, url)
  return { url, parsed }
}

test('Postgres: the plain form, with SpyDB’s sslmode', () => {
  assert.equal(postgresUrl({ host: 'localhost', port: 5432, user: 'anuj', database: 'shop' }), 'postgresql://anuj@localhost:5432/shop?sslmode=prefer')
  assert.equal(postgresUrl({ host: 'db.example.com', port: 6432, user: 'app', database: 'orders' }, 's3cret'), 'postgresql://app:s3cret@db.example.com:6432/orders?sslmode=prefer')
  const { parsed } = roundTrip({ host: 'localhost', port: 5432, user: 'anuj', database: 'shop' })
  assert.deepEqual(parsed.ignored, [], 'SpyDB’s own string pastes without a “skipped” note')
})

test('Postgres: special characters in the user, password, database and host come back the same', () => {
  const odd = 'me@corp:x/y?z#%20 é&=+[]!\'()*'
  roundTrip({ host: 'db.example.com', port: 5432, user: odd, database: 'shop' })
  roundTrip({ host: 'db.example.com', port: 5432, user: 'app', database: odd })
  roundTrip({ host: 'db.example.com', port: 5432, user: 'app', database: 'shop' }, odd)
  roundTrip({ host: 'my host?#@', port: 5432, user: odd, database: odd }, odd)
  // A Unix socket folder as the host: its slashes are escaped.
  const { url } = roundTrip({ host: '/var/run/postgresql', port: 5432, user: 'app', database: 'shop' })
  assert.equal(url, 'postgresql://app@%2Fvar%2Frun%2Fpostgresql:5432/shop?sslmode=prefer')
  const login = postgresUrl({ host: 'h', port: 1, user: 'a:b@c', database: 'd' }, 'p@ss:w/rd')
  assert.equal(login, 'postgresql://a%3Ab%40c:p%40ss%3Aw%2Frd@h:1/d?sslmode=prefer')
})

test('Postgres: IPv6 hosts go in brackets and come back the same', () => {
  assert.equal(roundTrip({ host: '::1', port: 5432, user: 'app', database: 'shop' }).url, 'postgresql://app@[::1]:5432/shop?sslmode=prefer')
  assert.equal(roundTrip({ host: '2001:db8::5', port: 6543, user: 'app', database: 'shop' }, 'pw').url, 'postgresql://app:pw@[2001:db8::5]:6543/shop?sslmode=prefer')
  // A zone id: its % is escaped, inside the brackets.
  assert.equal(roundTrip({ host: 'fe80::1%en0', port: 5432, user: 'app', database: 'shop' }).url, 'postgresql://app@[fe80::1%25en0]:5432/shop?sslmode=prefer')
})

test('Postgres: every sslmode comes back into the form, none reported as skipped', () => {
  for (const mode of ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full']) {
    const { url, parsed } = roundTrip({ host: 'db.example.com', port: 5432, user: 'app', database: 'shop' }, 'pw', mode)
    assert.ok(url.endsWith(`?sslmode=${mode}`), url)
    assert.deepEqual(parsed.ignored, [], mode)
    assert.equal(parsed.config.sslMode, mode)
  }
  // An sslmode libpq doesn't have is skipped, and the form keeps prefer.
  const odd = parseConnectionUrl('postgresql://u@h/d?sslmode=strict')
  assert.deepEqual(odd.ignored, ['sslmode'])
  assert.equal(odd.config.sslMode, '')
  // No sslmode at all: none is read back.
  const bare = parseConnectionUrl(postgresUrl({ host: 'h', port: 5432, user: 'u', database: 'd' }, '', ''))
  assert.equal(bare.sslmode, '')
  assert.deepEqual(bare.ignored, [])
})

test('Postgres: the certificate files of a URL fill the form', () => {
  const { config, ignored } = parseConnectionUrl('postgresql://app@db.example.com/shop?sslmode=verify-full&sslrootcert=%2Fcerts%2Frds.pem&sslcert=~%2Fc.crt&sslkey=~%2Fc.key&pool_size=5')
  assert.equal(config.sslMode, 'verify-full')
  assert.equal(config.sslRootCert, '/certs/rds.pem')
  assert.equal(config.sslCert, '~/c.crt')
  assert.equal(config.sslKey, '~/c.key')
  assert.deepEqual(ignored, ['pool_size'])
  assert.equal(config.ssh.enabled, false, 'a URL has no SSH tunnel')
})

test('Copy connection string writes the connection’s own sslmode', () => {
  const info = { host: 'h', port: 5432, user: 'u', database: 'd', hasPassword: false }
  assert.ok(connectionString({ engine: 'postgres', info }).endsWith('?sslmode=prefer'))
  assert.ok(connectionString({ engine: 'postgres', info: { ...info, sslMode: '' } }).endsWith('?sslmode=prefer'))
  assert.ok(connectionString({ engine: 'postgres', info: { ...info, sslMode: 'verify-full' } }).endsWith('?sslmode=verify-full'))
})

test('Postgres: the default port is written and read back as 5432; an empty user or database too', () => {
  const { url } = roundTrip({ host: 'localhost', port: 5432, user: 'app', database: 'shop' })
  assert.ok(url.includes('localhost:5432/'), url)
  // The parser's own default, for a string without a port, is the same port.
  assert.equal(parseConnectionUrl('postgresql://app@localhost/shop').config.port, 5432)
  roundTrip({ host: 'localhost', port: 5432, user: '', database: 'shop' })
  roundTrip({ host: 'localhost', port: 5432, user: '', database: 'shop' }, 'only-a-password')
  roundTrip({ host: 'localhost', port: 5432, user: 'app', database: '' })
  roundTrip({ host: 'localhost', port: 65535, user: 'app', database: 'shop' })
})

test('ClickHouse: its HTTP URL, HTTPS when Secure, the database as a parameter', () => {
  assert.equal(clickhouseUrl({ host: '127.0.0.1', port: 8123, user: 'default', database: 'spydb_ui', secure: false }), 'http://default@127.0.0.1:8123/?database=spydb_ui')
  assert.equal(clickhouseUrl({ host: 'abc.clickhouse.cloud', port: 8443, user: 'default', database: 'default', secure: true }, 'pw'), 'https://default:pw@abc.clickhouse.cloud:8443/?database=default')
  assert.equal(clickhouseUrl({ host: '::1', port: 8123, user: 'default', database: 'db', secure: false }), 'http://default@[::1]:8123/?database=db')
  assert.equal(clickhouseUrl({ host: 'h', port: 8123, user: '', database: '', secure: false }), 'http://h:8123/')
  // Read with the browser's URL parser: every part comes back.
  const odd = 'me@corp:x/y?z#%20 é&='
  const u = new URL(clickhouseUrl({ host: 'ch.example', port: 8123, user: odd, database: odd, secure: true }, odd))
  assert.equal(u.protocol, 'https:')
  assert.equal(decodeURIComponent(u.username), odd)
  assert.equal(decodeURIComponent(u.password), odd)
  assert.equal(u.hostname, 'ch.example')
  assert.equal(u.port, '8123')
  assert.equal(u.searchParams.get('database'), odd)
})

test('which copy items work, for the connection on screen', () => {
  const pg = { host: 'h', port: 5432, user: 'u', database: 'd' }
  assert.deepEqual(copyState(null), { off: NOT_CONNECTED, password: false })
  assert.deepEqual(copyState({ engine: 'dynamo' }), { off: DYNAMO_NO_STRING, password: false })
  assert.deepEqual(copyState({ engine: 'files' }), { off: FILES_NO_STRING, password: false }, 'Files (DuckDB in SpyDB): nothing to copy')
  assert.deepEqual(copyState({ engine: 'postgres', info: { ...pg, hasPassword: false } }), { off: null, password: false })
  assert.deepEqual(copyState({ engine: 'postgres', info: { ...pg, hasPassword: true } }), { off: null, password: true })
  assert.deepEqual(copyState({ engine: 'clickhouse', info: { ...pg, port: 8123, secure: false, hasPassword: true } }), { off: null, password: true })
  assert.equal(connectionString({ engine: 'postgres', info: { ...pg, hasPassword: true } }, 'pw'), 'postgresql://u:pw@h:5432/d?sslmode=prefer')
  assert.equal(connectionString({ engine: 'clickhouse', info: { ...pg, port: 8123, secure: false, hasPassword: false } }), 'http://u@h:8123/?database=d')
})
