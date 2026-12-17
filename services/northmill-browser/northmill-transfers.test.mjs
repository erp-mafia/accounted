import { test } from 'node:test'
import assert from 'node:assert/strict'
import { paymentIntent, paymentDigest, NorthmillPaymentGate, matchesCreate } from './northmill-payments.mjs'

const sourceMapping = { cashAccountId: '11111111-1111-4111-8111-111111111111', ledgerAccount: '1930' }
const targetMapping = { cashAccountId: '22222222-2222-4222-8222-222222222222', ledgerAccount: '1931' }
const intent = (own = true) => ({
  companyId: '33333333-3333-4333-8333-333333333333', orderId: '44444444-4444-4444-8444-444444444444',
  organizationNumber: '5566778899', accountId: 'source-bank-id', amountOre: 100001, executionDate: '2026-12-15',
  debtorMapping: { ...sourceMapping }, reference: { type: 'message', value: 'Överföring till sparkonto' },
  payee: own ? { type: 'internal_account', accountId: 'target-bank-id', name: 'Företagets sparkonto', mapping: { ...targetMapping } }
    : { type: 'bank_account', clearing: '1234', account: '1234567', name: 'Mottagaren' },
})
function nativeCreate(own = true) {
  const value = intent(own)
  return { accountId: value.accountId, isSaveRecipient: false, isEditTransaction: false, request: {
    transactionRequestId: '55555555-5555-4555-8555-555555555555', amount: value.amountOre / 100, valueDate: value.executionDate,
    message: value.reference.value, referenceNumber: null, note: '', transferType: 'BankTransfer', transferMethod: own ? 'Internal' : 'SwedishBankAccount',
    recipientDetails: { id: null, type: null, identity: null, accountId: own ? value.payee.accountId : null,
      accountNumber: own ? null : `${value.payee.clearing}-${value.payee.account}`, accountNumberType: own ? null : 'SwedishAccountNumber', name: value.payee.name },
  } }
}

test('a native internal transfer requires two distinct mapped cash and ledger accounts', () => {
  assert.equal(paymentIntent(intent()).payee.type, 'internal_account')
  for (const change of [undefined, { ...sourceMapping }, { ...targetMapping, ledgerAccount: sourceMapping.ledgerAccount },
    { ...targetMapping, cashAccountId: sourceMapping.cashAccountId }, { ...targetMapping, ledgerAccount: '2990' }]) {
    const value = intent(); value.payee.mapping = change
    assert.throws(() => paymentIntent(value), /TRANSFER_MAPPING_REQUIRED/)
  }
  const unmapped = intent(); delete unmapped.debtorMapping
  assert.throws(() => paymentIntent(unmapped), /INVALID_PAYMENT_INTENT/)
  const sameBankAccount = intent(); sameBankAccount.payee.accountId = sameBankAccount.accountId
  assert.throws(() => paymentIntent(sameBankAccount), /INVALID_PAYMENT_INTENT/)
})

test('external account transfers bind exact clearing, number, recipient name and message', () => {
  const value = paymentIntent(intent(false))
  assert(matchesCreate(value, nativeCreate(false)))
  for (const patch of [{ accountNumber: '1234-7654321' }, { name: 'Annan mottagare' }, { accountNumberType: 'BankGiroNumber' }, { accountId: 'another-native-id' }]) {
    const request = nativeCreate(false); Object.assign(request.request.recipientDetails, patch)
    assert.equal(matchesCreate(value, request), false)
  }
  for (const patch of [{ message: 'Annat meddelande' }, { amount: 1000 }, { transferMethod: 'RixInst' }, { referenceNumber: '1234' }]) {
    const request = nativeCreate(false); Object.assign(request.request, patch)
    assert.equal(matchesCreate(value, request), false)
  }
})

test('an own-account transfer over the domestic rail still requires the destination mapping', () => {
  const value = intent(false); value.payee.mapping = { ...targetMapping }
  assert.equal(paymentIntent(value).payee.mapping.ledgerAccount, '1931')
  value.payee.mapping = { ...sourceMapping }
  assert.throws(() => paymentIntent(value), /INVALID_PAYMENT_INTENT/)
})

test('the internal native account id cannot be replaced after review', async () => {
  const value = paymentIntent(intent())
  assert(matchesCreate(value, nativeCreate()))
  const changed = nativeCreate(); changed.request.recipientDetails.accountId = 'different-bank-id'
  assert.equal(matchesCreate(value, changed), false)
  const claims = { claim: async () => {} }
  const gate = new NorthmillPaymentGate(value, claims, { organizationNumber: value.organizationNumber, accountId: value.accountId })
  gate.approve(paymentDigest(value))
  await assert.rejects(gate.authorize('B2b_businessAccount_createUpdateTransaction', changed), /CREATE_REFUSED/)
  await gate.authorize('B2b_businessAccount_createUpdateTransaction', nativeCreate())
  assert.equal(gate.state, 'create_unknown')
})

test('mapping changes alter the approval fingerprint, even when bank routing stays the same', () => {
  const value = intent()
  const changed = intent(); changed.payee.mapping.ledgerAccount = '1940'
  assert.notEqual(paymentDigest(value), paymentDigest(changed))
  assert(Object.isFrozen(paymentIntent(value).debtorMapping))
  assert(Object.isFrozen(paymentIntent(value).payee.mapping))
})
