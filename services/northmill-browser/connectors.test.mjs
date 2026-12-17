import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CONNECTORS } from './connectors.mjs'

test('every connector has the shared shape', () => {
  assert.deepEqual(Object.keys(CONNECTORS).sort(), ['avanza', 'hallon', 'northmill', 'northmill-payment', 'northmill-payment-inspection', 'tele2'])
  for (const [id, c] of Object.entries(CONNECTORS)) {
    assert.equal(c.id, id)
    assert.equal(typeof c.Adapter.prototype.open, 'function')
    assert.ok(['csv', 'json'].includes(c.fileType))
    assert.equal(typeof c.parseOptions, 'function')
  }
})

test('each connector checks its own options', () => {
  assert.throws(() => CONNECTORS.avanza.parseOptions({}), { code: 'ACCOUNT_NUMBER_REQUIRED' })
  assert.deepEqual(CONNECTORS.avanza.parseOptions({ accountNumber: '3100456', fromDate: '2026-11-29' }), { accountNumber: '3100456', fromDate: '2026-11-29' })
  assert.throws(() => CONNECTORS.avanza.parseOptions({ accountNumber: '3100456', fromDate: 'x' }), { code: 'INVALID_FROM_DATE' })
  assert.deepEqual(CONNECTORS.northmill.parseOptions({}), {})
  assert.deepEqual(CONNECTORS.northmill.parseOptions({ discover: true }), { discover: true })
  assert.throws(() => CONNECTORS.northmill.parseOptions({ discover: true, accountNumber: '6100345' }), { code: 'INVALID_ACTION' })
  assert.throws(() => CONNECTORS.hallon.parseOptions({ knownNumbers: ['x'] }), { code: 'INVALID_KNOWN_NUMBERS' })
  assert.deepEqual(CONNECTORS.tele2.parseOptions({ fromDate: '2026-11-01', knownNumbers: ['123456789'] }), { fromDate: '2026-11-01', knownNumbers: ['123456789'] })
  assert.throws(() => CONNECTORS.tele2.parseOptions({ knownNumbers: ['1234'] }), { code: 'INVALID_KNOWN_NUMBERS' })
})
