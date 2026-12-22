import { describe, expect, it } from 'vitest'
import { isDebitLinkableOrder } from '@/lib/payments/orders/debit-match'
import { waitingOrder } from '@/lib/payments/orders/__tests__/fixtures'
import type { NorthmillTransferPlan } from '../transfer-plan'
const transfer = (kind?: 'internal' | 'external') => waitingOrder('transfer', 1, {
  purpose: 'account_transfer', provider: 'northmill', status: 'accepted', supplier_invoice_id: null,
  transfer_snapshot: kind ? { kind } as NorthmillTransferPlan : null,
})
describe('transfer settlement evidence', () => {
  it('never settles an own transfer or an incomplete transfer snapshot from its debit alone', () => {
    expect(isDebitLinkableOrder(transfer('internal'))).toBe(false)
    expect(isDebitLinkableOrder(transfer())).toBe(false)
  })
  it('keeps the normal one-debit linkage for a signed external transfer', () => {
    expect(isDebitLinkableOrder(transfer('external'))).toBe(true)
    expect(isDebitLinkableOrder({ ...transfer('external'), status: 'awaiting_signature', signed_at: null })).toBe(false)
  })
})
