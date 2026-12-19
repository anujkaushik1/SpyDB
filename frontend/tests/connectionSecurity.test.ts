import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  pairError, PG_SSL_MODES, pgSslMode, SSH_OFF, sshConfig, sshErrors, sshHostOfConfig, sshNote, sshValues, sslUsesCertificates, withChSecurity, withPgSecurity,
} from '../src/connectionSecurity'
import { markKeys } from '../src/marks'
import { connectionDetail, sameTarget, targetKey } from '../src/connectionSearch'
import { DEFAULT_CONFIG, suggestedName } from '../src/clickhouseForm'

test('a saved connection from before SSL and SSH reads as prefer with no tunnel', () => {
  const old = { host: 'db', port: 5432, user: 'u', password: 'p', database: 'd' }
  const full = withPgSecurity(old)
  assert.equal(full.sslMode, '')
  assert.deepEqual(full.ssh, SSH_OFF)
  assert.equal(pgSslMode(full.sslMode), 'prefer')
  assert.equal(pgSslMode('allow'), 'prefer', 'allow, like prefer, encrypts only when it can')
  assert.equal(pgSslMode('VERIFY-FULL'), 'verify-full')
  assert.equal(pgSslMode('nonsense'), 'prefer')
  // A partial tunnel (an old file, a hand edit) gets the rest from SSH_OFF.
  assert.equal(withChSecurity({ ssh: { enabled: true, host: 'b' } }).ssh.port, 22)
  assert.equal(sshValues(undefined).port, '22')
  assert.deepEqual(Object.keys(DEFAULT_CONFIG).sort(), ['caCert', 'clientCert', 'clientKey', 'database', 'host', 'password', 'port', 'secure', 'skipVerify', 'ssh', 'user'])
})

test('SSL modes: certificates show for the modes that check them', () => {
  assert.deepEqual(PG_SSL_MODES.map((m) => m.id), ['prefer', 'require', 'verify-ca', 'verify-full', 'disable'])
  assert.deepEqual(PG_SSL_MODES.filter((m) => sslUsesCertificates(m.id)).map((m) => m.id), ['require', 'verify-ca', 'verify-full'])
  assert.deepEqual(pairError('c.crt', ''), { key: 'Choose the key for this certificate' })
  assert.deepEqual(pairError('', 'c.key'), { cert: 'Choose the certificate for this key' })
  assert.deepEqual(pairError('c.crt', 'c.key'), {})
  assert.deepEqual(pairError('', ''), {})
})

test('SSH fields: checked only when the tunnel is on; trimmed into a config', () => {
  const off = sshValues({ ...SSH_OFF, host: '' })
  assert.deepEqual(sshErrors(off), {})
  const on = { ...off, enabled: true, port: '' }
  assert.deepEqual(Object.keys(sshErrors(on)).sort(), ['host', 'port', 'user'])
  const ok = { ...on, host: ' bastion ', user: ' ubuntu ', port: '2222', keyFile: ' ~/.ssh/id_ed25519 ' }
  assert.deepEqual(sshErrors(ok), {})
  assert.deepEqual(sshConfig(ok), { enabled: true, host: 'bastion', port: 2222, user: 'ubuntu', password: '', keyFile: '~/.ssh/id_ed25519', keyPassphrase: '' })
  assert.equal(sshConfig({ ...ok, port: '' }).port, 22)
  assert.match(sshNote(ok), /^Through bastion\. Host is the database as that server sees it/)
  assert.match(sshNote(off), /only a server you can SSH into/)
})

// "localhost:5432" through a tunnel is another server than this computer's:
// its own mark, its own workspace (tabs), not "the current one" in the picker.
test('a tunnelled target is another server: marks, workspaces, the picker', () => {
  const tunnel = { enabled: true, host: 'Bastion.example ' }
  assert.equal(sshHostOfConfig(tunnel), 'bastion.example')
  assert.equal(sshHostOfConfig({ enabled: false, host: 'bastion' }), '')
  assert.equal(markKeys.postgres('localhost', 5432), 'postgres|localhost:5432', 'without a tunnel the key stays as it was')
  assert.equal(markKeys.postgres('localhost', 5432, 'bastion.example'), 'postgres|localhost:5432@bastion.example')
  assert.equal(markKeys.clickhouse('localhost', 8123, 'Bastion'), 'clickhouse|localhost:8123@bastion')
  assert.equal(markKeys.redis('h', 6379, 'b'), 'redis|h:6379@b', 'Redis keeps its keys')

  const local = { host: 'localhost', port: 5432, user: 'app', database: 'shop' }
  const saved = { ...local, ssh: { enabled: true, host: 'bastion' } }
  const open = { ...local, ssh: 'ubuntu@bastion' }
  assert.equal(targetKey(local), 'app@localhost:5432/shop', 'without a tunnel the workspace stays as it was')
  assert.equal(targetKey(open), 'app@localhost:5432/shop via bastion')
  assert.ok(sameTarget(saved, open), 'a saved config and its open connection match')
  assert.ok(!sameTarget(local, open))
  assert.ok(sameTarget(local, { ...local, ssh: '' }))
  assert.ok(sameTarget(local, { ...local, ssh: { enabled: false, host: 'stale' } }))
  assert.equal(connectionDetail({ id: '1', name: 'n', config: saved }), 'localhost:5432 via bastion · shop')
  assert.equal(suggestedName({ host: 'localhost', user: '', database: 'shop', ssh: { enabled: true, host: 'bastion' } }), 'shop @ localhost via bastion')
})
