import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PaymentJournal } from './northmill-payment-journal.mjs'
import { paymentIntent } from './northmill-payments.mjs'
import { cancelListedPayment, paymentSyncOptions, readPaymentList } from './northmill-payment-list.mjs'
import { NativePaymentPage, connector } from './northmill-payment-session.mjs'
import { EventEmitter } from 'node:events'
import { Refusal } from './policy.mjs'

const companyId = '11111111-1111-4111-8111-111111111111', cashAccountId = '33333333-3333-4333-8333-333333333333'
const now = new Date('2030-01-10T12:00:00Z')
const order = n => `2222222${n}-2222-4222-8222-222222222222`
const intent = (n, extra = {}) => paymentIntent({ companyId, orderId: order(n), organizationNumber: '5566778899', accountId: 'native', amountOre: 1000, executionDate: '2030-01-15',
  payee: { type: 'bankgiro', number: '50501055' }, reference: { type: 'ocr', value: '4400112233' }, ...extra })
const row = (id, extra = {}) => ({ transactionRequestId: id, amount: { amount: '10.00', currencyCode: 'SEK' }, executionDate: '2030-01-15T00:00:00', status: 'Scheduled', message: null, referenceNumber: '4400112233',
  ocrNumber: null, transferMethod: 'BankGiro', recipientDetails: { name: 'Recipient', accountNumber: '5050-1055', accountNumberType: 'BankGiroNumber' }, ...extra })
/** A bank that holds these rows by status, in pages of one, and knows these details. */
const bank = (held, details = {}, calls = []) => async (operation, _query, variables) => {
  calls.push({ operation, variables })
  if (operation === 'B2b_businessAccount_paymentInfoData') {
    const rows = held[variables.status] ?? []
    return { data: { data: { transactionRequests: rows.slice(variables.pageNumber - 1, variables.pageNumber), hasNextPage: variables.pageNumber < rows.length } } }
  }
  const status = details[variables.transferRequestId]
  return status ? { data: { data: { editTransactionsData: { transactionRequestId: variables.transferRequestId, status } } } } : { errors: [{ message: 'not found' }] }
}
const setup = async t => {
  const root = await mkdtemp(join(tmpdir(), 'northmill-list-')); t.after(() => rm(root, { recursive: true, force: true }))
  return { root, journal: new PaymentJournal(root) }
}
const request = (known = []) => ({ companyId, accounts: [{ cashAccountId, accountId: 'native' }], known })

test('lists every page of every status and names the orders sent from here', async t => {
  const { root, journal } = await setup(t)
  await journal.write(intent(1), { transactionId: 'sent', batchId: 'b', state: 'accepted' })
  const { requests, checked } = await readPaymentList(bank({ Scheduled: [row('sent'), row('direct')], Pending: [row('unsigned', { status: 'Pending' })] }), request(), root, now)
  assert.deepEqual(requests.map(r => [r.transactionId, r.orderId, r.status]), [['unsigned', null, 'Pending'], ['sent', order(1), 'Scheduled'], ['direct', null, 'Scheduled']])
  assert.deepEqual(requests[1], { transactionId: 'sent', cashAccountId, orderId: order(1), status: 'Scheduled', amount: 10, currency: 'SEK', executionDate: '2030-01-15',
    message: null, reference: '4400112233', method: 'BankGiro', recipient: { name: 'Recipient', number: '5050-1055', numberType: 'BankGiroNumber' } })
  assert.deepEqual(checked, [])
})
test('a payment gone before its day is cancelled, with proof in the journal; one due may have been paid', async t => {
  const { root, journal } = await setup(t)
  await journal.write(intent(1), { transactionId: 'gone', batchId: 'b', state: 'accepted' })
  await journal.write(intent(2, { executionDate: '2030-01-10' }), { transactionId: 'due', batchId: 'b', state: 'accepted' })
  await journal.write(intent(3, { executionDate: '2030-01-10' }), { transactionId: 'said', batchId: 'b', state: 'accepted' })
  await journal.write(intent(4, { executionDate: '2030-01-10' }), { transactionId: 'paid', batchId: 'b', state: 'accepted' })
  await journal.write(intent(5), { transactionId: 'unsure', batchId: 'b', state: 'sign_unknown' })
  await journal.write(intent(6), { transactionId: 'still', batchId: 'b', state: 'accepted' })
  const { checked } = await readPaymentList(bank({}, { said: 'Canceled', paid: 'Completed', still: 'Scheduled' }), request([{ transactionId: 'imported', cashAccountId, executionDate: '2030-01-20' }]), root, now)
  assert.deepEqual(Object.fromEntries(checked.map(c => [c.transactionId, c.outcome])), { gone: 'cancelled', due: 'missing', said: 'cancelled', paid: 'completed', still: 'missing', imported: 'cancelled' })
  assert.equal((await journal.read(intent(1))).state, 'cancelled')
  assert.equal((await journal.read(intent(2, { executionDate: '2030-01-10' }))).state, 'accepted')
  // Reported again until the app has it.
  const again = await readPaymentList(bank({}), request(), root, now)
  assert.equal(again.checked.find(c => c.transactionId === 'gone').outcome, 'cancelled')
})
test('an unreadable or endless list proves nothing: no payment is called cancelled', async t => {
  const { root, journal } = await setup(t)
  await journal.write(intent(1), { transactionId: 'gone', batchId: 'b', state: 'accepted' })
  for (const answer of [{ errors: [{}] }, { data: { data: null } }, { data: { data: { transactionRequests: [] } } }, { data: { data: { transactionRequests: [{}], hasNextPage: false } } }])
    await assert.rejects(readPaymentList(async () => answer, request(), root, now), { code: 'PAYMENT_LIST_UNREADABLE' })
  await assert.rejects(readPaymentList(async () => ({ data: { data: { transactionRequests: [], hasNextPage: true } } }), request(), root, now), { code: 'PAYMENT_LIST_TOO_LONG' })
  assert.equal((await journal.read(intent(1))).state, 'accepted')
})
const sync = () => ({ companyId, organizationNumber: '5566778899', accounts: [{ cashAccountId, number: '1234567', clearing: '9751' }], known: [] })
test('sync options are exact and every sync is a task of its own', () => {
  assert.notEqual(connector.parseOptions({ sync: sync() }).paymentOrderId, connector.parseOptions({ sync: sync() }).paymentOrderId)
  for (const bad of [{ ...sync(), accounts: [] }, { ...sync(), extra: 1 }, { ...sync(), organizationNumber: 'x' }, { ...sync(), known: [{ transactionId: '../x', cashAccountId, executionDate: '2030-01-01' }] }]) assert.throws(() => paymentSyncOptions(bad), { code: 'INVALID_PAYMENT_SYNC' })
  assert.throws(() => connector.parseOptions({ sync: sync(), intent: {} }), { code: 'INVALID_PAYMENT_SYNC' })
})
test('a verified login reads the list again without another statement, and reports a login that ended', async () => {
  const page = Object.assign(new EventEmitter(), {}), steps = []
  const native = new NativePaymentPage({ page, retarget() {}, toStart: async () => { steps.push('start') } }, connector.parseOptions({ sync: sync() }), '/unused')
  native.verified = true; native.payments = { requests: [], checked: [] }; native.headers = { authorization: 'Bearer OLD' }
  assert.equal((await native.status()).payments, native.payments)
  assert.equal(native.handOver(connector.parseOptions({ sync: { ...sync(), companyId: '99999999-9999-4999-8999-999999999999' } })), false)
  assert.equal(native.handOver(connector.parseOptions({ sync: sync() })), true)
  assert.equal(native.payments, null)
  await assert.rejects(native.autoInspect(), { code: 'BANK_AUTHENTICATION_REQUIRED' })
  assert.deepEqual(steps, ['start'])
})

const savingsId = '44444444-4444-4444-8444-444444444444'
const statements = [{ cashAccountId, number: '1234567', savings: false }, { cashAccountId: savingsId, number: '99887766', savings: true }]
const syncing = exported => {
  const page = Object.assign(new EventEmitter(), { url: () => 'https://www.northmill.com/se/foretag/app/portal/transactional/account/transactions?accountId=native', route: async () => { steps.push('read-only') }, unroute: async () => { steps.push('open') } })
  const steps = [], bank = { page, balance: null, retarget: o => steps.push(`account ${o.accountNumber} ${o.accountType}`), toStart: async () => { steps.push('start') },
    autoExport: async () => { const next = exported.shift(); if (next instanceof Error) throw next; bank.balance = next ? 5 : null; return next && Buffer.from(next) } }
  const native = new NativePaymentPage(bank, connector.parseOptions({ sync: { ...sync(), statements } }), '/unused')
  native.readPayments = async () => { steps.push('payments') }
  return { native, steps }
}
test('a sync keeps the statement of every account and then reads the payments read-only', async () => {
  const { native, steps } = syncing(['main', 'saved'])
  await native.autoInspect()
  assert.deepEqual(native.statements, [{ cashAccountId, file: Buffer.from('main').toString('base64'), balance: 5 }, { cashAccountId: savingsId, file: Buffer.from('saved').toString('base64'), balance: 5 }])
  assert.deepEqual(steps, ['account 99887766 savings', 'start', 'read-only', 'payments'])
})
test('one account that cannot be read leaves the rest, and a login that is verified still reads the payments', async () => {
  const { native } = syncing(['main', new Error('x'), new Refusal('BANK_LAYOUT_CHANGED', 409), 'saved'])
  await native.autoInspect()
  assert.deepEqual(native.statements.map(s => s.error ?? 'read'), ['read', 'BANK_LAYOUT_CHANGED'])
  native.payments = {}
  assert.equal(native.handOver(connector.parseOptions({ sync: { ...sync(), statements } })), true)
  assert.equal(native.statements, null)
  await native.autoInspect()
  assert.deepEqual(native.statements.map(s => s.error ?? 'read'), ['BANK_LAYOUT_CHANGED', 'read'])
})
test('an unverified login reads nothing when its first statement fails', async () => {
  const { native, steps } = syncing([new Refusal('COMPANY_MISMATCH', 409)])
  await assert.rejects(native.autoInspect(), { code: 'COMPANY_MISMATCH' })
  assert.equal(native.statements, null); assert.equal(steps.includes('payments'), false)
})
test('the statements asked for are exact', () => {
  assert.ok(paymentSyncOptions({ ...sync(), statements }))
  for (const bad of [[], [...statements, statements[0]], [{ ...statements[0], number: 'x' }], [{ ...statements[0], extra: 1 }], [{ ...statements[0], savings: 'no' }]]) assert.throws(() => paymentSyncOptions({ ...sync(), statements: bad }), { code: 'INVALID_PAYMENT_SYNC' })
})

const cancel = { transactionId: 'direct', cashAccountId, amountOre: 1000, executionDate: '2030-01-15' }
const held = (extra = {}) => ({ requests: [{ transactionId: 'direct', cashAccountId, orderId: null, status: 'Scheduled', amount: 10, executionDate: '2030-01-15', ...extra }, { transactionId: 'other', cashAccountId, orderId: null }], checked: [] })
const accounts = [{ cashAccountId, accountId: 'native' }]
test('deletes exactly the payment asked for, once, and reports it cancelled', async () => {
  const calls = []
  const execute = async (operation, _query, variables) => { calls.push({ operation, variables }); return { data: { [operation]: true } } }
  const after = await cancelListedPayment(execute, cancel, accounts, held())
  assert.deepEqual(calls, [{ operation: 'b2b_businessAccount_deleteTransactionRequests', variables: { accountId: 'native', transactionRequestIds: ['direct'] } }])
  assert.deepEqual(after.requests.map(r => r.transactionId), ['other'])
  assert.deepEqual(after.checked, [{ transactionId: 'direct', orderId: null, outcome: 'cancelled' }])
  // Asked again: gone already, so nothing is sent.
  const gone = { requests: [], checked: after.checked }
  assert.equal(await cancelListedPayment(execute, cancel, accounts, gone), gone)
  assert.equal(calls.length, 1)
})
test('never deletes a payment that changed, left the list, failed or was sent from here', async () => {
  let calls = 0
  const execute = async () => { calls++ }
  for (const [extra, code] of [[{ amount: 11 }, 'PAYMENT_CHANGED_AT_BANK'], [{ executionDate: '2030-01-16' }, 'PAYMENT_CHANGED_AT_BANK'], [{ transactionId: 'x' }, 'PAYMENT_CANCEL_NOT_AVAILABLE'],
    [{ status: 'Failed' }, 'PAYMENT_CANCEL_NOT_AVAILABLE'], [{ orderId: order(1) }, 'PAYMENT_CANCEL_NOT_AVAILABLE'], [{ cashAccountId: order(2) }, 'PAYMENT_CANCEL_NOT_AVAILABLE']])
    await assert.rejects(cancelListedPayment(execute, cancel, accounts, held(extra)), { code })
  assert.equal(calls, 0)
  for (const answer of [async () => ({ errors: [{}] }), async () => ({ data: {} }), async () => { throw new Error('timeout') }])
    await assert.rejects(cancelListedPayment(answer, cancel, accounts, held()), { code: 'PAYMENT_CANCEL_NOT_CONFIRMED' })
})
test('a cancel in the sync options is exact and on a listed account', () => {
  assert.deepEqual(paymentSyncOptions({ ...sync(), cancel }).cancel, cancel)
  for (const bad of [null, { ...cancel, extra: 1 }, { ...cancel, transactionId: '../x' }, { ...cancel, amountOre: 1.5 }, { ...cancel, cashAccountId: order(1) }])
    assert.throws(() => paymentSyncOptions({ ...sync(), cancel: bad }), { code: 'INVALID_PAYMENT_SYNC' })
})
