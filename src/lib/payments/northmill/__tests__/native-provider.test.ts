import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { order } from '@/lib/payments/orders/__tests__/fixtures'
import type { PaymentPartyContext, PaymentInstruction } from '@/lib/payments/initiation/provider'
import { northmillOrderIntent } from '../order-intent'
const { browser, client } = vi.hoisted(() => ({ browser: vi.fn(), client: { value: null as unknown } }))
vi.mock('@/lib/bank-browser/config', () => ({ bankBrowserConfigured: () => true }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserConfigured: () => true, bankBrowserRequest: browser }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => client.value }))
import { makeNorthmillProvider, nativeProviderState, northmillPaymentsEnabled } from '../provider'
const source = { cash_account_id: '33333333-3333-4333-8333-333333333333', updated_at: '2026-12-10T00:00:00Z', name: 'Business', ledger_account: '1930',
  bank_name: 'Northmill', iban: null, native_ocr: null, clearing: '9751', account: '1234567' }
const row = () => order('11111111-1111-4111-8111-111111111111', { company_id: 'company', provider: 'northmill', amount: 10,
  debtor_snapshot: { iban: '', bban: null, bic: '', name: 'Business', bank_name: 'Northmill', currency: 'SEK', northmill: source } })
const party: PaymentPartyContext = { companyId: 'company', companyOrgNumber: '5566778899', accountContext: 'corporate', debtorBic: '', affiliatedAspspId: null,
  signerPersonalNumber: null, psuIpAddress: null, psuUserAgent: null, northmillSessionId: 'session', northmillDigest: 'a'.repeat(64), northmillOrderId: row().id }
let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true'); vi.stubEnv('NORTHMILL_PAYMENT_COMPANY_IDS', 'company')
  db = createTableMockSupabase({ payment_orders: { data: row() }, payment_order_native_bindings: { data: { user_id: 'bank-owner', session_id: 'session',
    bound_digest: party.northmillDigest, input_digest: northmillOrderIntent(row(), party.companyOrgNumber).digest } } })
  client.value = db.supabase
  browser.mockResolvedValue(Response.json({ orderId: row().id, state: 'draft_created', digest: party.northmillDigest, transactionId: 'bank-id' }))
})
afterEach(() => vi.unstubAllEnvs())
describe('Northmill initiation adapter', () => {
  it('is an explicit self-hosted company pilot and keeps every other company dark', () => {
    expect(northmillPaymentsEnabled('company')).toBe(true)
    expect(northmillPaymentsEnabled('other')).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    expect(northmillPaymentsEnabled('company')).toBe(false)
  })
  it('sends one approved order through its signer-owned session, never credentials to the browser', async () => {
    const instruction = { orderId: row().id, amount: 10, currency: 'SEK', requestedExecutionDate: row().requested_execution_date } as PaymentInstruction
    const result = await makeNorthmillProvider().createPayment(party, instruction)
    expect(result).toMatchObject({ providerPaymentId: row().id, product: 'northmill-native', status: 'submitted' })
    expect(browser).toHaveBeenCalledWith('company', 'bank-owner', '/sessions/session/payment', 'POST', {
      operation: 'create', orderId: row().id, digest: party.northmillDigest,
    })
  })
  it('refuses changed amounts, another session or a different bound review before bank writes', async () => {
    const instruction = { orderId: row().id, amount: 11, currency: 'SEK', requestedExecutionDate: row().requested_execution_date } as PaymentInstruction
    await expect(makeNorthmillProvider().createPayment(party, instruction)).rejects.toMatchObject({ code: 'NORTHMILL_REVIEW_REQUIRED', outcomeUnknown: false })
    instruction.amount = 10
    await expect(makeNorthmillProvider().createPayment({ ...party, northmillSessionId: 'other' }, instruction)).rejects.toMatchObject({ code: 'NORTHMILL_REVIEW_REQUIRED' })
    expect(browser).not.toHaveBeenCalled()
  })
  it('binds a new explicit attempt to the new login review and never reuses the first handle review', async () => {
    const instruction = { orderId: row().id, amount: 10, currency: 'SEK', requestedExecutionDate: row().requested_execution_date, attempt: 2 } as PaymentInstruction
    await expect(makeNorthmillProvider().createPayment(party, instruction)).rejects.toMatchObject({ code: 'NORTHMILL_REVIEW_REQUIRED' })
    expect(browser).not.toHaveBeenCalled()
    db.setTable('payment_order_native_bindings', { data: { user_id: 'bank-owner', session_id: 'session', bound_digest: party.northmillDigest,
      input_digest: northmillOrderIntent(row(), party.companyOrgNumber, 2).digest } })
    expect((await makeNorthmillProvider().createPayment(party, instruction)).status).toBe('submitted')
  })
  it('treats a bank-accepted immediate savings withdrawal as accepted and never offers an unsigned release', async () => {
    browser.mockResolvedValueOnce(Response.json({ orderId: row().id, state: 'accepted', flow: 'savings_withdrawal' }))
    expect(await makeNorthmillProvider().cancelPayment(party, row().id, 'northmill-native')).toMatchObject({ outcome: 'too_late', unsigned: false })
    browser.mockResolvedValueOnce(Response.json({ orderId: row().id, state: 'accepted', flow: 'savings_withdrawal' }))
    expect(await makeNorthmillProvider().startSigning(party, { kind: 'payment', providerPaymentId: row().id, product: 'northmill-native' }, 'qr')).toMatchObject({ state: 'finalised' })
  })
  it('holds a create after an unclear worker response, without retrying', async () => {
    browser.mockResolvedValueOnce(Response.json({ error: 'PAYMENT_OUTCOME_UNKNOWN' }, { status: 502 }))
    await expect(makeNorthmillProvider().createPayment(party, { orderId: row().id, amount: 10, currency: 'SEK', requestedExecutionDate: row().requested_execution_date } as PaymentInstruction))
      .rejects.toMatchObject({ outcomeUnknown: true })
    expect(browser).toHaveBeenCalledTimes(1)
  })
  it('distinguishes accepted, failed signature and missing status from executed money', () => {
    expect(nativeProviderState({ orderId: 'o', state: 'accepted', digest: '', transactionId: 't' }).status).toBe('accepted')
    for (const state of ['prepared', 'create_unknown', 'sign_unknown', 'needs_review']) {
      expect(() => nativeProviderState({ orderId: 'o', state, digest: '', transactionId: null })).toThrow('needs review')
    }
  })
  it('requires a ready company/account-verified session before claiming KYC readiness', async () => {
    const provider = makeNorthmillProvider()
    browser.mockResolvedValueOnce(Response.json({ paymentReady: true, payment: { orderId: row().id, digest: party.northmillDigest } }))
    expect(await provider.getCompanyVerification(party)).toEqual({ status: 'valid', validUntil: null })
    browser.mockResolvedValueOnce(Response.json({ state: 'login' }))
    expect((await provider.getCompanyVerification(party)).status).toBe('unknown')
    expect((await provider.getCompanyVerification({ ...party, northmillSessionId: undefined })).status).toBe('unknown')
  })
  it('only confirms cancellation when the worker recorded the bank confirmation', async () => {
    browser.mockResolvedValueOnce(Response.json({ orderId: row().id, state: 'cancelled' }))
    expect((await makeNorthmillProvider().cancelPayment(party, row().id, 'northmill-native')).outcome).toBe('cancelled')
    expect((await makeNorthmillProvider().cancelPayment(party, row().id, 'northmill-native')).outcome).toBe('not_cancelled')
  })
  it('reports the bank-provided PNG challenge without claiming the payment executed', async () => {
    browser.mockResolvedValueOnce(Response.json({ orderId: row().id, state: 'awaiting_signature', challenge: { qrImage: 'data:image/png;base64,fixture', qrData: null, autostartToken: null } }))
    const result = await makeNorthmillProvider().startSigning(party, { kind: 'payment', providerPaymentId: row().id, product: 'northmill-native' }, 'qr')
    expect(result).toMatchObject({ state: 'pending', challenge: { qrImage: 'data:image/png;base64,fixture' } })
  })
  describe('several payments signed by one BankID', () => {
    const a = row().id, b = '22222222-2222-4222-8222-222222222222', basket = { kind: 'basket' as const, providerBasketId: 'batch' }
    const digests = { [a]: 'a'.repeat(64), [b]: 'a'.repeat(64) }, group: PaymentPartyContext = { ...party, northmillDigest: undefined, northmillDigests: digests }
    beforeEach(() => { db.setTable('payment_orders', { data: [{ id: a }, { id: b }] }) })
    it('names every payment of the signing, and only those', async () => {
      const provider = makeNorthmillProvider()
      expect((await provider.getBankCapabilities(group)).basket).toEqual({ supported: true, maxPayments: 20 })
      expect(await provider.createSigningBasket(group, [a, b], 'batch')).toEqual({ providerBasketId: 'batch' })
      browser.mockResolvedValueOnce(Response.json({ orderId: a, state: 'awaiting_signature', challenge: { qrData: 'qr' } }))
      expect(await provider.startSigning(group, basket, 'qr')).toMatchObject({ state: 'pending', challenge: { qrData: 'qr' } })
      expect(browser).toHaveBeenCalledWith('company', 'bank-owner', '/sessions/session/payment', 'POST', { operation: 'sign', orderId: a, orderIds: [a, b], method: 'qr' })
      expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['batch_id', 'batch'])
    })
    it('refuses a payment whose review is missing, before the bank is asked', async () => {
      await expect(makeNorthmillProvider().startSigning({ ...group, northmillDigests: { [a]: digests[a] } }, basket, 'qr')).rejects.toMatchObject({ code: 'NORTHMILL_REVIEW_REQUIRED' })
      db.setTable('payment_orders', { data: [] })
      await expect(makeNorthmillProvider().startSigning(group, basket, 'qr')).rejects.toMatchObject({ code: 'NORTHMILL_ORDER_REQUIRED' })
      expect(browser).not.toHaveBeenCalled()
    })
    it('counts a partly processed batch as signed, each payment read on its own', async () => {
      browser.mockResolvedValueOnce(Response.json({ orderId: a, state: 'needs_review' }))
      expect((await makeNorthmillProvider().pollSigning(group, basket, a, 'qr')).state).toBe('finalised')
    })
    it('needs every payment verified in the login', async () => {
      const verified = (ids: string[]) => Response.json({ paymentReady: true, payment: { orderId: a }, group: ids.map(orderId => ({ orderId, digest: 'a'.repeat(64) })) })
      browser.mockResolvedValueOnce(verified([a, b])); expect((await makeNorthmillProvider().getCompanyVerification(group)).status).toBe('valid')
      browser.mockResolvedValueOnce(verified([a])); expect((await makeNorthmillProvider().getCompanyVerification(group)).status).toBe('unknown')
    })
  })
})
