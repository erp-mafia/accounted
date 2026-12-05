import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CONNECTORS } from './connectors.mjs'

test('every connector has the shared shape', () => {
  assert.deepEqual(Object.keys(CONNECTORS).sort(), ['northmill'])
  for (const [id, c] of Object.entries(CONNECTORS)) {
    assert.equal(c.id, id)
    assert.equal(typeof c.Adapter.prototype.open, 'function')
    assert.ok(['csv', 'json'].includes(c.fileType))
    assert.equal(typeof c.parseOptions, 'function')
  }
})

test('each connector checks its own options', () => {
  assert.deepEqual(CONNECTORS.northmill.parseOptions({}), {})
  assert.throws(() => CONNECTORS.northmill.parseOptions({ accountNumber: '6100345' }), { code: 'INVALID_ACTION' })
})
