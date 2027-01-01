import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Sessions } from './sessions.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('a start cancelled while Chromium opens keeps its slot until that browser has closed', async () => {
  const pending = []
  const browsers = []
  const adapter = { open: () => new Promise(resolve => { pending.push(resolve) }).then(() => {
    const browser = { closed: false, close: async () => { browser.closed = true } }
    browsers.push(browser)
    return browser
  }) }
  const sessions = new Sessions(adapter, { max: 2 })
  const first = await sessions.create('owner-a', '5566778899')
  await sessions.remove(first.id, 'owner-a')
  // The same owner cannot start again while that browser is still opening.
  await assert.rejects(sessions.create('owner-a', '5566778899'), { code: 'BUSY' })
  await sessions.create('owner-b', '5566778899')
  // The cancelled opening still holds its slot: max 2 is reached.
  await assert.rejects(sessions.create('owner-c', '5566778899'), { code: 'CAPACITY' })
  pending[0]()
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(browsers[0].closed, true)
  const again = await sessions.create('owner-a', '5566778899')
  assert.equal(again.state, 'starting')
  pending.slice(1).forEach(resolve => resolve())
  await sessions.close()
})

test('another payment continues in the open login under a new session id', async () => {
  let opened = 0, idle = true, closed = 0
  const taken = []
  let release; const gate = new Promise(resolve => { release = resolve })
  const sessions = new Sessions({ pay: { open: async () => { opened++; await gate; return { handOver: o => idle && Boolean(taken.push(o.paymentOrderId)), close: async () => { closed++ } } } },
    other: { open: async () => ({ close: async () => {} }) } })
  const first = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'one' })
  // Still opening: nothing to hand over yet.
  await assert.rejects(sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'two' }), { code: 'SESSION_ACTIVE' })
  release()
  await sessions.get(first.id, 'owner').opening
  assert.equal((await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'one' })).id, first.id)
  idle = false
  await assert.rejects(sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'two' }), { code: 'SESSION_ACTIVE' })
  idle = true
  await assert.rejects(sessions.create('owner', '5566778899', 'other', { paymentOrderId: 'two' }), { code: 'SESSION_ACTIVE' })
  const second = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'two' })
  assert.notEqual(second.id, first.id); assert.equal(opened, 1); assert.deepEqual(taken, ['two'])
  assert.throws(() => sessions.get(first.id, 'owner'), { code: 'NOT_FOUND' })
  sessions.get(second.id, 'owner').state = 'failed'
  const third = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'three' })
  await sessions.get(third.id, 'owner').opening
  assert.equal(opened, 2); assert.equal(closed, 1)
  await sessions.close(); assert.equal(closed, 2)
})

test('a finished signing closes its login and keeps the outcome for its owner', async () => {
  let time = 0, done = false, closed = 0
  const sessions = new Sessions({ pay: { open: async () => ({ followSigning: async () => done, results: () => ({ one: { orderId: 'one', state: 'accepted' } }), close: async () => { closed++ } }) } }, { now: () => time })
  const row = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'one' })
  assert.equal(row.task, 'one'); await sessions.get(row.id, 'owner').opening
  await sessions.tidy(); assert.equal(closed, 0)
  done = true; await sessions.tidy(); assert.equal(closed, 1)
  assert.throws(() => sessions.get(row.id, 'owner'), { code: 'NOT_FOUND' })
  assert.equal(sessions.result(row.id, 'owner', 'one').state, 'accepted')
  assert.equal(sessions.result(row.id, 'other', 'one'), null); assert.equal(sessions.result(row.id, 'owner', 'two'), null); assert.equal(sessions.result(row.id, 'owner', 'toString'), null)
  time += 31 * 60_000; assert.equal(sessions.result(row.id, 'owner', 'one'), null)
})
test('an owner closes their own open login, whatever it is doing', async () => {
  const closed = []
  const sessions = new Sessions({ open: async () => ({ close: async () => { closed.push(1) } }) })
  const mine = await sessions.create('mine', '5566778899'), other = await sessions.create('other', '5566778899')
  await sessions.removeAll('mine'); await tick()
  assert.equal(closed.length, 1); assert.throws(() => sessions.get(mine.id, 'mine')); assert(sessions.get(other.id, 'other'))
  assert.equal((await sessions.create('mine', '5566778899')).state, 'starting')
  await sessions.close()
})
