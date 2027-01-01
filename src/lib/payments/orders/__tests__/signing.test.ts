import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { encryptPersonalNumberForStorage } from '@/lib/auth/bankid'
import { PaymentProviderError, registerPaymentInitiationProvider, resetPaymentInitiationProviders, type PaymentInitiationProvider, type ProviderPaymentState } from '@/lib/payments/initiation/provider'
import { PAYMENTS_CONNECT_TIMEOUT_MS, toPaymentProviderError } from '@/lib/payments/initiation/connect'
import { ConnectorCallError } from '@/lib/connect/instance/connector-fetch'
import type { OperationContext } from '@/lib/operations/types'
import { isKeptInStoppedSigning, isSignableAgain } from '../status'
import { sanitizedProviderMessage, type PaymentOrderBatchRow } from '../types'
import { batch, CAPABLE, claimedOrder, COMPANY, eventsTable, fakeProvider, holdSigning, invoiceFor, order, rowsTable, SIGNER, USER, waitingOrder, type HistoryEvent } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown, storedBatchPsu: vi.fn(), rememberBatchPsu: vi.fn(), readMonth: vi.fn(), sleep: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
// The month's sent payments and cap (usage.ts), answered here so the queued
// payment_orders answers below stay the signing's own; the cap's decision
// (allowance.ts) runs for real.
vi.mock('@/lib/payments/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/usage')>()),
  readBankPaymentsMonth: (...a: unknown[]) => mock.readMonth(...a),
}))
// No real pause while a refused start looks for another press's answer.
vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  sleep: (...a: unknown[]) => mock.sleep(...a),
}))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: (...a: unknown[]) => mock.storedBatchPsu(...a),
  rememberBatchPsu: (...a: unknown[]) => mock.rememberBatchPsu(...a),
}))

import { FOLLOW_BANK_CONFIRMATION_MS, pollPaymentSigning, restartPaymentSigning, startPaymentSigning, startSecondSignature } from '../signing'
import { cancelPaymentOrder, isReleasableUnsigned } from '../lifecycle'
import { applyProviderState } from '../apply-state'

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> }

beforeEach(() => {
  // The app origin these tests sign from is the canonical one: returns go to it directly (a brand host's would go through the hop).
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.accounted.se')
  resetPaymentInitiationProviders()
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '556677-8899' } },
    bankid_identities: { data: null },
    supplier_invoices: { data: ['o1', 'o2', 'o3'].map((id) => invoiceFor(id)) },
    'rpc:release_payment_order': { data: { ok: true, status: 'approved' } },
  })
  happened()
  mock.supabase = db.supabase
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: log as never }
  mock.storedBatchPsu.mockReset().mockResolvedValue(null)
  mock.rememberBatchPsu.mockReset().mockResolvedValue(undefined)
  mock.sleep.mockReset().mockResolvedValue(undefined)
  mock.readMonth.mockReset().mockResolvedValue({ period: '2026-10', sent: [], included_payments: 10, cap_payments: 10, extra_offered: false, billed_above_included: false })
})

/** The month as usage.ts reads it: `others` payments sent outside the signing, plus the signing's own ids already at the bank. */
function month(others: number, atBank: string[] = [], included = 10) {
  const sent = [...Array.from({ length: others }, (_, i) => ({ id: `sent-${i}`, cash_account_id: 'acct-1' })), ...atBank.map((id) => ({ id, cash_account_id: 'acct-1' }))]
  return { period: '2026-10', sent, included_payments: included, cap_payments: included, extra_offered: false, billed_above_included: false }
}

/** The PSU-ID a signing's payments were created with, as the earlier signing kept it. */
const KEPT_PSU = '198001019879'

/** The signing, where how its payments are signed cannot be written (keepSigningWay). */
const wayNotKept = (signing: PaymentOrderBatchRow): TableMockResolver => (chain) =>
  chain.some(({ method, args }) => method === 'update' && 'signing_method' in (args[0] as object)) ? { data: null, error: { message: 'connection reset' } } : rowsTable([signing])(chain)

function orderPatches(): Array<Record<string, unknown>> {
  return db.findCalls('payment_orders', 'update').map(([patch]) => patch as Record<string, unknown>)
}

function events(): Array<Record<string, unknown>> {
  return db.findCalls('payment_order_events', 'insert').flatMap(([rows]) => rows as Array<Record<string, unknown>>)
}

function releases(): Array<Record<string, unknown>> {
  return db.findCalls('rpc:release_payment_order', 'rpc').map(([args]) => args as Record<string, unknown>)
}

/** The history as the database keeps it: these events, then what the code writes (eventsTable). */
function happened(...before: HistoryEvent[]): object[] {
  const { rows, answer } = eventsTable(before)
  db.setTable('payment_order_events', answer)
  return rows
}

const SENT: HistoryEvent = { event_type: 'submitted' }
/** What a restart of the same signing writes of o1 before it asks the bank anything more. */
const SIGNED_AGAIN = expect.objectContaining({ payment_order_id: 'o1', event_type: 'rebatched' })
/** A person's Avbryt that the bank did not confirm. */
const CANCEL_ASKED: HistoryEvent[] = [
  { event_type: 'cancel_requested', batch_id: null },
  { event_type: 'error', batch_id: null, detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled', provider_payment_id: 'pay-1' } },
]

describe('startPaymentSigning', () => {
  it('writes the marker before each create, stores each id at once, bundles them in a basket and starts BankID', async () => {
    const markersAtCreate: number[] = []
    let n = 0
    const provider = fakeProvider({
      createPayment: vi.fn().mockImplementation(async () => {
        markersAtCreate.push(orderPatches().filter((p) => typeof p.create_started_at === 'string').length)
        n += 1
        return { providerPaymentId: `pay-${n}`, product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }
      }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1'), order('o2')] }, // preview
      { data: [{ id: 'o1' }] }, // o1: create started
      { data: [{ id: 'o1' }] }, // o1: id stored
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] },
      { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] }, // beginSca: still waiting in this signing
      { data: [{ id: 'o1' }, { id: 'o2' }] }, // -> awaiting_signature
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: batch(), orders: [claimedOrder('o1'), claimedOrder('o2')] } })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-at-bank' }) }, // basket stored
      { data: batch({ provider_batch_id: 'basket-at-bank' }) }, // beginSca load
      { data: batch({ provider_batch_id: 'basket-at-bank', status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) },
      { data: batch({ status: 'awaiting_signature' }) },
    ])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

    expect(result.ok).toBe(true)
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.challenge?.qrData).toBe('bankid.qr.1')
    // Each create was preceded by its own marker, written before the bank was asked.
    expect(markersAtCreate).toEqual([1, 2])
    const stored = orderPatches().filter((p) => 'provider_payment_id' in p)
    expect(stored).toEqual([
      expect.objectContaining({ provider_payment_id: 'pay-1', create_started_at: null, outcome_unknown_at: null }),
      expect.objectContaining({ provider_payment_id: 'pay-2', create_started_at: null, outcome_unknown_at: null }),
    ])
    expect(db.findCalls('payment_orders', 'is')).toEqual(expect.arrayContaining([['create_started_at', null], ['outcome_unknown_at', null], ['provider_payment_id', null]]))
    // The basket is made for this signing: a later signing over the same payments makes its own (crm#1282).
    expect(provider.createSigningBasket).toHaveBeenCalledWith(expect.anything(), ['pay-1', 'pay-2'], 'batch-1')
    expect(provider.startSigning).toHaveBeenCalledWith(
      expect.objectContaining({ signerPersonalNumber: '199001011239', debtorBic: 'ESSESESS', companyOrgNumber: '5566778899', accountContext: 'corporate', affiliatedAspspId: null }),
      { kind: 'basket', providerBasketId: 'basket-at-bank' },
      'qr',
      null,
    )
    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1]
    expect(instruction).toMatchObject({ amount: 737.5, attempt: 1, payee: { type: 'bankgiro', bankgiro: '50501055' }, reference: { type: 'ocr', value: '4400112233' } })
    expect(db.supabase.rpc).toHaveBeenCalledWith('claim_payment_orders_for_signing', expect.objectContaining({ p_company_id: COMPANY, p_user_id: USER }))
    // The bank holds payments created with this PSU-ID: kept once for the signing, at its start (before
    // BankID, so the status sync can read a payment still awaiting signature) with the signer's IP address,
    // never read for new payments.
    expect(mock.rememberBatchPsu).toHaveBeenCalledTimes(1)
    expect(mock.rememberBatchPsu.mock.invocationCallOrder[0]).toBeLessThan((provider.startSigning as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
    expect(mock.rememberBatchPsu).toHaveBeenCalledWith({ batchId: 'batch-1', companyId: COMPANY, personalNumber: '199001011239', ipAddress: '203.0.113.10' })
    expect(mock.storedBatchPsu).not.toHaveBeenCalled()
  })

  it('numbers a create after the payments of the order that are over, so a new key makes a new payment', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    // o1 had one payment cancelled at the bank and another left there unsigned; o2 none, and what else happened to them counts for nothing.
    happened({ event_type: 'provider_cancelled' }, { event_type: 'left_unsigned' }, { event_type: 'released' }, { event_type: 'released', payment_order_id: 'o2' })
    db.setTable('payment_orders', [
      { data: [order('o1'), order('o2')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] },
      { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] },
      { data: [{ id: 'o1' }, { id: 'o2' }] },
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: batch(), orders: [claimedOrder('o1'), claimedOrder('o2')] } })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank', status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) },
      { data: batch({ status: 'awaiting_signature' }) },
    ])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

    expect(result.ok).toBe(true)
    const attempts = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls.map(([, instruction]) => (instruction as { endToEndId: string; attempt: number }).attempt)
    expect(attempts).toEqual([3, 1])
  })

  // crm#1485: one open skattekonto order per execution day.
  it('refuses to move an approved skattekonto order onto a day that already has an open skattekonto payment, leaving it approved', async () => {
    const provider = fakeProvider({ createPayment: vi.fn() })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1', { purpose: 'skattekonto', supplier_invoice_id: null, requested_execution_date: '2026-10-09' })] }, // preview: a passed day
      { data: [{ id: 'o9', status: 'accepted', requested_execution_date: '2026-10-12' }] }, // the next banking day's open order
    ])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER, today: '2026-10-11' })

    expect(result).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_DAY_TAKEN',
      details: { payment_order_id: 'o1', requested_execution_date: '2026-10-12', existing_payment_order_id: 'o9', existing_status: 'accepted' },
    })
    expect(orderPatches()).toHaveLength(0)
    expect(provider.createPayment).not.toHaveBeenCalled()
  })

  it('re-attests an approved order whose day is no banking day before the bank is asked', async () => {
    const provider = fakeProvider({
      createPayment: vi.fn().mockResolvedValue({ providerPaymentId: 'pay-1', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1', { requested_execution_date: '2026-10-11' }), order('o2', { requested_execution_date: '2026-10-21' })] }, // preview: o1 on a Saturday
      { data: [{ id: 'o1' }] }, // o1 back to draft
      { data: [{ id: 'o1' }] }, // o1 date
      { data: [{ id: 'o1' }] }, // o1 approved again
      { data: [{ id: 'o1' }] }, // o1: create started
      { data: [{ id: 'o1' }] }, // o1: id stored
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] },
      { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] },
      { data: [{ id: 'o1' }, { id: 'o2' }] },
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', {
      data: { ok: true, batch: batch(), orders: [claimedOrder('o1', { requested_execution_date: '2026-10-12' }), claimedOrder('o2')] },
    })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank', status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) },
      { data: batch({ status: 'awaiting_signature' }) },
    ])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER, today: '2026-10-11' })

    expect(result.ok).toBe(true)
    const patches = orderPatches()
    expect(patches[0]).toMatchObject({ status: 'draft', approved_by: null })
    expect(patches[1]).toEqual({ requested_execution_date: '2026-10-12' })
    expect(patches[2]).toMatchObject({ status: 'approved', approved_by: USER })
    expect(events().filter((e) => e.payment_order_id === 'o1').map((e) => e.event_type)).toEqual(expect.arrayContaining(['unapproved', 'approved']))
    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { requestedExecutionDate: string }
    expect(instruction.requestedExecutionDate).toBe('2026-10-12')
  })

  it('sends nothing for an order that moved before its create could be marked', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [
      { data: [order('o1')] },
      { data: [] }, // the marker matched nothing: the sweep released it
      { data: [] }, // stopSigning: nothing left in the signing
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' })
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(db.findCalls('payment_order_batches', 'update')).toContainEqual([{ status: 'failed' }])
  })

  it('checks the bank and the company verification before claiming anything', async () => {
    const unverified = fakeProvider({ getCompanyVerification: vi.fn().mockResolvedValue({ status: 'invalid', validUntil: null }) })
    registerPaymentInitiationProvider(unverified)
    db.setTable('payment_orders', { data: [order('o1')] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({
      ok: false,
      code: 'PAYMENT_COMPANY_VERIFICATION_REQUIRED',
    })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(unverified.createPayment).not.toHaveBeenCalled()
    // The provider's answer is stored, so the pages and the worklist know it without asking again.
    expect(db.findCall('company_payment_verifications', 'upsert')?.[0]).toMatchObject({ company_id: ctx.companyId, status: 'invalid', valid_until: null })
  })

  it('a refused read of the verification says so, and never that the bank refused the payment', async () => {
    const start = async (error: PaymentProviderError) => {
      const provider = fakeProvider({ getCompanyVerification: vi.fn().mockRejectedValue(error) })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_orders', { data: [order('o1')] })
      const outcome = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })
      expect(db.supabase.rpc).not.toHaveBeenCalled()
      expect(provider.createPayment).not.toHaveBeenCalled()
      resetPaymentInitiationProviders()
      return outcome
    }

    expect(await start(new PaymentProviderError('no', 'NOT_FOUND', false, 404))).toEqual({
      ok: false,
      code: 'PAYMENT_PROVIDER_REFUSED',
      details: { provider_code: 'NOT_FOUND' },
      messageSv: expect.stringMatching(/företagets verifiering/),
      messageEn: expect.stringMatching(/company's verification/),
    })
    // One that did not answer keeps the registry's text: try again in a moment.
    expect(await start(new PaymentProviderError('down', 'TIMEOUT', true, 504))).toEqual({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: 'TIMEOUT' } })
    expect(await start(new PaymentProviderError('lost', 'LOST', false, null, true))).toEqual({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: 'LOST' } })
  })

  it('signs on when storing the verification answer fails', async () => {
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('company_payment_verifications', { error: { message: 'boom' } })
    db.setTable('payment_orders', { data: [order('o1')] })
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: false, code: 'not_approved' } })
    // Past the verification gate: the claim was reached (and refused by the fixture).
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
    expect(ctx.log.warn).toHaveBeenCalledWith('payments verification not stored at signing', { err: 'boom' })
  })

  it('asks for the company verification in the corporate context only', async () => {
    const unverified = fakeProvider({ getCompanyVerification: vi.fn().mockResolvedValue({ status: 'invalid', validUntil: null }) })
    registerPaymentInitiationProvider(unverified)
    const personal = { ...order('o1').debtor_snapshot, bic: 'SWEDSESS', affiliated_aspsp_id: '08999', psu_type: 'personal' }
    db.setTable('payment_orders', { data: [order('o1', { debtor_snapshot: personal })] })
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: false, code: 'not_approved' } })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    // Past the gate: the claim was reached (and refused by the fixture), the verification never asked for.
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
    expect(unverified.getCompanyVerification).not.toHaveBeenCalled()
    expect(unverified.getBankCapabilities).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', affiliatedAspspId: '08999', debtorBic: 'SWEDSESS' }))
  })

  it.each([
    ['a bank that signs neither in our screen nor on its own page', { decoupled: false, redirect: false, basket: { supported: true, maxPayments: 100 } }, 2, 'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED', undefined],
    ['a bank without baskets, for several payments', { decoupled: true, redirect: false, basket: { supported: false, maxPayments: null } }, 2, 'PAYMENT_SIGNING_BASKET_UNSUPPORTED', { max: 1 }],
    ["a basket above the bank's maximum", { decoupled: true, redirect: false, basket: { supported: true, maxPayments: 2 } }, 3, 'PAYMENT_SIGNING_BASKET_TOO_LARGE', { max: 2 }],
  ])('refuses %s before anything is created', async (_name, capabilities, count, code, details) => {
    const provider = fakeProvider({ getBankCapabilities: vi.fn().mockResolvedValue(capabilities) })
    registerPaymentInitiationProvider(provider)
    const ids = ['o1', 'o2', 'o3'].slice(0, count)
    db.setTable('payment_orders', { data: ids.map((id) => order(id)) })

    const result = await startPaymentSigning(ctx, { orderIds: ids, method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code, ...(details ? { details } : {}) })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.createPayment).not.toHaveBeenCalled()
  })

  describe("a bank that signs only on its own page", () => {
    const REDIRECT_ONLY = { decoupled: false, redirect: true, basket: { supported: true, maxPayments: 100 } }
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const redirectChallenge = { approach: 'decoupled' as const, autostartToken: null, qrData: null, qrImage: null, redirectUrl: 'https://bank.example.se/sign/1' }

    function sendsOne(provider: ReturnType<typeof fakeProvider>, overrides: Parameters<typeof order>[1] = {}) {
      db.setTable('payment_orders', [
        { data: [order('o1', overrides)] },
        { data: [{ id: 'o1' }] },
        { data: [{ id: 'o1' }] },
        { data: [waitingOrder('o1', 1, overrides)] },
        { data: [{ id: 'o1' }] },
        { data: [waitingOrder('o1', 1, { ...overrides, status: 'awaiting_signature' })] },
      ])
      if (overrides.amount) db.setTable('supplier_invoices', { data: [invoiceFor('o1', { remaining_amount: overrides.amount })] })
      db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', overrides)] } })
      db.setTable('payment_order_batches', [{ data: single }, { data: { ...single, status: 'awaiting_signature', provider_authorisation_id: 'auth-1' } }, { data: single }])
      registerPaymentInitiationProvider(provider)
    }

    it('signs by redirect whatever was asked, tells the bank it prefers its page, and names Betalningar as the way back', async () => {
      const provider = fakeProvider({
        getBankCapabilities: vi.fn().mockResolvedValue(REDIRECT_ONLY),
        startSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-1', method: 'redirect', state: 'pending', challenge: { ...redirectChallenge, approach: 'redirect' }, failureCode: null }),
      })
      sendsOne(provider)

      const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER, returnOrigin: 'https://app.accounted.se' })

      expect(result).toMatchObject({ ok: true, data: { challenge: { approach: 'redirect', redirectUrl: 'https://bank.example.se/sign/1' } } })
      expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything())
      expect(provider.startSigning).toHaveBeenCalledWith(
        expect.objectContaining({ redirectPreferred: true }),
        { kind: 'payment', providerPaymentId: 'pay-1', product: 'swedish-giro' },
        'redirect',
        { returnUrl: 'https://app.accounted.se/payments?signing=batch-1', returnState: 'batch-1' },
      )
      expect(db.findCalls('payment_order_batches', 'update')).toContainEqual([expect.objectContaining({ signing_method: 'redirect' })])
    })

    it('refuses before anything is claimed when no origin to come back to is known', async () => {
      const provider = fakeProvider({ getBankCapabilities: vi.fn().mockResolvedValue(REDIRECT_ONLY) })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_orders', { data: [order('o1')] })

      const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

      expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_origin' } })
      expect(db.supabase.rpc).not.toHaveBeenCalled()
      expect(provider.createPayment).not.toHaveBeenCalled()
    })

    it('does not ask a bank that signs in our screen for its page, and takes QR when its page was asked for but it has none', async () => {
      const provider = fakeProvider({ getBankCapabilities: vi.fn().mockResolvedValue({ decoupled: true, redirect: false, basket: { supported: true, maxPayments: 100 } }) })
      sendsOne(provider)

      await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'redirect', signer: SIGNER, returnOrigin: 'https://app.accounted.se' })

      expect(provider.createPayment).toHaveBeenCalledWith(expect.not.objectContaining({ redirectPreferred: true }), expect.anything())
      expect(provider.startSigning).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'qr', null)
    })

    it('lets a person choose the bank page at a bank that offers both', async () => {
      const provider = fakeProvider({
        startSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-1', method: 'redirect', state: 'pending', challenge: { ...redirectChallenge, approach: 'redirect' }, failureCode: null }),
      })
      sendsOne(provider)

      await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'redirect', signer: SIGNER, returnOrigin: 'https://app.accounted.se' })

      expect(provider.startSigning).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'redirect', { returnUrl: 'https://app.accounted.se/payments?signing=batch-1', returnState: 'batch-1' })
      // Told so from the first call, or it makes the payment ready for a BankID in our screen.
      expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything())
    })

    describe('for more than the bank takes with a BankID in our screen', () => {
      const MORE = { amount: 3_000_000.01 }
      const start = (returnOrigin: string | null = 'https://app.accounted.se') => startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER, returnOrigin })

      it('signs there whatever was asked, and says how much the bank takes here', async () => {
        const provider = fakeProvider({
          startSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-1', method: 'redirect', state: 'pending', challenge: { ...redirectChallenge, approach: 'redirect' }, failureCode: null }),
        })
        sendsOne(provider, MORE)

        expect(await start()).toMatchObject({ ok: true, data: { challenge: { approach: 'redirect' }, bankid_limit: 3_000_000 } })
        expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything())
        expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything(), 'redirect', {
          returnUrl: 'https://app.accounted.se/payments?signing=batch-1',
          returnState: 'batch-1',
        })
      })

      it.each([
        ['keeps on the signing that its payments are made for it, before the bank is asked for them', MORE, [[{ signing_method: 'redirect' }]]],
        ['keeps nothing of payments made for a BankID here', { amount: 3_000_000 }, []],
      ])('%s', async (_, overrides, before) => {
        let kept: unknown
        const createPayment = vi.fn().mockImplementation(async () => {
          kept = db.findCalls('payment_order_batches', 'update')
          throw new PaymentProviderError('busy', 'SERVICE_UNAVAILABLE', true, 503)
        })
        sendsOne(fakeProvider({ createPayment }), overrides)

        await start()
        expect(kept).toEqual(before)
      })

      it('makes nothing when that cannot be kept: the payments are approved again, for the next press', async () => {
        const provider = fakeProvider()
        registerPaymentInitiationProvider(provider)
        const signing = { ...single }
        const o1 = order('o1', MORE)
        holdSigning(db, signing, [o1])
        db.setTable('payment_order_batches', wayNotKept(signing))
        db.setTable('supplier_invoices', { data: [invoiceFor('o1', { remaining_amount: MORE.amount })] })
        db.setTable('rpc:claim_payment_orders_for_signing', () => {
          Object.assign(o1, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
          return { data: { ok: true, batch: { ...signing }, orders: [{ ...o1 }] } }
        })

        expect(await start()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
        expect(provider.createPayment).not.toHaveBeenCalled()
        expect([o1.status, signing.status]).toEqual(['approved', 'failed'])
      })

      it('is refused before anything is claimed when no origin to come back to is known', async () => {
        const provider = fakeProvider()
        sendsOne(provider, MORE)

        expect(await start(null)).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_origin' } })
        expect(db.supabase.rpc).not.toHaveBeenCalled()
      })

      it.each([
        ['no more than it takes', { amount: 3_000_000 }, {}, null],
        ['more at a bank without a page of its own to sign on', MORE, { redirect: false }, 3_000_000],
      ])('signs %s here', async (_, overrides, capabilities, limit) => {
        const provider = fakeProvider({ getBankCapabilities: vi.fn().mockResolvedValue({ ...CAPABLE, ...capabilities }) })
        sendsOne(provider, overrides)

        expect(await start()).toMatchObject({ ok: true, data: { challenge: { approach: 'decoupled' }, bankid_limit: limit } })
        expect(provider.createPayment).toHaveBeenCalledWith(expect.not.objectContaining({ redirectPreferred: true }), expect.anything())
        expect(provider.startSigning).toHaveBeenCalledWith(expect.not.objectContaining({ redirectPreferred: true }), expect.anything(), 'qr', null)
      })
    })

    it("comes back to the payment signing link's own page when the token route names it", async () => {
      const provider = fakeProvider({
        startSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-1', method: 'redirect', state: 'pending', challenge: { ...redirectChallenge, approach: 'redirect' }, failureCode: null }),
      })
      sendsOne(provider)

      await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'redirect', signer: SIGNER, returnOrigin: 'https://app.accounted.se', returnPath: '/betala/tok' })

      expect(provider.startSigning).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'redirect', { returnUrl: 'https://app.accounted.se/betala/tok?signing=batch-1', returnState: 'batch-1' })
    })

    it('on the payment signing link signs with the typed number only, and never remembers it for the sender', async () => {
      const provider = fakeProvider()
      sendsOne(provider)

      const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: { ...SIGNER, lookupOnFile: false }, returnOrigin: 'https://app.accounted.se' })

      expect(result.ok).toBe(true)
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: '199001011239' }), expect.anything(), 'qr', null)
      expect(db.tables()).not.toContain('company_payment_signers')
      expect(db.tables()).not.toContain('bankid_identities')
      // Not remembered for the sender, but kept for this signing: its payments were created with it.
      expect(mock.rememberBatchPsu).toHaveBeenCalledWith({ batchId: single.id, companyId: COMPANY, personalNumber: '199001011239', ipAddress: '203.0.113.10' })
    })
  })

  it("never lets the sender's number on file stand in on the payment signing link", async () => {
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('payment_orders', { data: [order('o1')] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: { ...SIGNER, personalNumber: null, lookupOnFile: false } })).toMatchObject({
      ok: false,
      code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED',
    })
    expect(db.tables()).not.toContain('bankid_identities')
    expect(db.tables()).not.toContain('company_payment_signers')
    // A session looks the person's own number up.
    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: { ...SIGNER, personalNumber: null } })
    expect(db.tables()).toContain('bankid_identities')
  })

  it('on a definitive refusal mid-basket, cancels the payments already created at the bank, then releases them', async () => {
    const provider = fakeProvider({
      createPayment: vi
        .fn()
        .mockResolvedValueOnce({ providerPaymentId: 'pay-1', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] })
        .mockRejectedValueOnce(new PaymentProviderError('Creditor account invalid', 'FORMAT_ERROR', false, 400)),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1'), order('o2'), order('o3')] }, // preview
      { data: [{ id: 'o1' }] }, // o1 marked
      { data: [{ id: 'o1' }] }, // o1 id stored
      { data: [{ id: 'o2' }] }, // o2 marked
      { data: [{ id: 'o2' }] }, // o2 failed
      { data: [waitingOrder('o1', 1), claimedOrder('o2', { status: 'failed' }), claimedOrder('o3')] }, // stopSigning reads the signing
      { data: [] }, // none waits for a BankID
      { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } }, // o1 still this payment in this signing
      { data: [claimedOrder('o2', { status: 'failed' })] }, // the refused signing read back: o1 and o3 released
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', {
      data: { ok: true, batch: batch({ order_count: 3 }), orders: [claimedOrder('o1'), claimedOrder('o2'), claimedOrder('o3')] },
    })
    db.setTable('payment_order_batches', { data: batch({ order_count: 3 }) })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2', 'o3'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR', payment_order_id: 'o2' } })
    // Which payment it was, and the others to sign without it: the one cancelled at the bank and the one that never got there.
    expect(result).toMatchObject({ details: { signing: { refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }], sign_anew: ['o1', 'o3'] } } })
    expect(provider.createPayment).toHaveBeenCalledTimes(2)
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(provider.createSigningBasket).not.toHaveBeenCalled()
    expect(provider.startSigning).not.toHaveBeenCalled()
    // The confirmed cancel and the release go to the database together; the
    // order never created is released, the refused one failed with its answer.
    expect(releases()).toEqual([
      expect.objectContaining({ p_order_id: 'o1', p_batch_id: 'batch-1', p_provider_payment_id: 'pay-1', p_provider_status: 'CANC', p_user_id: USER }),
      expect.objectContaining({ p_order_id: 'o3', p_provider_payment_id: null }),
    ])
    expect(orderPatches()).toContainEqual(
      expect.objectContaining({ status: 'failed', create_started_at: null, provider_error_code: 'FORMAT_ERROR', provider_error_message: 'Creditor account invalid' }),
    )
    expect(db.findCalls('payment_order_batches', 'update')).toContainEqual([{ status: 'failed' }])
  })

  it.each([
    ['answers that the cancel needs signing', vi.fn().mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'ACTC' }), 'needs_authorisation', 'ACTC'],
    ['has refused that payment too, for a reason of its own', vi.fn().mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'RJCT' }), 'needs_authorisation', 'RJCT'],
    ['cannot be reached for the cancel', vi.fn().mockRejectedValue(new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)), 'no_answer', null],
  ])('keeps an order with its payment when the bank %s', async (_name, cancelPayment, answer, provider_status) => {
    const provider = fakeProvider({
      createPayment: vi
        .fn()
        .mockResolvedValueOnce({ providerPaymentId: 'pay-1', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] })
        .mockRejectedValueOnce(new PaymentProviderError('refused', 'FORMAT_ERROR', false, 400)),
      cancelPayment,
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1'), order('o2')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] }, // o2 failed
      { data: [waitingOrder('o1', 1), claimedOrder('o2', { status: 'failed' })] },
      { data: [] }, // none waits for a BankID
      { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } },
      { data: [waitingOrder('o1', 1), claimedOrder('o2', { status: 'failed' })] }, // the refused signing read back
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: batch(), orders: [claimedOrder('o1'), claimedOrder('o2')] } })
    db.setTable('payment_order_batches', { data: batch() })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

    expect(releases()).toEqual([])
    // With the status it answered: a payment that later reads the same has not been accepted (releaseKeptPayment).
    expect(events()).toContainEqual(
      expect.objectContaining({ payment_order_id: 'o1', event_type: 'error', provider_status, detail: expect.objectContaining({ code: 'BANK_CANCEL_NOT_CONFIRMED', answer }) }),
    )
    // Nothing is offered to be signed anew while the bank keeps a payment.
    expect(result).toMatchObject({ details: { signing: { refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }], sign_anew: [] } } })
  })

  it.each([
    // Handelsbanken refused a salary to an 8xxx clearing with four digits; the same account with all five went through.
    ['Handelsbanken', 'HANDSESS', '1234567890'],
    // So did Swedbank, at the start of the signing and without a reason, for an account that starts with the missing digit.
    ['Swedbank, to an account that starts with that digit', 'SWEDSESS', '9123456783'],
  ])('fails, before anything reaches the bank, a payment to a Swedbank clearing that misses the fifth digit its paying bank needs: %s', async (_name, payerBic, account) => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const payee = { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '8327', payee_account: account, reference_type: 'message' as const, reference: 'Lön 2026-10', debtor_snapshot: { ...order('o1').debtor_snapshot, bic: payerBic } }
    const refused = claimedOrder('o1', { ...payee, status: 'failed' })
    db.setTable('payment_orders', [
      { data: [order('o1', payee)] }, // preview
      { data: [{ id: 'o1' }] }, // o1 failed
      { data: [refused] }, // stopSigning reads the signing
      { data: [] }, // none waits for a BankID
      { data: [refused] }, // the refused signing read back
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', payee)] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'SWEDBANK_CLEARING_FIVE_DIGITS', payment_order_id: 'o1' } })
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(orderPatches()).toContainEqual(expect.objectContaining({ status: 'failed', provider_error_code: 'SWEDBANK_CLEARING_FIVE_DIGITS' }))
    expect(events()).toContainEqual(expect.objectContaining({ payment_order_id: 'o1', to_status: 'failed', detail: { code: 'SWEDBANK_CLEARING_FIVE_DIGITS' } }))
  })

  it('fails, before anything reaches the bank, a payment to an account with more digits than its bank uses, a supplier\'s too', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const payee = { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '6000', payee_account: '0123456789', reference_type: 'message' as const, reference: 'Faktura 1' }
    const refused = claimedOrder('o1', { ...payee, status: 'failed' })
    db.setTable('payment_orders', [{ data: [order('o1', payee)] }, { data: [{ id: 'o1' }] }, { data: [refused] }, { data: [refused] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', payee)] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PAYEE_ACCOUNT_TOO_LONG', payment_order_id: 'o1' } })
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(orderPatches()).toContainEqual(expect.objectContaining({ status: 'failed', provider_error_code: 'PAYEE_ACCOUNT_TOO_LONG' }))
  })

  it('releases, rather than strands, a refused order its failure could not be written for', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const payee = { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '8327', payee_account: '1234567890', reference_type: 'message' as const, reference: 'Lön 2026-10' }
    db.setTable('payment_orders', [
      { data: [order('o1', payee)] }, // preview
      { data: [] }, // o1 could not be failed: it moved
      { data: [claimedOrder('o1', payee)] }, // stopSigning reads it still submitted
      { data: [] }, // none waits for a BankID
      { data: [claimedOrder('o1', payee)] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', payee)] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'SWEDBANK_CLEARING_FIVE_DIGITS' } })
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: null, p_reason: 'SIGNING_STOPPED' })])
  })

  it.each([
    ['a Swedbank clearing with all five digits', '83279', 'ESSESESS'],
    ['a four-digit Swedbank clearing from a bank that takes the first four', '8327', 'DABASESX'],
    ['a four-digit clearing of another bank', '6000', 'ESSESESS'],
  ])('sends %s to the bank as it is', async (_name, clearing, payerBic) => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const payee = {
      payee_type: 'bank_account' as const,
      payee_bankgiro: null,
      payee_clearing: clearing,
      payee_account: '123456789',
      reference_type: 'message' as const,
      reference: 'Lön 2026-10',
      debtor_snapshot: { ...order('o1').debtor_snapshot, bic: payerBic },
    }
    db.setTable('payment_orders', [{ data: [order('o1', payee)] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', payee)] } })
    db.setTable('payment_order_batches', { data: single })

    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(provider.createPayment).toHaveBeenCalledTimes(1)
  })

  // Nordea answers FORMAT_ERROR for a payment to an account whose payee name has more than 35
  // characters, and every payment signed with it fails; the same account with a shorter name went through.
  it.each([
    ['cuts it to 35 for a payment to an account at Nordea', 'NDEASESS', { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '6000', payee_account: '123456789' }, 'Anna Maria Elisabeth Exempelsson Pro'.slice(0, 35)],
    ['cuts it to 35 for a payment to a Swedish IBAN at Nordea', 'NDEASESSXXX', { payee_type: 'iban' as const, payee_bankgiro: null, payee_iban: 'SE4550000000058398257466' }, 'Anna Maria Elisabeth Exempelsson Pro'.slice(0, 35)],
    ['leaves it whole for a bankgiro payment at Nordea', 'NDEASESS', { payee_type: 'bankgiro' as const }, 'Anna Maria Elisabeth Exempelsson Provnamn'],
    ['leaves it whole for a payment to an account at another bank', 'ESSESESS', { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '6000', payee_account: '123456789' }, 'Anna Maria Elisabeth Exempelsson Provnamn'],
  ])('a payee name longer than 35 characters: %s', async (_name, bic, payee, sent) => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    const fields = {
      ...payee,
      payee_name: 'Anna Maria Elisabeth Exempelsson Provnamn',
      reference_type: 'message' as const,
      reference: 'Lön 2026-10',
      debtor_snapshot: { ...order('o1').debtor_snapshot, bic },
    }
    const claimed = claimedOrder('o1', fields)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [{ data: [order('o1', fields)] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimed] } })
    db.setTable('payment_order_batches', { data: single })

    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { payee: Record<string, unknown> }
    expect(instruction.payee.name).toBe(sent)
    // Only the name: the account it goes to is the order's, and the order keeps the whole name.
    expect(instruction.payee).toMatchObject(fields.payee_type === 'iban' ? { iban: 'SE4550000000058398257466' } : fields.payee_type === 'bank_account' ? { clearing: '6000', account: '123456789' } : { bankgiro: '50501055' })
    expect(claimed.payee_name).toBe('Anna Maria Elisabeth Exempelsson Provnamn')
    expect(orderPatches().some((patch) => 'payee_name' in patch)).toBe(false)
  })

  // Länsförsäkringar refused a payment to an account whose message had 13 characters: it takes 12.
  it.each([
    ['cuts it to 12 for a payment to an account', 'ELLFSESS', { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '6000', payee_account: '123456789' }, 'Privat utläg'],
    ['cuts it to 12 for a payment to a Swedish IBAN', 'ELLFSESS', { payee_type: 'iban' as const, payee_bankgiro: null, payee_iban: 'SE4550000000058398257466' }, 'Privat utläg'],
    ['leaves it whole for a bankgiro payment', 'ELLFSESS', { payee_type: 'bankgiro' as const }, 'Privat utlägg'],
    ['leaves it whole from another bank', 'ESSESESS', { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: '6000', payee_account: '123456789' }, 'Privat utlägg'],
  ])('a message longer than Länsförsäkringar takes: %s', async (_name, bic, payee, sent) => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    const fields = {
      ...payee,
      purpose: 'manual' as const,
      reference_type: 'message' as const,
      reference: 'Privat utlägg',
      debtor_snapshot: { ...order('o1').debtor_snapshot, bic },
    }
    const claimed = claimedOrder('o1', fields)
    db.setTable('payment_orders', [{ data: [order('o1', fields)] }, { data: [{ id: 'o1' }] }, { data: [] }])
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimed] } })
    db.setTable('payment_order_batches', { data: single })

    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { reference: unknown }
    expect(instruction.reference).toEqual({ type: 'message', value: sent })
    // The order keeps the whole message.
    expect(orderPatches().some((patch) => 'reference' in patch)).toBe(false)
  })

  it.each([
    ['carried a message, so the OCR is missing', 'message' as const, 'OCR_REF_REQUIRED'],
    ['carried an OCR, so that OCR is wrong', 'ocr' as const, 'OCR_REF_INVALID'],
  ])('reports a payee under hard OCR control by what the payment carried: it %s', async (_name, referenceType, expected) => {
    // Swedbank, 2026-10-26: a bankgiro under hard OCR control refused a payment referenced by invoice number.
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('refused', 'OCR_REF_INVALID', false, 422)) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const refused = claimedOrder('o1', { reference_type: referenceType, status: 'failed' })
    db.setTable('payment_orders', [
      { data: [order('o1', { reference_type: referenceType })] }, // preview
      { data: [{ id: 'o1' }] }, // o1 marked
      { data: [{ id: 'o1' }] }, // o1 failed
      { data: [refused] }, // stopSigning reads the signing
      { data: [] }, // none waits for a BankID
      { data: [refused] }, // the refused signing read back
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', { reference_type: referenceType })] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: expected, payment_order_id: 'o1' } })
    expect(orderPatches()).toContainEqual(expect.objectContaining({ status: 'failed', provider_error_code: expected }))
  })

  it.each([
    // An account typed whole (clearing, then account) into the account field: its clearing went to the bank twice and was refused.
    ['an account typed with its clearing in front reaches the bank with the clearing once', '1708', '17082042825', { clearing: '1708', account: '2042825' }],
    ["a Swedbank clearing's five digits travel whole", '8327-9', '123 456 789-0', { clearing: '83279', account: '1234567890' }],
    ['a four-digit clearing and its account travel as they are', '6000', '123456789', { clearing: '6000', account: '123456789' }],
    // Validated when the order is made, so it cannot happen: the provider refuses it, as before.
    ['a pair that resolves to nothing goes as stored', '123', '45', { clearing: '123', account: '45' }],
  ])('sends a bank-account payee as the payment files resolve it: %s', async (_name, clearing, account, expected) => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    const payee = { payee_type: 'bank_account' as const, payee_bankgiro: null, payee_clearing: clearing, payee_account: account, reference_type: 'message' as const, reference: 'Lön 2026-10' }
    db.setTable('payment_orders', [{ data: [order('o1', payee)] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', payee)] } })
    db.setTable('payment_order_batches', { data: single })

    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1]
    expect(instruction).toMatchObject({ payee: { type: 'bank_account', ...expected } })
  })

  it("sends an employee's account to the bank in full: only what people read of it is masked", async () => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    // A Nordea personkonto: clearing 3300 and the holder's personnummer.
    const payee = {
      purpose: 'salary' as const,
      supplier_invoice_id: null,
      salary_run_id: 'run-1',
      employee_id: 'emp-o1',
      payee_type: 'bank_account' as const,
      payee_bankgiro: null,
      payee_clearing: '3300',
      payee_account: '9001012385',
      payee_name: 'Anna Exempel',
      payee_source: 'employee' as const,
      reference_type: 'message' as const,
      reference: 'Lön 2026-10',
    }
    db.setTable('payment_orders', [{ data: [order('o1', payee)] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', payee)] } })
    db.setTable('payment_order_batches', { data: single })

    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1]
    expect(instruction).toMatchObject({ payee: { type: 'bank_account', clearing: '3300', account: '9001012385', name: 'Anna Exempel' } })
  })

  it('releases, never fails, an order whose create failed before it reached the bank', async () => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [{ data: [order('o1')] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    // The bank's answer ends the create: the database lets the marker go only with it.
    expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: null, p_error_code: 'RATE_LIMITED', p_reason: 'CREATE_NOT_SENT' })])
    expect(orderPatches().some((p) => p.status === 'failed')).toBe(false)
    expect(provider.createPayment).toHaveBeenCalledTimes(1)
    // No payment exists at the bank: no PSU-ID is kept.
    expect(mock.rememberBatchPsu).not.toHaveBeenCalled()
  })

  it.each([
    ['a timeout after the request was sent', new PaymentProviderError('timeout', 'TIMEOUT', false, null, true), 'TIMEOUT'],
    ["an error that is not the provider's", new TypeError('socket hang up'), 'UNEXPECTED_ERROR'],
  ])('holds the order as outcome unknown on %s, and never fails or re-approves it', async (_name, error, code) => {
    const provider = fakeProvider({
      createPayment: vi
        .fn()
        .mockResolvedValueOnce({ providerPaymentId: 'pay-1', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] })
        .mockRejectedValueOnce(error),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1'), order('o2')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] }, // o2 held
      { data: [waitingOrder('o1', 1), claimedOrder('o2', { outcome_unknown_at: '2026-09-30T08:01:00Z' })] },
      { data: [] }, // none waits for a BankID
      { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } },
      { data: [claimedOrder('o2', { outcome_unknown_at: '2026-09-30T08:01:00Z' })] }, // the refused signing read back: o1 released
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: batch(), orders: [claimedOrder('o1'), claimedOrder('o2')] } })
    db.setTable('payment_order_batches', { data: batch() })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_OUTCOME_UNKNOWN', details: { payment_order_id: 'o2' } })
    const held = orderPatches().find((p) => typeof p.outcome_unknown_at === 'string')
    expect(held).toMatchObject({ provider_error_code: code, create_started_at: null })
    expect(orderPatches().some((p) => p.status === 'failed')).toBe(false)
    expect(events()).toContainEqual(expect.objectContaining({ payment_order_id: 'o2', event_type: 'outcome_unknown' }))
    // The payment that does exist is cancelled at the bank before its order is released; o2 is left alone.
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(releases().map((r) => r.p_order_id)).toEqual(['o1'])
  })

  it('takes an id whose store answer was lost as stored', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [
      { data: [order('o1')] },
      { data: [{ id: 'o1' }] }, // marked
      { error: { message: 'connection reset' } }, // store: no answer
      { data: { provider_payment_id: 'pay-1' } }, // read back: it landed
      { data: [waitingOrder('o1', 1)] }, // beginSca
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', [{ data: single }, { data: { ...single, status: 'awaiting_signature' } }, { data: single }])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result.ok).toBe(true)
    expect(provider.createPayment).toHaveBeenCalledTimes(1)
    expect(provider.cancelPayment).not.toHaveBeenCalled()
  })

  it.each([
    ['confirmed', { outcome: 'cancelled', providerStatus: 'CANC' }, 'PAYMENT_PROVIDER_UNAVAILABLE'],
    ['not confirmed', { outcome: 'not_cancelled', providerStatus: 'RCVD' }, 'PAYMENT_ORDERS_OUTCOME_UNKNOWN'],
  ])('logs the bank id when it cannot be stored and cancels the orphan, releasing the order only when the cancel is %s', async (_name, cancelAnswer, code) => {
    const provider = fakeProvider({ cancelPayment: vi.fn().mockResolvedValue(cancelAnswer) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [
      { data: [order('o1')] },
      { data: [{ id: 'o1' }] }, // marked
      { data: [] }, // store matched nothing
      { data: { provider_payment_id: null } },
      { data: [] }, // second store
      { data: { provider_payment_id: null } },
      { data: [{ id: 'o1' }] }, // held, when the orphan is not cancelled
      { data: [] }, // stopSigning
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code })
    expect(log.error).toHaveBeenCalledWith(
      'bank payment created but its id could not be stored',
      undefined,
      expect.objectContaining({ orderId: 'o1', providerPaymentId: 'pay-1' }),
    )
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    if (cancelAnswer.outcome === 'cancelled') {
      expect(events()).toContainEqual(expect.objectContaining({ event_type: 'provider_cancelled', detail: { provider_payment_id: 'pay-1', orphan: true } }))
      expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: null, p_error_code: 'PROVIDER_ID_NOT_STORED' })])
    } else {
      expect(releases()).toEqual([])
      expect(orderPatches()).toContainEqual(expect.objectContaining({ provider_error_code: 'PROVIDER_ID_NOT_STORED', create_started_at: null }))
    }
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('cancels the payments and releases the orders when BankID cannot start for good', async () => {
    const provider = fakeProvider({
      startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('rights', 'PSU_RIGHTS_MISSING', false, 403)),
    })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [
      { data: [order('o1')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1)] }, // beginSca
      { data: [waitingOrder('o1', 1)] }, // stopSigning reads the signing
      { data: [] }, // none waits for a BankID
      { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } },
      { data: [] }, // the refused signing read back: o1 released
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PSU_RIGHTS_MISSING' } })
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1' })])
    expect(db.findCalls('payment_order_batches', 'update')).toContainEqual([{ status: 'failed' }])
  })

  describe('several payments, held as the database holds them', () => {
    function claimable(...rows: ReturnType<typeof order>[]) {
      const signing = batch({ order_count: rows.length })
      holdSigning(db, signing, rows)
      db.setTable('rpc:claim_payment_orders_for_signing', () => {
        for (const row of rows) Object.assign(row, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
        return { data: { ok: true, batch: { ...signing }, orders: rows.map((row) => ({ ...row })) } }
      })
      return rows
    }
    const start = (rows: ReturnType<typeof order>[]) => startPaymentSigning(ctx, { orderIds: rows.map((row) => row.id), method: 'qr', signer: SIGNER })

    it('names each one its bank would refuse before anything reaches the bank, and the others to sign without them', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      const account = { payee_type: 'bank_account' as const, payee_bankgiro: null, reference_type: 'message' as const, reference: 'Lön 2026-10' }
      const rows = claimable(
        order('o1', { ...account, payee_clearing: '8327', payee_account: '1234567890' }),
        order('o2'),
        order('o3', { ...account, payee_clearing: '6000', payee_account: '0123456789' }),
      )

      const result = await start(rows)

      expect(provider.createPayment).not.toHaveBeenCalled()
      const refused = [{ id: 'o1', code: 'SWEDBANK_CLEARING_FIVE_DIGITS' }, { id: 'o3', code: 'PAYEE_ACCOUNT_TOO_LONG' }]
      expect(result).toMatchObject({ ok: false, details: { signing: { status: 'failed', refused_payments: refused, sign_anew: ['o2'], orders: [{ id: 'o1', status: 'failed' }, { id: 'o3', status: 'failed' }] } } })
      expect(rows.map((row) => row.status)).toEqual(['failed', 'approved', 'failed'])
      // Told once, on the signing.
      if (result.ok) throw new Error('unexpected')
      expect(Object.keys(result.details ?? {}).sort()).toEqual(['payment_order_id', 'provider_code', 'signing'])
    })

    it('never offers the refused one with them, also when it could not be marked as refused', async () => {
      registerPaymentInitiationProvider(fakeProvider())
      const rows = claimable(order('o1', { payee_type: 'bank_account', payee_bankgiro: null, reference_type: 'message', reference: 'Lön 2026-10', payee_clearing: '8327', payee_account: '1234567890' }), order('o2'))
      const table = rowsTable(rows)
      db.setTable('payment_orders', (chain) => (chain.some((c) => c.method === 'update' && (c.args[0] as { status?: string }).status === 'failed') ? { data: null, error: { message: 'down' } } : table(chain)))

      expect(await start(rows)).toMatchObject({ ok: false, details: { refused_payments: [{ id: 'o1', code: 'SWEDBANK_CLEARING_FIVE_DIGITS' }], sign_anew: ['o2'] } })
      expect(rows.map((row) => row.status)).toEqual(['approved', 'approved'])
    })

    const sentOnce = { providerPaymentId: 'pay-1', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }
    const needsOcr = () => new PaymentProviderError('ocr', 'OCR_REF_REQUIRED', false, 400)

    it('offers none of them to be signed anew while the bank keeps one', async () => {
      const down = vi.fn().mockRejectedValue(new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503))
      registerPaymentInitiationProvider(fakeProvider({ createPayment: vi.fn().mockResolvedValueOnce(sentOnce).mockRejectedValueOnce(needsOcr()), cancelPayment: down, getPaymentState: down }))
      const rows = claimable(order('o1'), order('o2'), order('o3'))

      expect(await start(rows)).toMatchObject({ details: { signing: { refused_payments: [{ id: 'o2', code: 'OCR_REF_REQUIRED' }], sign_anew: [] } } })
      expect(rows.map((row) => row.status)).toEqual(['submitted', 'failed', 'approved'])
    })

    it('does not offer one that somebody else moved meanwhile', async () => {
      const rows = claimable(order('o1'), order('o2'), order('o3'))
      const cancelPayment = vi.fn().mockImplementation(async () => {
        rows[2]!.batch_id = 'batch-9'
        return { outcome: 'cancelled', providerStatus: 'CANC' }
      })
      registerPaymentInitiationProvider(fakeProvider({ createPayment: vi.fn().mockResolvedValueOnce(sentOnce).mockRejectedValueOnce(needsOcr()), cancelPayment }))

      expect(await start(rows)).toMatchObject({ details: { signing: { sign_anew: ['o1'] } } })
    })

    it('lets them go when the bank takes no payments from the account: started again, they would only be refused again', async () => {
      const provider = fakeProvider({ startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('invalid debtor account', 'DEBTOR_ACCOUNT_INVALID', false, 400)) })
      registerPaymentInitiationProvider(provider)
      const rows = claimable(order('o1'), order('o2'))

      const result = await start(rows)

      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DEBTOR_ACCOUNT_INVALID' } })
      if (result.ok) throw new Error('unexpected')
      expect(result.details).not.toHaveProperty('signing')
      expect(provider.cancelPayment).toHaveBeenCalledTimes(2)
      expect(releases()).toEqual(['o1', 'o2'].map((id, i) => expect.objectContaining({ p_order_id: id, p_provider_payment_id: `pay-${i + 1}`, p_reason: 'DEBTOR_ACCOUNT_INVALID' })))
      expect(rows.map((row) => row.status)).toEqual(['approved', 'approved'])
    })

    const noAccount = () => new PaymentProviderError('invalid debtor account', 'DEBTOR_ACCOUNT_INVALID', false, 400)

    it.each([
      { when: 'the first payment is made', bank: { createPayment: vi.fn().mockRejectedValue(noAccount()) } },
      { when: 'the second payment is made', bank: { createPayment: vi.fn().mockResolvedValueOnce(sentOnce).mockRejectedValueOnce(noAccount()) } },
      { when: 'they are put together to be signed', bank: { createSigningBasket: vi.fn().mockRejectedValue(noAccount()) } },
      { when: 'their BankID is to start, and it has ended them itself', bank: { startSigning: vi.fn().mockRejectedValue(noAccount()), cancelPayment: vi.fn().mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'RJCT' }), getPaymentState: vi.fn().mockRejectedValue(new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)) } },
    ])('ends none of them when it refuses the account as $when: nothing in the payments is wrong', async ({ bank }) => {
      registerPaymentInitiationProvider(fakeProvider(bank))
      const rows = claimable(order('o1'), order('o2'), order('o3'))

      const result = await start(rows)

      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DEBTOR_ACCOUNT_INVALID' } })
      expect(rows.map((row) => row.status)).toEqual(['approved', 'approved', 'approved'])
      expect(new Set(releases().map((r) => r.p_reason))).toEqual(new Set(['DEBTOR_ACCOUNT_INVALID']))
      if (result.ok) throw new Error('unexpected')
      expect(result.details).not.toHaveProperty('refused_payments')
      expect(result.details).not.toHaveProperty('signing')
    })
  })

  // The limit is raised in the online bank and the same payment signed again: a payment that ends
  // here is made a second time by hand, and one left for "try again in a while" never gets through.
  describe("a payment over the day's limit at the bank", () => {
    /** Swedbank's two answers as Connect relayed them in 2026-12: under HTTP 429 for a single payment, without a code of its own for a basket. */
    const LIMIT = { error: 'The payment limit per day is exceeded' }
    const refusals = [
      ['one payment', ['o1'], { code: 'CONNECTOR_PAYMENTS_PROVIDER_FAILED', retryable: true, status: 429, providerCode: 'DAILY_PAYMENT_LIMIT_EXCEEDED' }],
      ['a basket', ['o1', 'o2'], { code: 'CONNECTOR_PAYMENTS_REFUSED', retryable: false, status: 422, providerCode: 'UNEXPECTED_ERROR' }],
    ] as const

    it.each(refusals)('is told as that limit, goes back to be signed, and is signed as the same payment once the limit is raised (%s)', async (_name, ids, answer) => {
      const refused = toPaymentProviderError(new ConnectorCallError(LIMIT.error, { ...answer, detail: `${answer.providerCode}: ${LIMIT.error}` }), 'startSigning')
      const started = await fakeProvider().startSigning({} as never, {} as never, 'qr')
      const provider = fakeProvider({
        startSigning: vi.fn().mockRejectedValueOnce(refused).mockResolvedValue(started),
        // The bank ended the payment with the refusal (RJCT): there is nothing left to cancel, and nothing it would pay.
        cancelPayment: vi.fn().mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'RJCT' }),
      })
      registerPaymentInitiationProvider(provider)
      const orders = ids.map((id) => order(id))
      const signing = batch({ signing_target: ids.length > 1 ? 'basket' : 'payment', order_count: ids.length })
      const fresh = { ...signing }
      holdSigning(db, signing, orders)
      db.setTable('rpc:claim_payment_orders_for_signing', () => {
        Object.assign(signing, fresh)
        for (const row of orders) Object.assign(row, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
        return { data: { ok: true, batch: { ...signing }, orders: orders.map((row) => ({ ...row })) } }
      })

      const result = await startPaymentSigning(ctx, { orderIds: [...ids], method: 'qr', signer: SIGNER })

      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED' } })
      if (result.ok) throw new Error('unexpected')
      expect(result.details).not.toHaveProperty('signing')
      expect(releases()).toEqual(ids.map((id, i) => expect.objectContaining({ p_order_id: id, p_provider_payment_id: `pay-${i + 1}`, p_provider_status: 'RJCT', p_reason: 'DAILY_PAYMENT_LIMIT_EXCEEDED' })))
      expect(orders.map((o) => o.status)).toEqual(ids.map(() => 'approved'))
      expect(signing.status).toBe('failed')

      const again = await startPaymentSigning(ctx, { orderIds: [...ids], method: 'qr', signer: SIGNER })

      expect(again).toMatchObject({ ok: true, data: { status: 'awaiting_signature' } })
      expect(orders.map((o) => [o.status, o.provider_payment_id])).toEqual(ids.map((_, i) => ['awaiting_signature', `pay-${ids.length + i + 1}`]))
    })

    describe('whose cancel the bank does not confirm', () => {
      const NOT_CONFIRMED = { outcome: 'not_cancelled', providerStatus: null }
      const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
      const RJCT: ProviderPaymentState = { providerStatus: 'RJCT', status: 'rejected', messages: [] }
      const down = new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)

      /** The bank refuses to start the BankID while something else happens, does not cancel the payment, and then says where it stands. */
      async function startRefused(payment: ProviderPaymentState | Error, meanwhile: (history: object[]) => void = () => {}, cancel: object = NOT_CONFIRMED) {
        const history = happened()
        const o1 = order('o1')
        const signing = batch({ signing_target: 'payment', order_count: 1 })
        registerPaymentInitiationProvider(
          fakeProvider({
            startSigning: vi.fn().mockImplementation(async () => {
              meanwhile(history)
              throw new PaymentProviderError('limit', 'DAILY_PAYMENT_LIMIT_EXCEEDED', false, 429)
            }),
            cancelPayment: vi.fn().mockResolvedValue(cancel),
            getPaymentState: payment instanceof Error ? vi.fn().mockRejectedValue(payment) : vi.fn().mockResolvedValue(payment),
          }),
        )
        holdSigning(db, signing, [o1], history)
        db.setTable('rpc:claim_payment_orders_for_signing', () => {
          Object.assign(o1, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
          return { data: { ok: true, batch: { ...signing }, orders: [{ ...o1 }] } }
        })
        const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })
        expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED' } })
        if (result.ok) throw new Error('unexpected')
        return { o1, details: result.details }
      }
      const personCancels = (history: object[]) => history.push({ company_id: COMPANY, payment_order_id: 'o1', batch_id: null, event_type: 'cancel_requested', detail: {}, occurred_at: new Date().toISOString() })

      it.each([
        ['holds it unsigned: no BankID was started that could sign it', RCVD],
        ['has ended it since', RJCT],
      ])('goes back to be signed when the bank %s', async (_, payment) => {
        const { o1, details } = await startRefused(payment)

        expect(releases()).toEqual([
          expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_provider_status: payment.providerStatus, p_reason: 'DAILY_PAYMENT_LIMIT_EXCEEDED' }),
        ])
        expect(o1.status).toBe('approved')
        expect(details).not.toHaveProperty('signing')
      })

      it.each([
        { payment: RCVD, cancel: NOT_CONFIRMED, status: 'cancelled' },
        { payment: RJCT, cancel: { outcome: 'needs_authorisation', providerStatus: 'RJCT' }, status: 'rejected' },
      ])('ends ($status) when a person asked to cancel it while the bank refused, and never comes back to be signed', async ({ payment, cancel, status }) => {
        const { o1 } = await startRefused(payment, personCancels, cancel)

        expect(releases()).toEqual([])
        expect(o1).toMatchObject({ status, provider_status: payment.providerStatus })
      })

      it.each([
        { when: 'the bank does not say where it stands', payment: down, meanwhile: undefined },
        {
          when: 'nobody can tell whether someone has asked to cancel it',
          payment: RJCT,
          meanwhile: () => db.setTable('payment_order_events', (chain) => (chain.some(({ method }) => method === 'insert') ? { data: null } : { data: null, error: { message: 'connection lost' } })),
        },
      ])('stays with its payment when $when', async ({ payment, meanwhile }) => {
        const { o1, details } = await startRefused(payment, meanwhile)

        expect(releases()).toEqual([])
        expect(o1).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1' })
        expect(details).toMatchObject({ signing: { status: 'failed', orders: [{ id: 'o1', status: 'submitted' }] } })
      })
    })
  })

  it('lets every order of the signing go when the bank refuses to create one for good: nothing in the payments is wrong', async () => {
    const provider = fakeProvider({
      createPayment: vi
        .fn()
        .mockResolvedValueOnce({ providerPaymentId: 'pay-1', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] })
        .mockRejectedValueOnce(new PaymentProviderError('limit', 'DAILY_PAYMENT_LIMIT_EXCEEDED', false, 429)),
    })
    registerPaymentInitiationProvider(provider)
    const orders = ['o1', 'o2', 'o3'].map((id) => order(id))
    const signing = batch({ order_count: 3 })
    holdSigning(db, signing, orders)
    db.setTable('rpc:claim_payment_orders_for_signing', () => {
      for (const row of orders) Object.assign(row, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
      return { data: { ok: true, batch: { ...signing }, orders: orders.map((row) => ({ ...row })) } }
    })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2', 'o3'], method: 'qr', signer: SIGNER })

    expect(result).toEqual({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED', payment_order_id: 'o2' } })
    const reason = 'DAILY_PAYMENT_LIMIT_EXCEEDED'
    expect(releases()).toEqual([
      expect.objectContaining({ p_order_id: 'o2', p_provider_payment_id: null, p_reason: reason, p_error_code: reason }),
      expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_provider_status: 'CANC', p_reason: reason }),
      expect.objectContaining({ p_order_id: 'o3', p_provider_payment_id: null, p_reason: reason }),
    ])
    expect(orders.map((o) => o.status)).toEqual(['approved', 'approved', 'approved'])
  })

  it('lets the orders of a basket go for the code the bank refused it with for good', async () => {
    registerPaymentInitiationProvider(fakeProvider({ createSigningBasket: vi.fn().mockRejectedValue(new PaymentProviderError('rights', 'PSU_RIGHTS_MISSING', false, 403)) }))
    const orders = ['o1', 'o2'].map((id) => order(id))
    const signing = batch()
    holdSigning(db, signing, orders)
    db.setTable('rpc:claim_payment_orders_for_signing', () => {
      for (const row of orders) Object.assign(row, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
      return { data: { ok: true, batch: { ...signing }, orders: orders.map((row) => ({ ...row })) } }
    })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PSU_RIGHTS_MISSING' } })
    expect(releases().map((r) => [r.p_order_id, r.p_reason])).toEqual([['o1', 'PSU_RIGHTS_MISSING'], ['o2', 'PSU_RIGHTS_MISSING']])
  })

  it('undoes nothing when the start of BankID has an unknown outcome', async () => {
    const provider = fakeProvider({
      startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('timeout', 'TIMEOUT', false, null, true)),
    })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [{ data: [order('o1')] }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o1' }] }, { data: [waitingOrder('o1', 1)] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { outcome_unknown: true } })
    expect(provider.cancelPayment).not.toHaveBeenCalled()
    // Only when it began is kept, from before the bank was asked: a payment whose BankID may be open is not let go here (isReleasableUnsigned).
    const began = [{ signing_started_at: expect.any(String) }]
    expect(db.findCalls('payment_order_batches', 'update')).toEqual([began, began])
  })

  describe('the mark on a signing that a BankID may be open (signing_started_at)', () => {
    /** Payment o1 in batch-1, and the bank refusing to start its BankID; the mark as it stands while the bank is asked. */
    function refusedStart(marked: Partial<PaymentOrderBatchRow> = {}, meanwhile: (signing: PaymentOrderBatchRow) => void = () => {}) {
      const signing = batch({ signing_target: 'payment', order_count: 1, ...marked })
      const asked: Array<string | null> = []
      const startSigning = vi.fn().mockImplementation(async () => {
        asked.push(signing.signing_started_at)
        meanwhile(signing)
        throw new PaymentProviderError('busy', 'SERVICE_UNAVAILABLE', true, 503)
      })
      registerPaymentInitiationProvider(fakeProvider({ startSigning }))
      holdSigning(db, signing, [waitingOrder('o1', 1)], happened({ event_type: 'submitted' }))
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signing, orders: [waitingOrder('o1', 1)] } })
      return { signing, asked, startSigning }
    }
    const restart = () => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })

    it('is there before the bank is asked, and gone once it has refused', async () => {
      const { signing, asked } = refusedStart()

      expect(await restart()).toMatchObject({ ok: false })

      expect(asked).toEqual([expect.any(String)])
      expect(signing.signing_started_at).toBeNull()
    })

    it.each<[string, Partial<PaymentOrderBatchRow>]>([
      ['its first BankID', {}],
      ['one more', { signing_started_at: '2026-10-01T08:00:00.000Z' }],
    ])('says when the bank was asked for %s, not when it answered: a payment made in between was made after it', async (_which, marked) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const { signing, asked, startSigning } = refusedStart(marked)
        const answer = await fakeProvider().startSigning({} as never, {} as never, 'qr', null)
        startSigning.mockImplementation(async () => {
          asked.push(signing.signing_started_at)
          vi.setSystemTime(Date.now() + 3000)
          return answer
        })
        const askedAt = new Date().toISOString()

        expect(await restart()).toMatchObject({ ok: true })

        expect(asked).toEqual([marked.signing_started_at ?? askedAt])
        expect(signing).toMatchObject({ status: 'awaiting_signature', signing_started_at: askedAt })
      } finally {
        vi.useRealTimers()
      }
    })

    it('says when the bank had not answered, where it is not known if the BankID started: a refusal written while it was asked is of another start', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const { signing, startSigning } = refusedStart()
        startSigning.mockImplementation(async () => {
          vi.setSystemTime(Date.now() + 3000)
          throw new PaymentProviderError('timeout', 'TIMEOUT', false, null, true)
        })
        const gaveUpAt = new Date(Date.now() + 3000).toISOString()

        expect(await restart()).toMatchObject({ ok: false, details: { outcome_unknown: true } })

        expect(signing.signing_started_at).toBe(gaveUpAt)
      } finally {
        vi.useRealTimers()
      }
    })

    it('stays when it is of another start: an earlier one, or one made meanwhile', async () => {
      const theirs = '2026-10-01T08:00:00.000Z'
      const earlier = refusedStart({ signing_started_at: theirs })
      await restart()
      expect(earlier.asked).toEqual([theirs])
      expect(earlier.signing.signing_started_at).toBe(theirs)

      const meanwhile = refusedStart({}, (signing) => Object.assign(signing, { signing_started_at: theirs }))
      await restart()
      expect(meanwhile.signing.signing_started_at).toBe(theirs)
    })

    it('is never written over one made since the signing was read', async () => {
      const theirs = '2026-10-01T08:00:00.000Z'
      const { signing, startSigning } = refusedStart()
      const rows = rowsTable([signing])
      db.setTable('payment_order_batches', (chain) => {
        if (chain.some(({ method }) => method === 'update') && startSigning.mock.calls.length === 0) signing.signing_started_at = theirs
        return rows(chain)
      })

      await restart()

      expect(signing.signing_started_at).toBe(theirs)
    })

    it("stays when the bank's answer could not be read: it may have started one", async () => {
      const { signing } = refusedStart({}, () => {
        throw new TypeError('no challenge in the answer')
      })

      await restart()

      expect(signing.signing_started_at).toEqual(expect.any(String))
    })

    it.each(['created', 'failed'] as const)('says when a start whose answer was lost began, in a signing that is %s by then', async (status) => {
      const { signing } = refusedStart({}, (row) => {
        Object.assign(row, { status, signing_started_at: null })
        throw new PaymentProviderError('timeout', 'TIMEOUT', false, null, true)
      })

      expect(await restart()).toMatchObject({ ok: false, details: { outcome_unknown: true } })

      expect(signing).toMatchObject({ status, signing_started_at: expect.any(String) })
    })

    it('is reported when it cannot be taken back: the payments then wait longer than they need to', async () => {
      const { signing } = refusedStart()
      const rows = rowsTable([signing])
      const lost = { message: 'connection lost' }
      db.setTable('payment_order_batches', (chain) =>
        chain.some(({ method, args }) => method === 'update' && (args[0] as { signing_started_at?: unknown }).signing_started_at === null) ? { data: null, error: lost } : rows(chain),
      )

      expect(await restart()).toMatchObject({ ok: false })

      expect(ctx.log.error).toHaveBeenCalledWith('the mark of a BankID the bank refused to start could not be taken back', lost, { batchId: 'batch-1' })
    })

    it('is written first: the bank is not asked when it cannot be', async () => {
      const { signing, startSigning } = refusedStart()
      const rows = rowsTable([signing])
      db.setTable('payment_order_batches', (chain) => (chain.some(({ method }) => method === 'update') ? { data: null, error: { message: 'connection lost' } } : rows(chain)))

      await expect(restart()).rejects.toMatchObject({ message: 'connection lost' })

      expect(startSigning).not.toHaveBeenCalled()
    })
  })

  it('never starts BankID for an invoice paid another way since the claim', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('supplier_invoices', { data: [invoiceFor('o1', { status: 'paid', remaining_amount: 0 })] })
    db.setTable('payment_orders', [{ data: [order('o1')] }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o1' }] }, { data: [waitingOrder('o1', 1)] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE', details: { orders: ['o1'] } })
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('signs a skattekonto payment in one basket with a supplier payment: it has no invoice to check', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const tax = { purpose: 'skattekonto', supplier_invoice_id: null, payee_name: 'Skatteverket', payee_source: 'skatteverket', amount: 11000, reference: '1655446688087' } as const
    db.setTable('payment_orders', [
      { data: [order('o1'), order('t1', tax)] }, // preview
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 't1' }] },
      { data: [{ id: 't1' }] },
      { data: [waitingOrder('o1', 1), waitingOrder('t1', 2, tax)] }, // beginSca: still waiting
      { data: [{ id: 'o1' }, { id: 't1' }] },
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('t1', 2, { ...tax, status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: batch(), orders: [claimedOrder('o1'), claimedOrder('t1', tax)] } })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank', status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) },
      { data: batch({ status: 'awaiting_signature' }) },
    ])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 't1'], method: 'qr', signer: SIGNER })

    expect(result.ok).toBe(true)
    expect(provider.startSigning).toHaveBeenCalledTimes(1)
    const instructions = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1])
    expect(instructions[1]).toMatchObject({
      amount: 11000,
      payee: { type: 'bankgiro', bankgiro: '50501055', name: 'Skatteverket' },
      reference: { type: 'ocr', value: '1655446688087' },
    })
  })

  it('refuses without a signer personnummer and with orders that are not approved', async () => {
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('payment_orders', { data: [order('o1')] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: { ...SIGNER, personalNumber: null } })).toMatchObject({
      ok: false,
      code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED',
    })
    db.setTable('payment_orders', { data: [order('o1', { status: 'draft' })] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_WRONG_STATUS',
    })
  })

  it('maps the claim refusals to their own codes', async () => {
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('payment_orders', { data: [order('o1'), order('o2')] })
    db.setTable('rpc:claim_payment_orders_for_signing', [
      { data: { ok: false, code: 'mixed_currency' } },
      { data: { ok: false, code: 'ineligible', details: [{ id: 'o1', reason: 'not_payable' }] } },
      { data: { ok: false, code: 'invalid_payload' } },
    ])
    for (const code of ['PAYMENT_ORDERS_MIXED_CURRENCY', 'PAYMENT_ORDERS_INELIGIBLE', 'VALIDATION_ERROR']) {
      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code })
    }
  })

  it('is unavailable without a registered provider', async () => {
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE' })
  })

  it('tells its caller the signing the payments went into before the bank is asked for them, and goes on when the caller cannot take note of it', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1 })
    db.setTable('payment_orders', [
      { data: [order('o1')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1)] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', [{ data: single }, { data: { ...single, status: 'awaiting_signature', provider_authorisation_id: 'auth-1' } }])
    const onClaimed = vi.fn().mockRejectedValue(new Error('connection reset'))

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER, onClaimed })

    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', challenge: { qrData: 'bankid.qr.1' } } })
    expect(onClaimed.mock.calls).toEqual([['batch-1']])
    expect(onClaimed.mock.invocationCallOrder[0]).toBeLessThan((provider.createPayment as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
    expect(log.warn).toHaveBeenCalledWith('a claimed signing could not be noted by its caller', { batchId: 'batch-1', error: 'connection reset' })
  })

  describe('pressed again over payments that are being signed', () => {
    const open = batch({ status: 'awaiting_signature', provider_batch_id: 'basket-at-bank', provider_authorisation_id: 'auth-1', signing_method: 'qr', signer_user_id: USER })
    const inSigning = [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })]
    /** SIGNER's number, as the payments keep it (payment_batch_psus). */
    const OWN_NUMBER = SIGNER.personalNumber.replace(/\D/g, '')
    const pending = () =>
      fakeProvider({
        pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.2', qrImage: null, redirectUrl: null }, failureCode: null }),
      })
    const nothingStarted = (provider: ReturnType<typeof fakeProvider>) => {
      expect(db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')).toEqual([])
      expect(provider.createPayment).not.toHaveBeenCalled()
      expect(provider.startSigning).not.toHaveBeenCalled()
    }

    it("continues the person's own BankID, whose first answer may never have reached their screen, and starts nothing", async () => {
      const provider = pending()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_orders', { data: inSigning })
      db.setTable('payment_order_batches', { data: open })
      mock.storedBatchPsu.mockResolvedValue(OWN_NUMBER)

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', status: 'awaiting_signature', challenge: { qrData: 'bankid.qr.2' } } })
      expect((result as { data: object }).data).not.toHaveProperty('account_holder_signs')
      expect(provider.pollSigning).toHaveBeenCalledWith(expect.anything(), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'auth-1', 'qr')
      expect(mock.storedBatchPsu).toHaveBeenCalledWith('batch-1')
      nothingStarted(provider)
    })

    it("waits for the bank's page when it is signed there: the way to that page went with the first answer, and no BankID app has anything to approve", async () => {
      const atTheBank = { approach: 'redirect', autostartToken: null, qrData: null, qrImage: null, redirectUrl: null }
      registerPaymentInitiationProvider(fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: atTheBank, failureCode: null }) }))
      db.setTable('payment_orders', { data: inSigning })
      db.setTable('payment_order_batches', { data: { ...open, signing_method: 'redirect' } })
      mock.storedBatchPsu.mockResolvedValue(OWN_NUMBER)

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: true, data: { status: 'awaiting_signature', challenge: atTheBank } })
    })

    it('shows no BankID when an invoice was paid another way since, as a start would not have', async () => {
      const provider = pending()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_orders', { data: inSigning })
      db.setTable('payment_order_batches', { data: open })
      db.setTable('supplier_invoices', { data: [{ ...invoiceFor('o1'), status: 'paid', remaining_amount: 0 }, invoiceFor('o2')] })
      mock.storedBatchPsu.mockResolvedValue(OWN_NUMBER)

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })).toEqual({ ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE', details: { orders: ['o1'] } })
      nothingStarted(provider)
    })

    it.each([
      ["somebody else's signing", { ...open, signer_user_id: 'someone-else' }, inSigning, inSigning, SIGNER, OWN_NUMBER],
      ['a signing that holds more than what was asked for', open, inSigning, [...inSigning, waitingOrder('o3', 3, { status: 'awaiting_signature' })], SIGNER, OWN_NUMBER],
      ['payments that are in two signings', open, [inSigning[0]!, { ...inSigning[1]!, batch_id: 'batch-2' }], inSigning, SIGNER, OWN_NUMBER],
      ['a signing whose BankID has ended', { ...open, status: 'failed' as const }, inSigning, inSigning, SIGNER, OWN_NUMBER],
      ["the sender's own signing, from a payment signing link", open, inSigning, inSigning, { ...SIGNER, lookupOnFile: false }, OWN_NUMBER],
      // Its signing stands on this person, who sent the link. The BankID is the firmatecknare's.
      ["the firmatecknare's BankID, started on a payment signing link this person sent", open, inSigning, inSigning, SIGNER, '199001012385'],
      ['a BankID nobody knows whose it is, since its number was not kept', open, inSigning, inSigning, SIGNER, null],
    ])('refuses as changed for %s, and starts nothing', async (_, signing, asked, inIt, signer, kept) => {
      const provider = pending()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_orders', [{ data: asked }, { data: inIt }])
      db.setTable('payment_order_batches', { data: signing })
      mock.storedBatchPsu.mockResolvedValue(kept)

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer })).toEqual({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
      expect(provider.pollSigning).not.toHaveBeenCalled()
      nothingStarted(provider)
    })
  })
})

describe('a refused start says where it left the payments (crm#1357)', () => {
  const single = () => batch({ signing_target: 'payment', order_count: 1, total_amount: 737.5 })
  const timedOut = () => new PaymentProviderError('The answer was lost', 'CONNECTOR_PAYMENTS_OUTCOME_UNKNOWN', false, 502, true)

  it("carries the signing when the bank's create timed out: the order is held, and the same start could only be refused again", async () => {
    // Seen 2026-10-21: one payment signed from a phone; the bank did not answer the create within Connect's 20 s.
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(timedOut()) })
    registerPaymentInitiationProvider(provider)
    const held = claimedOrder('o1', { outcome_unknown_at: '2026-10-21T04:35:46Z', provider_error_code: 'CONNECTOR_PAYMENTS_OUTCOME_UNKNOWN' })
    db.setTable('payment_orders', [
      { data: [order('o1')] }, // preview
      { data: [{ id: 'o1' }] }, // create started
      { data: [{ id: 'o1' }] }, // held as outcome unknown
      { data: [held] }, // stopSigning, then the refused signing read back
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single(), orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', [{ data: single() }, { data: { ...single(), status: 'failed' } }])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_OUTCOME_UNKNOWN',
      details: {
        payment_order_id: 'o1',
        signing: {
          batch_id: 'batch-1',
          status: 'failed',
          challenge: null,
          failure_code: 'CONNECTOR_PAYMENTS_OUTCOME_UNKNOWN',
          orders: [{ id: 'o1', status: 'submitted', outcome_unknown: true }],
          // Nobody knows that the bank refused it.
          refused_payments: [],
        },
      },
    })
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('carries the signing still waiting at the bank when BankID did not start, so it is signed again, not started anew', async () => {
    const provider = fakeProvider({
      startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'CONNECTOR_PAYMENTS_PROVIDER_FAILED', true, 503)),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [{ data: [order('o1')] }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o1' }] }, { data: [waitingOrder('o1', 1)] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single(), orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single() })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      details: {
        provider_code: 'CONNECTOR_PAYMENTS_PROVIDER_FAILED',
        signing: { batch_id: 'batch-1', status: 'created', failure_code: 'CONNECTOR_PAYMENTS_PROVIDER_FAILED', orders: [{ id: 'o1', status: 'submitted', outcome_unknown: false }] },
      },
    })
    expect(provider.cancelPayment).not.toHaveBeenCalled()
  })

  it('carries nothing when every order went back to approved: the same start may be tried again', async () => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    registerPaymentInitiationProvider(provider)
    // A released order leaves the signing: reading it back finds none.
    db.setTable('payment_orders', [{ data: [order('o1')] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single(), orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', [{ data: single() }, { data: { ...single(), status: 'failed' } }])

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    if (result.ok) throw new Error('unexpected')
    expect(result.details).not.toHaveProperty('signing')
    expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_reason: 'CREATE_NOT_SENT' })])
  })

  it('carries nothing when the signing cannot be read back: the refusal stands as it was', async () => {
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(timedOut()) })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [claimedOrder('o1', { outcome_unknown_at: '2026-10-21T04:35:46Z' })] }, // stopSigning
      { error: { message: 'connection reset' } }, // the refused signing read back
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single(), orders: [claimedOrder('o1')] } })
    db.setTable('payment_order_batches', { data: single() })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_OUTCOME_UNKNOWN', details: { payment_order_id: 'o1' } })
    if (result.ok) throw new Error('unexpected')
    expect(result.details).not.toHaveProperty('signing')
    expect(log.warn).toHaveBeenCalledWith('refused signing could not be read back', expect.objectContaining({ batchId: 'batch-1' }))
  })
})

describe('an invoice whose payment the books already hold', () => {
  it('is refused before anything moves or reaches the bank, naming the invoice, and stays approved', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', { data: [order('o1'), order('o2')] })
    db.setTable('journal_entries', { data: [{ id: 'je-1', source_id: 'inv-o2', source_type: 'supplier_invoice_paid', voucher_series: 'A', voucher_number: 7 }] })
    db.setTable('supplier_invoice_payments', { data: [] })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

    expect(result).toEqual({
      ok: false,
      code: 'PAYMENT_ORDERS_INELIGIBLE',
      details: { skipped: [{ supplier_invoice_id: 'inv-o2', reason: 'payment_already_booked' }] },
    })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(orderPatches()).toEqual([])
  })
})

describe('a payment day further ahead than the bank takes', () => {
  it('is refused before anything moves or reaches the bank, naming the orders, and stays approved', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', { data: [order('o1', { requested_execution_date: '2027-12-10' }), order('o2', { requested_execution_date: '2028-01-14' })] })
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: false, code: 'not_approved' } })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER, today: '2026-12-17' })

    expect(result).toEqual({
      ok: false,
      code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
      details: { execution_date: '2028-01-14', latest_execution_date: '2027-12-17', payment_order_ids: ['o2'] },
      messageSv: expect.stringContaining('efter 2027-12-17 kan inte signeras än'),
      messageEn: expect.stringContaining('after 2027-12-17 cannot be signed yet'),
    })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(orderPatches()).toEqual([])
  })
})

describe('the monthly cap on bank payments', () => {
  const start = () => startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })
  const restart = () => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })

  it.each([
    ['under the cap', 5],
    ['landing exactly on the cap', 8],
  ])('starts a signing %s', async (_name, others) => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    mock.readMonth.mockResolvedValue(month(others))
    db.setTable('payment_orders', { data: [order('o1'), order('o2')] })
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: false, code: 'not_approved' } })

    // Past the cap: the claim was reached (and refused by the fixture).
    expect(await start()).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
    expect(db.supabase.rpc).toHaveBeenCalledWith('claim_payment_orders_for_signing', expect.anything())
    expect(mock.readMonth).toHaveBeenCalledWith(db.supabase, COMPANY, expect.stringMatching(/^\d{4}-\d{2}$/))
  })

  it('refuses a signing over the cap before anything moves or reaches the bank', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    mock.readMonth.mockResolvedValue(month(9))
    db.setTable('payment_orders', { data: [order('o1', { requested_execution_date: '2026-10-11' }), order('o2')] })

    const result = await start()

    expect(result).toEqual({
      ok: false,
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { period: '2026-10', used: 9, included: 10, cap: 10, extra_offered: false, billed: false, unit_price_ore: 200, remaining: 1, requested: 2 },
      messageSv: 'Ni har använt 9 av 10 betalningar som ingår i oktober. Välj högst 1 betalning, eller begär fler under Inställningar, Källor, Betalningar via banken.',
    })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.getBankCapabilities).not.toHaveBeenCalled()
    expect(provider.createPayment).not.toHaveBeenCalled()
    // Not even the re-attest of a weekend date ran.
    expect(orderPatches()).toEqual([])
  })

  it('follows a raised allowance', async () => {
    registerPaymentInitiationProvider(fakeProvider())
    mock.readMonth.mockResolvedValue(month(30, [], 40))
    db.setTable('payment_orders', { data: [order('o1'), order('o2')] })
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: false, code: 'not_approved' } })
    expect(await start()).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
  })

  it.each([
    ['under the cap', 3],
    ['landing exactly on the cap', 8],
  ])('signs again what waits at the bank %s, counting the waiting payments once', async (_name, others) => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const same = batch({ provider_batch_id: 'basket-old' })
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    // o1 and o2 reached the bank this month: they are in the month's count already.
    mock.readMonth.mockResolvedValue(month(others, ['o1', 'o2']))
    db.setTable('payment_order_batches', { data: same })
    db.setTable('payment_orders', { data: both })
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: false, code: 'ineligible', details: [{ id: 'o2', reason: 'not_payable' }] } })

    // Past the cap: the rebatch was reached (and refused by the fixture).
    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE' })
    expect(db.supabase.rpc).toHaveBeenCalledWith('rebatch_payment_orders_for_signing', expect.anything())
  })

  it('refuses to sign again when the month is already past the cap, before the bank is asked anything', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const same = batch({ provider_batch_id: 'basket-old' })
    mock.readMonth.mockResolvedValue(month(9, ['o1', 'o2']))
    db.setTable('payment_order_batches', { data: same })
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] })

    expect(await restart()).toMatchObject({
      ok: false,
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { period: '2026-10', used: 9, included: 10, remaining: 1, requested: 2 },
    })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.getBankCapabilities).not.toHaveBeenCalled()
    expect(provider.getPaymentState).not.toHaveBeenCalled()
    expect(provider.startSigning).not.toHaveBeenCalled()
  })
})

describe('restartPaymentSigning', () => {
  const onClaimed = vi.fn().mockResolvedValue(undefined)
  const restart = () => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER, onClaimed })
  beforeEach(() => onClaimed.mockClear())

  it('starts the same signing again through the database, which re-checks every invoice under lock', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const same = batch({ provider_batch_id: 'basket-old' })
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
    db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

    const result = await restart()

    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1' } })
    expect(db.supabase.rpc).toHaveBeenCalledWith('rebatch_payment_orders_for_signing', { p_company_id: COMPANY, p_batch_id: 'batch-1', p_user_id: USER })
    expect(provider.createSigningBasket).not.toHaveBeenCalled()
    expect(provider.startSigning).toHaveBeenCalledWith(expect.anything(), { kind: 'basket', providerBasketId: 'basket-old' }, 'qr', null)
  })

  it('never signs the same signing again for an invoice paid meanwhile', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const same = batch({ provider_batch_id: 'basket-old' })
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    db.setTable('payment_order_batches', { data: same })
    db.setTable('payment_orders', { data: both })
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: false, code: 'ineligible', details: [{ id: 'o2', reason: 'not_payable' }] } })

    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE' })
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('signs the payments still waiting in a new signing when an order dropped out, without new payments', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const next = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 })
    const old = [waitingOrder('o1', 1), claimedOrder('o2', { status: 'cancelled', provider_payment_id: 'pay-2' })]
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-old' }) },
      { data: batch({ provider_batch_id: 'basket-old' }) },
      { data: next },
      { data: { ...next, status: 'awaiting_signature', provider_authorisation_id: 'auth-1' } },
      { data: next },
    ])
    db.setTable('payment_orders', [
      { data: old },
      { data: old },
      { data: [waitingOrder('o1', 1, { batch_id: 'batch-2' })] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1, { batch_id: 'batch-2', status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: false, batch: next, orders: [waitingOrder('o1', 1, { batch_id: 'batch-2' })] } })

    const result = await restart()

    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-2' } })
    expect(provider.startSigning).toHaveBeenCalledWith(expect.anything(), { kind: 'payment', providerPaymentId: 'pay-1', product: 'swedish-giro' }, 'qr', null)
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(provider.createSigningBasket).not.toHaveBeenCalled()
    // The caller hears of the new signing before its BankID starts.
    expect(onClaimed.mock.calls).toEqual([['batch-2']])
    expect(onClaimed.mock.invocationCallOrder[0]).toBeLessThan((provider.startSigning as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
  })

  it('sends the kept PSU-ID on the restart\'s reads and BankID, and keeps it for a new signing over the same payments', async () => {
    mock.storedBatchPsu.mockResolvedValue(KEPT_PSU)
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const next = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 })
    const old = [waitingOrder('o1', 1), claimedOrder('o2', { status: 'cancelled', provider_payment_id: 'pay-2' })]
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-old' }) },
      { data: batch({ provider_batch_id: 'basket-old' }) },
      { data: next },
      { data: { ...next, status: 'awaiting_signature', provider_authorisation_id: 'auth-1' } },
      { data: next },
    ])
    db.setTable('payment_orders', [
      { data: old },
      { data: old },
      { data: [waitingOrder('o1', 1, { batch_id: 'batch-2' })] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1, { batch_id: 'batch-2', status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: false, batch: next, orders: [waitingOrder('o1', 1, { batch_id: 'batch-2' })] } })

    // The person typed another number: the payments were created with the kept one, which goes.
    const result = await restart()

    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-2' } })
    expect(mock.storedBatchPsu).toHaveBeenCalledWith('batch-1')
    expect(provider.getPaymentState).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: KEPT_PSU, psuIpAddress: '203.0.113.10' }), 'pay-1', 'swedish-giro')
    expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: KEPT_PSU }), expect.anything(), 'qr', null)
    expect(mock.rememberBatchPsu).toHaveBeenCalledWith({ batchId: 'batch-2', companyId: COMPANY, personalNumber: KEPT_PSU, ipAddress: '203.0.113.10' })
  })

  it('keeps the restarting person\'s IP address for the same signing too, so the status sync can read its payments', async () => {
    // A signing started before the address was kept has none: SEB and
    // Länsförsäkringar refuse the sync's status reads without one.
    mock.storedBatchPsu.mockResolvedValue(KEPT_PSU)
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const same = batch({ provider_batch_id: 'basket-old' })
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
    db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

    const result = await restart()

    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1' } })
    expect(mock.rememberBatchPsu).toHaveBeenCalledWith({ batchId: 'batch-1', companyId: COMPANY, personalNumber: KEPT_PSU, ipAddress: '203.0.113.10' })
    expect(mock.rememberBatchPsu.mock.invocationCallOrder[0]).toBeLessThan((provider.startSigning as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
  })

  it('keeps nothing for a restart whose payments have no kept PSU-ID: the number typed is not the one they were created with', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const same = batch({ provider_batch_id: 'basket-old' })
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
    db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

    expect(await restart()).toMatchObject({ ok: true })
    expect(mock.rememberBatchPsu).not.toHaveBeenCalled()
  })

  it('signs nothing while a create of the signing has not ended', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: batch() })
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1), claimedOrder('o2', { create_started_at: '2026-09-30T08:00:30Z' })] })

    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.getPaymentState).not.toHaveBeenCalled()
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('signs nothing while the start that made the payments may still be making their basket, and signs them once it no longer can', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    const claimedAgo = (ms: number) => batch({ created_at: new Date(Date.now() - ms).toISOString() })
    db.setTable('payment_orders', { data: both })
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: false, code: 'nothing_to_sign' } })

    db.setTable('payment_order_batches', { data: claimedAgo(20_000) })
    expect(await restart()).toEqual({ ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' })
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.getPaymentState).not.toHaveBeenCalled()

    // That start died at the basket: the payments are signed in a signing of their own.
    db.setTable('payment_order_batches', { data: claimedAgo(6 * 60_000) })
    await restart()
    expect(db.supabase.rpc).toHaveBeenCalledWith('rebatch_payment_orders_for_signing', expect.objectContaining({ p_batch_id: 'batch-1' }))
  })

  it.each([
    ['one payment, which is signed without a basket', { signing_target: 'payment' as const, order_count: 1 }, [waitingOrder('o1', 1)]],
    ['a signing that has ended', { status: 'failed' as const }, [waitingOrder('o1', 1), waitingOrder('o2', 2)]],
    ['payments whose basket is made', { provider_batch_id: 'basket-old' }, [waitingOrder('o1', 1), waitingOrder('o2', 2)]],
  ])('waits for no basket before %s is signed again', async (_, signing, orders) => {
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('payment_orders', { data: orders })
    db.setTable('payment_order_batches', { data: batch({ ...signing, created_at: new Date(Date.now() - 20_000).toISOString() }) })
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: false, code: 'nothing_to_sign' } })

    await restart()

    expect(db.supabase.rpc).toHaveBeenCalledWith('rebatch_payment_orders_for_signing', expect.objectContaining({ p_batch_id: 'batch-1' }))
  })

  it('reads each payment first: the bank cancelled one (it lets go), executed another (it moves on)', async () => {
    const provider = fakeProvider({
      getPaymentState: vi
        .fn()
        .mockResolvedValueOnce({ providerStatus: 'CANC', status: 'cancelled', messages: [] })
        .mockResolvedValueOnce({ providerStatus: 'ACSC', status: 'executed', messages: [] }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: batch({ provider_batch_id: 'basket-old' }) })
    db.setTable('payment_orders', [
      { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] },
      { data: [{ id: 'o2' }] }, // o2 -> executed
      { data: [] }, // nothing waits any more
    ])

    const result = await restart()

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' })
    expect(releases()).toEqual([
      expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_provider_status: 'CANC', p_reason: 'BANK_REPORTS_CANCELLED' }),
    ])
    expect(orderPatches()).toContainEqual(expect.objectContaining({ status: 'executed', provider_status: 'ACSC' }))
    expect(db.findCalls('rpc:rebatch_payment_orders_for_signing', 'rpc')).toEqual([])
  })

  it.each([
    { closed: 'on the cancel a person had asked for', before: [SENT, ...CANCEL_ASKED], state: { messages: [] }, reason: null },
    { closed: 'for what is in it', before: [SENT], state: { messages: ['RAW', 'CREDITOR_ACCOUNT_INVALID'], refusalCode: 'CREDITOR_ACCOUNT_INVALID' }, reason: 'CREDITOR_ACCOUNT_INVALID' },
  ])('ends a payment the bank closed $closed, as the status sync does: it does not come back to be signed', async ({ before, state, reason }) => {
    registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'CANC', status: 'cancelled', ...state }) }))
    const o1 = waitingOrder('o1', 1)
    holdSigning(db, batch({ signing_target: 'payment', order_count: 1 }), [o1])
    happened(...before)

    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' })

    expect(releases()).toEqual([])
    expect(o1).toMatchObject({ status: 'cancelled', provider_status: 'CANC', provider_error_code: reason })
  })

  describe('of the same signing', () => {
    const same = () => batch({ signing_target: 'payment', order_count: 1 })

    it('puts in the history of each payment that it is signed again, before its BankID is started', async () => {
      const atStart: unknown[] = []
      const { startSigning } = fakeProvider()
      registerPaymentInitiationProvider(
        fakeProvider({
          startSigning: vi.fn().mockImplementation((...args: Parameters<typeof startSigning>) => {
            atStart.push(...events())
            return startSigning(...args)
          }),
        }),
      )
      const orders = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
      const signing = batch({ provider_batch_id: 'basket-old' })
      holdSigning(db, signing, orders)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: orders.map((o) => ({ ...o })) } })

      expect(await restart()).toMatchObject({ ok: true })

      expect(atStart).toEqual(['o1', 'o2'].map((id) => expect.objectContaining({ payment_order_id: id, batch_id: 'batch-1', event_type: 'rebatched', actor_user_id: USER })))
    })

    it('goes back to be signed when the bank refuses it for the day\'s limit, though its cancel had been asked for before that', async () => {
      registerPaymentInitiationProvider(
        fakeProvider({
          startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('limit', 'DAILY_PAYMENT_LIMIT_EXCEEDED', false, 429)),
          cancelPayment: vi.fn().mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'RJCT' }),
        }),
      )
      const o1 = waitingOrder('o1', 1)
      holdSigning(db, same(), [o1])
      happened(SENT, ...CANCEL_ASKED)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same(), orders: [{ ...o1 }] } })

      expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED' } })

      expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_reason: 'DAILY_PAYMENT_LIMIT_EXCEEDED' })])
      expect(o1.status).toBe('approved')
    })

    it('makes a payment abroad anew under a new quote, though its cancel had been asked for before that', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      const o1 = waitingOrder('o1', 1, { currency: 'EUR', payee_type: 'iban', payee_bankgiro: null, payee_iban: 'DE89370400440532013000', fx_quoted_at: new Date(Date.now() - 2 * 3_600_000).toISOString() })
      holdSigning(db, same(), [o1])
      happened(SENT, ...CANCEL_ASKED)
      db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: false, code: 'wrong_status' } })

      await restart()

      expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_reason: 'SIGNING_EXPIRED' })])
    })
  })

  describe('refused for good by the bank', () => {
    const limit = new PaymentProviderError('limit', 'DAILY_PAYMENT_LIMIT_EXCEEDED', false, 429)
    const ENDED = { outcome: 'needs_authorisation', providerStatus: 'RJCT' }
    const NOT_CONFIRMED = { outcome: 'not_cancelled', providerStatus: null }
    const down = new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)

    // The screen says that the payments wait to be signed again unless the answer carries a signing that still holds some.
    it.each(
      [
        { refused: 'the start', same: true },
        { refused: 'the basket of a new signing', same: false },
      ].flatMap((refusal) => [
        { ...refusal, cancel: ENDED, bank: 'answers', held: false },
        { ...refusal, cancel: NOT_CONFIRMED, bank: 'holds them unsigned', held: false },
        { ...refusal, cancel: NOT_CONFIRMED, bank: 'does not answer', held: true },
      ]),
    )('$refused: says which payments are still in the signing (cancel $cancel.outcome, and the bank $bank)', async ({ same, cancel, held }) => {
      let refused = false
      const refuse = vi.fn().mockImplementation(async () => {
        refused = true
        throw limit
      })
      registerPaymentInitiationProvider(
        fakeProvider({
          ...(same ? { startSigning: refuse } : { createSigningBasket: refuse }),
          cancelPayment: vi.fn().mockResolvedValue(cancel),
          getPaymentState: vi.fn().mockImplementation(async () => {
            if (refused && held) throw down
            return { providerStatus: 'RCVD', status: 'submitted', messages: [] }
          }),
        }),
      )
      const old = batch({ provider_batch_id: 'basket-old' })
      const next = same ? old : batch({ id: 'batch-2' })
      const orders = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
      holdSigning(db, next, orders)
      db.setTable('payment_order_batches', rowsTable(same ? [old] : [old, next]))
      db.setTable('rpc:rebatch_payment_orders_for_signing', () => {
        for (const row of orders) row.batch_id = next.id
        return { data: { ok: true, same, batch: { ...next }, orders: orders.map((row) => ({ ...row })) } }
      })

      const result = await restart()

      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED' } })
      if (result.ok) throw new Error('unexpected')
      if (held) {
        expect(result.details).toMatchObject({ signing: { batch_id: next.id, status: 'failed', orders: [{ id: 'o1', status: 'submitted' }, { id: 'o2', status: 'submitted' }] } })
      } else {
        expect(orders.map((o) => o.status)).toEqual(['approved', 'approved'])
        expect(result.details).not.toHaveProperty('signing')
      }
    })

    it('says so of a payment made anew after an expired BankID too', async () => {
      registerPaymentInitiationProvider(
        fakeProvider({
          startSigning: vi.fn().mockRejectedValueOnce(new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)).mockRejectedValue(limit),
          cancelPayment: vi.fn().mockResolvedValueOnce({ outcome: 'cancelled', providerStatus: 'CANC' }).mockResolvedValue(NOT_CONFIRMED),
          getPaymentState: vi.fn().mockResolvedValueOnce({ providerStatus: 'RCVD', status: 'submitted', messages: [] }).mockRejectedValue(down),
          createPayment: vi.fn().mockResolvedValue({ providerPaymentId: 'pay-2', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }),
        }),
      )
      const expired = batch({ signing_target: 'payment', order_count: 1, provider_authorisation_id: 'auth-old' })
      const next = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 })
      const orders = [waitingOrder('o1', 1)]
      holdSigning(db, expired, orders, happened())
      db.setTable('payment_order_batches', rowsTable([expired, next]))
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...expired }, orders: [{ ...orders[0]! }] } })
      db.setTable('rpc:claim_payment_orders_for_signing', () => {
        Object.assign(orders[0]!, { status: 'submitted', batch_id: next.id, provider: 'open_payments' })
        return { data: { ok: true, batch: { ...next }, orders: [{ ...orders[0]! }] } }
      })

      expect(await restart()).toMatchObject({
        ok: false,
        code: 'PAYMENT_PROVIDER_REFUSED',
        details: { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED', signing: { batch_id: 'batch-2', status: 'failed', orders: [{ id: 'o1', status: 'submitted' }] } },
      })
      expect(orders[0]).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-2' })
    })

    it('names the payment it was for when one made anew after an expired BankID is refused', async () => {
      registerPaymentInitiationProvider(
        fakeProvider({
          startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)),
          createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('ocr', 'OCR_REF_REQUIRED', false, 400)),
        }),
      )
      const expired = batch({ provider_authorisation_id: 'auth-old', provider_batch_id: 'basket-old' })
      const next = batch({ id: 'batch-2' })
      const orders = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
      holdSigning(db, expired, orders, happened())
      db.setTable('payment_order_batches', rowsTable([expired, next]))
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...expired }, orders: orders.map((row) => ({ ...row })) } })
      db.setTable('rpc:claim_payment_orders_for_signing', () => {
        for (const row of orders) Object.assign(row, { status: 'submitted', batch_id: next.id, provider: 'open_payments' })
        return { data: { ok: true, batch: { ...next }, orders: orders.map((row) => ({ ...row })) } }
      })

      expect(await restart()).toMatchObject({
        ok: false,
        details: { signing: { batch_id: 'batch-2', status: 'failed', refused_payments: [{ id: 'o1' }], sign_anew: ['o2'] } },
      })
      expect(orders.map((row) => row.status)).toEqual(['failed', 'approved'])
    })

    it.each(['getBankCapabilities', 'getPaymentState'] as const)('says that the payments are still in the signing when the bank refuses what is asked before it is started (%s)', async (read) => {
      registerPaymentInitiationProvider(fakeProvider({ [read]: vi.fn().mockRejectedValue(new PaymentProviderError('kyc', 'KYC_INVALID', false, 403)) }))
      holdSigning(db, batch({ signing_target: 'payment', order_count: 1 }), [waitingOrder('o1', 1)])

      expect(await restart()).toMatchObject({
        ok: false,
        code: 'PAYMENT_PROVIDER_REFUSED',
        details: { provider_code: 'KYC_INVALID', signing: { batch_id: 'batch-1', status: 'created', orders: [{ id: 'o1', status: 'submitted' }] } },
      })
      expect(releases()).toEqual([])
    })

    describe('with a payment it kept, which the bank then reports that it ended', () => {
      const orders = [waitingOrder('o1', 1)]
      beforeEach(() => {
        orders[0] = waitingOrder('o1', 1)
        registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'RJCT', status: 'rejected', messages: [] }) }))
        holdSigning(db, batch({ signing_target: 'payment', order_count: 1, status: 'failed' }), orders)
        happened({ event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', provider_payment_id: 'pay-1', reason: 'DAILY_PAYMENT_LIMIT_EXCEEDED' } })
      })

      it('lets the order go, to be signed again', async () => {
        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' })
        expect(releases()).toEqual([
          expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_provider_status: 'RJCT', p_reason: 'DAILY_PAYMENT_LIMIT_EXCEEDED' }),
        ])
        expect(orders[0]!.status).toBe('approved')
      })

      it('signs nothing when that cannot be written', async () => {
        db.setTable('rpc:release_payment_order', { data: null, error: { message: 'connection lost' } })

        await expect(restart()).rejects.toThrow()
        expect(db.findCalls('rpc:rebatch_payment_orders_for_signing', 'rpc')).toEqual([])
        expect(orders[0]!.status).toBe('submitted')
      })
    })
  })

  it('holds the signing when a payment status cannot be read', async () => {
    const provider = fakeProvider({ getPaymentState: vi.fn().mockRejectedValue(new PaymentProviderError('timeout', 'TIMEOUT', false, null, true)) })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: batch({ provider_batch_id: 'basket-old' }) })
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] })

    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { payment_order_id: 'o1' } })
    expect(releases()).toEqual([])
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it("tells the bank which sparbank and which account context the paying account's connection has", async () => {
    const provider = fakeProvider({ getPaymentState: vi.fn().mockRejectedValue(new PaymentProviderError('timeout', 'TIMEOUT', false, null, true)) })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: batch({ provider_batch_id: 'basket-old' }) })
    const sparbank = { ...waitingOrder('o1', 1).debtor_snapshot, bic: 'SWEDSESS', bank_name: 'Sparbanken Skåne', affiliated_aspsp_id: '08999', psu_type: 'personal' }
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1, { debtor_snapshot: sparbank })] })

    await restart()

    expect(provider.getPaymentState).toHaveBeenCalledWith(
      expect.objectContaining({ debtorBic: 'SWEDSESS', affiliatedAspspId: '08999', accountContext: 'private' }),
      'pay-1',
      'swedish-giro',
    )
  })

  it('cancels at the bank a waiting payment whose invoice no longer needs paying, and signs the rest', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('supplier_invoices', { data: [invoiceFor('o1'), invoiceFor('o2', { status: 'paid', remaining_amount: 0 })] })
    db.setTable('rpc:release_payment_order', { data: { ok: true, status: 'cancelled' } })
    const next = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-old' }) },
      { data: batch({ provider_batch_id: 'basket-old' }) },
      { data: next },
      { data: { ...next, status: 'awaiting_signature', provider_authorisation_id: 'auth-1' } },
      { data: next },
    ])
    db.setTable('payment_orders', [
      { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] },
      { data: { id: 'o2' } }, // o2 still waits with its payment
      { data: [waitingOrder('o1', 1)] },
      { data: [waitingOrder('o1', 1, { batch_id: 'batch-2' })] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1, { batch_id: 'batch-2', status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: false, batch: next, orders: [waitingOrder('o1', 1, { batch_id: 'batch-2' })] } })

    const result = await restart()

    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-2' } })
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-2', 'swedish-giro')
    expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o2', p_provider_payment_id: 'pay-2', p_reason: 'INVOICE_CLOSED' })])
    expect(provider.startSigning).toHaveBeenCalledWith(expect.anything(), { kind: 'payment', providerPaymentId: 'pay-1', product: 'swedish-giro' }, 'qr', null)
  })

  describe('for more than the bank takes with a BankID in our screen', () => {
    const start = () => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER, returnOrigin: 'https://app.accounted.se' })
    /** Payments of two million each, waiting at the bank in one signing with the way it kept. */
    const held = (signing_method: PaymentOrderBatchRow['signing_method'], count = 2) => {
      const signing = batch({ provider_batch_id: 'basket-old', order_count: count, signing_method })
      const orders = Array.from({ length: count }, (_, i) => waitingOrder(`o${i + 1}`, i + 1, { amount: 2_000_000 }))
      holdSigning(db, signing, orders)
      db.setTable('supplier_invoices', { data: orders.map((o) => invoiceFor(o.id, { remaining_amount: 2_000_000 })) })
      return { signing, orders }
    }
    /** What the database does with the payments left: a new signing, batch-2, that takes the way along. */
    const move = ({ signing, orders }: ReturnType<typeof held>) => {
      const left = orders.slice(0, -1)
      Object.assign(signing, { id: 'batch-2', signing_target: left.length > 1 ? 'basket' : 'payment', order_count: left.length, provider_batch_id: null })
      for (const o of left) o.batch_id = 'batch-2'
      return { ok: true, same: false, batch: { ...signing }, orders: left }
    }
    /** The bank has ended the last payment: the others move. */
    const lastLeaves = (before: ReturnType<typeof held>) => {
      const { orders } = before
      const provider = fakeProvider({
        getPaymentState: vi.fn().mockImplementation(async (_party, id) => (id === `pay-${orders.length}` ? { providerStatus: 'CANC', status: 'cancelled', messages: [] } : { providerStatus: 'RCVD', status: 'submitted', messages: [] })),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: move(before) }))
      return provider
    }

    it("signs on the bank's own page what was made for it, and says so on every poll", async () => {
      const provider = fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: null, failureCode: null }) })
      registerPaymentInitiationProvider(provider)
      const { signing, orders } = held('redirect')
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signing, orders } })

      expect(await start()).toMatchObject({ ok: true, data: { bankid_limit: 3_000_000 } })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything(), 'redirect', {
        returnUrl: 'https://app.accounted.se/payments?signing=batch-1',
        returnState: 'batch-1',
      })
      expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { status: 'awaiting_signature', bankid_limit: 3_000_000 } })
    })

    it.each([null, 'qr' as const])('signs with a BankID here what was made for one, also a signing from before the way was kept (%s)', async (kept) => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      const { signing, orders } = held(kept)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signing, orders } })

      expect(await start()).toMatchObject({ ok: true })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.not.objectContaining({ redirectPreferred: true }), expect.anything(), 'qr', null)
    })

    it('signs there also when what is left is no more than that: its payments were made for it', async () => {
      const provider = lastLeaves(held('redirect'))

      expect(await start()).toMatchObject({ ok: true, data: { batch_id: 'batch-2', bankid_limit: null } })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), { kind: 'payment', providerPaymentId: 'pay-1', product: 'swedish-giro' }, 'redirect', {
        returnUrl: 'https://app.accounted.se/payments?signing=batch-2',
        returnState: 'batch-2',
      })
    })

    it('signs there too when the answer to that move never came, and the next press finds the new signing', async () => {
      const before = held('redirect')
      const provider = lastLeaves(before)
      db.setTable('rpc:rebatch_payment_orders_for_signing', () => {
        move(before)
        return { error: { message: 'connection reset' } }
      })
      await expect(start()).rejects.toBeTruthy()
      expect(provider.startSigning).not.toHaveBeenCalled()

      const left = before.orders.slice(0, 1)
      holdSigning(db, before.signing, left)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: before.signing, orders: left } })
      expect(await restartPaymentSigning(ctx, { batchId: 'batch-2', method: 'qr', signer: SIGNER, returnOrigin: 'https://app.accounted.se' })).toMatchObject({ ok: true })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything(), 'redirect', expect.anything())
    })
  })

  describe('from a payment signing link, whose page shows all of its payments and their total', () => {
    const fromLink = () => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER, onClaimed, linkOrderIds: ['o2', 'o1'] })
    const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    const basket = (overrides: Parameters<typeof batch>[0] = {}) => batch({ provider_batch_id: 'basket-old', ...overrides })
    const changed = { ok: false, code: 'PAYMENT_SIGNING_LINK_ORDERS_CHANGED' }

    it('signs them all while the bank holds them all', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', [{ data: basket() }, { data: basket() }, { data: basket() }, { data: basket({ status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) }])
      db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: basket(), orders: both } })

      expect(await fromLink()).toMatchObject({ ok: true, data: { batch_id: 'batch-1', status: 'awaiting_signature' } })
      expect(provider.startSigning).toHaveBeenCalledTimes(1)
    })

    it.each([
      [
        'the bank has let one of them go',
        fakeProvider({ getPaymentState: vi.fn().mockResolvedValueOnce({ providerStatus: 'RCVD', status: 'submitted', messages: [] }).mockResolvedValueOnce({ providerStatus: 'CANC', status: 'cancelled', messages: [] }) }),
        invoiceFor('o2'),
        [{ data: both }, { data: [both[0]] }],
      ],
      ['the invoice of one was paid another way', fakeProvider(), invoiceFor('o2', { status: 'paid', remaining_amount: 0 }), [{ data: both }, { data: { id: 'o2' } }, { data: [both[0]] }]],
    ])('signs none of them when %s', async (_, provider, invoice, orders) => {
      registerPaymentInitiationProvider(provider)
      db.setTable('supplier_invoices', { data: [invoiceFor('o1'), invoice] })
      db.setTable('payment_order_batches', { data: basket() })
      db.setTable('payment_orders', orders)

      expect(await fromLink()).toEqual(changed)
      expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o2' })])
      expect(db.findCalls('rpc:rebatch_payment_orders_for_signing', 'rpc')).toEqual([])
      expect(provider.startSigning).not.toHaveBeenCalled()
      expect(onClaimed).not.toHaveBeenCalled()
    })

    it('signs none of them when one had left before the press, or leaves between the reads and the move', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', { data: basket() })
      db.setTable('payment_orders', { data: [both[0]] })
      expect(await fromLink()).toEqual(changed)
      expect(db.findCalls('rpc:rebatch_payment_orders_for_signing', 'rpc')).toEqual([])

      mock.storedBatchPsu.mockResolvedValue(KEPT_PSU)
      db.setTable('payment_orders', { data: both })
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: false, batch: batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 }), orders: [both[0]] } })
      expect(await fromLink()).toEqual(changed)
      // The one that moved is signed, cancelled or read at the bank with the number it was created with.
      expect(mock.rememberBatchPsu).toHaveBeenCalledWith(expect.objectContaining({ batchId: 'batch-2', personalNumber: KEPT_PSU }))

      expect(provider.createSigningBasket).not.toHaveBeenCalled()
      expect(provider.startSigning).not.toHaveBeenCalled()
      expect(onClaimed).not.toHaveBeenCalled()
    })

    it('makes none of them anew when the bank takes no second BankID on them and one is let go for good', async () => {
      const provider = fakeProvider({ startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)) })
      registerPaymentInitiationProvider(provider)
      const signedOnce = basket({ provider_authorisation_id: 'auth-old' })
      db.setTable('payment_order_batches', { data: signedOnce })
      db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: both }, { data: [] }, { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } }, { data: { id: 'o2', status: 'submitted', outcome_unknown_at: null } }])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signedOnce, orders: both } })
      db.setTable('rpc:release_payment_order', [{ data: { ok: true, status: 'approved' } }, { data: { ok: true, status: 'cancelled' } }])

      expect(await fromLink()).toEqual(changed)
      expect(provider.cancelPayment).toHaveBeenCalledTimes(2)
      expect(db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')).toEqual([])
      expect(provider.createPayment).not.toHaveBeenCalled()
    })
  })

  describe('after the bank let the BankID expire', () => {
    const signedOnce = batch({ signing_target: 'payment', order_count: 1, provider_authorisation_id: 'auth-old', signing_started_at: '2026-09-30T08:01:00Z' })
    const fresh = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 })
    const refused = new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)

    it('cancels the payment, claims the order again, creates a new payment under a new key and signs it', async () => {
      const provider = fakeProvider({
        startSigning: vi
          .fn()
          .mockRejectedValueOnce(refused)
          .mockResolvedValueOnce({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.new', qrImage: null, redirectUrl: null }, failureCode: null }),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1' }] }) // the cancel just confirmed
      db.setTable('payment_order_batches', [
        { data: signedOnce }, // restart loads the signing
        { data: signedOnce }, // what still waits
        { data: signedOnce }, // beginSca
        { data: signedOnce }, // stopSigning reads the signing
        { data: null }, // -> failed
        { data: fresh }, // beginSca on the new signing
        { data: { ...fresh, status: 'awaiting_signature', provider_authorisation_id: 'auth-2' } },
        { data: { ...fresh, status: 'awaiting_signature', provider_authorisation_id: 'auth-2' } },
      ])
      db.setTable('payment_orders', [
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] }, // stopSigning
        { data: [] }, // none waits for a BankID
        { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } }, // cancelAndRelease reads it again
        { data: [{ id: 'o1' }] }, // new create started
        { data: [{ id: 'o1' }] }, // new id stored
        { data: [waitingOrder('o1', 2, { batch_id: 'batch-2' })] }, // beginSca on the new signing
        { data: [{ id: 'o1' }] }, // -> awaiting_signature
        { data: [waitingOrder('o1', 2, { batch_id: 'batch-2', status: 'awaiting_signature' })] },
      ])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signedOnce, orders: [waitingOrder('o1', 1)] } })
      db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: fresh, orders: [claimedOrder('o1', { batch_id: 'batch-2' })] } })

      const result = await restart()

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-2', status: 'awaiting_signature', challenge: { qrData: 'bankid.qr.new' } } })
      // The caller hears of each signing the payments were in: the last one is where they are.
      expect(onClaimed.mock.calls).toEqual([['batch-1'], ['batch-2']])
      expect(onClaimed.mock.invocationCallOrder[1]).toBeLessThan((provider.createPayment as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
      // The expired payment is cancelled at the bank, confirmed, and its order released before anything new.
      expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
      expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_reason: 'SIGNING_EXPIRED' })])
      expect(db.findCalls('payment_order_batches', 'update')).toContainEqual([{ status: 'failed' }])
      // Claimed again, created again under the second key, signed on the new payment.
      expect(db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')).toEqual([[expect.objectContaining({ p_order_ids: ['o1'] })]])
      const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { endToEndId: string; attempt: number }
      expect(instruction).toMatchObject({ endToEndId: waitingOrder('o1', 1).end_to_end_id, attempt: 2 })
      expect(provider.startSigning).toHaveBeenLastCalledWith(expect.anything(), { kind: 'payment', providerPaymentId: 'pay-2', product: 'swedish-giro' }, 'qr', null)
      // The recreated payments live in a new signing: it keeps the number they were created with.
      expect(mock.rememberBatchPsu).toHaveBeenCalledWith({ batchId: 'batch-2', companyId: COMPANY, personalNumber: '199001011239', ipAddress: '203.0.113.10' })
      expect(events()).toContainEqual(
        expect.objectContaining({
          payment_order_id: 'o1',
          batch_id: 'batch-2',
          event_type: 'recreated_after_expired_signing',
          detail: { previous_batch_id: 'batch-1', previous_provider_payment_id: 'pay-1', provider_code: 'FORMAT_ERROR' },
        }),
      )
    })

    it.each([
      ['it was made for that', 'redirect' as const, 737.5],
      ['it is more than the bank takes with a BankID in our screen', 'qr' as const, 3_000_000.01],
    ])("creates it again for the bank's own page when %s", async (_, signing_method, amount) => {
      const { startSigning } = fakeProvider()
      const provider = fakeProvider({
        startSigning: vi.fn().mockRejectedValueOnce(refused).mockImplementation(startSigning),
        createPayment: vi.fn().mockResolvedValue({ providerPaymentId: 'pay-2', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }),
      })
      registerPaymentInitiationProvider(provider)
      const old = { ...signedOnce, signing_method }
      const next = { ...fresh }
      const o1 = waitingOrder('o1', 1, { amount })
      holdSigning(db, old, [o1], happened())
      db.setTable('payment_order_batches', rowsTable([old, next]))
      db.setTable('supplier_invoices', { data: [invoiceFor('o1', { remaining_amount: amount })] })
      db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: { ...old }, orders: [{ ...o1 }] } }))
      db.setTable('rpc:claim_payment_orders_for_signing', () => {
        Object.assign(o1, { status: 'submitted', batch_id: next.id })
        return { data: { ok: true, batch: { ...next }, orders: [{ ...o1 }] } }
      })

      expect(await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER, returnOrigin: 'https://app.accounted.se' })).toMatchObject({ ok: true, data: { batch_id: 'batch-2' } })
      // The old payment is ended the way it was made.
      const [endedAs] = (provider.cancelPayment as ReturnType<typeof vi.fn>).mock.calls[0]!
      expect(endedAs.redirectPreferred === true).toBe(signing_method === 'redirect')
      expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ redirectPreferred: true }), expect.anything())
      expect(provider.startSigning).toHaveBeenLastCalledWith(expect.objectContaining({ redirectPreferred: true }), { kind: 'payment', providerPaymentId: 'pay-2', product: 'swedish-giro' }, 'redirect', {
        returnUrl: 'https://app.accounted.se/payments?signing=batch-2',
        returnState: 'batch-2',
      })
    })

    describe('whose payment the bank will not cancel', () => {
      /** The bank starts no second BankID, and does not confirm the cancel; the payment then stands there as `providerStatus` says. */
      async function signAgain(providerStatus: string) {
        const { startSigning } = fakeProvider()
        const provider = fakeProvider({
          startSigning: vi.fn().mockRejectedValueOnce(refused).mockImplementation(startSigning),
          cancelPayment: vi.fn().mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'RCVD' }),
          createPayment: vi.fn().mockResolvedValue({ providerPaymentId: 'pay-2', product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }),
          getPaymentState: vi
            .fn()
            .mockResolvedValueOnce({ providerStatus: 'RCVD', status: 'submitted', messages: [] })
            .mockResolvedValue({ providerStatus, status: providerStatus === 'CANC' ? 'cancelled' : 'submitted', messages: [] }),
        })
        registerPaymentInitiationProvider(provider)
        const old = { ...signedOnce, signing_started_at: new Date(Date.now() - 45 * 60_000).toISOString() }
        const next = { ...fresh }
        const o1 = waitingOrder('o1', 1)
        holdSigning(db, old, [o1], happened())
        db.setTable('payment_order_batches', rowsTable([old, next]))
        db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: { ...old }, orders: [{ ...o1 }] } }))
        db.setTable('rpc:claim_payment_orders_for_signing', () => {
          Object.assign(o1, { status: 'submitted', batch_id: next.id })
          return { data: { ok: true, batch: { ...next }, orders: [{ ...o1 }] } }
        })
        return { provider, o1, result: await restart() }
      }

      it('holds the order while the bank has the payment, since nobody knows how that BankID ended, and recreates nothing', async () => {
        const { provider, o1, result } = await signAgain('RCVD')

        expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_REPEATABLE', details: { provider_code: 'FORMAT_ERROR', held_for_person: ['o1'], recreated: false } })
        expect(releases()).toEqual([])
        expect(o1).toMatchObject({ status: 'submitted', batch_id: 'batch-1', provider_payment_id: 'pay-1' })
        expect(db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')).toEqual([])
        expect(provider.createPayment).not.toHaveBeenCalled()
        expect(events()).toContainEqual(expect.objectContaining({ payment_order_id: 'o1', detail: expect.objectContaining({ code: 'BANK_CANCEL_NOT_CONFIRMED', reason: 'SIGNING_EXPIRED' }) }))
      })

      it('makes none of them anew when it lets go of only one of two: the other may be signed there', async () => {
        const provider = fakeProvider({
          startSigning: vi.fn().mockRejectedValue(refused),
          cancelPayment: vi.fn().mockImplementation(async (_party, id) => (id === 'pay-1' ? { outcome: 'cancelled', providerStatus: 'CANC' } : { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })),
        })
        registerPaymentInitiationProvider(provider)
        const old = { ...signedOnce, signing_target: 'basket' as const, order_count: 2, provider_batch_id: 'basket-old', signing_started_at: new Date(Date.now() - 45 * 60_000).toISOString() }
        const both = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
        holdSigning(db, old, both, happened())
        db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: { ...old }, orders: both.map((o) => ({ ...o })) } }))

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_REPEATABLE', details: { held_for_person: ['o2'], recreated: false } })
        expect(both.map((o) => [o.status, o.provider_payment_id])).toEqual([['approved', null], ['submitted', 'pay-2']])
        expect(db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')).toEqual([])
        expect(provider.createPayment).not.toHaveBeenCalled()
      })

      it('lets it go once the bank has closed the payment, and signs a new one under a new key', async () => {
        const { provider, o1, result } = await signAgain('CANC')

        expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-2', status: 'awaiting_signature' } })
        expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_provider_status: 'CANC', p_reason: 'SIGNING_EXPIRED' })])
        expect((provider.createPayment as ReturnType<typeof vi.fn>).mock.calls).toEqual([[expect.anything(), expect.objectContaining({ attempt: 2 })]])
        expect(o1).toMatchObject({ status: 'awaiting_signature', batch_id: 'batch-2', provider_payment_id: 'pay-2' })
      })
    })

    it("reads the bank's refusal when the adapter throws it from another copy of the port, as in production (crm#1282)", async () => {
      // lib/init builds the adapter in the instrumentation hook's copy of the
      // port; this test's signing module holds another one.
      vi.resetModules()
      const instrumentation = await import('@/lib/payments/initiation/provider')
      expect(instrumentation.PaymentProviderError).not.toBe(PaymentProviderError)
      const provider = fakeProvider({
        startSigning: vi.fn().mockRejectedValue(new instrumentation.PaymentProviderError('format', 'FORMAT_ERROR', false, 422)),
        cancelPayment: vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', [{ data: signedOnce }, { data: signedOnce }, { data: signedOnce }, { data: signedOnce }, { data: null }])
      db.setTable('payment_orders', [
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } },
      ])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signedOnce, orders: [waitingOrder('o1', 1)] } })

      const result = await restart()

      // The bank's own code, not UNEXPECTED_ERROR, and the recreate was tried: the payment is cancelled first.
      expect(result).toMatchObject({ ok: false, details: { provider_code: 'FORMAT_ERROR', http_status: 422, held_for_person: ['o1'], recreated: false } })
      expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
      expect(log.warn).toHaveBeenCalledWith('payment signing did not start', expect.objectContaining({ code: 'FORMAT_ERROR' }))
    })

    it('never recreates on a refusal of a first start, or on a refusal signing can never fix', async () => {
      // No earlier authorisation: a FORMAT_ERROR is the plain refusal it always was.
      const first = fakeProvider({ startSigning: vi.fn().mockRejectedValue(refused) })
      registerPaymentInitiationProvider(first)
      const neverSigned = batch({ signing_target: 'payment', order_count: 1 })
      db.setTable('payment_order_batches', { data: neverSigned })
      db.setTable('payment_orders', { data: [waitingOrder('o1', 1)] })
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: neverSigned, orders: [waitingOrder('o1', 1)] } })

      expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR' } })
      expect(first.cancelPayment).not.toHaveBeenCalled()
      expect(first.createPayment).not.toHaveBeenCalled()

      // Signed before, but the person lacks the rights: stopped for good, never made anew.
      resetPaymentInitiationProviders()
      const rights = fakeProvider({ startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('rights', 'PSU_RIGHTS_MISSING', false, 400)) })
      registerPaymentInitiationProvider(rights)
      db.setTable('payment_order_batches', [{ data: signedOnce }, { data: signedOnce }, { data: signedOnce }, { data: signedOnce }, { data: null }])
      db.setTable('payment_orders', [
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: [waitingOrder('o1', 1)] },
        { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } },
      ])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signedOnce, orders: [waitingOrder('o1', 1)] } })

      expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PSU_RIGHTS_MISSING' } })
      expect(rights.cancelPayment).toHaveBeenCalledTimes(1)
      expect(rights.createPayment).not.toHaveBeenCalled()
      expect(db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')).toEqual([])
    })
  })

  describe('a payment the bank takes no second BankID on', () => {
    /** A refused start as the adapter throws it, from the envelope Connect answers it with. */
    const refusedStart = (providerCode: string, detail: string) =>
      toPaymentProviderError(
        new ConnectorCallError('Connector payments.startSigning: The bank or the payments provider refused the request', {
          code: 'CONNECTOR_PAYMENTS_REFUSED',
          retryable: false,
          status: 422,
          providerCode,
          detail,
        }),
        'startSigning',
      )

    // The bank's own words for it (production, 2026-12), under two codes that say nothing by themselves.
    it.each([
      { what: 'one payment', providerCode: 'FORMAT_ERROR', detail: 'FORMAT_ERROR: A Payment Authorisation already exist for payment 0d1d0000-0000-4000-8000-000000000001.', orders: 1 },
      { what: 'a basket', providerCode: 'FORMAT_ERROR', detail: 'FORMAT_ERROR: Signing basket authorisation 0d1d0000-0000-4000-8000-000000000002 already exists.', orders: 2 },
      { what: 'a basket, as RESOURCE_BLOCKED', providerCode: 'RESOURCE_BLOCKED', detail: 'RESOURCE_BLOCKED: A signing basket authorisation already exist for basket 0d1d0000-0000-4000-8000-000000000003', orders: 2 },
    ])('says so when its first start failed at the bank ($what), and offers the signing no more', async ({ providerCode, detail, orders: count }) => {
      // The bank made the authorisation and then refused, or never answered,
      // the start: no id of it is held, and no other start is taken.
      const provider = fakeProvider({ startSigning: vi.fn().mockRejectedValue(refusedStart(providerCode, detail)) })
      registerPaymentInitiationProvider(provider)
      const signing = batch(count === 1 ? { signing_target: 'payment', order_count: 1, total_amount: 737.5 } : { provider_batch_id: 'basket-1' })
      const held = Array.from({ length: count }, (_, i) => waitingOrder(`o${i + 1}`, i + 1))
      holdSigning(db, signing, held)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: held.map((o) => ({ ...o })) } })
      expect(held.every((o) => isSignableAgain(o, signing.status))).toBe(true)

      const result = await restart()

      expect(result).toMatchObject({
        ok: false,
        code: 'PAYMENT_SIGNING_NOT_REPEATABLE',
        // The screen shows the sentence in place of Signera igen, and the list reloads.
        details: { provider_code: providerCode, signing: { batch_id: 'batch-1', status: 'failed', orders: held.map((o) => expect.objectContaining({ id: o.id, status: 'submitted' })) } },
      })
      // Betalningar stops offering Signera igen, and asks for Avbryt and a new payment instead.
      expect(held.map((o) => isSignableAgain(o, signing.status))).toEqual(held.map(() => false))
      expect(held.map((o) => isKeptInStoppedSigning(o, signing.status))).toEqual(held.map(() => true))
      expect(events()).toContainEqual(expect.objectContaining({ batch_id: 'batch-1', event_type: 'error', detail: { code: 'PAYMENT_SIGNING_NOT_REPEATABLE', stage: 'restart', provider_code: providerCode } }))
      // Nothing more is asked of the bank: the payments stay there, unsigned, as they were.
      expect(provider.startSigning).toHaveBeenCalledTimes(1)
      expect(provider.cancelPayment).not.toHaveBeenCalled()
      expect(provider.createPayment).not.toHaveBeenCalled()
      expect(provider.createSigningBasket).not.toHaveBeenCalled()
      expect(releases()).toEqual([])
      expect(held.every((o) => o.status === 'submitted' && o.provider_payment_id !== null)).toBe(true)
    })

    it('says the same when the bank keeps the payments it is asked to cancel before they are made anew', async () => {
      // The first BankID (its id is held) may still be open, and the bank refuses both another one and the cancel: 405, still RCVD.
      const provider = fakeProvider({
        startSigning: vi.fn().mockRejectedValue(refusedStart('FORMAT_ERROR', 'FORMAT_ERROR: Signing basket authorisation 0d1d0000-0000-4000-8000-000000000002 already exists.')),
        cancelPayment: vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }),
      })
      registerPaymentInitiationProvider(provider)
      const signing = batch({ provider_batch_id: 'basket-1', provider_authorisation_id: 'auth-old', signing_started_at: new Date(Date.now() - 10 * 60_000).toISOString() })
      const held = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
      holdSigning(db, signing, held)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: held.map((o) => ({ ...o })) } })

      const result = await restart()

      expect(result).toMatchObject({
        ok: false,
        code: 'PAYMENT_SIGNING_NOT_REPEATABLE',
        details: { held_for_person: ['o1', 'o2'], recreated: false, signing: { batch_id: 'batch-1', status: 'failed' } },
      })
      expect(held.map((o) => [isSignableAgain(o, signing.status), isKeptInStoppedSigning(o, signing.status)])).toEqual([[false, true], [false, true]])
      expect(provider.createPayment).not.toHaveBeenCalled()
    })

    describe('while the start that made the authorisation may still be under way', () => {
      const EXISTS = 'FORMAT_ERROR: A Payment Authorisation already exist for payment 0d1d0000-0000-4000-8000-000000000001.'
      const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
      /** A signing of one payment, restarted and refused because an authorisation of it exists. */
      const refusedSigning = (overrides: Parameters<typeof batch>[0]) => {
        const signing = batch({ signing_target: 'payment', order_count: 1, ...overrides })
        const held = [waitingOrder('o1', 1)]
        registerPaymentInitiationProvider(fakeProvider({ startSigning: vi.fn().mockRejectedValue(refusedStart('FORMAT_ERROR', EXISTS)) }))
        holdSigning(db, signing, held)
        db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })
        return signing
      }

      it.each([
        ['it was claimed a moment ago (another tab is starting it)', { created_at: ago(20_000) }],
        ['a start of it whose answer was lost began a moment ago', { signing_started_at: ago(60_000) }],
      ] as const)('waits it out: %s', async (_when, overrides) => {
        const signing = refusedSigning(overrides)

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' })
        expect(signing.status).toBe('created')
      })

      it('counts a start whose answer is lost after another one ended the signing: its payment is not let go yet', async () => {
        const signing = batch({ signing_target: 'payment', order_count: 1 })
        const held = [{ ...waitingOrder('o1', 1), submitted_at: '2026-09-30T08:00:00Z' }]
        registerPaymentInitiationProvider(
          fakeProvider({
            startSigning: vi.fn().mockImplementation(async () => {
              signing.status = 'failed'
              throw new PaymentProviderError('timeout', 'TIMEOUT', false, null, true)
            }),
          }),
        )
        holdSigning(db, signing, held)
        db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })
        const letGo = () => isReleasableUnsigned(held[0]!, signing, { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }, Date.now())
        expect(letGo()).toBe(true)

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { outcome_unknown: true } })
        expect(letGo()).toBe(false)
      })

      it('ends the signing when the bank refused that start: nothing is under way', async () => {
        const signing = refusedSigning({ created_at: ago(20_000) })
        db.setTable('payment_order_events', { data: [{ occurred_at: ago(18_000), detail: { code: 'DEBTOR_ACCOUNT_INVALID', stage: 'start' } }] })

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_REPEATABLE' })
        expect(signing.status).toBe('failed')
        // Not before a start that another press made a moment ago has been answered, or its answer is lost.
        expect(mock.sleep.mock.calls.reduce((waited, [ms]) => waited + ms, 0)).toBeGreaterThan(PAYMENTS_CONNECT_TIMEOUT_MS)
      })

      it('waits out a start that another press made on an older signing, when its answer is lost meanwhile', async () => {
        const signing = refusedSigning({})
        mock.sleep.mockImplementationOnce(async () => {
          signing.signing_started_at = ago(0)
        })

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' })
        expect(signing.status).toBe('created')
      })

      it('ends the signing the payments were just moved to: it is new, the start they had is not', async () => {
        const old = batch({ signing_target: 'payment', order_count: 1, status: 'failed' })
        const moved = { ...old, id: 'batch-2', status: 'created' as const, created_at: ago(0) }
        const held = [waitingOrder('o1', 1)]
        registerPaymentInitiationProvider(fakeProvider({ startSigning: vi.fn().mockRejectedValue(refusedStart('FORMAT_ERROR', EXISTS)) }))
        holdSigning(db, old, held)
        db.setTable('payment_order_batches', rowsTable([old, moved]))
        db.setTable('rpc:rebatch_payment_orders_for_signing', () => {
          held[0]!.batch_id = 'batch-2'
          return { data: { ok: true, same: false, batch: { ...moved }, orders: [{ ...held[0] }] } }
        })

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_REPEATABLE' })
        expect(moved.status).toBe('failed')
      })

      it('does not take an earlier refusal for the end of a start whose answer was lost after it', async () => {
        const signing = refusedSigning({ signing_started_at: ago(60_000) })
        db.setTable('payment_order_events', { data: [{ occurred_at: ago(120_000), detail: { code: 'DEBTOR_ACCOUNT_INVALID', stage: 'start' } }] })

        expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' })
        expect(signing.status).toBe('created')
      })
    })

    it('keeps on the record that a start was refused, so the next one knows none is under way', async () => {
      const provider = fakeProvider({ startSigning: vi.fn().mockRejectedValue(refusedStart('PAYMENT_DUPLICATES_EXISTS', 'PAYMENT_DUPLICATES_EXISTS: The bank already has the same payment')) })
      registerPaymentInitiationProvider(provider)
      const signing = batch({ signing_target: 'payment', order_count: 1 })
      const held = [waitingOrder('o1', 1)]
      holdSigning(db, signing, held)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })

      expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PAYMENT_DUPLICATES_EXISTS' } })

      expect(events()).toEqual([SIGNED_AGAIN, expect.objectContaining({ batch_id: 'batch-1', event_type: 'error', detail: { code: 'PAYMENT_DUPLICATES_EXISTS', stage: 'start' } })])
      expect(isSignableAgain(held[0]!, signing.status)).toBe(true)
    })

    it('answers a page that still offers it the same, and asks the bank nothing: no new basket over the payments', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      const signing = batch({ status: 'failed', provider_batch_id: 'basket-1' })
      const held = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
      holdSigning(db, signing, held)
      db.setTable('payment_order_events', { data: [{ occurred_at: '2026-10-01T08:00:00Z', detail: { code: 'PAYMENT_SIGNING_NOT_REPEATABLE', stage: 'restart', provider_code: 'FORMAT_ERROR' } }] })

      const result = await restart()

      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_REPEATABLE', details: { signing: { batch_id: 'batch-1', status: 'failed' } } })
      for (const call of [provider.getBankCapabilities, provider.getPaymentState, provider.createSigningBasket, provider.startSigning, provider.cancelPayment, provider.createPayment]) {
        expect(call).not.toHaveBeenCalled()
      }
      expect(db.findCalls('rpc:rebatch_payment_orders_for_signing', 'rpc')).toEqual([])

      // Once its payments are gone (cancelled, or signed after all), nobody is told to cancel them and pay again.
      for (const row of held) row.status = 'accepted'
      expect(await restart()).toEqual({ ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' })
    })

    it('leaves any other refusal of the start as it was: the same signing may be started again', async () => {
      const provider = fakeProvider({ startSigning: vi.fn().mockRejectedValue(refusedStart('FORMAT_ERROR', 'FORMAT_ERROR: Invalid PSU-ID')) })
      registerPaymentInitiationProvider(provider)
      const signing = batch({ signing_target: 'payment', order_count: 1 })
      const held = [waitingOrder('o1', 1)]
      holdSigning(db, signing, held)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })

      const result = await restart()

      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR' } })
      expect(isSignableAgain(held[0]!, signing.status)).toBe(true)
    })

    const theirBankId = () => ({ status: 'awaiting_signature' as const, provider_authorisation_id: 'auth-other', signing_started_at: new Date().toISOString() })
    it.each([
      ['is a BankID, stored already', 0, theirBankId()],
      ['is a BankID, two seconds later', 2, theirBankId()],
      ['is a refusal for good, two seconds later', 2, { status: 'failed' as const }],
    ])('never ends a signing another request started meanwhile, whose answer from the bank %s', async (_, seconds, answer) => {
      const signing = batch({ signing_target: 'payment', order_count: 1 })
      const held = [waitingOrder('o1', 1)]
      const arrives = () => Object.assign(signing, answer)
      mock.sleep.mockImplementation(async () => {
        if (mock.sleep.mock.calls.length === seconds) arrives()
      })
      const provider = fakeProvider({
        // Another restart of the same signing got its BankID while the bank refused this one.
        startSigning: vi.fn().mockImplementation(async () => {
          if (seconds === 0) arrives()
          throw refusedStart('FORMAT_ERROR', 'FORMAT_ERROR: A Payment Authorisation already exist for payment 0d1d0000-0000-4000-8000-000000000001.')
        }),
      })
      registerPaymentInitiationProvider(provider)
      holdSigning(db, signing, held)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })

      // The link goes on with that BankID, and Betalningar says to load the page again.
      expect(await restart()).toEqual({ ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' })
      expect(signing.status).toBe(answer.status)
      expect(events()).toEqual([SIGNED_AGAIN])
      expect(mock.sleep).toHaveBeenCalledTimes(seconds)
    })

    it('never ends one whose BankID opens after the last look either', async () => {
      const signing = batch({ signing_target: 'payment', order_count: 1 })
      const held = [waitingOrder('o1', 1)]
      registerPaymentInitiationProvider(
        fakeProvider({
          startSigning: vi.fn().mockRejectedValue(refusedStart('FORMAT_ERROR', 'FORMAT_ERROR: A Payment Authorisation already exist for payment 0d1d0000-0000-4000-8000-000000000001.')),
        }),
      )
      holdSigning(db, signing, held)
      const rows = rowsTable([signing])
      db.setTable('payment_order_batches', (chain) => {
        if (chain.some((c) => c.method === 'update')) Object.assign(signing, theirBankId())
        return rows(chain)
      })
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })

      expect(await restart()).toEqual({ ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' })
      expect(signing.status).toBe('awaiting_signature')
      expect(events()).toEqual([SIGNED_AGAIN])
    })

    it('ends nothing when the signing cannot be read while that answer is awaited', async () => {
      const provider = fakeProvider({
        startSigning: vi.fn().mockRejectedValue(refusedStart('FORMAT_ERROR', 'FORMAT_ERROR: A Payment Authorisation already exist for payment 0d1d0000-0000-4000-8000-000000000001.')),
      })
      registerPaymentInitiationProvider(provider)
      const signing = batch({ signing_target: 'payment', order_count: 1 })
      const held = [waitingOrder('o1', 1)]
      holdSigning(db, signing, held)
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: { ...signing }, orders: [{ ...held[0] }] } })
      mock.sleep.mockImplementation(async () => db.setTable('payment_order_batches', { error: { message: 'connection reset' } }))

      await expect(restart()).rejects.toMatchObject({ message: 'connection reset' })
      expect(signing.status).toBe('created')
    })
  })

  it('refuses a signing that is still active, and one with nothing left to sign', async () => {
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('payment_order_batches', { data: batch({ status: 'awaiting_signature' }) })
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1)] })
    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' })

    db.setTable('payment_order_batches', { data: batch({ status: 'failed' }) })
    db.setTable('payment_orders', { data: [claimedOrder('o1', { outcome_unknown_at: '2026-09-30T09:00:00Z' })] })
    expect(await restart()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' })
  })

  it('hands out no BankID when an order of the signing is released here while the bank starts it', async () => {
    // A signing the status sync set back to waiting long after its last BankID:
    // Signera igen restarts it, and Avbryt may release a payment of it that the
    // bank holds unsigned and refuses to cancel (isReleasableUnsigned).
    const lastStart = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const signing = batch({ provider_batch_id: 'basket-old', provider_authorisation_id: 'auth-old', signing_method: 'qr', signer_user_id: USER, signing_started_at: lastStart })
    const orders = [waitingOrder('o1', 1, { submitted_at: lastStart }), waitingOrder('o2', 2, { submitted_at: lastStart })]
    holdSigning(db, signing, orders)
    db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: { ...signing }, orders: orders.map((o) => ({ ...o })) } }))
    let release: unknown
    const signingAtCancel: string[] = []
    const provider = fakeProvider({
      cancelPayment: vi.fn().mockImplementation(async (_party: unknown, paymentId: string) => {
        if (paymentId === 'pay-2') return { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }
        signingAtCancel.push(`${signing.status}:${signing.provider_authorisation_id}`)
        return { outcome: 'cancelled', providerStatus: 'CANC' }
      }),
      // The release commits while the bank is starting BankID over both payments.
      startSigning: vi.fn().mockImplementation(async () => {
        release = await cancelPaymentOrder(ctx, { orderId: 'o2', releaseUnsigned: true, signer: { ipAddress: null, userAgent: null } })
        return {
          providerAuthorisationId: 'auth-new',
          method: 'qr',
          state: 'pending',
          challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.new', qrImage: null, redirectUrl: null },
          failureCode: null,
        }
      }),
    })
    registerPaymentInitiationProvider(provider)

    const result = await restart()

    // The race happened: o2 is cancelled here, its payment still unsigned at the bank.
    expect(release).toMatchObject({ ok: true, data: { cancelled: true, released_unsigned: true } })
    expect(orders.find((o) => o.id === 'o2')).toMatchObject({ status: 'cancelled', provider_payment_id: 'pay-2' })
    // Nobody gets the BankID that would sign it, and nothing offers it later.
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' })
    expect(JSON.stringify(result)).not.toContain('bankid.qr.new')
    expect(signing).toMatchObject({ status: 'failed', provider_authorisation_id: 'auth-new' })
    // The signing ended before the first cancel at the bank, so no poll offered its BankID meanwhile;
    // the rest of it then stops as any signing that cannot go on: cancelled at the bank, back to approved.
    expect(signingAtCancel).toEqual(['failed:auth-new'])
    expect(orders.find((o) => o.id === 'o1')).toMatchObject({ status: 'approved', provider_payment_id: null })
    expect(events()).toContainEqual(expect.objectContaining({ batch_id: 'batch-1', event_type: 'error', detail: { code: 'ORDER_MOVED_DURING_SIGNING_START', stage: 'start' } }))
  })

  it('ends the signing before anyone gets its BankID when its orders cannot be moved into it', async () => {
    const lastStart = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const signing = batch({ signing_target: 'payment', order_count: 1, provider_authorisation_id: 'auth-old', signing_started_at: lastStart })
    const orders = [waitingOrder('o1', 1, { submitted_at: lastStart })]
    holdSigning(db, signing, orders)
    const held = rowsTable(orders)
    // The move into the signing answers with an error: whether it moved anything is not known.
    db.setTable('payment_orders', (chain) => {
      const update = chain.find((c) => c.method === 'update')
      return update && (update.args[0] as { status?: string }).status === 'awaiting_signature' ? { data: null, error: { message: 'connection reset' } } : held(chain)
    })
    db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: { ...signing }, orders: orders.map((o) => ({ ...o })) } }))
    const provider = fakeProvider({ startSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-new', method: 'qr', state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.new', qrImage: null, redirectUrl: null }, failureCode: null }) })
    registerPaymentInitiationProvider(provider)

    await expect(restart()).rejects.toMatchObject({ message: 'connection reset' })
    expect(signing).toMatchObject({ status: 'failed', provider_authorisation_id: 'auth-new' })
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(orders[0]).toMatchObject({ status: 'approved', provider_payment_id: null })
  })

  it('still cancels the payments of an ended start when its orders cannot be read again', async () => {
    const lastStart = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const signing = batch({ signing_target: 'payment', order_count: 1, provider_authorisation_id: 'auth-old', signing_started_at: lastStart })
    const orders = [waitingOrder('o1', 1, { submitted_at: lastStart })]
    holdSigning(db, signing, orders)
    const held = rowsTable(orders)
    // The move into the signing answers with an error, and so does the read of
    // the signing's orders after it: the orders read before the bank call are stopped.
    let moveTried = false
    db.setTable('payment_orders', (chain) => {
      const update = chain.find((c) => c.method === 'update')
      if (update && (update.args[0] as { status?: string }).status === 'awaiting_signature') {
        moveTried = true
        return { data: null, error: { message: 'connection reset' } }
      }
      if (moveTried && chain.some((c) => c.method === 'order')) return { data: null, error: { message: 'read failed' } }
      return held(chain)
    })
    db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: { ...signing }, orders: orders.map((o) => ({ ...o })) } }))
    const provider = fakeProvider({ startSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-new', method: 'qr', state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.new', qrImage: null, redirectUrl: null }, failureCode: null }) })
    registerPaymentInitiationProvider(provider)

    await expect(restart()).rejects.toMatchObject({ message: 'connection reset' })
    expect(signing).toMatchObject({ status: 'failed', provider_authorisation_id: 'auth-new' })
    expect(provider.cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(orders[0]).toMatchObject({ status: 'approved', provider_payment_id: null })
  })
})

describe('pollPaymentSigning', () => {
  const signing = batch({ status: 'awaiting_signature', provider_batch_id: 'basket-at-bank', provider_authorisation_id: 'auth-1', signing_method: 'qr', signer_user_id: USER })
  const inSigning = [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })]

  it('throws a failed read of the signing instead of answering that the payment was not found', async () => {
    const provider = fakeProvider({ pollSigning: vi.fn() })
    registerPaymentInitiationProvider(provider)
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    db.setTable('payment_order_batches', { data: null, error: timeout })
    db.setTable('payment_orders', { data: inSigning })

    await expect(pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).rejects.toMatchObject(timeout)
    await expect(restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })).rejects.toMatchObject(timeout)
    await expect(startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })).rejects.toMatchObject(timeout)
    expect(provider.pollSigning).not.toHaveBeenCalled()

    // A signing the company does not have is still not found.
    db.setTable('payment_order_batches', { data: null })
    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toEqual({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
  })

  it('returns fresh QR data to the person signing', async () => {
    const provider = fakeProvider({
      pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.2', qrImage: null, redirectUrl: null }, failureCode: null }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: signing })
    db.setTable('payment_orders', { data: inSigning })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({ ok: true, data: { challenge: { qrData: 'bankid.qr.2' } } })
    expect(provider.pollSigning).toHaveBeenCalledWith(expect.anything(), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'auth-1', 'qr')

    // With a kept PSU-ID the poll sends it, the person's IP and user agent along.
    mock.storedBatchPsu.mockResolvedValue(KEPT_PSU)
    await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })
    expect(mock.storedBatchPsu).toHaveBeenCalledWith('batch-1')
    expect(provider.pollSigning).toHaveBeenLastCalledWith(expect.objectContaining({ signerPersonalNumber: KEPT_PSU, psuIpAddress: '203.0.113.10', psuUserAgent: 'UA' }), expect.anything(), 'auth-1', 'qr')
  })

  it.each([
    ['the start has stored it, and its payments follow in a moment', [inSigning[0]!, { ...inSigning[1]!, status: 'submitted' as const }]],
    ['one left while the bank started it, and the start is about to end it', [inSigning[0]!]],
    ['one was cancelled since', [inSigning[0]!, { ...inSigning[1]!, status: 'cancelled' as const }]],
  ])('shows no BankID while not every payment of the signing waits for it: %s', async (_, orders) => {
    const challenge = { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.2', qrImage: null, redirectUrl: null }
    const pollSigning = vi.fn().mockResolvedValue({ state: 'pending', challenge, failureCode: null })
    registerPaymentInitiationProvider(fakeProvider({ pollSigning }))
    db.setTable('payment_order_batches', { data: signing })
    db.setTable('payment_orders', { data: orders })
    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { status: 'awaiting_signature', challenge: null } })

    // A press that picks up a signing on the bank's own page learns that it is there: nothing is signed with that.
    const atTheBank = { ...challenge, approach: 'redirect', qrData: null }
    pollSigning.mockResolvedValue({ state: 'pending', challenge: atTheBank, failureCode: null })
    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER, pickedUp: true })).toMatchObject({ ok: true, data: { challenge: atTheBank } })
  })

  it("never answers a signing on the bank's own page with a link-less challenge, so the start's link stays on screen (crm#1282)", async () => {
    // The provider repeats the approach on every poll of a redirect signing, without the link the start minted.
    const provider = fakeProvider({
      pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'redirect', autostartToken: null, qrData: null, qrImage: null, redirectUrl: null }, failureCode: null }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: { ...signing, signing_method: 'redirect' } })
    db.setTable('payment_orders', { data: inSigning })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({ ok: true, data: { status: 'awaiting_signature', challenge: null, failure_code: null } })
    expect(provider.pollSigning).toHaveBeenCalledWith(expect.anything(), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'auth-1', 'redirect')
  })

  it('gives anyone else where the signing stands, never the QR, and does not drive it', async () => {
    const provider = fakeProvider({ pollSigning: vi.fn() })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: { ...signing, signer_user_id: 'someone-else' } })
    db.setTable('payment_orders', { data: inSigning })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({ ok: true, data: { challenge: null, status: 'awaiting_signature' } })
    expect(provider.pollSigning).not.toHaveBeenCalled()
  })

  describe('a BankID that ends unsigned (crm#1470)', () => {
    // The customer's case: one supplier payment, created at the bank, BankID
    // on the same device backed out of, and the bank's answer SIGNING_SESSION_EXPIRED.
    const single = () => batch({ status: 'awaiting_signature', signing_target: 'payment', order_count: 1, provider_authorisation_id: 'auth-1', signing_method: 'same_device', signer_user_id: USER })
    const failedWith = (failureCode: string) => vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode })

    it('cancels the unsigned payment at the bank and sends the order back to approved, so nothing reads as in payment or counts as sent', async () => {
      const provider = fakeProvider({ pollSigning: failedWith('SIGNING_SESSION_EXPIRED') })
      registerPaymentInitiationProvider(provider)
      const o1 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
      const signingRow = single()
      holdSigning(db, signingRow, [o1])

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(provider.cancelPayment).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: expect.any(String) }), 'pay-1', 'swedish-giro')
      // Back to Att betala, out of the signing and without a payment at the
      // bank: the month's counter counts orders that hold one (usage.ts).
      expect(o1).toMatchObject({ status: 'approved', batch_id: null, provider_payment_id: null })
      expect(signingRow.status).toBe('failed')
      expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_reason: 'SIGNING_SESSION_EXPIRED' })])
      expect(events()).toContainEqual(expect.objectContaining({ batch_id: 'batch-1', event_type: 'error', detail: { code: 'SIGNING_SESSION_EXPIRED', stage: 'signing' } }))
      // The screen gets the bank's code and the order to sign anew in a new signing.
      expect(result).toMatchObject({ ok: true, data: { status: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED', orders: [], sign_anew: ['o1'] } })
    })

    it('still offers to sign anew when the signing cannot be read back after it ended', async () => {
      const provider = fakeProvider({ pollSigning: failedWith('USER_CANCEL') })
      registerPaymentInitiationProvider(provider)
      const o1 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
      holdSigning(db, single(), [o1])
      const held = rowsTable([single()])
      let reads = 0
      db.setTable('payment_order_batches', (chain) => {
        const isRead = !chain.some((c) => c.method === 'update')
        if (isRead && ++reads > 1) return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
        return held(chain)
      })

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(result).toMatchObject({ ok: true, data: { failure_code: 'USER_CANCEL', sign_anew: ['o1'] } })
      expect(log.warn).toHaveBeenCalledWith('signing could not be read back after its write', expect.objectContaining({ batchId: 'batch-1' }))
    })

    it('does the same for every payment of a basket, and only for the attempt it read', async () => {
      const provider = fakeProvider({ pollSigning: failedWith('USER_CANCEL') })
      registerPaymentInitiationProvider(provider)
      const orders = inSigning.map((o) => ({ ...o }))
      holdSigning(db, { ...signing }, orders)

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(provider.cancelPayment).toHaveBeenCalledTimes(2)
      expect(orders.map((o) => o.status)).toEqual(['approved', 'approved'])
      expect(db.findCalls('payment_order_batches', 'eq')).toContainEqual(['provider_authorisation_id', 'auth-1'])
      expect(result).toMatchObject({ ok: true, data: { sign_anew: ['o1', 'o2'] } })
    })

    it.each([
      ['another poll ended the attempt first', { status: 'failed' as const }],
      ['a restart began a new attempt', { provider_authorisation_id: 'auth-2' }],
    ])('cancels nothing when %s', async (_name, meanwhile) => {
      const signingRow = { ...signing }
      const provider = fakeProvider({
        // Read as awaiting_signature with auth-1, and that is over by the time the bank has answered.
        pollSigning: vi.fn().mockImplementation(async () => {
          Object.assign(signingRow, meanwhile)
          return { state: 'failed', challenge: null, failureCode: 'USER_CANCEL' }
        }),
      })
      registerPaymentInitiationProvider(provider)
      holdSigning(db, signingRow, inSigning.map((o) => ({ ...o })))

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(result).toMatchObject({ ok: true, data: { failure_code: 'USER_CANCEL', sign_anew: [] } })
      expect(signingRow).toMatchObject({ status: 'awaiting_signature', ...meanwhile })
      expect(provider.cancelPayment).not.toHaveBeenCalled()
      expect(releases()).toEqual([])
      expect(orderPatches()).toEqual([])
      expect(events()).toEqual([])
    })

    it('has no payment waiting for the BankID any more when it asks for the first cancel, so a stop cut short leaves none behind in a signing that is over', async () => {
      const elsewhere = waitingOrder('o3', 3, { status: 'awaiting_signature', batch_id: 'batch-2' })
      const orders = inSigning.map((o) => ({ ...o }))
      const atCancel: string[][] = []
      const cancelPayment = vi.fn().mockImplementation(async () => {
        atCancel.push(orders.map((o) => o.status))
        return { outcome: 'cancelled', providerStatus: 'CANC' }
      })
      registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('USER_CANCEL'), cancelPayment }))
      holdSigning(db, { ...signing }, [...orders, elsewhere])

      await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(atCancel[0]).toEqual(['submitted', 'submitted'])
      expect(elsewhere.status).toBe('awaiting_signature')
    })

    describe('whose payment the bank does not cancel', () => {
      const CANCELLED = 'SIGNING_SESSION_PSU_CANCELLED'
      const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
      const down = new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)
      const refusedAs = (code: string, providerStatus = 'RJCT'): ProviderPaymentState => ({ providerStatus, status: providerStatus === 'RJCT' ? 'rejected' : 'cancelled', messages: [code], refusalCode: code })

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] })
      })
      afterEach(() => {
        vi.useRealTimers()
      })
      const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000)

      /** The bank ends the BankID with that code, does not cancel the payment, and answers each read of it with the next of `reads` (the last one stands). */
      function stopped(failureCode: string | null, ...reads: Array<ProviderPaymentState | Error>) {
        const getPaymentState = vi.fn().mockImplementation(async () => {
          const answer = reads.length > 1 ? reads.shift()! : reads[0]!
          if (answer instanceof Error) throw answer
          return answer
        })
        const cancelPayment = vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode }), cancelPayment, getPaymentState }))
        const history = happened(SENT)
        const o1 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
        const signingRow = { ...single(), signing_started_at: new Date().toISOString() }
        holdSigning(db, signingRow, [o1], history)
        return { o1, signingRow, history, getPaymentState, cancelPayment }
      }
      const poll = async () => {
        const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })
        if (!result.ok || result.dryRun) throw new Error('unexpected')
        return result.data
      }

      it.each([
        ['holds it unsigned: the BankID that ended was the last that could sign it', RCVD],
        ['has ended it since', refusedAs('PAYMENT_PSU_CANCELLED')],
        ['has closed it since', { providerStatus: 'CANC', status: 'cancelled', messages: [] } as ProviderPaymentState],
      ])('goes back to be signed at once when the bank %s', async (_, state) => {
        const { o1 } = stopped(CANCELLED, state)

        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [], sign_anew: ['o1'], follow_up: false })

        expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_provider_status: state.providerStatus, p_reason: CANCELLED })])
        expect(o1).toMatchObject({ status: 'approved', batch_id: null, provider_payment_id: null })
        expect(events()).toContainEqual(expect.objectContaining({ payment_order_id: 'o1', event_type: 'error', detail: expect.objectContaining({ code: 'BANK_CANCEL_NOT_CONFIRMED' }) }))
      })

      it('stays in the signing while the bank does not answer, and goes back on a later poll that it does', async () => {
        const { o1, getPaymentState } = stopped(CANCELLED, down, RCVD)

        // Still in the signing, and no new signing is offered over it.
        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [{ id: 'o1', status: 'submitted', signing_stopped: true }], sign_anew: [], follow_up: true })
        expect(o1).toMatchObject({ status: 'submitted', batch_id: 'batch-1', provider_payment_id: 'pay-1', provider_error_code: CANCELLED })
        expect(releases()).toEqual([])

        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [], sign_anew: ['o1'] })
        // Nothing is kept any more: the bank is asked nothing, and the answer stays the same.
        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [], sign_anew: ['o1'] })
        expect(getPaymentState).toHaveBeenCalledTimes(2)
      })

      it('waits for the reason when the bank gave none, and tells it as soon as the payment has it', async () => {
        const { o1, getPaymentState } = stopped('RAW', RCVD, RCVD, refusedAs('PSU_RIGHTS_MISSING'))

        expect(await poll()).toMatchObject({ failure_code: 'RAW', orders: [{ id: 'o1', status: 'submitted' }], sign_anew: [], follow_up: true })
        pass(30)
        expect(await poll()).toMatchObject({ failure_code: 'RAW', sign_anew: [], follow_up: true })
        expect(releases()).toEqual([])
        pass(30)
        // About who signs: nothing is offered to sign anew, though the payment is free.
        const told = { status: 'failed', failure_code: 'PSU_RIGHTS_MISSING', orders: [], sign_anew: [], refused_payments: [], follow_up: false }
        expect(await poll()).toMatchObject(told)
        expect(await poll()).toMatchObject(told)

        expect(getPaymentState).toHaveBeenCalledTimes(3)
        expect(o1.status).toBe('approved')
        expect(releases()).toEqual([expect.objectContaining({ p_provider_status: 'RJCT', p_reason: 'PSU_RIGHTS_MISSING' })])
        expect(events().filter((e) => (e.detail as { read_from?: string }).read_from)).toEqual([
          expect.objectContaining({ batch_id: 'batch-1', event_type: 'error', detail: { code: 'PSU_RIGHTS_MISSING', stage: 'signing', read_from: 'payment' } }),
        ])
      })

      it('goes back to be signed after two minutes without a reason', async () => {
        const { o1 } = stopped(null, RCVD)

        expect(await poll()).toMatchObject({ failure_code: 'SCA_FAILED', sign_anew: [], follow_up: true })
        expect(o1).toMatchObject({ status: 'submitted', provider_error_code: null })
        pass(119)
        expect(await poll()).toMatchObject({ sign_anew: [], follow_up: true })
        pass(1)
        expect(await poll()).toMatchObject({ failure_code: 'SCA_FAILED', orders: [], sign_anew: ['o1'], follow_up: false })
        expect(releases()).toEqual([expect.objectContaining({ p_provider_status: 'RCVD', p_reason: 'SCA_FAILED' })])
      })

      it('ends with the reason the bank gives later when that is about the payment, which every later answer names', async () => {
        const { o1 } = stopped('RAW', RCVD, refusedAs('FORMAT_ERROR', 'CANC'))

        expect(await poll()).toMatchObject({ failure_code: 'RAW', refused_payments: [], follow_up: true })
        pass(60)
        const told = { status: 'failed', failure_code: 'RAW', orders: [{ id: 'o1', status: 'cancelled' }], sign_anew: [], refused_payments: [{ id: 'o1', code: 'FORMAT_ERROR' }], follow_up: false }
        expect(await poll()).toMatchObject(told)
        expect(await poll()).toMatchObject(told)

        expect(releases()).toEqual([])
        expect(o1).toMatchObject({ status: 'cancelled', provider_status: 'CANC', provider_error_code: 'FORMAT_ERROR' })
        expect(events().filter((e) => (e.detail as { stage?: string }).stage === 'payment_refused')).toHaveLength(1)
      })

      it('ends with its own reason after a BankID the person cancelled, which it is never named as the cause of', async () => {
        const { o1 } = stopped(CANCELLED, refusedAs('FORMAT_ERROR', 'CANC'))

        expect(await poll()).toMatchObject({ failure_code: CANCELLED, orders: [{ id: 'o1', status: 'cancelled' }], sign_anew: [], refused_payments: [] })
        expect(o1).toMatchObject({ status: 'cancelled', provider_error_code: 'FORMAT_ERROR' })
      })

      it('is left to the call that stops the signing until that has asked the bank to cancel it', async () => {
        const { o1, signingRow, history } = stopped(CANCELLED, RCVD)
        // Another screen's poll has ended the signing, and is asking the bank to cancel its payments.
        signingRow.status = 'failed'
        o1.status = 'submitted'
        const at = new Date().toISOString()
        history.push({ company_id: COMPANY, payment_order_id: null, batch_id: 'batch-1', event_type: 'error', detail: { code: CANCELLED, stage: 'signing' }, occurred_at: at })

        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [{ id: 'o1', status: 'submitted' }], sign_anew: [] })
        expect(releases()).toEqual([])

        history.push({ company_id: COMPANY, payment_order_id: 'o1', batch_id: 'batch-1', event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', provider_payment_id: 'pay-1', reason: CANCELLED }, occurred_at: at })
        expect(await poll()).toMatchObject({ orders: [], sign_anew: ['o1'] })
      })

      it('is offered to be signed anew by a screen left open only while it still waits for that', async () => {
        const { o1 } = stopped(CANCELLED, RCVD)
        expect(await poll()).toMatchObject({ sign_anew: ['o1'] })

        // Taken back to be changed, it is not up for signing.
        o1.status = 'draft'
        expect(await poll()).toMatchObject({ orders: [], sign_anew: [] })
        // Cancelled by a person since: told of, or the screen would read as if it still waits.
        o1.status = 'cancelled'
        expect(await poll()).toMatchObject({ orders: [{ id: 'o1', status: 'cancelled' }], sign_anew: [] })

        Object.assign(o1, { status: 'submitted', batch_id: 'batch-2', provider_payment_id: 'pay-2' })
        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [], sign_anew: [] })

        // Nor told of as cancelled with this one.
        o1.status = 'cancelled'
        expect(await poll()).toMatchObject({ status: 'failed', failure_code: CANCELLED, orders: [], sign_anew: [] })
      })

      it("tells of nothing that is another signing's or another company's", async () => {
        const { o1, history } = stopped(CANCELLED, RCVD)
        expect(await poll()).toMatchObject({ failure_code: CANCELLED, sign_anew: ['o1'] })

        const elsewhere = { payment_order_id: null, event_type: 'error', detail: { code: 'PSU_RIGHTS_MISSING', stage: 'signing' }, occurred_at: new Date().toISOString() }
        history.push({ ...elsewhere, company_id: COMPANY, batch_id: 'batch-0' }, { ...elsewhere, company_id: 'company-2', batch_id: 'batch-1' })
        expect(await poll()).toMatchObject({ failure_code: CANCELLED, sign_anew: ['o1'] })
        o1.company_id = 'company-2'
        expect(await poll()).toMatchObject({ failure_code: CANCELLED, sign_anew: [] })
      })

      it('stays in the signing when what the bank answered does not say that the BankID is over, until the bank closes the payment', async () => {
        const { o1 } = stopped('HTTP_404', RCVD, RCVD, refusedAs(CANCELLED))

        expect(await poll()).toMatchObject({ failure_code: 'HTTP_404', orders: [{ id: 'o1', signing_stopped: true }], sign_anew: [], follow_up: true })
        pass(149)
        expect(await poll()).toMatchObject({ orders: [{ id: 'o1', signing_stopped: true }], sign_anew: [], follow_up: true })
        expect(await poll()).toMatchObject({ failure_code: 'HTTP_404', orders: [], sign_anew: ['o1'], follow_up: false })
        expect(o1).toMatchObject({ status: 'approved', batch_id: null })
      })

      it('stays in the signing while the bank only repeats that it wants the cancel signed, and goes back once it is cancelled', async () => {
        const CANC: ProviderPaymentState = { providerStatus: 'CANC', status: 'cancelled', messages: [] }
        const { o1, cancelPayment } = stopped(CANCELLED, { providerStatus: 'ACTC', status: 'accepted', messages: [] }, CANC)
        cancelPayment.mockResolvedValue({ outcome: 'needs_authorisation', providerStatus: 'ACTC' })

        expect(await poll()).toMatchObject({ orders: [{ id: 'o1', status: 'submitted', signing_stopped: true }], sign_anew: [], follow_up: true })
        expect(o1).toMatchObject({ status: 'submitted', signed_at: null })

        expect(await poll()).toMatchObject({ orders: [], sign_anew: ['o1'], follow_up: false })
      })

      it('is asked about for as long as it may wait for a reason and one pause more, and not at all after a failure that only the bank or another signer can help', async () => {
        const { history, getPaymentState } = stopped(CANCELLED, down)
        expect(await poll()).toMatchObject({ failure_code: CANCELLED, follow_up: true })
        pass(149)
        expect(await poll()).toMatchObject({ follow_up: true })
        pass(1)
        // Left to the status sync, and shown as what it is.
        expect(await poll()).toMatchObject({ orders: [{ id: 'o1', signing_stopped: true }], sign_anew: [], follow_up: false })
        expect(getPaymentState).toHaveBeenCalledTimes(3)

        // A stop that took its time: it is let go from the last cancel the bank did not confirm.
        history.push({ company_id: COMPANY, payment_order_id: 'o1', batch_id: 'batch-1', event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', provider_payment_id: 'pay-1', reason: CANCELLED }, occurred_at: new Date().toISOString() })
        pass(149)
        expect(await poll()).toMatchObject({ follow_up: true })
        pass(1)
        expect(await poll()).toMatchObject({ follow_up: false })

        for (const forGood of ['PSU_RIGHTS_MISSING', 'DEBTOR_ACCOUNT_INVALID']) {
          stopped(forGood, down)
          expect(await poll()).toMatchObject({ failure_code: forGood, orders: [{ id: 'o1', signing_stopped: true }], sign_anew: [], follow_up: false })
        }
      })

      describe('of two', () => {
        const two = (pollSigning: ReturnType<typeof failedWith>, getPaymentState: PaymentInitiationProvider['getPaymentState']) => {
          registerPaymentInitiationProvider(fakeProvider({ pollSigning, getPaymentState, cancelPayment: vi.fn().mockResolvedValue({ outcome: 'not_cancelled', providerStatus: 'RCVD', unsigned: true }) }))
          holdSigning(db, { ...signing, signing_started_at: new Date().toISOString() }, inSigning.map((o) => ({ ...o })), happened(SENT))
        }

        it('offers neither to be signed anew while the bank keeps the other', async () => {
          two(failedWith(CANCELLED), vi.fn().mockImplementation(async (_party: unknown, id: string) => {
            if (id === 'pay-2') throw down
            return RCVD
          }))
          expect(await poll()).toMatchObject({ orders: [{ id: 'o2', signing_stopped: true }], sign_anew: [], follow_up: true })
        })

        it('asks first about the one asked about longest ago, when the bank is too slow for both', async () => {
          const getPaymentState = vi.fn().mockImplementation(async () => {
            pass(21)
            return RCVD
          })
          two(failedWith('RAW'), getPaymentState)
          await poll()
          await poll()
          expect(getPaymentState.mock.calls.map(([, id]) => id)).toEqual(['pay-1', 'pay-2'])
        })
      })
    })

    it('tells the reason one of its payments carries, about who signs, though the bank confirmed every cancel', async () => {
      const provider = fakeProvider({
        pollSigning: failedWith('RAW'),
        getPaymentState: vi.fn().mockImplementation(async (_party: unknown, id: string) => ({ providerStatus: 'CANC', status: 'cancelled', messages: [], ...(id === 'pay-2' ? { refusalCode: 'PSU_RIGHTS_MISSING' } : {}) })),
      })
      registerPaymentInitiationProvider(provider)
      const orders = inSigning.map((o) => ({ ...o }))
      holdSigning(db, { ...signing }, orders)

      expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { failure_code: 'PSU_RIGHTS_MISSING', sign_anew: [], refused_payments: [], follow_up: false } })
      expect(orders.map((o) => o.status)).toEqual(['approved', 'approved'])
    })

    it('tells why it stopped however long the history of its payments is', async () => {
      registerPaymentInitiationProvider(fakeProvider())
      holdSigning(db, batch({ status: 'failed', signing_target: 'payment', order_count: 1 }), [waitingOrder('o1', 1, { status: 'cancelled' })])
      const before = Array.from({ length: 1000 }, (): HistoryEvent => ({ event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED' } }))
      happened(...before, { event_type: 'error', payment_order_id: null, detail: { code: 'PSU_RIGHTS_MISSING', stage: 'signing' } })

      expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { failure_code: 'PSU_RIGHTS_MISSING' } })
      // Events of the same moment keep their place from one page to the next.
      expect(db.findCalls('payment_order_events', 'order')).toContainEqual(['id', { ascending: true }])
    })

    it('says no more than where its payments stand of a signing that stopped before a BankID ended', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      holdSigning(db, batch({ status: 'failed', signing_target: 'payment', order_count: 1 }), [waitingOrder('o1', 1, { status: 'failed', provider_payment_id: null })])

      expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { status: 'failed', failure_code: null, orders: [{ id: 'o1', status: 'failed' }], sign_anew: [], follow_up: false } })
      expect(provider.getPaymentState).not.toHaveBeenCalled()
    })

    describe('with a payment that a person had asked to cancel while it was open, which the bank had not confirmed', () => {
      async function bankIdEnds(...before: HistoryEvent[]) {
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('SIGNING_SESSION_EXPIRED') }))
        const o1 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
        holdSigning(db, single(), [o1])
        happened(...before)
        return { o1, result: await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER }) }
      }

      it('ends it when the bank confirms the cancel now: it does not come back to be signed', async () => {
        const { o1, result } = await bankIdEnds(SENT, ...CANCEL_ASKED)

        expect(releases()).toEqual([])
        expect(o1).toMatchObject({ status: 'cancelled', provider_status: 'CANC' })
        expect(events()).toContainEqual(expect.objectContaining({ payment_order_id: 'o1', event_type: 'status_changed', from_status: 'submitted', to_status: 'cancelled', provider_status: 'CANC' }))
        expect(result).toMatchObject({ ok: true, data: { status: 'failed', orders: [{ id: 'o1', status: 'cancelled' }], sign_anew: [] } })
      })

      it.each([
        { when: 'they signed it again since', before: [SENT, ...CANCEL_ASKED, { event_type: 'rebatched' }] },
        { when: 'that was of an earlier payment of it', before: [SENT, ...CANCEL_ASKED, SENT] },
        { when: 'it was Accounted that asked, for an invoice that had closed: the database reads the invoice again', before: [SENT, { event_type: 'cancel_requested', detail: { source: 'invoice_closed' } }] },
      ])('lets it go as before when $when', async ({ before }) => {
        const { o1, result } = await bankIdEnds(...before)

        expect(releases()).toEqual([expect.objectContaining({ p_order_id: 'o1', p_provider_payment_id: 'pay-1', p_reason: 'SIGNING_SESSION_EXPIRED' })])
        expect(o1.status).toBe('approved')
        expect(result).toMatchObject({ ok: true, data: { orders: [], sign_anew: ['o1'] } })
      })

      it('lets it go as before when its history cannot be read, and keeps it for the status sync when its end cannot be written', async () => {
        db.setTable('payment_order_events', (chain) => (chain.some(({ method }) => method === 'insert') ? { data: null } : { data: null, error: { message: 'connection lost' } }))
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('SIGNING_SESSION_EXPIRED') }))
        const o1 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
        holdSigning(db, single(), [o1])
        expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { orders: [], sign_anew: ['o1'] } })
        expect(releases()).toHaveLength(1)

        happened(SENT, ...CANCEL_ASKED)
        const o2 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
        holdSigning(db, single(), [o2])
        const held = rowsTable([o2])
        db.setTable('payment_orders', (chain) =>
          chain.some(({ method, args }) => method === 'update' && (args[0] as { status?: string }).status === 'cancelled') ? { data: null, error: { message: 'connection lost' } } : held(chain),
        )
        expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { orders: [{ id: 'o1', status: 'submitted' }], sign_anew: [] } })
        expect(releases()).toHaveLength(1)
      })
    })

    it('answers that a payment was cancelled when its invoice was paid meanwhile, and that the other one waits to be signed again', async () => {
      registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('DAILY_PAYMENT_LIMIT_EXCEEDED') }))
      const orders = inSigning.map((o) => ({ ...o }))
      holdSigning(db, { ...signing }, orders)
      const letGo = (id: string, to: 'approved' | 'cancelled') => {
        Object.assign(orders.find((o) => o.id === id)!, { status: to, batch_id: null, provider_payment_id: null })
        return { data: { ok: true, status: to } }
      }
      db.setTable('rpc:release_payment_order', () => {
        const { p_order_id } = releases().at(-1) as { p_order_id: string }
        return letGo(p_order_id, p_order_id === 'o1' ? 'cancelled' : 'approved')
      })

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(result).toMatchObject({ ok: true, data: { status: 'failed', failure_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED', orders: [{ id: 'o1', status: 'cancelled' }, { id: 'o2', status: 'approved' }], sign_anew: [] } })
    })

    it("keeps the bank's reason on an order it holds, so a later rejection without one still names the cause", async () => {
      // The bank refused the BankID for missing rights, would not cancel the
      // payment or say where it stood, and later rejected it without saying why.
      const getPaymentState = vi.fn().mockRejectedValue(new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503))
      const provider = fakeProvider({ pollSigning: failedWith('PSU_RIGHTS_MISSING'), cancelPayment: vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }), getPaymentState })
      registerPaymentInitiationProvider(provider)
      const o1 = waitingOrder('o1', 1, { status: 'awaiting_signature' })
      holdSigning(db, single(), [o1])

      await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })
      expect(o1).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1', provider_error_code: 'PSU_RIGHTS_MISSING' })

      await applyProviderState(db.supabase as never, { ...o1 }, { providerStatus: 'RJCT', status: 'rejected', messages: [] }, null, log as never)
      expect(o1).toMatchObject({ status: 'rejected', provider_error_code: 'PSU_RIGHTS_MISSING' })
    })

    describe('when the bank refuses a basket for one of its payments', () => {
      const refusedRead = (id: string, answer: ProviderPaymentState | Error) =>
        vi.fn().mockImplementation(async (_party: unknown, paymentId: string) => {
          if (paymentId !== id) return { providerStatus: 'CANC', status: 'cancelled', messages: [] }
          if (answer instanceof Error) throw answer
          return answer
        })
      // What Open Payments answered about the one payment Nordea refused, after the basket failed.
      const REFUSED: ProviderPaymentState = { providerStatus: 'CANC', status: 'cancelled', messages: ['FORMAT_ERROR'], refusalCode: 'FORMAT_ERROR' }
      const NAME = 'Anna Maria Elisabeth Exempelsson Provnamn'
      const basket = () => inSigning.map((o) => ({ ...o, payee_name: NAME }))

      it('names the payment that caused it, keeps its reason on its order, and writes no name or account anywhere', async () => {
        const provider = fakeProvider({ pollSigning: failedWith('PAYMENT_FAILED'), cancelPayment: vi.fn().mockResolvedValue({ outcome: 'not_cancelled', providerStatus: null }), getPaymentState: refusedRead('pay-2', REFUSED) })
        registerPaymentInitiationProvider(provider)
        const orders = basket()
        holdSigning(db, { ...signing }, orders)

        const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

        // The bank closed them all with the signing, whatever it answered to the cancels: the refused one ends with it, and the other is free to be signed without it.
        expect(result).toMatchObject({ ok: true, data: { status: 'failed', failure_code: 'PAYMENT_FAILED', sign_anew: ['o1'], refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }] } })
        expect(orders.map((o) => [o.status, o.provider_error_code])).toEqual([['approved', null], ['cancelled', 'FORMAT_ERROR']])
        expect(events()).toContainEqual(expect.objectContaining({ payment_order_id: 'o2', batch_id: 'batch-1', event_type: 'error', detail: { code: 'FORMAT_ERROR', stage: 'payment_refused' } }))
        const written = JSON.stringify([events(), log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])
        expect(written).not.toContain('Exempelsson')
        expect(written).not.toContain('50501055')
      })

      it('offers the other payments to sign anew without it, when the bank confirmed every cancel', async () => {
        const provider = fakeProvider({ pollSigning: failedWith('PAYMENT_FAILED'), getPaymentState: refusedRead('pay-2', REFUSED) })
        registerPaymentInitiationProvider(provider)
        const orders = basket()
        holdSigning(db, { ...signing }, orders)

        const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

        expect(orders.map((o) => o.status)).toEqual(['approved', 'approved'])
        expect(result).toMatchObject({ ok: true, data: { sign_anew: ['o1'], refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }] } })
      })

      it.each([
        ['the bank does not answer', new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)],
        ['the payment carries no reason', { providerStatus: 'RJCT', status: 'rejected', messages: [] } as ProviderPaymentState],
        ['its reason is the signing\'s own', { providerStatus: 'RJCT', status: 'rejected', messages: ['PAYMENT_FAILED'], refusalCode: 'PAYMENT_FAILED' } as ProviderPaymentState],
        ['its reason is another name for the signing\'s', { providerStatus: 'RJCT', status: 'rejected', messages: ['BASKET_PAYMENTS_PARTIALLY_REJECTED'], refusalCode: 'BASKET_PAYMENTS_PARTIALLY_REJECTED' } as ProviderPaymentState],
        ['its reason is text, not a code', { providerStatus: 'RJCT', status: 'rejected', messages: ['Invalid name Exempelsson'], refusalCode: 'Invalid name Exempelsson' } as ProviderPaymentState],
        ['it still waits', { providerStatus: 'RCVD', status: 'submitted', messages: ['INFO'] } as ProviderPaymentState],
      ])('names none when %s, and ends the signing all the same', async (_name, answer) => {
        const provider = fakeProvider({ pollSigning: failedWith('PAYMENT_FAILED'), getPaymentState: refusedRead('pay-2', answer) })
        registerPaymentInitiationProvider(provider)
        const orders = basket()
        holdSigning(db, { ...signing }, orders)

        const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

        expect(result).toMatchObject({ ok: true, data: { status: 'failed', sign_anew: ['o1', 'o2'], refused_payments: [] } })
      })

      it('answers where the other payment stands when the bank took it all the same, and offers nothing to sign anew', async () => {
        const provider = fakeProvider({
          pollSigning: failedWith('BASKET_PAYMENTS_PARTIALLY_REJECTED'),
          cancelPayment: vi.fn().mockImplementation(async (_party: unknown, id: string) => (id === 'pay-1' ? { outcome: 'too_late', providerStatus: 'ACSP' } : { outcome: 'cancelled', providerStatus: 'CANC' })),
          getPaymentState: vi.fn().mockImplementation(async (_party: unknown, id: string) => (id === 'pay-1' ? { providerStatus: 'ACSP', status: 'accepted', messages: [] } : REFUSED)),
        })
        registerPaymentInitiationProvider(provider)
        const orders = basket()
        holdSigning(db, { ...signing }, orders)

        const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

        expect(result).toMatchObject({
          ok: true,
          data: { status: 'failed', orders: [{ id: 'o1', status: 'accepted' }], sign_anew: [], refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }] },
        })
      })

      it('keeps the orders whose cancel the bank did not confirm while it may still say which one it was, and asks the screen to poll on', async () => {
        const getPaymentState = vi.fn().mockResolvedValue({ providerStatus: 'RCVD', status: 'submitted', messages: [] })
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('PAYMENT_FAILED'), cancelPayment: vi.fn().mockResolvedValue({ outcome: 'not_cancelled', providerStatus: null }), getPaymentState }))
        const orders = basket()
        holdSigning(db, { ...signing }, orders)

        expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { sign_anew: [], follow_up: true } })

        expect(orders.map((o) => [o.status, o.provider_error_code])).toEqual([['submitted', 'PAYMENT_FAILED'], ['submitted', 'PAYMENT_FAILED']])
      })

      it('applies nothing to an order that has another payment by the time the bank answers', async () => {
        const orders = basket()
        const getPaymentState = vi.fn().mockImplementation(async (_party: unknown, id: string) => {
          // Let go and sent again meanwhile: what is read is the earlier payment.
          if (id === 'pay-2') Object.assign(orders[1]!, { batch_id: 'batch-2', provider_payment_id: 'pay-9' })
          return { providerStatus: 'CANC', status: 'cancelled', messages: [] }
        })
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('PAYMENT_FAILED'), cancelPayment: vi.fn().mockResolvedValue({ outcome: 'not_cancelled', providerStatus: null }), getPaymentState }))
        holdSigning(db, { ...signing }, orders)

        await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

        expect(orders.map((o) => [o.status, o.batch_id])).toEqual([['approved', null], ['submitted', 'batch-2']])
      })

      it('reads on past a payment that cannot be read, and gives up on a bank that does not answer', async () => {
        const down = new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)
        const four = ['o1', 'o2', 'o3', 'o4'].map((id, i) => ({ ...basket()[0]!, id, end_to_end_id: `e2e-${id}`, provider_payment_id: `pay-${i + 1}` }))
        const once = vi.fn().mockRejectedValueOnce(down).mockImplementation(async (_party: unknown, id: string) => (id === 'pay-4' ? REFUSED : { providerStatus: 'CANC', status: 'cancelled', messages: [] }))
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('BASKET_PAYMENTS_PARTIALLY_REJECTED'), getPaymentState: once }))
        holdSigning(db, { ...signing }, four.map((o) => ({ ...o })))
        expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { refused_payments: [{ id: 'o4', code: 'FORMAT_ERROR' }] } })

        const never = vi.fn().mockRejectedValue(down)
        resetPaymentInitiationProviders()
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('PAYMENT_FAILED'), getPaymentState: never }))
        holdSigning(db, { ...signing }, four.map((o) => ({ ...o })))
        expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { status: 'failed', refused_payments: [] } })
        expect(never).toHaveBeenCalledTimes(3)
      })

      it('asks nothing about the payments when the BankID was cancelled: no payment was refused', async () => {
        const getPaymentState = vi.fn()
        registerPaymentInitiationProvider(fakeProvider({ pollSigning: failedWith('USER_CANCEL'), getPaymentState }))
        holdSigning(db, { ...signing }, basket())

        await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

        expect(getPaymentState).not.toHaveBeenCalled()
      })
    })

    it('never cancels a payment that moved on while the bank answered', async () => {
      const orders = inSigning.map((o) => ({ ...o }))
      const provider = fakeProvider({
        // Meanwhile o1 left this signing for another payment, and o2 was signed in another session.
        pollSigning: vi.fn().mockImplementation(async () => {
          Object.assign(orders[0]!, { provider_payment_id: 'pay-elsewhere' })
          Object.assign(orders[1]!, { status: 'accepted' })
          return { state: 'failed', challenge: null, failureCode: 'USER_CANCEL' }
        }),
      })
      registerPaymentInitiationProvider(provider)
      holdSigning(db, { ...signing }, orders)

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(provider.cancelPayment).not.toHaveBeenCalled()
      expect(releases()).toEqual([])
      expect(result).toMatchObject({ ok: true, data: { sign_anew: [] } })
    })
  })

  it.each(['DEBTOR_ACCOUNT_INVALID', 'PSU_RIGHTS_MISSING', 'BANK_AGREEMENT_MISSING', 'PSU_OPEN_BANKING_RIGHTS_MISSING', 'PAYMENT_PRODUCT_AGREEMENT_MISSING', 'KYC_INVALID', 'BANKID_EXTENDED_USE_REQUIRED', 'AMOUNT_LIMITATION_CONTROL_FAILED', 'DAILY_PAYMENT_LIMIT_EXCEEDED', 'PSU_ACCOUNT_LIMIT_EXCEEDED', 'PSU_CREDENTIALS_INVALID'])(
    'ends the signing for good on %s: the fix is in the online bank, so the payments are cancelled, the orders released, and nothing is offered to sign anew',
    async (code) => {
      const provider = fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode: code }) })
      registerPaymentInitiationProvider(provider)
      const orders = inSigning.map((o) => ({ ...o }))
      const signingRow = { ...signing }
      holdSigning(db, signingRow, orders)

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      expect(result).toMatchObject({ ok: true, data: { status: 'failed', failure_code: code, sign_anew: [] } })
      expect(provider.cancelPayment).toHaveBeenCalledTimes(2)
      expect(releases().map((r) => [r.p_order_id, r.p_provider_payment_id])).toEqual([['o1', 'pay-1'], ['o2', 'pay-2']])
      expect(orders.map((o) => o.status)).toEqual(['approved', 'approved'])
      expect(signingRow.status).toBe('failed')
    },
  )

  it('applies each payment status after a finalised signing, a second signer included', async () => {
    const provider = fakeProvider({
      pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
      getPaymentState: vi
        .fn()
        .mockResolvedValueOnce({ providerStatus: 'ACSP', status: 'accepted', messages: [] })
        .mockResolvedValueOnce({ providerStatus: 'PATC', status: 'awaiting_second_signer', messages: ['AUTHORISATION_PENDING_API'] }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: signing })
    db.setTable('payment_orders', [{ data: inSigning }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: inSigning }])

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result.ok).toBe(true)
    expect(orderPatches().map((p) => p.status)).toEqual(['accepted', 'awaiting_second_signer'])
    const batchPatch = db.findCalls('payment_order_batches', 'update').map(([p]) => (p as { status?: string }).status)
    expect(batchPatch).toContain('awaiting_second_signer')
  })

  describe('a payment the bank confirms after the rest of the signing (crm desk #1267)', () => {
    const secondsAgo = (s: number) => new Date(Date.now() - s * 1000).toISOString()
    const signed = (signedAt: string) => batch({ ...signing, status: 'signed', signed_at: signedAt })
    const acceptedO1 = waitingOrder('o1', 1, { status: 'accepted', provider_status: 'ACSP' })
    const lateO2 = waitingOrder('o2', 2, { status: 'awaiting_signature', provider_status: 'RCVD' })

    it('reports a payment still RCVD after a finalised BankID as the bank confirming it, not as waiting for a signature, and keeps following it', async () => {
      const provider = fakeProvider({
        pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
        getPaymentState: vi
          .fn()
          .mockResolvedValueOnce({ providerStatus: 'ACSP', status: 'accepted', messages: [] })
          .mockResolvedValueOnce({ providerStatus: 'RCVD', status: 'submitted', messages: [] }),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', [{ data: signing }, { data: null }, { data: signed(secondsAgo(0)) }])
      db.setTable('payment_orders', [{ data: inSigning }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: [acceptedO1, lateO2] }])

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      if (!result.ok || result.dryRun) throw new Error('unexpected')
      expect(result.data.status).toBe('signed')
      expect(result.data.follow_up).toBe(true)
      expect(result.data.orders).toEqual([
        expect.objectContaining({ id: 'o1', status: 'accepted', bank_confirming: false }),
        expect.objectContaining({ id: 'o2', status: 'awaiting_signature', bank_confirming: true }),
      ])
      // RCVD moved nothing: o2 only had its provider status written.
      expect(orderPatches().map((p) => p.status)).toEqual(['accepted', undefined])
      expect(orderPatches()[1]).toMatchObject({ provider_status: 'RCVD' })
    })

    it('reads that payment again on the next poll, and stops following once the bank accepted it', async () => {
      const provider = fakeProvider({
        pollSigning: vi.fn(),
        getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'ACSP', status: 'accepted', messages: [] }),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', { data: signed(secondsAgo(30)) })
      db.setTable('payment_orders', [
        { data: [acceptedO1, lateO2] },
        { data: [{ id: 'o2' }] },
        { data: [acceptedO1, waitingOrder('o2', 2, { status: 'accepted', provider_status: 'ACSP' })] },
      ])

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      if (!result.ok || result.dryRun) throw new Error('unexpected')
      // The BankID is over: only the late payment is read, the signing is not polled.
      expect(provider.pollSigning).not.toHaveBeenCalled()
      expect(provider.getPaymentState).toHaveBeenCalledTimes(1)
      expect(provider.getPaymentState).toHaveBeenCalledWith(expect.anything(), 'pay-2', 'swedish-giro')
      expect(orderPatches()).toEqual([expect.objectContaining({ status: 'accepted', provider_status: 'ACSP' })])
      expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'awaiting_signature'])
      expect(result.data.follow_up).toBe(false)
      expect(result.data.orders.every((o) => !o.bank_confirming)).toBe(true)
    })

    it('stops following when the bank executed it', async () => {
      registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'ACSC', status: 'executed', messages: [] }) }))
      db.setTable('payment_order_batches', { data: signed(secondsAgo(60)) })
      db.setTable('payment_orders', [
        { data: [acceptedO1, lateO2] },
        { data: [{ id: 'o2' }] },
        { data: [acceptedO1, waitingOrder('o2', 2, { status: 'executed', provider_status: 'ACSC' })] },
      ])

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      if (!result.ok || result.dryRun) throw new Error('unexpected')
      expect(orderPatches()).toEqual([expect.objectContaining({ status: 'executed' })])
      expect(result.data.follow_up).toBe(false)
    })

    it('keeps following while the bank still answers RCVD, never moving the order back', async () => {
      const provider = fakeProvider({ getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'RCVD', status: 'submitted', messages: [] }) })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', { data: signed(secondsAgo(90)) })
      db.setTable('payment_orders', [{ data: [acceptedO1, lateO2] }, { data: [{ id: 'o2' }] }, { data: [acceptedO1, lateO2] }])

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      if (!result.ok || result.dryRun) throw new Error('unexpected')
      expect(orderPatches()).toHaveLength(1)
      expect(orderPatches()[0]!.status).toBeUndefined()
      expect(events()).toEqual([])
      expect(result.data.follow_up).toBe(true)
      expect(result.data.orders[1]).toMatchObject({ status: 'awaiting_signature', bank_confirming: true })
    })

    it('hands the payment to the status sync once the follow-up window is over', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', { data: signed(new Date(Date.now() - FOLLOW_BANK_CONFIRMATION_MS - 1000).toISOString()) })
      db.setTable('payment_orders', { data: [acceptedO1, lateO2] })

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      if (!result.ok || result.dryRun) throw new Error('unexpected')
      expect(provider.getPaymentState).not.toHaveBeenCalled()
      expect(orderPatches()).toEqual([])
      expect(result.data.follow_up).toBe(false)
      // Still signed and still confirming at the bank: never shown as waiting for a signature.
      expect(result.data.orders[1]).toMatchObject({ status: 'awaiting_signature', bank_confirming: true })
    })

    it('reads nothing for anyone but the person who signed', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', { data: { ...signed(secondsAgo(10)), signer_user_id: 'someone-else' } })
      db.setTable('payment_orders', { data: [acceptedO1, lateO2] })

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

      if (!result.ok || result.dryRun) throw new Error('unexpected')
      expect(provider.getPaymentState).not.toHaveBeenCalled()
      expect(result.data).toMatchObject({ follow_up: false })
      expect(result.data.orders[1]).toMatchObject({ bank_confirming: true })
    })
  })
})

// SEB (Open Payments' answer, 2026-10-28): the first BankID of a basket
// finalises within seconds without a signature and leaves the payments PATC
// with AUTHORISATION_PENDING_API; the other signatory signs the same basket
// through a new authorisation under their own PSU-ID. Production, 20 Oct: a
// basket of two whose first BankID finalised in 1.98 s; nobody could give the
// second signature and SEB rejected the payments on the pay date.
describe('the second signature at a bank that takes it through the API', () => {
  /** The other signatory, typed in the dialog. */
  const SECOND = { personalNumber: '19850505-1238', ipAddress: '203.0.113.20', userAgent: 'UA2' }
  /** The move to awaiting_second_signer as applyProviderState records it when the adapter read the API from the bank. */
  const RECORDED = { messages: ['AUTHORISATION_PENDING_API'], second_signature_via_api: true }
  const recordedFor = (...ids: string[]) => ({ data: ids.map((id) => ({ payment_order_id: id, detail: RECORDED })) })
  const waiting = batch({
    status: 'awaiting_second_signer',
    provider_batch_id: 'basket-at-bank',
    provider_authorisation_id: 'auth-1',
    signing_method: 'qr',
    signer_user_id: USER,
    signing_started_at: '2026-10-20T12:39:00Z',
    signed_at: '2026-10-20T12:39:02Z',
  })
  /** The second signature started after the first BankID finalised. */
  const secondOpen = { ...waiting, provider_authorisation_id: 'auth-2', signing_started_at: '2026-10-20T12:45:00Z' }
  const patc = [
    waitingOrder('o1', 1, { status: 'awaiting_second_signer', provider_status: 'PATC' }),
    waitingOrder('o2', 2, { status: 'awaiting_second_signer', provider_status: 'PATC' }),
  ]
  const accepted = patc.map((o) => ({ ...o, status: 'accepted' as const, provider_status: 'ACTC' }))
  /** The adapter's answer for SEB's PATC (connect.ts maps the message). */
  const PATC_API = { providerStatus: 'PATC', status: 'awaiting_second_signer' as const, messages: ['AUTHORISATION_PENDING_API'], secondSignatureViaApi: true }
  const ACTC = { providerStatus: 'ACTC', status: 'accepted' as const, messages: [] }
  const second = () => startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: SECOND })
  const batchPatches = () => db.findCalls('payment_order_batches', 'update').map(([patch]) => patch as Record<string, unknown>)

  beforeEach(() => {
    // The payments were created with the first signatory's number, and the bank said the API for both.
    mock.storedBatchPsu.mockResolvedValue(KEPT_PSU)
    db.setTable('payment_order_events', recordedFor('o1', 'o2'))
  })

  it("starts a new authorisation on the same basket under the other signatory's PSU-ID, creating and cancelling nothing", async () => {
    const provider = fakeProvider({
      getPaymentState: vi.fn().mockResolvedValue(PATC_API),
      startSigning: vi.fn().mockResolvedValue({
        providerAuthorisationId: 'auth-2',
        method: 'qr',
        state: 'pending',
        challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.second', qrImage: null, redirectUrl: null },
        failureCode: null,
      }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', [{ data: waiting }, { data: waiting }, { data: secondOpen }])
    db.setTable('payment_orders', [{ data: patc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: patc }])

    const result = await second()

    // The screen follows it as a signing in progress, with the other signatory's challenge.
    expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', status: 'awaiting_signature', challenge: { qrData: 'bankid.qr.second' } } })
    expect(provider.startSigning).toHaveBeenCalledWith(
      expect.objectContaining({ signerPersonalNumber: '198505051238', psuIpAddress: '203.0.113.20' }),
      { kind: 'basket', providerBasketId: 'basket-at-bank' },
      'qr',
      null,
    )
    // Each payment was read first, with the PSU-ID it was created with.
    expect(provider.getPaymentState).toHaveBeenCalledTimes(2)
    expect(provider.getPaymentState).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: KEPT_PSU }), 'pay-1', 'swedish-giro')
    // The batch stays awaiting_second_signer and names this attempt, against the one it replaced.
    expect(batchPatches()).toEqual([expect.objectContaining({ provider_authorisation_id: 'auth-2', signing_method: 'qr', signer_user_id: USER, signing_started_at: expect.any(String) })])
    expect(batchPatches()[0]).not.toHaveProperty('status')
    expect(db.findCalls('payment_order_batches', 'eq')).toEqual(expect.arrayContaining([['status', 'awaiting_second_signer'], ['provider_authorisation_id', 'auth-1']]))
    expect(events()).toContainEqual(expect.objectContaining({ event_type: 'signing_started', batch_id: 'batch-1', detail: { method: 'qr', second_signature: true } }))
    // Nothing at the bank is made or undone, and the payments keep the first PSU-ID.
    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(provider.createSigningBasket).not.toHaveBeenCalled()
    expect(provider.cancelPayment).not.toHaveBeenCalled()
    expect(mock.rememberBatchPsu).not.toHaveBeenCalled()
  })

  it.each([
    ["on the bank's own page", 'redirect' as const, 'redirect', true],
    ['with a BankID in our screen, whatever the payments come to', 'qr' as const, 'qr', undefined],
  ])('is given the way the first was, which the payments were made for: %s', async (_, first, way, page) => {
    const much = patc.map((o) => ({ ...o, amount: 2_000_000 }))
    const provider = fakeProvider({ getPaymentState: vi.fn().mockResolvedValue(PATC_API) })
    registerPaymentInitiationProvider(provider)
    const signedOnce = { ...waiting, signing_method: first }
    db.setTable('payment_order_batches', [{ data: signedOnce }, { data: signedOnce }, { data: secondOpen }])
    db.setTable('payment_orders', [{ data: much }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: much }])
    db.setTable('supplier_invoices', { data: [invoiceFor('o1', { remaining_amount: 2_000_000 }), invoiceFor('o2', { remaining_amount: 2_000_000 })] })

    expect(await startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: SECOND, returnOrigin: 'https://app.accounted.se' })).toMatchObject({ ok: true })
    const [party, target, method] = vi.mocked(provider.startSigning).mock.calls[0]!
    expect([party.redirectPreferred, target, method]).toEqual([page, { kind: 'basket', providerBasketId: 'basket-at-bank' }, way])
  })

  it('refuses the number the first signature was made with: the bank waits for another person', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: waiting })
    db.setTable('payment_orders', { data: patc })

    const result = await startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: { ...SECOND, personalNumber: '19800101-9879' } })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SECOND_SIGNER_SAME_PERSON' })
    expect(provider.getPaymentState).not.toHaveBeenCalled()
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('asks for no BankID once an invoice in it is paid or credited: signed, the bank would pay it again', async () => {
    const provider = fakeProvider({ getPaymentState: vi.fn().mockResolvedValue(PATC_API) })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', [{ data: waiting }, { data: waiting }])
    db.setTable('payment_orders', [{ data: patc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: patc }])
    db.setTable('supplier_invoices', { data: [invoiceFor('o1'), invoiceFor('o2', { status: 'paid', remaining_amount: 0 })] })

    expect(await second()).toMatchObject({ ok: false, code: 'PAYMENT_SECOND_SIGNATURE_INVOICE_CLOSED', details: { orders: ['o2'] } })
    expect(provider.startSigning).not.toHaveBeenCalled()
    // The first signature stands, and what becomes of the payment is the person's to say.
    expect(provider.cancelPayment).not.toHaveBeenCalled()
    expect(batchPatches()).toEqual([])
  })

  it('refuses where the bank takes the second signature in its online bank, before asking the bank anything', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: waiting })
    db.setTable('payment_orders', { data: patc })
    db.setTable('payment_order_events', recordedFor('o1'))

    expect(await second()).toMatchObject({ ok: false, code: 'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK' })
    expect(provider.getPaymentState).not.toHaveBeenCalled()
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('refuses a signing that does not wait for another signatory', async () => {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: batch({ status: 'awaiting_signature', provider_batch_id: 'basket-at-bank' }) })
    db.setTable('payment_orders', { data: patc })

    expect(await second()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' })
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it('leaves the payments and the first signature where they were when the bank refuses the start', async () => {
    const provider = fakeProvider({
      getPaymentState: vi.fn().mockResolvedValue(PATC_API),
      startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('No rights', 'PSU_RIGHTS_MISSING', false, 403)),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', [{ data: waiting }, { data: waiting }])
    db.setTable('payment_orders', [{ data: patc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: patc }])

    const result = await second()

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PSU_RIGHTS_MISSING' } })
    // A permanent code stops a first signing; here the first signature stands and someone else may sign.
    expect(provider.cancelPayment).not.toHaveBeenCalled()
    expect(releases()).toEqual([])
    expect(batchPatches()).toEqual([])
  })

  it('ends the signing without a BankID when the payments were signed in the online bank meanwhile', async () => {
    const provider = fakeProvider({ getPaymentState: vi.fn().mockResolvedValue(ACTC) })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', [{ data: waiting }, { data: waiting }, { data: null }, { data: { ...waiting, status: 'signed' } }])
    db.setTable('payment_orders', [{ data: patc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: accepted }, { data: accepted }])

    const result = await second()

    expect(result).toMatchObject({ ok: true, data: { status: 'signed' } })
    expect(orderPatches().map((p) => p.status)).toEqual(['accepted', 'accepted'])
    expect(batchPatches()).toEqual([expect.objectContaining({ status: 'signed' })])
    expect(provider.startSigning).not.toHaveBeenCalled()
  })

  it("polls the second signature with the other signatory's number, and shows it as a signing in progress", async () => {
    const provider = fakeProvider({
      pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.3', qrImage: null, redirectUrl: null }, failureCode: null }),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: secondOpen })
    db.setTable('payment_orders', { data: patc })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SECOND })

    expect(result).toMatchObject({ ok: true, data: { status: 'awaiting_signature', challenge: { qrData: 'bankid.qr.3' } } })
    expect(provider.pollSigning).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: '198505051238' }), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'auth-2', 'qr')
  })

  it('asks who signed when the poll does not say, and never names whoever is logged in to the bank', async () => {
    vi.stubEnv('BANKID_ENCRYPTION_KEY', 'ab'.repeat(32))
    const provider = fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode: 'PSU_CREDENTIALS_INVALID' }) })
    registerPaymentInitiationProvider(provider)
    db.setTable('bankid_identities', { data: { personal_number_enc: encryptPersonalNumberForStorage(KEPT_PSU) } })
    db.setTable('payment_order_batches', { data: secondOpen })
    db.setTable('payment_orders', { data: patc })

    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: { ...SECOND, personalNumber: null } })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
    expect(provider.pollSigning).not.toHaveBeenCalled()
    expect(batchPatches()).toEqual([])
    vi.unstubAllEnvs()
  })

  it('never lets the holder of a private account stand in for the other signatory, at the start or on the poll', async () => {
    // A self-hosted installation with a connector key, the one place the
    // holder of a private agreement is named when nobody typed a number
    // (party.ts). An enskild firma's private agreement: the company's number is
    // its owner's personnummer. The other signatory typed nothing and has no
    // number on file.
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    try {
      db.setTable('company_settings', { data: { org_number: '900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      const privatePatc = patc.map((o) => ({ ...o, debtor_snapshot: { ...o.debtor_snapshot, psu_type: 'personal' } }))
      const nothingTyped = { personalNumber: null, ipAddress: '203.0.113.20', userAgent: 'UA2' }
      const provider = fakeProvider({
        getPaymentState: vi.fn().mockResolvedValue(PATC_API),
        pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.3', qrImage: null, redirectUrl: null }, failureCode: null }),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', { data: waiting })
      db.setTable('payment_orders', { data: privatePatc })

      expect(await startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: nothingTyped })).toMatchObject({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(provider.startSigning).not.toHaveBeenCalled()

      db.setTable('payment_order_batches', { data: secondOpen })
      expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: nothingTyped })).toMatchObject({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(provider.pollSigning).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('reads each payment once the second signature finalised and ends the signing signed', async () => {
    const provider = fakeProvider({
      pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
      getPaymentState: vi.fn().mockResolvedValue(ACTC),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', [{ data: secondOpen }, { data: null }, { data: { ...secondOpen, status: 'signed' } }])
    db.setTable('payment_orders', [{ data: patc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: accepted }])

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SECOND })

    expect(result).toMatchObject({ ok: true, data: { status: 'signed', second_signature_here: false } })
    expect(provider.getPaymentState).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: KEPT_PSU }), 'pay-2', 'swedish-giro')
    expect(orderPatches().map((p) => p.status)).toEqual(['accepted', 'accepted'])
    expect(batchPatches()).toEqual([expect.objectContaining({ status: 'signed', signed_at: expect.any(String) })])
    expect(db.findCalls('payment_order_batches', 'eq')).toContainEqual(['provider_authorisation_id', 'auth-2'])
  })

  it('leaves the payments and the first signature where they were when the second BankID is cancelled, and ends only that attempt', async () => {
    const provider = fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode: 'USER_CANCEL' }) })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', [{ data: secondOpen }, { data: [{ id: 'batch-1' }] }])
    db.setTable('payment_orders', { data: patc })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SECOND })

    expect(result).toMatchObject({ ok: true, data: { status: 'awaiting_second_signer', failure_code: 'USER_CANCEL', second_signature_here: true } })
    // No BankID runs any more: the attempt is closed, its batch still waits for the other signatory.
    expect(batchPatches()).toEqual([{ signing_started_at: null }])
    expect(db.findCalls('payment_order_batches', 'eq')).toEqual(expect.arrayContaining([['status', 'awaiting_second_signer'], ['provider_authorisation_id', 'auth-2']]))
    expect(orderPatches()).toEqual([])
    expect(provider.cancelPayment).not.toHaveBeenCalled()
    expect(events().filter((e) => e.event_type === 'error')).toEqual([expect.objectContaining({ detail: { code: 'USER_CANCEL', stage: 'second_signature' } })])

    // A later poll of the closed attempt asks the bank nothing and logs nothing.
    db.setTable('payment_order_batches', { data: { ...secondOpen, signing_started_at: null } })
    const later = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SECOND })
    expect(later).toMatchObject({ ok: true, data: { status: 'awaiting_second_signer', failure_code: null } })
    expect(provider.pollSigning).toHaveBeenCalledTimes(1)
    expect(events().filter((e) => e.event_type === 'error')).toHaveLength(1)
  })

  it("says after the first BankID that the other signatory signs here, from the bank's message", async () => {
    const provider = fakeProvider({
      pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
      getPaymentState: vi.fn().mockResolvedValue(PATC_API),
    })
    registerPaymentInitiationProvider(provider)
    const first = { ...waiting, status: 'awaiting_signature' as const, signed_at: null }
    db.setTable('payment_order_batches', [{ data: first }, { data: null }, { data: waiting }])
    db.setTable('payment_orders', [
      { data: patc.map((o) => ({ ...o, status: 'awaiting_signature' as const, provider_status: 'RCVD' })) },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o2' }] },
      { data: patc },
    ])

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({ ok: true, data: { status: 'awaiting_second_signer', second_signature_here: true } })
    // The move to awaiting_second_signer keeps the bank's message: the record the signal is read from.
    expect(events()).toContainEqual(expect.objectContaining({ event_type: 'status_changed', to_status: 'awaiting_second_signer', detail: RECORDED }))
    expect(db.findCalls('payment_order_events', 'eq')).toEqual(expect.arrayContaining([['to_status', 'awaiting_second_signer'], ['event_type', 'status_changed']]))
  })

  it('names the online bank when the bank did not say the API, and asks nothing at the bank until a second signature starts', async () => {
    const provider = fakeProvider({ pollSigning: vi.fn() })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_order_batches', { data: waiting })
    db.setTable('payment_orders', { data: patc })
    db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: { messages: ['SOMETHING_ELSE'] } }] })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({ ok: true, data: { status: 'awaiting_second_signer', second_signature_here: false } })
    expect(provider.pollSigning).not.toHaveBeenCalled()
  })

  // Issue #4875, the review of #4891: the party of the payments around a
  // second signature never meets the owner's check of a private agreement,
  // also when no number was kept for them.
  describe('on a self-hosted installation with a connector key, payments with no number kept', () => {
    const privatePatc = patc.map((o) => ({ ...o, debtor_snapshot: { ...o.debtor_snapshot, psu_type: 'personal' } }))
    const SECOND_PN = SECOND.personalNumber.replace(/\D/g, '')
    beforeEach(() => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
      vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
      mock.storedBatchPsu.mockResolvedValue(null)
      db.setTable('company_settings', { data: { org_number: '900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
    })
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('starts the second signature under the other signatory\'s number, never refused as not the owner', async () => {
      const provider = fakeProvider({
        getPaymentState: vi.fn().mockResolvedValue(PATC_API),
        startSigning: vi.fn().mockResolvedValue({
          providerAuthorisationId: 'auth-2',
          method: 'qr',
          state: 'pending',
          challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.second', qrImage: null, redirectUrl: null },
          failureCode: null,
        }),
      })
      registerPaymentInitiationProvider(provider)
      db.setTable('payment_order_batches', [{ data: waiting }, { data: waiting }, { data: secondOpen }])
      db.setTable('payment_orders', [{ data: privatePatc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: privatePatc }])

      const result = await second()

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', status: 'awaiting_signature' } })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', signerPersonalNumber: SECOND_PN }), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'qr', null)
      expect(provider.getPaymentState).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: SECOND_PN }), 'pay-1', 'swedish-giro')
      expect(db.tables()).not.toContain('companies')
    })

    it('reads each payment once that signature finalised, never refused as not the owner', async () => {
      const provider = fakeProvider({
        pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
        getPaymentState: vi.fn().mockResolvedValue(ACTC),
      })
      registerPaymentInitiationProvider(provider)
      const privateAccepted = privatePatc.map((o) => ({ ...o, status: 'accepted' as const, provider_status: 'ACTC' }))
      db.setTable('payment_order_batches', [{ data: secondOpen }, { data: null }, { data: { ...secondOpen, status: 'signed' } }])
      db.setTable('payment_orders', [{ data: privatePatc }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o2' }] }, { data: privateAccepted }])

      const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SECOND })

      expect(result).toMatchObject({ ok: true, data: { status: 'signed' } })
      expect(provider.getPaymentState).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: SECOND_PN }), 'pay-2', 'swedish-giro')
      expect(db.tables()).not.toContain('companies')
    })
  })
})

describe('sanitizedProviderMessage', () => {
  it("keeps the provider's words, short, with account numbers and personnummer masked", () => {
    expect(sanitizedProviderMessage(new PaymentProviderError('Creditor account 5050-1055 invalid for 19900101-1239', 'FORMAT_ERROR', false))).toBe(
      'Creditor account *** invalid for ***',
    )
    expect(sanitizedProviderMessage(new PaymentProviderError('x'.repeat(500), 'FORMAT_ERROR', false))).toHaveLength(200)
  })

  it('keeps no text from anything that is not a provider failure', () => {
    expect(sanitizedProviderMessage(new Error('duplicate key value violates unique constraint "uq_payment_orders_end_to_end"'))).toBeNull()
    expect(sanitizedProviderMessage('boom')).toBeNull()
  })
})

// Issue #4875. A payment from an enskild firma's private bank agreement names
// its signer in party.ts; these run the whole start, so what reaches the
// provider and the screen is what the party decided.
describe('a signing start on a sole trader\'s private bank agreement', () => {
  const OWNER = '199001012385'
  const privateOrder = (id: string) => order(id, { debtor_snapshot: { ...order(id).debtor_snapshot, psu_type: 'personal' } })
  const privateWaiting = (id: string, n: number, overrides: Parameters<typeof waitingOrder>[2] = {}) =>
    waitingOrder(id, n, { debtor_snapshot: { ...order(id).debtor_snapshot, psu_type: 'personal' }, ...overrides })
  const nothingTyped = { personalNumber: null, ipAddress: '203.0.113.10', userAgent: 'UA' }

  /** A key for the remember write, so it happens in the test and can be asserted (32 bytes, hex). */
  const REMEMBER_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'

  /** A person's own number on file, as a BankID login leaves it: the owner's unless another is given. */
  function onFile(personalNumber = OWNER) {
    vi.stubEnv('BANKID_ENCRYPTION_KEY', REMEMBER_KEY)
    db.setTable('bankid_identities', { data: { personal_number_enc: encryptPersonalNumberForStorage(personalNumber) } })
  }

  /** The first start test's bank and database, for two payments from the company's corporate agreement. */
  function twoCorporatePayments() {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', [
      { data: [order('o1'), order('o2')] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] },
      { data: [waitingOrder('o1', 1), waitingOrder('o2', 2)] },
      { data: [{ id: 'o1' }, { id: 'o2' }] },
      { data: [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: batch(), orders: [claimedOrder('o1'), claimedOrder('o2')] } })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank', status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) },
      { data: batch({ status: 'awaiting_signature' }) },
    ])
    return provider
  }

  /** The first start test's bank and database, for two payments from the owner's private account. */
  function twoPrivatePayments() {
    const provider = fakeProvider()
    registerPaymentInitiationProvider(provider)
    db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
    db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
    db.setTable('payment_orders', [
      { data: [privateOrder('o1'), privateOrder('o2')] }, // preview
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o1' }] },
      { data: [{ id: 'o2' }] },
      { data: [{ id: 'o2' }] },
      { data: [privateWaiting('o1', 1), privateWaiting('o2', 2)] },
      { data: [{ id: 'o1' }, { id: 'o2' }] },
      { data: [privateWaiting('o1', 1, { status: 'awaiting_signature' }), privateWaiting('o2', 2, { status: 'awaiting_signature' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', {
      data: { ok: true, batch: batch(), orders: [claimedOrder('o1', { debtor_snapshot: privateOrder('o1').debtor_snapshot }), claimedOrder('o2', { debtor_snapshot: privateOrder('o2').debtor_snapshot })] },
    })
    db.setTable('payment_order_batches', [
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank' }) },
      { data: batch({ provider_batch_id: 'basket-at-bank', status: 'awaiting_signature', provider_authorisation_id: 'auth-1' }) },
      { data: batch({ status: 'awaiting_signature' }) },
    ])
    return provider
  }

  describe('on a self-hosted installation with a connector key', () => {
    beforeEach(() => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
      vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    })
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('creates the payments and starts BankID as the owner when the owner, their own number on file, typed none, and tells the screen whose BankID it takes', async () => {
      const provider = twoPrivatePayments()
      onFile()

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })

      if (!result.ok || result.dryRun) throw new Error(`unexpected: ${JSON.stringify(result)}`)
      expect(provider.createPayment).toHaveBeenCalledTimes(2)
      for (const [party] of (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls) {
        expect(party).toMatchObject({ accountContext: 'private', signerPersonalNumber: OWNER, companyOrgNumber: '9001012385' })
      }
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', signerPersonalNumber: OWNER }), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'qr', null)
      // The payments are kept with the owner's number, so every later call to them sends it too.
      expect(mock.rememberBatchPsu).toHaveBeenCalledWith({ batchId: 'batch-1', companyId: COMPANY, personalNumber: OWNER, ipAddress: '203.0.113.10' })
      // The fact for the screen, and no number of anybody's.
      expect(result.data.account_holder_signs).toBe(true)
      expect(JSON.stringify(result.data)).not.toContain(OWNER.slice(2))
    })

    it('tells it on a second press too, whose first answer may never have reached the screen', async () => {
      registerPaymentInitiationProvider(
        fakeProvider({ pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.2', qrImage: null, redirectUrl: null }, failureCode: null }) }),
      )
      onFile()
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      db.setTable('payment_orders', { data: [privateWaiting('o1', 1, { status: 'awaiting_signature' }), privateWaiting('o2', 2, { status: 'awaiting_signature' })] })
      db.setTable('payment_order_batches', { data: batch({ status: 'awaiting_signature', provider_batch_id: 'basket-at-bank', provider_authorisation_id: 'auth-1', signing_method: 'qr', signer_user_id: USER }) })
      mock.storedBatchPsu.mockResolvedValue(OWNER)

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', challenge: { qrData: 'bankid.qr.2' }, account_holder_signs: true } })
    })

    it('refuses a typed number that is not the owner\'s before anything is claimed or reaches the bank', async () => {
      const provider = twoPrivatePayments()

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

      expect(result).toEqual({ ok: false, code: 'PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER' })
      expect(db.supabase.rpc).not.toHaveBeenCalledWith('claim_payment_orders_for_signing', expect.anything())
      expect(provider.getBankCapabilities).not.toHaveBeenCalled()
      expect(provider.createPayment).not.toHaveBeenCalled()
      expect(provider.createSigningBasket).not.toHaveBeenCalled()
      expect(provider.startSigning).not.toHaveBeenCalled()
      expect(mock.rememberBatchPsu).not.toHaveBeenCalled()
      expect(orderPatches()).toEqual([])
    })

    it('keeps who signs on the signing a refused start left waiting at the bank, to be signed again from the same screen', async () => {
      const provider = fakeProvider({
        startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'CONNECTOR_PAYMENTS_PROVIDER_FAILED', true, 503)),
      })
      registerPaymentInitiationProvider(provider)
      onFile()
      const single = batch({ signing_target: 'payment', order_count: 1, total_amount: 737.5 })
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      db.setTable('payment_orders', [{ data: [privateOrder('o1')] }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o1' }] }, { data: [privateWaiting('o1', 1)] }])
      db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', { debtor_snapshot: privateOrder('o1').debtor_snapshot })] } })
      db.setTable('payment_order_batches', { data: single })

      const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: nothingTyped })

      expect(result).toMatchObject({
        ok: false,
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
        details: { signing: { batch_id: 'batch-1', status: 'created', account_holder_signs: true } },
      })
      expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: OWNER }), expect.anything())
    })

    it('says whose BankID it takes on a restart too, when nothing was kept for the signing', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      onFile()
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      const same = batch({ provider_batch_id: 'basket-old' })
      const both = [privateWaiting('o1', 1), privateWaiting('o2', 2)]
      db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
      db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

      const result = await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: nothingTyped })

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', account_holder_signs: true } })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: OWNER }), { kind: 'basket', providerBasketId: 'basket-old' }, 'qr', null)
    })

    it('says whose BankID it takes on a signing reopened later, whose payments were kept with the owner\'s number', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      mock.storedBatchPsu.mockResolvedValue(OWNER)
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      const same = batch({ provider_batch_id: 'basket-old' })
      const both = [privateWaiting('o1', 1), privateWaiting('o2', 2)]
      db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
      db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

      const result = await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: nothingTyped })

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-1', account_holder_signs: true } })
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: OWNER }), { kind: 'basket', providerBasketId: 'basket-old' }, 'qr', null)
    })

    it('says nothing on a restart of payments kept with another number, which that number signs', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      mock.storedBatchPsu.mockResolvedValue(KEPT_PSU)
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      const same = batch({ provider_batch_id: 'basket-old' })
      const both = [privateWaiting('o1', 1), privateWaiting('o2', 2)]
      db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
      db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

      const result = await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: nothingTyped })

      if (!result.ok || result.dryRun) throw new Error(`unexpected: ${JSON.stringify(result)}`)
      expect(result.data).not.toHaveProperty('account_holder_signs')
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ signerPersonalNumber: KEPT_PSU }), { kind: 'basket', providerBasketId: 'basket-old' }, 'qr', null)
    })

    it('says whose BankID it takes when a restart recreates the payments after an expired BankID', async () => {
      const signedOnce = batch({ signing_target: 'payment', order_count: 1, provider_authorisation_id: 'auth-old' })
      const fresh = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1 })
      const provider = fakeProvider({
        startSigning: vi
          .fn()
          .mockRejectedValueOnce(new PaymentProviderError('format', 'FORMAT_ERROR', false, 400))
          .mockResolvedValueOnce({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.new', qrImage: null, redirectUrl: null }, failureCode: null }),
      })
      registerPaymentInitiationProvider(provider)
      onFile()
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1' }] })
      db.setTable('payment_order_batches', [
        { data: signedOnce },
        { data: signedOnce },
        { data: signedOnce },
        { data: signedOnce },
        { data: null },
        { data: fresh },
        { data: { ...fresh, status: 'awaiting_signature', provider_authorisation_id: 'auth-2' } },
        { data: { ...fresh, status: 'awaiting_signature', provider_authorisation_id: 'auth-2' } },
      ])
      db.setTable('payment_orders', [
        { data: [privateWaiting('o1', 1)] },
        { data: [privateWaiting('o1', 1)] },
        { data: [privateWaiting('o1', 1)] },
        { data: [privateWaiting('o1', 1)] },
        { data: [] },
        { data: { id: 'o1', status: 'submitted', outcome_unknown_at: null } },
        { data: [{ id: 'o1' }] },
        { data: [{ id: 'o1' }] },
        { data: [privateWaiting('o1', 2, { batch_id: 'batch-2' })] },
        { data: [{ id: 'o1' }] },
        { data: [privateWaiting('o1', 2, { batch_id: 'batch-2', status: 'awaiting_signature' })] },
      ])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: signedOnce, orders: [privateWaiting('o1', 1)] } })
      db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: fresh, orders: [claimedOrder('o1', { batch_id: 'batch-2', debtor_snapshot: privateOrder('o1').debtor_snapshot })] } })

      const result = await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: nothingTyped })

      expect(result).toMatchObject({ ok: true, data: { batch_id: 'batch-2', challenge: { qrData: 'bankid.qr.new' }, account_holder_signs: true } })
      expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', signerPersonalNumber: OWNER }), expect.anything())
    })

    it('says whose BankID it takes when the owner\'s number was typed, and never remembers it as the preparer\'s own', async () => {
      vi.stubEnv('BANKID_ENCRYPTION_KEY', REMEMBER_KEY)
      twoPrivatePayments()

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { ...nothingTyped, personalNumber: '900101-2385' } })

      if (!result.ok || result.dryRun) throw new Error(`unexpected: ${JSON.stringify(result)}`)
      expect(result.data).toMatchObject({ account_holder_signs: true })
      expect(mock.rememberBatchPsu).toHaveBeenCalledWith(expect.objectContaining({ personalNumber: OWNER }))
      expect(db.findCalls('company_payment_signers', 'upsert')).toEqual([])
    })

    it('asks an owner past 100 stored in ten digits for their number, and sends the twelve digits they type', async () => {
      // The ten digits of Skatteverket's 2012 test identity, for an owner born in 1912.
      const TEN = '1212121212'
      const provider = twoPrivatePayments()
      db.setTable('company_settings', { data: { org_number: `${TEN.slice(0, 6)}-${TEN.slice(6)}` } })

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(provider.createPayment).not.toHaveBeenCalled()

      // The same payments again, the number typed.
      const again = twoPrivatePayments()
      db.setTable('company_settings', { data: { org_number: `${TEN.slice(0, 6)}-${TEN.slice(6)}` } })
      const typed = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { ...nothingTyped, personalNumber: `19${TEN}` } })
      expect(typed).toMatchObject({ ok: true, data: { account_holder_signs: true } })
      expect(again.createPayment).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', signerPersonalNumber: `19${TEN}` }), expect.anything())
    })

    it('remembers nothing when the server named the owner', async () => {
      twoPrivatePayments()
      onFile()

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })

      expect(result).toMatchObject({ ok: true, data: { account_holder_signs: true } })
      expect(db.findCalls('company_payment_signers', 'upsert')).toEqual([])
    })

    it.each([
      ['nothing on file', null],
      ['someone else\'s number on file', KEPT_PSU],
    ])('asks for the number on a start with nothing typed when only the stored number would name the owner: %s', async (_name, someone) => {
      const provider = twoPrivatePayments()
      if (someone) onFile(someone)

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(db.supabase.rpc).not.toHaveBeenCalledWith('claim_payment_orders_for_signing', expect.anything())
      expect(provider.createPayment).not.toHaveBeenCalled()
      expect(orderPatches()).toEqual([])
    })

    it('asks an owner born 2012 whose number is stored with 19, and sends the ten digits they type with their own century', async () => {
      const TEN = '1212121212'
      const stored = `19${TEN.slice(0, 6)}-${TEN.slice(6)}`
      const provider = twoPrivatePayments()
      db.setTable('company_settings', { data: { org_number: stored } })

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(provider.createPayment).not.toHaveBeenCalled()

      const again = twoPrivatePayments()
      db.setTable('company_settings', { data: { org_number: stored } })
      const typed = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { ...nothingTyped, personalNumber: `${TEN.slice(0, 6)}-${TEN.slice(6)}` } })
      expect(typed).toMatchObject({ ok: true, data: { account_holder_signs: true } })
      expect(again.createPayment).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', signerPersonalNumber: `20${TEN}` }), expect.anything())
    })

    it('asks for the number on a restart with nothing typed and nothing kept when only the stored number would name the owner', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      const same = batch({ provider_batch_id: 'basket-old' })
      const both = [privateWaiting('o1', 1), privateWaiting('o2', 2)]
      db.setTable('payment_order_batches', [{ data: same }, { data: same }, { data: same }, { data: { ...same, status: 'awaiting_signature' } }, { data: same }])
      db.setTable('payment_orders', [{ data: both }, { data: both }, { data: both }, { data: [{ id: 'o1' }, { id: 'o2' }] }, { data: both }])
      db.setTable('rpc:rebatch_payment_orders_for_signing', { data: { ok: true, same: true, batch: same, orders: both } })

      expect(await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: nothingTyped })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(provider.startSigning).not.toHaveBeenCalled()
    })

    it('never remembers the owner\'s number typed for payments kept with a corporate agreement either', async () => {
      vi.stubEnv('BANKID_ENCRYPTION_KEY', REMEMBER_KEY)
      const provider = twoCorporatePayments()
      db.setTable('company_settings', { data: { org_number: '900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { ...nothingTyped, personalNumber: '900101-2385' } })

      expect(result.ok).toBe(true)
      expect(provider.createPayment).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'corporate', signerPersonalNumber: OWNER }), expect.anything())
      expect(db.findCalls('company_payment_signers', 'upsert')).toEqual([])
    })

    it('remembers an ordinary typed number on a corporate agreement, as today', async () => {
      vi.stubEnv('BANKID_ENCRYPTION_KEY', REMEMBER_KEY)
      twoCorporatePayments()

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

      expect(result.ok).toBe(true)
      expect(db.findCalls('company_payment_signers', 'upsert')).toEqual([[
        { company_id: ctx.companyId, user_id: USER, personal_number_enc: expect.any(String) },
        { onConflict: 'company_id,user_id' },
      ]])
      expect(db.tables()).not.toContain('companies')
    })

    it('refuses a company whose number is no person\'s before anything is claimed or reaches the bank', async () => {
      const provider = twoPrivatePayments()
      db.setTable('company_settings', { data: { org_number: '559538-6219' } })

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })

      expect(result).toEqual({ ok: false, code: 'PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN' })
      expect(db.supabase.rpc).not.toHaveBeenCalledWith('claim_payment_orders_for_signing', expect.anything())
      expect(provider.getBankCapabilities).not.toHaveBeenCalled()
      expect(provider.createPayment).not.toHaveBeenCalled()
      expect(orderPatches()).toEqual([])
    })

    it('settles who signs before an order dated on a non-bank day is moved: no order is written for a refusal', async () => {
      const weekend = () => [privateOrder('o1'), privateOrder('o2')].map((o) => ({ ...o, requested_execution_date: '2026-10-11' }))
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('company_settings', { data: { org_number: '19900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      db.setTable('payment_orders', { data: weekend() })

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER, today: '2026-10-11' })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER' })
      expect(orderPatches()).toEqual([])

      db.setTable('company_settings', { data: { org_number: '559538-6219' } })
      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped, today: '2026-10-11' })).toMatchObject({ ok: false, code: 'PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN' })
      expect(orderPatches()).toEqual([])
      expect(provider.createPayment).not.toHaveBeenCalled()
    })
  })

  describe('on hosted the same start is what it was', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('moves an order dated on a non-bank day before the party is built, as before', async () => {
      const provider = fakeProvider()
      registerPaymentInitiationProvider(provider)
      db.setTable('company_settings', { data: { org_number: '900101-2385' } })
      db.setTable('companies', { data: { entity_type: 'enskild_firma' } })
      db.setTable('payment_orders', [
        { data: [{ ...privateOrder('o1'), requested_execution_date: '2026-10-11' }] }, // preview: a Saturday
        { data: [{ id: 'o1' }] }, // back to draft
        { data: [{ id: 'o1' }] }, // the date
        { data: [{ id: 'o1' }] }, // approved again
      ])

      expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: nothingTyped, today: '2026-10-11' })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(orderPatches()).toEqual([
        expect.objectContaining({ status: 'draft' }),
        { requested_execution_date: '2026-10-12' },
        expect.objectContaining({ status: 'approved' }),
      ])
      expect(provider.createPayment).not.toHaveBeenCalled()
    })

    it('remembers a typed number as before, whoever it names', async () => {
      vi.stubEnv('BANKID_ENCRYPTION_KEY', REMEMBER_KEY)
      twoPrivatePayments()

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { ...nothingTyped, personalNumber: '900101-2385' } })

      expect(result.ok).toBe(true)
      expect(db.findCalls('company_payment_signers', 'upsert')).toHaveLength(1)
    })

    it('remembers the owner\'s number typed for payments kept with a corporate agreement, as before', async () => {
      vi.stubEnv('BANKID_ENCRYPTION_KEY', REMEMBER_KEY)
      twoCorporatePayments()
      db.setTable('company_settings', { data: { org_number: '900101-2385' } })

      const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { ...nothingTyped, personalNumber: '900101-2385' } })

      expect(result.ok).toBe(true)
      expect(db.findCalls('company_payment_signers', 'upsert')).toHaveLength(1)
    })

    it('refuses for a number when nothing was typed and nothing is on file, without reading the company\'s legal form', async () => {
      const provider = twoPrivatePayments()

      expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: nothingTyped })).toEqual({ ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' })
      expect(provider.createPayment).not.toHaveBeenCalled()
      expect(db.tables()).not.toContain('companies')
    })

    it('sends a typed number that is not the owner\'s to the bank as typed, and says nothing about a holder', async () => {
      const provider = twoPrivatePayments()

      const typed = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })

      if (!typed.ok || typed.dryRun) throw new Error(`unexpected: ${JSON.stringify(typed)}`)
      expect(provider.startSigning).toHaveBeenCalledWith(expect.objectContaining({ accountContext: 'private', signerPersonalNumber: SIGNER.personalNumber.replace(/\D/g, '') }), { kind: 'basket', providerBasketId: 'basket-at-bank' }, 'qr', null)
      expect(typed.data).not.toHaveProperty('account_holder_signs')
      expect(db.tables()).not.toContain('companies')
    })
  })
})
