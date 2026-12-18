/**
 * The events a committed samlingsbetalning owes (emitBatchAllocationEvents).
 * Here only what a read that fails does: the RPC has committed, so nothing
 * can stop, but an owed event or reserve release that is not sent is said in
 * the log, never passed over as an invoice that is gone.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'

const { emitMock, releaseMock, paidMock } = vi.hoisted(() => ({
  emitMock: vi.fn(),
  releaseMock: vi.fn(),
  paidMock: vi.fn(),
}))
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: (...args: unknown[]) => emitMock(...args) } }))
vi.mock('@/lib/customer-loss/doubtful', () => ({
  releaseDoubtfulReserveAfterChange: (...args: unknown[]) => releaseMock(...args),
}))
vi.mock('@/lib/invoices/paid-events', () => ({
  emitInvoicePaidIfSettled: (...args: unknown[]) => paidMock(...args),
  emitSupplierInvoicePaidIfSettled: (...args: unknown[]) => paidMock(...args),
}))

import { emitBatchAllocationEvents } from '../batch-allocation-events'

const timeout = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }

describe('emitBatchAllocationEvents: a read that fails', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('says so when the invoice cannot be read, and sends nothing for it', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const log = { warn: vi.fn() }
    enqueue({ data: makeTransaction({ id: 'tx-1' }), error: null })
    enqueue(timeout) // invoices

    await emitBatchAllocationEvents(
      supabase as never,
      {
        companyId: 'company-1',
        userId: 'user-1',
        transactionId: 'tx-1',
        allocations: [{ kind: 'customer_invoice', invoice_id: 'inv-1', status: 'paid', amount: 100 }],
      },
      log,
    )

    expect(log.warn).toHaveBeenCalledWith(
      'match_batch events skipped: invoice unreadable',
      expect.objectContaining({ invoiceId: 'inv-1', error: expect.objectContaining({ code: '57014' }) }),
    )
    expect(emitMock).not.toHaveBeenCalled()
    expect(releaseMock).not.toHaveBeenCalled()
  })

  it('says so when the supplier invoice cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const log = { warn: vi.fn() }
    enqueue({ data: makeTransaction({ id: 'tx-1' }), error: null })
    enqueue(timeout) // supplier_invoices

    await emitBatchAllocationEvents(
      supabase as never,
      {
        companyId: 'company-1',
        userId: 'user-1',
        transactionId: 'tx-1',
        allocations: [{ kind: 'supplier_invoice', supplier_invoice_id: 'si-1', status: 'paid', amount: 100 }],
      },
      log,
    )

    expect(log.warn).toHaveBeenCalledWith(
      'match_batch events skipped: supplier invoice unreadable',
      expect.objectContaining({ supplierInvoiceId: 'si-1' }),
    )
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('tells a failed re-read of the bank row from a row that is gone', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const log = { warn: vi.fn() }
    enqueue(timeout) // transactions

    await emitBatchAllocationEvents(
      supabase as never,
      { companyId: 'company-1', userId: 'user-1', transactionId: 'tx-1', allocations: [] },
      log,
    )

    expect(log.warn).toHaveBeenCalledWith(
      'match_batch events skipped: transaction re-read failed',
      expect.objectContaining({ transactionId: 'tx-1' }),
    )
  })
})
