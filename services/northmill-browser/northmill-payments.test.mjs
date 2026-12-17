import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paymentIntent, paymentDigest, PaymentClaims, NorthmillPaymentGate, matchesCreate, signingState, PAYMENT_QUERIES, installPaymentGate, northmillGraphqlUrl } from './northmill-payments.mjs'

const CREATE = 'B2b_businessAccount_createUpdateTransaction'
const SIGN = 'bankAccounts_transferBatches_sign'
const STATUS = 'bankAccounts_transferBatches_signStatus'
const transactionId = '33333333-3333-4333-8333-333333333333'
const batchId = '44444444-4444-4444-8444-444444444444'
const intent = () => ({ companyId: '11111111-1111-4111-8111-111111111111', orderId: '22222222-2222-4222-8222-222222222222',
  organizationNumber: '5566778899', accountId: 'native-account-id', amountOre: 149900, executionDate: '2026-12-15',
  payee: { type: 'bankgiro', number: '50501055' }, reference: { type: 'ocr', value: '001234567890' } })
const create = () => ({ accountId: 'native-account-id', isSaveRecipient: false, isEditTransaction: false, request: {
  amount: 1499, valueDate: '2026-12-15', message: null, referenceNumber: '001234567890', note: '', transferMethod: 'BankGiro', transferType: 'BankTransfer',
  recipientDetails: { id: null, accountNumber: '50501055', name: 'Fixture AB', accountNumberType: 'BankGiroNumber', type: null, identity: null, accountId: null }, transactionRequestId: transactionId } })
const sign = () => ({ accountId: 'native-account-id', batchId, request: { AuthenticationType: 1, TotalAmount: 1499, TransferIds: [transactionId], UseFakeBankId: null } })

test('native GraphQL URLs allow Apollo opname but refuse another host or altered operation', () => {
  const url = 'https://bff-api.web.prod.northmill.tech/graphql'
  assert(northmillGraphqlUrl(url, CREATE))
  assert(northmillGraphqlUrl(`${url}?opname=${CREATE}`, CREATE))
  for (const raw of [`${url}?opname=other`, `${url}?opname=${CREATE}&opname=${CREATE}`, `${url}?other=1`,
    `${url}.evil.test`, url.replace('https:', 'http:'), url.replace('/graphql', '/other'), `${url}#fragment`]) {
    assert.equal(northmillGraphqlUrl(raw, CREATE), false)
  }
})
const gate = (claims = { claim: async () => {} }, value = intent()) => new NorthmillPaymentGate(value, claims,
  { organizationNumber: value.organizationNumber, accountId: value.accountId })
async function draft(g) {
  g.approve(paymentDigest(intent()))
  await g.authorize(CREATE, create())
  g.observe(CREATE, { data: { data: { transactionRequestId: transactionId, amount: 1499 } } })
}

test('intent is frozen, hashes deterministically and preserves OCR leading zeros', () => {
  const value = paymentIntent(intent())
  assert(Object.isFrozen(value)); assert(Object.isFrozen(value.payee))
  assert.equal(value.reference.value, '001234567890')
  assert.equal(paymentDigest(value), paymentDigest(Object.fromEntries(Object.entries(intent()).reverse())))
  assert.notEqual(paymentDigest(value), paymentDigest({ ...intent(), amountOre: 149901 }))
})

test('invalid or ambiguous instructions are refused before any bank interaction', () => {
  for (const change of [{ amountOre: 1.5 }, { amountOre: 0 }, { amountOre: Number.MAX_SAFE_INTEGER }, { executionDate: '2026-02-30' },
    { executionDate: 'tomorrow' }, { companyId: '../other' }, { accountId: '' }, { currency: 'EUR' },
    { payee: { type: 'iban', number: 'SE123' } }, { reference: { type: 'ocr', value: '12 34' } }]) {
    assert.throws(() => paymentIntent({ ...intent(), ...change }), /INVALID_PAYMENT_INTENT/)
  }
  assert.throws(() => new NorthmillPaymentGate(intent(), {}, { organizationNumber: '1122334455', accountId: 'native-account-id' }), /ACCOUNT_MISMATCH/)
  assert.throws(() => new NorthmillPaymentGate(intent(), {}, { organizationNumber: '5566778899', accountId: 'other' }), /ACCOUNT_MISMATCH/)
})

test('every field that could change the payment is checked against the approved instruction', () => {
  assert(matchesCreate(intent(), create()))
  for (const change of [{ amount: 1500 }, { valueDate: '2026-12-16' }, { referenceNumber: '1234567890' }, { message: 'other' },
    { note: 'hidden' }, { transferMethod: 'RixInst' }, { transactionRequestId: null }, { extra: 'unexpected' }]) {
    const value = create(); Object.assign(value.request, change)
    assert.equal(matchesCreate(intent(), value), false)
  }
  for (const change of [{ id: 'existing-recipient' }, { accountNumber: '1234567' }, { accountNumberType: 'PlusGiroNumber' }, { accountId: 'other' }]) {
    const value = create(); Object.assign(value.request.recipientDetails, change)
    assert.equal(matchesCreate(intent(), value), false)
  }
  for (const change of [{ accountId: 'other' }, { isSaveRecipient: true }, { isEditTransaction: true }]) assert.equal(matchesCreate(intent(), { ...create(), ...change }), false)
})

test('a human approval is bound to the exact instruction', async () => {
  const g = gate()
  await assert.rejects(g.authorize(CREATE, create()), /APPROVAL_REQUIRED/)
  assert.throws(() => g.approve(paymentDigest({ ...intent(), amountOre: 1 })), /APPROVAL_MISMATCH/)
  await assert.rejects(g.authorize('deleteAllPayments', {}), /APPROVAL_REQUIRED/)
  g.approve(paymentDigest(intent()))
  await assert.rejects(g.authorize('deleteAllPayments', {}), /OPERATION_REFUSED/)
})

test('a concurrent or unanswered create is never repeated', async () => {
  let release
  const g = gate({ claim: () => new Promise(resolve => { release = resolve }) })
  g.approve(paymentDigest(intent()))
  const first = g.authorize(CREATE, create())
  await assert.rejects(g.authorize(CREATE, create()), /CREATE_REFUSED/)
  release(); await first
  assert.equal(g.state, 'create_unknown')
  g.observe(CREATE, { errors: [{ message: 'timeout' }] })
  await assert.rejects(g.authorize(CREATE, create()), /CREATE_REFUSED/)
  await assert.rejects(g.authorize(SIGN, sign()), /SIGN_REFUSED/)
})

test('storage failure blocks forwarding, and the same gate stays held', async () => {
  const g = gate({ claim: async () => { throw new Error('disk full') } })
  g.approve(paymentDigest(intent()))
  await assert.rejects(g.authorize(CREATE, create()), /disk full/)
  await assert.rejects(g.authorize(CREATE, create()), /CREATE_REFUSED/)
})

test('durable claims prevent replay across a restart, changed amounts and concurrent instances', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'northmill-payment-claims-'))
  try {
    const a = new PaymentClaims(directory), b = new PaymentClaims(directory)
    const outcomes = await Promise.allSettled([a.claim(intent(), 'create'), b.claim(intent(), 'create')])
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1)
    assert(await new PaymentClaims(directory).attempted(intent(), 'create'))
    await assert.rejects(b.claim({ ...intent(), amountOre: 100 }, 'create'), /ALREADY_ATTEMPTED/)
    await b.claim({ ...intent(), companyId: '55555555-5555-4555-8555-555555555555' }, 'create')
    const files = await readdir(join(directory, intent().companyId))
    const text = await readFile(join(directory, intent().companyId, files[0]), 'utf8')
    assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['digest', 'operation', 'startedAt'])
    assert(!text.includes(intent().reference.value))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('signing is limited to the created draft, exact total and real BankID', async () => {
  for (const change of [{ TotalAmount: 1500 }, { TransferIds: [transactionId, batchId] }, { TransferIds: [batchId] },
    { UseFakeBankId: true }, { AuthenticationType: 3 }, { PersonalNumber: 'private' }]) {
    const g = gate(); await draft(g)
    const value = sign(); Object.assign(value.request, change)
    await assert.rejects(g.authorize(SIGN, value), /SIGN_REFUSED/)
  }
  const g = gate(); await draft(g)
  await g.authorize(SIGN, sign())
  assert.equal(g.state, 'sign_unknown')
  await assert.rejects(g.authorize(SIGN, sign()), /SIGN_REFUSED/)
  g.observe(SIGN, { data: { data: { transferBatchId: batchId, retrieveToken: 'ephemeral-fixture-token' } } })
  assert.equal(g.state, 'awaiting_signature')
  await g.authorize(STATUS, { batchId, request: { retrieveToken: 'ephemeral-fixture-token' } })
  await assert.rejects(g.authorize(STATUS, { batchId: transactionId, request: { retrieveToken: 'ephemeral-fixture-token' } }), /STATUS_MISMATCH/)
  g.observe(STATUS, { data: { data: { signatureStatus: 'Completed', transferBatchStatus: 'Processed' } } })
  assert.equal(g.state, 'accepted') // Never 'paid' or 'executed'.
})

test('bank signature/batch results distinguish accepted, still processing and uncertain effects', () => {
  for (const [signatureStatus, transferBatchStatus, expected] of [
    ['InProgress', 'Pending', 'awaiting_signature'], ['Completed', 'Pending', 'processing'],
    ['Completed', 'Processing', 'processing'], ['Completed', 'Processed', 'accepted'],
    ['Completed', 'PartiallyProcessed', 'needs_review'], ['Completed', 'Failed', 'needs_review'],
    ['Failed', 'Processed', 'signature_failed'], ['Unexpected', 'Processed', 'unknown'],
  ]) assert.equal(signingState({ signatureStatus, transferBatchStatus }), expected)
  assert.equal(signingState(null), 'unknown')
})

test('transport checks the whole GraphQL document and never follows redirects or retries', async () => {
  const g = gate(); g.approve(paymentDigest(intent()))
  let handler, forwarded = 0
  await installPaymentGate({ route: async (_pattern, fn) => { handler = fn } }, g)
  const call = async body => {
    let result
    await handler({ request: () => ({ url: () => `https://bff-api.web.prod.northmill.tech/graphql?opname=${body.operationName}`, method: () => 'POST', postDataJSON: () => body }),
      fetch: async options => { assert.equal(options.maxRetries, 0); assert.equal(options.maxRedirects, 0); forwarded++
        return { status: () => 200, json: async () => ({ data: { data: { transactionRequestId: transactionId, amount: 1499 } } }), dispose: async () => {} } },
      fulfill: async answer => { result = answer } })
    return result
  }
  const valid = { operationName: CREATE, query: PAYMENT_QUERIES[CREATE], variables: create() }
  for (const body of [[valid], { ...valid, extensions: { persistedQuery: {} } }, { ...valid, query: `${valid.query} mutation extra { delete }` },
    { ...valid, query: valid.query.replace('createUpdateTransaction(accountId', 'private_postTransaction(accountId') },
    { ...valid, operationName: 'unknown' }]) {
    assert.equal((await call(body)).status, 409)
  }
  assert.equal(forwarded, 0)
  await call({ ...valid, query: valid.query.replace('transactionRequestId amount', 'transactionRequestId amount __typename') })
  assert.equal(forwarded, 1)
  assert.equal(g.state, 'draft_created')
  assert.equal((await call(valid)).status, 409)
  assert.equal(forwarded, 1)
})
