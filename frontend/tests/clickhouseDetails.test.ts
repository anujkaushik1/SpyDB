import assert from 'node:assert/strict'
import { test } from 'node:test'
import { columnDefault, columnKeys } from '../src/clickhouseDetails'

test('columnDefault: the kind and the expression, as CREATE TABLE writes them', () => {
  assert.equal(columnDefault({ defaultKind: '', default: '' }), '')
  assert.equal(columnDefault({ defaultKind: 'DEFAULT', default: 'now()' }), 'DEFAULT now()')
  assert.equal(columnDefault({ defaultKind: 'MATERIALIZED', default: 'lower(name)' }), 'MATERIALIZED lower(name)')
  assert.equal(columnDefault({ defaultKind: 'EPHEMERAL', default: '' }), 'EPHEMERAL')
  assert.equal(columnDefault({ defaultKind: '', default: '0' }), '0')
})

test('columnKeys: sorting, primary, partition, in that order', () => {
  assert.equal(columnKeys({ inSortingKey: false, inPrimaryKey: false, inPartitionKey: false }), '')
  assert.equal(columnKeys({ inSortingKey: true, inPrimaryKey: false, inPartitionKey: false }), 'sorting')
  assert.equal(columnKeys({ inSortingKey: true, inPrimaryKey: true, inPartitionKey: false }), 'sorting, primary')
  assert.equal(columnKeys({ inSortingKey: false, inPrimaryKey: false, inPartitionKey: true }), 'partition')
  assert.equal(columnKeys({ inSortingKey: true, inPrimaryKey: true, inPartitionKey: true }), 'sorting, primary, partition')
})
