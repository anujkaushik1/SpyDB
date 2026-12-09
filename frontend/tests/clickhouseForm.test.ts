import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_CONFIG, HTTP_PORT, HTTPS_PORT, portForSecure, suggestedName } from '../src/clickhouseForm'

test('defaults: plain HTTP on localhost', () => {
  assert.equal(DEFAULT_CONFIG.port, HTTP_PORT)
  assert.equal(DEFAULT_CONFIG.host, 'localhost')
  assert.equal(DEFAULT_CONFIG.secure, false)
})

test('portForSecure: the default ports follow the Secure box', () => {
  assert.equal(portForSecure('8123', true), String(HTTPS_PORT))
  assert.equal(portForSecure('8443', false), String(HTTP_PORT))
})

test('portForSecure: an empty port takes the default for the box', () => {
  assert.equal(portForSecure('', true), '8443')
  assert.equal(portForSecure('', false), '8123')
})

test('portForSecure: a port the user typed stays', () => {
  assert.equal(portForSecure('9000', true), '9000')
  assert.equal(portForSecure('9000', false), '9000')
  assert.equal(portForSecure('8443', true), '8443') // already the secure port
  assert.equal(portForSecure('8123', false), '8123') // already the plain port
})

test('suggestedName: database, else user, else clickhouse, at the host', () => {
  assert.equal(suggestedName({ host: 'ch.example.com', user: 'anuj', database: 'analytics' }), 'analytics @ ch.example.com')
  assert.equal(suggestedName({ host: 'ch.example.com', user: 'anuj', database: '' }), 'anuj @ ch.example.com')
  assert.equal(suggestedName({ host: '', user: '', database: '' }), 'clickhouse @ localhost')
})
