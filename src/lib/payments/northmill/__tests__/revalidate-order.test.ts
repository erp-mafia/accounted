import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
const { revalidate } = vi.hoisted(() => ({ revalidate: vi.fn() }))
vi.mock('../transfer-plan', () => ({ revalidateNorthmillTransfer: revalidate }))
import { revalidateNorthmillOrder } from '../revalidate-order'
const supabase = {} as SupabaseClient
const review = { company_id: 'company', kind: 'internal', from: { cash_account_id: 'source' }, to: { cash_account_id: 'target' },
  recipient: null, amount_ore: 1000, execution_date: '2030-01-05', message: 'Transfer', digest: 'review' }
const order = (patch: Record<string, unknown> = {}) => ({ id: 'order', purpose: 'account_transfer', provider: 'northmill', transfer_snapshot: review, ...patch }) as PaymentOrderRow
beforeEach(() => { vi.clearAllMocks(); revalidate.mockResolvedValue({ ok: true, plan: review }) })
describe('revalidating stored transfer reviews', () => {
  it('refuses another company, provider or missing snapshot before looking up any account', async () => {
    for (const row of [order({ provider: 'open_payments' }), order({ transfer_snapshot: null }), order({ purpose: 'supplier_invoice' })]) {
      expect(await revalidateNorthmillOrder(supabase, 'company', row)).toEqual({ ok: false, reason: 'invalid_input' })
    }
    expect(await revalidateNorthmillOrder(supabase, 'foreign', order())).toEqual({ ok: false, reason: 'invalid_input' })
    expect(revalidate).not.toHaveBeenCalled()
  })
  it('uses the frozen own-account IDs and review digest, re-resolving current routing', async () => {
    await revalidateNorthmillOrder(supabase, 'company', order(), '2030-01-05')
    expect(revalidate).toHaveBeenCalledWith(supabase, 'company', { kind: 'internal', from_cash_account_id: 'source', to_cash_account_id: 'target',
      amount_ore: 1000, execution_date: '2030-01-05', message: 'Transfer' }, 'review', '2030-01-05', { orderId: 'order' })
  })
  it('never expires a savings withdrawal, which has no day of its own', async () => {
    await revalidateNorthmillOrder(supabase, 'company', order({ transfer_snapshot: { ...review, from: { cash_account_id: 'source', native_ocr: '12345' } } }), '2030-02-01')
    expect(revalidate.mock.calls[0][4]).toBe('2030-01-05')
  })
  it('keeps the own note, which the review digest covers', async () => {
    await revalidateNorthmillOrder(supabase, 'company', order({ transfer_snapshot: { ...review, own_note: 'Min anteckning' } }))
    expect(revalidate.mock.calls[0][2]).toMatchObject({ own_note: 'Min anteckning', message: 'Transfer' })
  })
  it('preserves the external recipient and an authoritative stale-review refusal', async () => {
    revalidate.mockResolvedValueOnce({ ok: false, reason: 'mapping_changed' })
    const recipient = { name: 'Recipient', clearing: '1234', account: '1234567' }
    expect(await revalidateNorthmillOrder(supabase, 'company', order({ transfer_snapshot: { ...review, kind: 'external', to: null, recipient, payout_type: 'salary' } })))
      .toEqual({ ok: false, reason: 'mapping_changed' })
    expect(revalidate).toHaveBeenCalledWith(supabase, 'company', expect.objectContaining({ kind: 'external', recipient, payout_type: 'salary' }), 'review', undefined, { orderId: 'order' })
  })
})
