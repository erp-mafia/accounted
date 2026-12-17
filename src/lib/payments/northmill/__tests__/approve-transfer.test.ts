import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { order } from '@/lib/payments/orders/__tests__/fixtures'
import type { NorthmillTransferPlan } from '../transfer-plan'
const { revalidate, writer } = vi.hoisted(() => ({ revalidate: vi.fn(), writer: { client: null as unknown } }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => writer.client }))
vi.mock('../revalidate-order', () => ({ revalidateNorthmillOrder: revalidate }))
import { approvePaymentOrders } from '@/lib/payments/orders/lifecycle'

const digest = 'a'.repeat(64)
const transfer = () => order('transfer-1', { status: 'draft', purpose: 'account_transfer', provider: 'northmill',
  supplier_invoice_id: null, payee_type: 'own_account', payee_source: 'transfer', payee_check: 'new',
  requested_execution_date: '2030-01-05', transfer_snapshot: { digest } as NorthmillTransferPlan })
let db: ReturnType<typeof createTableMockSupabase>, ctx: OperationContext
beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({ payment_orders: [{ data: [transfer()] }, { data: [{ id: 'transfer-1' }] }], payment_order_events: { data: null } })
  writer.client = db.supabase
  ctx = { supabase: db.supabase, companyId: 'company-1', userId: 'user-1', log: { warn: vi.fn(), error: vi.fn() } } as unknown as OperationContext
  revalidate.mockResolvedValue({ ok: true, plan: {} })
})
describe('approving a saved Northmill transfer', () => {
  it('requires confirmation of the exact review, not an invoice id or another digest', async () => {
    const result = await approvePaymentOrders(ctx, { orderIds: ['transfer-1'], confirmedPayeeInvoiceIds: ['transfer-1'],
      confirmedTransferDigests: { 'transfer-1': 'b'.repeat(64) } })
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_TRANSFER_REVIEW_REQUIRED' })
    expect(revalidate).not.toHaveBeenCalled()
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
  })
  it('rechecks mappings and refuses a review that became stale', async () => {
    revalidate.mockResolvedValueOnce({ ok: false, reason: 'mapping_changed' })
    expect(await approvePaymentOrders(ctx, { orderIds: ['transfer-1'], confirmedTransferDigests: { 'transfer-1': digest } }))
      .toMatchObject({ ok: false, code: 'PAYMENT_TRANSFER_REVIEW_REQUIRED', details: { reason: 'mapping_changed' } })
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
  })
  it('says why when the books no longer cover the payout', async () => {
    revalidate.mockResolvedValueOnce({ ok: false, reason: 'payout_not_covered' })
    expect(await approvePaymentOrders(ctx, { orderIds: ['transfer-1'], confirmedTransferDigests: { 'transfer-1': digest } }))
      .toMatchObject({ ok: false, messageSv: expect.stringContaining('enligt bokföringen'), details: { reason: 'payout_not_covered' } })
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
  })
  it('approves with the shared lifecycle and audit while preserving the reviewed weekend date', async () => {
    const result = await approvePaymentOrders(ctx, { orderIds: ['transfer-1'], confirmedTransferDigests: { 'transfer-1': digest }, today: '2030-01-05' })
    expect(result).toEqual({ ok: true, data: { approved: ['transfer-1'] } })
    expect(db.findCalls('payment_orders', 'update')).toEqual([[expect.objectContaining({ status: 'approved', approved_by: 'user-1' })]])
    expect(db.findCalls('payment_orders', 'update')[0][0]).not.toHaveProperty('requested_execution_date')
    expect(db.findCalls('payment_order_events', 'insert')).toHaveLength(1)
  })
})
