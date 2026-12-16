import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isMarked, MARK_COLOURS, markHex, markKeys, markText, NO_MARK, sshHostOf } from '../src/marks.ts'
import { mongoTarget } from '../src/mongo/mongoConnection.ts'

test('a key is the engine and the server: case, spaces and an empty port do not split one server in two', () => {
  assert.equal(markKeys.postgres('DB.Example.com ', 5432), 'postgres|db.example.com:5432')
  assert.equal(markKeys.postgres('db.example.com', 0), 'postgres|db.example.com:5432')
  assert.equal(markKeys.postgres('', NaN), 'postgres|localhost:5432')
  assert.equal(markKeys.clickhouse('ch', 8443), 'clickhouse|ch:8443')
  assert.equal(markKeys.clickhouse('ch', 0), 'clickhouse|ch:8123')
  assert.equal(markKeys.redis('cache', 6380), 'redis|cache:6380')
  assert.equal(markKeys.dynamo('prod-admin'), 'dynamo|prod-admin')
  assert.equal(markKeys.dynamo('keys:ci'), 'dynamo|keys:ci')
  // The same host on two engines is two servers.
  assert.notEqual(markKeys.postgres('h', 9000), markKeys.clickhouse('h', 9000))
})

test('Redis through a tunnel: localhost on the far side is another server than this computer', () => {
  assert.equal(markKeys.redis('localhost', 6379, 'Bastion.example'), 'redis|localhost:6379@bastion.example')
  assert.notEqual(markKeys.redis('localhost', 6379, 'bastion'), markKeys.redis('localhost', 6379))
  // The connected side's "user@host" gives the same key as the form's tunnel host.
  assert.equal(sshHostOf('deploy@bastion.example'), 'bastion.example')
  assert.equal(sshHostOf('a@b@bastion:2222'), 'bastion')
  assert.equal(sshHostOf(''), '')
  assert.equal(markKeys.redis('localhost', 6379, sshHostOf('deploy@bastion.example')), markKeys.redis('localhost', 6379, 'bastion.example'))
})

test('MongoDB: the form and the connection list the same hosts', () => {
  const form = { uri: '', host: 'mongo.example', port: 27017, user: 'app', password: 'x', database: 'shop', authSource: '', tls: false }
  assert.equal(markKeys.mongo(mongoTarget(form).hosts), 'mongo|mongo.example:27017')
  const uri = { ...form, uri: 'mongodb://app:secret@A.example:27017,b.example:27017/shop?replicaSet=rs0' }
  assert.equal(markKeys.mongo(mongoTarget(uri).hosts), 'mongo|a.example:27017,b.example:27017')
  // No password in a key.
  assert.ok(!markKeys.mongo(mongoTarget(uri).hosts).includes('secret'))
})

test('colours: its own, red for Production with none, nothing for no mark', () => {
  assert.equal(markHex(undefined), null)
  assert.equal(markHex(NO_MARK), null)
  assert.equal(markHex({ colour: 'teal', production: false }), MARK_COLOURS.find((c) => c.id === 'teal')!.hex)
  assert.equal(markHex({ colour: '', production: true }), MARK_COLOURS.find((c) => c.id === 'red')!.hex)
  assert.equal(markHex({ colour: 'blue', production: true }), MARK_COLOURS.find((c) => c.id === 'blue')!.hex)
  assert.equal(markHex({ colour: 'mauve', production: false }), null)
  assert.equal(isMarked(NO_MARK), false)
  assert.equal(isMarked({ colour: '', production: true }), true)
  assert.equal(markText({ colour: 'green', production: true }), 'Production · Green')
  assert.equal(markText({ colour: 'green', production: false }), 'Green')
  assert.equal(markText(undefined), 'No mark')
})

test('the colours are the ones Go keeps', () => {
  // marks.go's markColours; a colour Go refuses would fail to save.
  assert.deepEqual(MARK_COLOURS.map((c) => c.id), ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'])
})
