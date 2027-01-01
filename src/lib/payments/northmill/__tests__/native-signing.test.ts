import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { registerPaymentInitiationProvider, resetPaymentInitiationProviders } from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import { batch, claimedOrder, COMPANY, fakeProvider, invoiceFor, order, USER, waitingOrder } from '@/lib/payments/orders/__tests__/fixtures'
const { store, sourceCurrent } = vi.hoisted(() => ({ store: { value: null as unknown }, sourceCurrent: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => store.value }))
vi.mock('../debtor', () => ({ nativeInvoiceSourceCurrent: sourceCurrent }))
vi.mock('@/lib/payments/usage', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/payments/usage')>(), readBankPaymentsMonth: async () => ({ period: '2031-10', sent: [], included_payments: 10, cap_payments: 10 }) }))
import { startPaymentSigning } from '@/lib/payments/orders/signing'
beforeEach(() => { vi.clearAllMocks(); resetPaymentInitiationProviders(); sourceCurrent.mockResolvedValue(true) })
describe('native signing through the shared lifecycle', () => {
  it('carries the bank session and digest through verification, create and signing without a typed personnummer', async () => {
    const provider = fakeProvider({ id: 'northmill' }), native = { provider: 'northmill' as const }
    registerPaymentInitiationProvider(provider)
    const single = batch({ ...native, signing_target: 'payment', order_count: 1 })
    const db = createTableMockSupabase({ company_settings: { data: { org_number: '556677-8899' } }, supplier_invoices: { data: [invoiceFor('o1')] },
      payment_order_events: { data: null }, payment_orders: [
        { data: [order('o1', native)] }, { data: [{ id: 'o1' }] }, { data: [{ id: 'o1' }] },
        { data: [waitingOrder('o1', 1, native)] }, { data: [{ id: 'o1' }] }, { data: [waitingOrder('o1', 1, { ...native, status: 'awaiting_signature' })] },
      ], 'rpc:claim_payment_orders_for_signing': { data: { ok: true, batch: single, orders: [claimedOrder('o1', native)] } },
      payment_order_batches: { data: single },
    })
    store.value = db.supabase
    const ctx = { supabase: db.supabase, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn() } } as unknown as OperationContext
    const signer = { personalNumber: null, ipAddress: null, userAgent: null, lookupOnFile: false, northmillSessionId: 'native-session', northmillDigest: 'a'.repeat(64) }
    const result = await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer })
    expect(result.ok).toBe(true)
    const boundParty = expect.objectContaining({ northmillSessionId: 'native-session', northmillOrderId: 'o1', northmillDigest: 'a'.repeat(64), signerPersonalNumber: null })
    expect(provider.getCompanyVerification).toHaveBeenCalledWith(boundParty)
    expect(provider.createPayment).toHaveBeenCalledWith(boundParty, expect.objectContaining({ orderId: 'o1', amount: 737.5 }))
    expect(provider.startSigning).toHaveBeenCalledWith(boundParty, { kind: 'payment', providerPaymentId: 'pay-1', product: 'swedish-giro' }, 'qr', null)
    expect(provider.createSigningBasket).not.toHaveBeenCalled()
  })
  it('never signs a savings withdrawal together with another payment', async () => {
    const provider = fakeProvider({ id: 'northmill' }); registerPaymentInitiationProvider(provider)
    const native = { provider: 'northmill' as const }
    const db = createTableMockSupabase({ company_settings: { data: { org_number: '556677-8899' } },
      payment_orders: { data: [order('o1', native), order('o2', { ...native, transfer_snapshot: { from: { native_ocr: '123' } } as never })] } })
    store.value = db.supabase
    const ctx = { supabase: db.supabase, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn() } } as unknown as OperationContext
    const result = await startPaymentSigning(ctx, { orderIds: ['o1', 'o2'], method: 'qr', signer: { personalNumber: null, ipAddress: null, userAgent: null } })
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_BASKET_UNSUPPORTED' })
    expect(provider.createPayment).not.toHaveBeenCalled()
  })
})
