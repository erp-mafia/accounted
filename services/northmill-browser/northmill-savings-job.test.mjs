import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeSavingsJob, savingsWithdrawalBinding, savingsToday } from './northmill-savings-job.mjs'
import { paymentIntent, paymentDigest, PaymentClaims } from './northmill-payments.mjs'
import { PaymentJournal } from './northmill-payment-journal.mjs'
const intent = () => paymentIntent({ companyId: '11111111-1111-4111-8111-111111111111', orderId: '22222222-2222-4222-8222-222222222222', organizationNumber: '5566778899',
 accountId: 'verified-savings', amountOre: 1000, executionDate: savingsToday(), debtorMapping: { cashAccountId: '33333333-3333-4333-8333-333333333333', ledgerAccount: '1935' },
 payee: { type: 'internal_account', accountId: 'unbound-destination', name: 'Business', mapping: { cashAccountId: '44444444-4444-4444-8444-444444444444', ledgerAccount: '1930' } }, reference: { type: 'message', value: 'Withdraw fix' } })
const destination = { number: '1234567', clearing: '9751', savings: false }
const data = () => ({ transferMethods: ['SwedishBankAccount'], withdrawalAccount: { number: '9751-1234567', bankName: 'Bank fixture', type: 'SwedishAccountNumber' }, balance: { available: { amount: 25, currencyCode: 'SEK' } } })
async function fixture(t) {
 const root = await mkdtemp(join(tmpdir(), 'northmill-savings-')); t.after(() => rm(root, { force: true, recursive: true }))
 let bank = data(), mode = 'ok'; const calls = []
 const execute = async (operation, query, variables) => {
  calls.push({ operation, query, variables })
  if (operation === 'B2b_savingsFeature_withdrawScreenData') return { data: { data: bank } }
  if (operation !== 'BankAccounts_private_postTransaction') throw Error('unexpected operation')
  if (mode === 'timeout') throw Error('lost bank answer')
  return { data: { bankAccounts_private_postTransaction: { transactionRequestId: mode === 'wrong' ? 'other' : variables.request.transactionRequestId, referenceId: 'receipt', paymentId: 'bank-payment' } } }
 }
 const bound = savingsWithdrawalBinding(intent(), destination, bank), claims = new PaymentClaims(root), journal = new PaymentJournal(root)
 return { ...bound, calls, journal, claims, execute, job: new NativeSavingsJob(bound.intent, bound.account, claims, journal, execute), setData: value => { bank = value }, setMode: value => { mode = value } }
}
test('savings binds only a mapped own destination matching the bank-registered whole number', () => {
 const bound = savingsWithdrawalBinding(intent(), destination, data())
 assert.equal(bound.intent.payee.type, 'bank_account'); assert.equal(bound.intent.payee.mapping.cashAccountId, intent().payee.mapping.cashAccountId)
 assert.equal(bound.intent.payee.name, 'Bank fixture')
 for (const patch of [{ number: '234567' }, { clearing: '19751' }, { savings: true }]) assert.throws(() => savingsWithdrawalBinding(intent(), { ...destination, ...patch }, data()))
 const external = { ...bound.intent, payee: { ...bound.intent.payee } }; delete external.payee.mapping
 assert.throws(() => savingsWithdrawalBinding(external, null, data()), /OWN_ACCOUNT_REQUIRED/)
 assert.throws(() => savingsWithdrawalBinding(intent(), destination, { ...data(), transferMethods: [] }), /UNSUPPORTED/)
 assert.throws(() => savingsWithdrawalBinding(intent(), destination, { ...data(), balance: { available: { amount: 25, currencyCode: 'EUR' } } }), /UNSUPPORTED/)
})
test('a message longer than the bank takes is refused before anything is claimed', async t => {
 const f = await fixture(t), long = paymentIntent({ ...f.intent, reference: { type: 'message', value: 'x'.repeat(13) } })
 const job = new NativeSavingsJob(long, f.account, f.claims, f.journal, f.execute)
 await assert.rejects(job.create(paymentDigest(long)), /SAVINGS_MESSAGE_TOO_LONG/)
 assert.equal(await f.claims.attempted(long, 'create'), false); assert.equal(f.calls.length, 0)
})
test('preparing is local; explicit submission sends the exact native withdrawal once, with no second BankID request', async t => {
 const f = await fixture(t)
 await assert.rejects(f.job.create('wrong'), /APPROVAL_MISMATCH/)
 await f.job.create(paymentDigest(f.intent)); assert.equal(f.calls.length, 0)
 assert.equal((await f.job.sign('qr')).state, 'accepted')
 const writes = f.calls.filter(c => c.operation === 'BankAccounts_private_postTransaction'); assert.equal(writes.length, 1)
 assert.deepEqual(writes[0].variables, { accountId: 'verified-savings', request: { transactionRequestId: f.job.gate.transactionId, amount: 10, valueDate: savingsToday(), message: 'Withdraw fix', note: '', transferMethod: 'SwedishBankAccount', transferType: 'Withdrawal', recipientDetails: { name: 'Bank fixture', id: null, accountNumber: '9751-1234567', accountNumberType: 'SwedishAccountNumber', type: 'PrivatePerson', identity: null } } })
 assert.equal((await f.job.poll()).flow, 'savings_withdrawal')
 assert.equal((await f.job.poll()).challenge, null)
 await assert.rejects(f.job.sign('same_device'), /SIGN_REFUSED/)
 assert.equal((await f.job.cancel()).state, 'accepted')
 const next = new NativeSavingsJob(f.intent, f.account, f.claims, f.journal, f.execute); await next.restore()
 assert.equal((await next.readState()).state, 'accepted'); assert.equal(f.calls.length, 2)
})
test('a withdrawal prepared another day is submitted with the day it is sent', async t => {
 const f = await fixture(t), earlier = paymentIntent({ ...f.intent, executionDate: '2000-01-01' })
 const job = new NativeSavingsJob(earlier, f.account, f.claims, f.journal, f.execute)
 await job.create(paymentDigest(earlier)); await job.sign('qr')
 assert.equal(f.calls.at(-1).variables.request.valueDate, savingsToday())
 await assert.rejects(job.sign('qr'), /SIGN_REFUSED/)
})
test('a changed registered destination or low balance prevents the withdrawal write', async t => {
 for (const variant of ['recipient', 'balance']) {
  const f = await fixture(t)
  const { job } = f
  await job.create(paymentDigest(f.intent))
  if (variant === 'recipient') f.setData({ ...data(), withdrawalAccount: { number: '9751-7654321', bankName: 'Bank fixture' } })
  if (variant === 'balance') f.setData({ ...data(), balance: { available: { amount: 9.99, currencyCode: 'SEK' } } })
  await assert.rejects(job.sign('qr'))
  assert.equal(f.calls.filter(c => c.operation === 'BankAccounts_private_postTransaction').length, 0)
 }
})
test('lost or mismatching bank answers remain held across restarts without a repeated write or cancellation claim', async t => {
 for (const mode of ['timeout', 'wrong']) {
  const f = await fixture(t); await f.job.create(paymentDigest(f.intent)); f.setMode(mode)
  await assert.rejects(f.job.sign('qr'))
  const next = new NativeSavingsJob(f.intent, f.account, f.claims, f.journal, f.execute); await next.restore()
  assert.equal((await next.readState()).state, 'sign_unknown')
  await assert.rejects(next.sign('qr'), /SIGN_REFUSED/)
  assert.equal((await next.cancel()).state, 'sign_unknown')
  assert.equal(f.calls.filter(c => c.operation === 'BankAccounts_private_postTransaction').length, 1)
 }
})
test('an unsigned local preparation can be cancelled and stays cancelled after restart', async t => {
 const f = await fixture(t); await f.job.create(paymentDigest(f.intent)); assert.equal((await f.job.cancel()).state, 'cancelled')
 const next = new NativeSavingsJob(f.intent, f.account, f.claims, f.journal, f.execute); await next.restore()
 assert.equal((await next.readState()).state, 'cancelled'); await assert.rejects(next.sign('qr'))
 assert.equal(f.calls.length, 0)
})
