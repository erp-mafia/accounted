import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativePaymentJob, nativeCreateVariables, nativeExecutionDay, nativeReadVariables } from './northmill-payment-job.mjs'
import { PaymentClaims, paymentIntent, paymentDigest, matchesCreate } from './northmill-payments.mjs'
import { PaymentJournal } from './northmill-payment-journal.mjs'
const intent = () => paymentIntent({ companyId: '11111111-1111-4111-8111-111111111111', orderId: '22222222-2222-4222-8222-222222222222',
  organizationNumber: '5566778899', accountId: 'native-source', amountOre: 1000, executionDate: '2030-01-15',
  debtorMapping: { cashAccountId: '33333333-3333-4333-8333-333333333333', ledgerAccount: '1935' },
  payee: { type: 'bank_account', clearing: '1234', account: '1234567', name: 'Recipient' }, reference: { type: 'message', value: 'Transfer test' } })
const CREATE = 'B2b_businessAccount_createUpdateTransaction', SIGN = 'bankAccounts_transferBatches_sign', STATUS = 'bankAccounts_transferBatches_signStatus'
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'northmill-job-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = [], claims = new PaymentClaims(root), journal = new PaymentJournal(root)
  let createVariables, signVariables, signatureStatus = 'InProgress', batchStatus = 'Pending', cancelAnswer = true, rowStatus = null, rowAmount = 10, qrCode = 'bankid.token.time.hash'
  const execute = async (operation, query, variables) => {
    calls.push({ operation, query, variables })
    if (operation === CREATE) { createVariables = variables; return { data: { data: { transactionRequestId: variables.request.transactionRequestId, amount: 10 } } } }
    if (operation === SIGN) { signVariables = variables; return { data: { data: { transferBatchId: variables.batchId, retrieveToken: 'NEVER-PERSIST-THIS-TOKEN', autoStartToken: '44444444-4444-4444-8444-444444444444' } } } }
    if (operation === STATUS) return { data: { data: { signatureStatus, transferBatchStatus: batchStatus, qrCode } } }
    if (operation === 'b2b_businessAccount_deleteTransactionRequests') return { data: { b2b_businessAccount_deleteTransactionRequests: cancelAnswer } }
    if (operation === 'B2b_businessAccount_paymentAndTransferScreenData') return { data: { data: { editTransactionsData: [{
      ...createVariables.request, amount: { amount: rowAmount, currencyCode: 'SEK' }, executionDate: '2030-01-15T00:00:00Z', status: rowStatus ?? (batchStatus === 'Processed' ? 'Scheduled' : 'Pending'),
    }] } } }
    throw new Error('unexpected operation')
  }
  return { root, calls, journal, execute, claims, job: new NativePaymentJob(intent(), claims, journal, execute),
    batch: () => signVariables, setRowStatus: value => { rowStatus = value }, setRowAmount: value => { rowAmount = value }, setQr: value => { qrCode = value }, setCompleted: () => { signatureStatus = 'Completed'; batchStatus = 'Processed' },
    refuseCancel: () => { cancelAnswer = false } }
}

test('native create variables bind the exact account, recipient, amount and reference', () => {
  const vars = nativeCreateVariables(intent(), '44444444-4444-4444-8444-444444444444')
  assert(matchesCreate(intent(), vars))
  vars.request.recipientDetails.accountNumber = '1234-7654321'
  assert(!matchesCreate(intent(), vars))
})
test('the own note is sent as the payer wrote it, and a different one at the bank is refused', () => {
  const noted = paymentIntent({ ...intent(), note: 'Löneskuld december' }), id = '44444444-4444-4444-8444-444444444444'
  const vars = nativeCreateVariables(noted, id)
  assert.equal(vars.request.note, 'Löneskuld december'); assert.equal(vars.request.message, 'Transfer test')
  assert(matchesCreate(noted, vars)); assert(!matchesCreate(intent(), vars))
  assert.notEqual(paymentDigest(noted), paymentDigest(intent()))
  const read = note => nativeReadVariables(noted, { transactionRequestId: id, amount: { amount: 10 }, executionDate: '2030-01-15', message: 'Transfer test', note, transferMethod: 'SwedishBankAccount', recipientDetails: vars.request.recipientDetails })
  for (const note of ['Löneskuld december', '', null, undefined]) assert(matchesCreate(noted, read(note)))
  assert(!matchesCreate(noted, read('Annat')))
  for (const note of ['', ' a', 'a-b', 'a\nb', 'x'.repeat(121), 1, null]) assert.throws(() => paymentIntent({ ...intent(), note }), /INVALID_PAYMENT_INTENT/)
})
test('a wrong review cannot create a payment and a duplicate never reaches the bank twice', async t => {
  const f = await fixture(t)
  await assert.rejects(f.job.create('wrong'), /APPROVAL_MISMATCH/)
  assert.equal(f.calls.length, 0)
  assert.equal((await f.job.create(paymentDigest(intent()))).state, 'draft_created')
  await assert.rejects(f.job.create(paymentDigest(intent())), /ALREADY_ATTEMPTED/)
  assert.equal(f.calls.filter(c => c.operation === CREATE).length, 1)
})
test('one exact transaction is signed and completion is accepted, never executed', async t => {
  const f = await fixture(t)
  await f.job.create(paymentDigest(intent()))
  const started = await f.job.sign('qr')
  assert.equal(started.state, 'awaiting_signature')
  assert.equal(started.challenge.qrData, 'bankid.token.time.hash')
  assert.equal(f.batch().request.TransferIds[0], f.job.gate.transactionId)
  assert.equal(f.batch().request.TotalAmount, 10)
  assert.equal(f.batch().request.UseFakeBankId, null)
  f.setCompleted()
  assert.equal((await f.job.poll()).state, 'accepted')
  assert.equal((await f.job.readState()).state, 'accepted')
  for (const name of await readdir(join(f.root, intent().companyId))) {
    const text = await readFile(join(f.root, intent().companyId, name), 'utf8')
    assert(!text.includes('NEVER-PERSIST-THIS-TOKEN'))
    assert(!text.includes('bankid.token.time.hash'))
  }
})
test('a create that loses its answer stays durably held through a new job', async t => {
  const f = await fixture(t)
  const job = new NativePaymentJob(intent(), f.claims, f.journal, async () => { throw new Error('connection lost after send') })
  await assert.rejects(job.create(paymentDigest(intent())), /connection lost/)
  const next = new NativePaymentJob(intent(), f.claims, f.journal, f.execute)
  await next.restore()
  assert.equal(next.public().state, 'create_unknown')
  assert(next.public().transactionId)
  await assert.rejects(next.create(paymentDigest(intent())), /ALREADY_ATTEMPTED/)
  assert.equal(f.calls.length, 0)
})
test('restart retains transaction IDs but no signing secret, and never starts another signature', async t => {
  const f = await fixture(t)
  await f.job.create(paymentDigest(intent())); await f.job.sign('same_device')
  const next = new NativePaymentJob(intent(), f.claims, f.journal, f.execute)
  await next.restore()
  assert.equal(next.gate.retrieveToken, null)
  assert.equal((await next.readState()).state, 'needs_review')
  await assert.rejects(next.sign('qr'), /SIGN_REFUSED/)
  assert.equal(f.calls.filter(c => c.operation === SIGN).length, 1)
})
test('cancellation requires an affirmative bank answer and is never retried after ambiguity', async t => {
  const f = await fixture(t)
  await f.job.create(paymentDigest(intent()))
  f.refuseCancel()
  await assert.rejects(f.job.cancel(), /CANCEL_NOT_CONFIRMED/)
  await assert.rejects(f.job.cancel(), /CANCEL_OUTCOME_UNKNOWN/)
  assert.equal(f.calls.filter(c => c.operation === 'b2b_businessAccount_deleteTransactionRequests').length, 1)
})
test('confirmed cancellation survives restart', async t => {
  const f = await fixture(t)
  await f.job.create(paymentDigest(intent()))
  assert.equal((await f.job.cancel()).state, 'cancelled')
  const next = new NativePaymentJob(intent(), f.claims, f.journal, f.execute)
  await next.restore()
  assert.equal((await next.cancel()).state, 'cancelled')
  assert.equal(f.calls.filter(c => c.operation === 'b2b_businessAccount_deleteTransactionRequests').length, 1)
})

test('BankID PNG challenges are returned as images, while foreign content is refused', async t => {
  const f = await fixture(t)
  await f.job.create(paymentDigest(intent()))
  const png = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
  png.writeUInt32BE(200, 16); png.writeUInt32BE(200, 20)
  f.setQr(png.toString('base64'))
  const result = await f.job.sign('qr')
  assert.equal(result.challenge.qrImage, `data:image/png;base64,${png.toString('base64')}`)
  assert.equal(result.challenge.qrData, null)
  f.setQr('data:text/html;base64,PHNjcmlwdD4=')
  assert.equal((await f.job.poll()).challenge.qrImage, null)
  png.writeUInt32BE(99999, 16); f.setQr(png.toString('base64'))
  assert.equal((await f.job.poll()).challenge.qrImage, null)
})

test('a fresh explicit attempt needs the previous durable bank cancellation and gets a new native request ID', async t => {
  const f = await fixture(t), second = paymentIntent({ ...intent(), attempt: 2 })
  const premature = new NativePaymentJob(second, f.claims, f.journal, f.execute)
  await assert.rejects(premature.create(paymentDigest(second)), /CANCELLATION_PROOF_REQUIRED/)
  assert.equal(f.calls.length, 0)
  await f.job.create(paymentDigest(intent()))
  const firstId = f.job.gate.transactionId
  await assert.rejects(new NativePaymentJob(second, f.claims, f.journal, f.execute).create(paymentDigest(second)), /CANCELLATION_PROOF_REQUIRED/)
  await f.job.cancel()
  const next = new NativePaymentJob(second, f.claims, f.journal, f.execute)
  assert.equal((await next.create(paymentDigest(second))).state, 'draft_created')
  assert.notEqual(next.gate.transactionId, firstId)
  await assert.rejects(new NativePaymentJob(second, f.claims, f.journal, f.execute).create(paymentDigest(second)), /ALREADY_ATTEMPTED/)
  const third = paymentIntent({ ...intent(), attempt: 3 })
  await assert.rejects(new NativePaymentJob(third, f.claims, f.journal, f.execute).create(paymentDigest(third)), /CANCELLATION_PROOF_REQUIRED/)
  assert.equal(f.calls.filter(c => c.operation === CREATE).length, 2)
})

test('the exact draft is read again before signing, and a completed request is never deleted as cancellation', async t => {
  const f = await fixture(t)
  await f.job.create(paymentDigest(intent()))
  f.setRowAmount(11)
  await assert.rejects(f.job.sign('qr'), /STATUS_MISMATCH/)
  assert.equal(f.calls.filter(c => c.operation === SIGN).length, 0)
  f.setRowAmount(10); f.setRowStatus('Completed')
  assert.equal((await f.job.sign('qr')).state, 'accepted')
  assert.equal(f.calls.filter(c => c.operation === SIGN).length, 0)
  await assert.rejects(f.job.cancel(), /CANCEL_NOT_AVAILABLE/)
  assert.equal(f.calls.filter(c => c.operation === 'b2b_businessAccount_deleteTransactionRequests').length, 0)
})

test('native bank dates use Stockholm calendar days across winter, summer and explicit offsets', () => {
  assert.equal(nativeExecutionDay('2030-01-14T23:00:00Z'), '2030-01-15')
  assert.equal(nativeExecutionDay('2030-07-14T22:00:00Z'), '2030-07-15')
  assert.equal(nativeExecutionDay('2030-01-15T00:00:00+01:00'), '2030-01-15')
  assert.equal(nativeExecutionDay('2030-01-15T00:00:00'), '2030-01-15')
  assert.equal(nativeExecutionDay('2030-01-15'), '2030-01-15')
  for (const date of ['2030-02-31', '2030-01-15junk', null]) assert.equal(nativeExecutionDay(date), null)
})
test('native status normalization tolerates presentation but rejects financial changes', () => {
  const approved = paymentIntent({ ...intent(), payee: { type: 'bankgiro', number: '55643811' }, reference: { type: 'ocr', value: '0934047499' } })
  const template = nativeCreateVariables(approved, '44444444-4444-4444-8444-444444444444').request
  const row = { ...template, amount: { amount: '10.00', currencyCode: 'SEK' }, executionDate: '2030-01-14T23:00:00Z', message: '', ocrNumber: '',
    recipientDetails: { ...template.recipientDetails, accountNumber: '5564-3811' } }
  assert(matchesCreate(approved, nativeReadVariables(approved, row)))
  // The bank echoes the approved OCR as the message; only that exact value is tolerated.
  const echo = { ...row, message: '0934047499' }
  assert(matchesCreate(approved, nativeReadVariables(approved, echo)))
  for (const message of ['934047499', '0934047499 extra', ' 0934047499']) assert(!matchesCreate(approved, nativeReadVariables(approved, { ...row, message })))
  assert(!matchesCreate(approved, nativeReadVariables(approved, { ...echo, referenceNumber: '9999999999' })))
  for (const patch of [{ executionDate: '2030-01-15T23:00:00Z' }, { amount: { amount: '11.00', currencyCode: 'SEK' } }, { referenceNumber: '934047499' },
    { ocrNumber: '9999999999' }, { message: 'A new message' }, { recipientDetails: { ...row.recipientDetails, accountNumber: '5564-3812' } }]) {
    assert(!matchesCreate(approved, nativeReadVariables(approved, { ...row, ...patch })))
  }
})

test('one BankID signs several drafts by exact ids and sum, and one answer moves them all', async t => {
  const root = await mkdtemp(join(tmpdir(), 'northmill-group-')); t.after(() => rm(root, { recursive: true, force: true }))
  const claims = new PaymentClaims(root), journal = new PaymentJournal(root), rows = new Map(), signs = []
  let batch = { signatureStatus: 'InProgress', transferBatchStatus: 'Pending' }
  const execute = async (operation, _query, variables) => {
    if (operation === CREATE) { rows.set(variables.request.transactionRequestId, variables.request); return { data: { data: { transactionRequestId: variables.request.transactionRequestId, amount: variables.request.amount } } } }
    if (operation === SIGN) { signs.push(variables); return { data: { data: { transferBatchId: variables.batchId, retrieveToken: 'token', autoStartToken: null } } } }
    if (operation === STATUS) return { data: { data: { ...batch, qrCode: null } } }
    const row = rows.get(variables.transferRequestId)
    return { data: { data: { editTransactionsData: [{ ...row, amount: { amount: row.amount, currencyCode: 'SEK' }, executionDate: '2030-01-15', status: 'Pending' }] } } }
  }
  const second = paymentIntent({ ...intent(), orderId: '55555555-5555-4555-8555-555555555555', amountOre: 2055 })
  const make = value => new NativePaymentJob(value, claims, journal, execute)
  const a = make(intent()), b = make(second)
  await a.create(paymentDigest(intent()))
  await assert.rejects(a.sign('qr', [b]), /SIGN_REFUSED/); assert.equal(signs.length, 0)
  await b.create(paymentDigest(second))
  await assert.rejects(a.sign('qr', [a]), /SIGN_REFUSED/)
  assert.equal((await a.sign('qr', [b])).state, 'awaiting_signature')
  assert.deepEqual(signs[0].request.TransferIds, [a.gate.transactionId, b.gate.transactionId]); assert.equal(signs[0].request.TotalAmount, 30.55)
  assert.equal(b.public().state, 'awaiting_signature'); await assert.rejects(b.sign('qr'), /SIGN_REFUSED/); assert.equal(signs.length, 1)
  batch = { signatureStatus: 'Completed', transferBatchStatus: 'Processed' }
  assert.equal((await b.poll()).state, 'accepted'); assert.equal(a.public().state, 'accepted')
  for (const value of [intent(), second]) assert.equal((await journal.read(value)).state, 'accepted')
})
test('payments from different accounts are never signed together', async t => {
  const f = await fixture(t), g = await fixture(t)
  await f.job.create(paymentDigest(intent()))
  const other = paymentIntent({ ...intent(), accountId: 'other-account' }), foreign = new NativePaymentJob(other, g.claims, g.journal, g.execute)
  await foreign.create(paymentDigest(other))
  await assert.rejects(f.job.sign('qr', [foreign]), /SIGN_REFUSED/); assert.equal(f.calls.filter(c => c.operation === SIGN).length, 0)
})
