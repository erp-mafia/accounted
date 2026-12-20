import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase } from '@/tests/helpers'
import { registerPaymentInitiationProvider, resetPaymentInitiationProviders } from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import { batch, CAPABLE, claimedOrder, COMPANY, EXECUTION_DAY, fakeProvider, order, SIGNER, USER, waitingOrder } from './fixtures'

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

import { startPaymentSigning } from '../signing'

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
