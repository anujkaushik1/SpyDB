import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changeVerb, firesWhen, level, newTrigger, quoteName, stateLabel } from '../src/triggers'

const t = (over: Partial<Parameters<typeof firesWhen>[0]>) => ({ name: 'x', timing: 'AFTER', events: ['UPDATE'], columns: [], forEach: 'ROW', when: '', enabled: 'enabled', constraint: false, ...over })

test('when a trigger fires, as its CREATE TRIGGER says it', () => {
  assert.equal(firesWhen(t({ columns: ['status'] })), 'AFTER UPDATE OF status')
  assert.equal(firesWhen(t({ timing: 'BEFORE', events: ['INSERT', 'UPDATE'] })), 'BEFORE INSERT OR UPDATE')
  assert.equal(firesWhen(t({ events: ['INSERT', 'UPDATE', 'DELETE'], columns: ['a', 'b'] })), 'AFTER INSERT OR UPDATE OF a, b OR DELETE')
  assert.equal(firesWhen(t({ timing: 'INSTEAD OF', events: ['DELETE'] })), 'INSTEAD OF DELETE')
  assert.equal(level(t({})), 'for each row')
  assert.equal(level(t({ forEach: 'STATEMENT' })), 'once per statement')
})

test('a trigger’s state: nothing to say when it is enabled', () => {
  assert.deepEqual(['enabled', 'disabled', 'replica', 'always'].map((enabled) => stateLabel(t({ enabled }))), ['', 'disabled', 'replication only', 'always (replication too)'])
})

test('a new trigger starts with a function and a trigger that runs it, names quoted only where SQL needs it', () => {
  const plain = newTrigger('public', 'orders')
  assert.match(plain.functionSql, /^CREATE FUNCTION public\.orders_after_update\(\) RETURNS trigger\nLANGUAGE plpgsql AS \$\$/)
  assert.match(plain.functionSql, /RETURN NEW;\nEND\n\$\$;$/)
  assert.equal(plain.triggerSql, 'CREATE TRIGGER orders_after_update\nAFTER UPDATE ON public.orders\nFOR EACH ROW\nEXECUTE FUNCTION public.orders_after_update();')
  const odd = newTrigger('Sales Data', 'order')
  assert.match(odd.triggerSql, /AFTER UPDATE ON "Sales Data"\."order"/)
  assert.match(odd.triggerSql, /^CREATE TRIGGER order_after_update/)
  assert.equal(quoteName('user'), '"user"')
  assert.equal(quoteName('a"b'), '"a""b"')
})

test('the confirm button says what it does', () => {
  assert.deepEqual(['enable', 'disable', 'drop', 'edit-trigger', 'edit-function', 'create'].map(changeVerb),
    ['Enable', 'Disable', 'Delete trigger', 'Save trigger', 'Save function', 'Create trigger'])
})
