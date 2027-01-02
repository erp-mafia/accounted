import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase } from '@/tests/helpers'
import { registerPaymentInitiationProvider, resetPaymentInitiationProviders } from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import { batch, CAPABLE, claimedOrder, COMPANY, EXECUTION_DAY, fakeProvider, holdSigning, order, rowsTable, SIGNER, USER, waitingOrder } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown, storedBatchPsu: vi.fn(), rememberBatchPsu: vi.fn(), readMonth: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/payments/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/usage')>()),
  readBankPaymentsMonth: (...a: unknown[]) => mock.readMonth(...a),
}))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: (...a: unknown[]) => mock.storedBatchPsu(...a),
  rememberBatchPsu: (...a: unknown[]) => mock.rememberBatchPsu(...a),
}))

import { restartPaymentSigning, startPaymentSigning } from '../signing'

const DE_IBAN = 'DE89370400440532013000'
const ABROAD = {
  currency: 'EUR',
  amount: 130,
  payee_type: 'iban' as const,
  payee_bankgiro: null,
  payee_iban: DE_IBAN,
  payee_bic: 'COBADEFFXXX',
  payee_name: 'Beispiel GmbH',
  reference_type: 'message' as const,
  reference: 'RF18539007547034',
}
const CARD = {
  id: 'sup-1',
  iban: DE_IBAN,
  bic: 'COBADEFFXXX',
  bank_name: 'Commerzbank',
  address_line1: 'Hauptstrasse 1',
  address_line2: null,
  postal_code: '10115',
  city: 'Berlin',
  country: 'DE',
}

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.accounted.se')
  vi.stubEnv('OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS', COMPANY)
  resetPaymentInitiationProviders()
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '556677-8899' } },
    bankid_identities: { data: null },
    payment_order_events: { data: null },
    supplier_invoices: { data: [{ id: 'inv-o1', supplier_id: 'sup-1', company_id: COMPANY, status: 'approved', is_credit_note: false, remaining_amount: 130 }] },
    suppliers: { data: [CARD] },
    'rpc:release_payment_order': { data: { ok: true, status: 'approved' } },
  })
  mock.supabase = db.supabase
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: log as never }
  mock.storedBatchPsu.mockReset().mockResolvedValue(null)
  mock.rememberBatchPsu.mockReset().mockResolvedValue(undefined)
  mock.readMonth.mockReset().mockResolvedValue({ period: '2026-10', sent: [], included_payments: 10, cap_payments: 10, extra_offered: false, billed_above_included: false })
})

function orderPatches(): Array<Record<string, unknown>> {
  return db.findCalls('payment_orders', 'update').map(([patch]) => patch as Record<string, unknown>)
}

describe('startPaymentSigning: a payment abroad', () => {
  it('asks the quote right before the create, keeps it on the order and creates the payment under it with the bank name and address', async () => {
    const provider = fakeProvider({
      createPayment: vi.fn().mockResolvedValue({ providerPaymentId: 'pay-1', product: 'cross-border', providerStatus: 'RCVD', status: 'submitted', messages: [] }),
    })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1, total_amount: 130, currency: 'EUR' })
    db.setTable('payment_orders', [
      { data: [order('o1', ABROAD)] }, // preview
      { data: [{ id: 'o1' }] }, // create started
      { data: [{ id: 'o1' }] }, // quote kept
      { data: [{ id: 'o1' }] }, // id stored
      { data: [waitingOrder('o1', 1, { ...ABROAD, provider_payment_product: 'cross-border' })] },
      { data: [{ id: 'o1' }] },
      { data: [waitingOrder('o1', 1, { ...ABROAD, status: 'awaiting_signature', provider_payment_product: 'cross-border' })] },
    ])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', ABROAD)] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result.ok).toBe(true)
    expect(provider.createFxQuote).toHaveBeenCalledWith(expect.anything(), {
      sourceCurrency: 'SEK',
      targetCurrency: 'EUR',
      countryCode: 'DE',
      amount: 130,
      requestedExecutionDate: EXECUTION_DAY,
    })
    const quoteCall = (provider.createFxQuote as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    const createCall = (provider.createPayment as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    expect(quoteCall).toBeLessThan(createCall)
    expect(orderPatches()).toContainEqual(expect.objectContaining({ fx_quote_id: 'Q-1', fx_total_amount: 1441.23, fx_fee: 1.5, fx_rate: 11.0748 }))
    const instruction = (provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1]
    expect(instruction).toMatchObject({
      amount: 130,
      currency: 'EUR',
      fxQuoteId: 'Q-1',
      payee: {
        type: 'iban',
        iban: DE_IBAN,
        bic: 'COBADEFFXXX',
        bankName: 'Commerzbank',
        address: { street: 'Hauptstrasse 1', postalCode: '10115', city: 'Berlin', country: 'DE' },
      },
      reference: { type: 'message', value: 'RF18539007547034' },
    })
  })

  it('sends the whole payee name from Nordea too: the cut is for a Swedish account only', async () => {
    const name = 'Beispiel Maschinenbau und Anlagentechnik GmbH'
    const fields = { ...ABROAD, payee_name: name, debtor_snapshot: { ...order('o1').debtor_snapshot, bic: 'NDEASESS' } }
    const provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new Error('stop here')) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1, total_amount: 130, currency: 'EUR' })
    db.setTable('payment_orders', [{ data: [order('o1', fields)] }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', fields)] } })
    db.setTable('payment_order_batches', { data: single })

    await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER }).catch(() => undefined)

    expect((provider.createPayment as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toMatchObject({ payee: { type: 'iban', name } })
  })

  it('releases the order and sends nothing when the quote is refused', async () => {
    const provider = fakeProvider({ createFxQuote: vi.fn().mockRejectedValue(new Error('down')) })
    registerPaymentInitiationProvider(provider)
    const single = batch({ signing_target: 'payment', order_count: 1, total_amount: 130, currency: 'EUR' })
    db.setTable('payment_orders', [{ data: [order('o1', ABROAD)] }, { data: [{ id: 'o1' }] }, { data: [] }])
    db.setTable('rpc:claim_payment_orders_for_signing', { data: { ok: true, batch: single, orders: [claimedOrder('o1', ABROAD)] } })
    db.setTable('payment_order_batches', { data: single })

    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ABROAD_QUOTE_FAILED' })
    expect(provider.createPayment).not.toHaveBeenCalled()
    const releases = db.findCalls('rpc:release_payment_order', 'rpc').map(([args]) => args as Record<string, unknown>)
    expect(releases).toEqual([expect.objectContaining({ p_order_id: 'o1', p_reason: 'CREATE_NOT_SENT', p_provider_payment_id: null })])
  })

  it('refuses before anything moves: outside the pilot, more than one, an incomplete card, a bank without the product', async () => {
    const claim = () => db.findCalls('rpc:claim_payment_orders_for_signing', 'rpc')

    vi.stubEnv('OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS', '')
    registerPaymentInitiationProvider(fakeProvider())
    db.setTable('payment_orders', { data: [order('o1', ABROAD)] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENT_ABROAD_UNAVAILABLE' })

    vi.stubEnv('OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS', COMPANY)
    db.setTable('payment_orders', { data: [order('o1', ABROAD), order('o2', { ...ABROAD, supplier_invoice_id: 'inv-o1' })] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENT_ABROAD_ONE_AT_A_TIME' })

    db.setTable('payment_orders', { data: [order('o1', ABROAD)] })
    db.setTable('suppliers', { data: [{ ...CARD, postal_code: null }] })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ABROAD_PAYEE_INCOMPLETE',
      details: { missing: ['address'] },
    })

    db.setTable('suppliers', { data: [CARD] })
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider(fakeProvider({ getBankCapabilities: vi.fn().mockResolvedValue({ ...CAPABLE, crossBorder: false }) }))
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENT_ABROAD_BANK_UNSUPPORTED' })

    expect(claim()).toHaveLength(0)
  })
})

describe('restartPaymentSigning: a payment abroad whose quote has lapsed', () => {
  /** Made for a BankID, and quoted at `kronor` two hours ago; claimed again, it moves to batch-2. */
  function lapsed(kronor: number) {
    const old = batch({ signing_target: 'payment', order_count: 1, currency: 'EUR', signing_method: 'qr' })
    const next = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1, currency: 'EUR' })
    const o1 = waitingOrder('o1', 1, { ...ABROAD, provider_payment_product: 'cross-border', fx_total_amount: kronor, fx_quoted_at: new Date(Date.now() - 2 * 3_600_000).toISOString() })
    holdSigning(db, old, [o1])
    db.setTable('payment_order_batches', rowsTable([old, next]))
    db.setTable('rpc:claim_payment_orders_for_signing', () => {
      Object.assign(o1, { status: 'submitted', batch_id: next.id })
      return { data: { ok: true, batch: { ...next }, orders: [{ ...o1 }] } }
    })
    const provider = fakeProvider({ createPayment: vi.fn().mockResolvedValue({ providerPaymentId: 'pay-2', product: 'cross-border', providerStatus: 'RCVD', status: 'submitted', messages: [] }) })
    registerPaymentInitiationProvider(provider)
    return { provider, o1 }
  }
  const restart = (returnOrigin: string | null) => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER, returnOrigin })
  const paged = expect.objectContaining({ redirectPreferred: true })
  const here = expect.not.objectContaining({ redirectPreferred: true })

  it.each([
    ["for the bank's own page once it was more than the bank takes with a BankID", 3_000_000.01, paged, 'redirect'],
    ['for a BankID when it was no more than that', 3_000_000, here, 'qr'],
  ])('is made anew %s, and the old one is ended the way it was made', async (_, kronor, party, method) => {
    const { provider } = lapsed(kronor)

    expect(await restart('https://app.accounted.se')).toMatchObject({ ok: true, data: { batch_id: 'batch-2' } })
    expect(provider.cancelPayment).toHaveBeenCalledWith(here, 'pay-1', 'cross-border')
    expect(provider.createPayment).toHaveBeenCalledWith(party, expect.anything())
    expect(provider.startSigning).toHaveBeenCalledWith(party, expect.objectContaining({ providerPaymentId: 'pay-2' }), method, method === 'redirect' ? expect.objectContaining({ returnState: 'batch-2' }) : null)
  })

  it('is left as it is when no origin to come back to from that page is known', async () => {
    const { provider, o1 } = lapsed(3_000_000.01)

    expect(await restart(null)).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_origin' } })
    expect(provider.cancelPayment).not.toHaveBeenCalled()
    expect(o1).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1' })
  })
})
