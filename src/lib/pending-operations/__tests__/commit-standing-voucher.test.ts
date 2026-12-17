/**
 * An approval that posted a verifikat it could neither link nor reverse ends
 * as failed_partial naming the verifikat, never as a plain rejection: nothing
 * would then say that the event is in the books.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

const { categorize, bulk } = vi.hoisted(() => ({ categorize: vi.fn(), bulk: vi.fn() }))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  categorizeMatchedTransaction: (...args: unknown[]) => categorize(...args),
  bulkBookMatchedInboxItems: (...args: unknown[]) => bulk(...args),
}))
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))

import { commitPendingOperation } from '../commit'

const operation = {
  id: 'op-1',
  user_id: 'user-1',
  company_id: 'company-1',
  operation_type: 'categorize_transaction',
  status: 'pending',
  params: { transaction_id: '11111111-1111-4111-8111-111111111111', category: 'expense_office' },
} as unknown as PendingOperation

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: a verifikat that stands without its bank row', () => {
  it.each([
    ['VOUCHER_POSTED_NOT_LINKED', 'failed_partial'],
    ['TX_CATEGORIZE_RACE', 'rejected'],
  ])('%s ends the operation as %s', async (errorCode, status) => {
    categorize.mockResolvedValue({ error: 'text', errorCode, status: 409, data: { journal_entry_id: 'je-1' } })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1', updated_at: '2026-12-14T10:00:00Z' }, error: null }) // the claim

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', operation)

    expect(result).toMatchObject({ operation_status: status })
    expect(findCalls('pending_operations', 'update')).toContainEqual([expect.objectContaining({ status })])
    if (status === 'failed_partial') expect(result.data).toEqual({ posted_ids: { journal_entry_id: 'je-1' } })
  })

  it('a bulk booking with one such verifikat is partly done, naming it and what was booked', async () => {
    const items = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    bulk.mockResolvedValue({
      booked: [{ item_id: items[0], transaction_id: 'tx-1', journal_entry_id: 'je-booked' }],
      skipped: [{ item_id: 'x', reason: 'already_booked' }, { item_id: items[1], reason: 'error', detail: 'Verifikation A19 är bokförd.', standing_journal_entry_id: 'je-stands' }],
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1', updated_at: '2026-12-14T10:00:00Z' }, error: null }) // the claim

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', {
      ...operation,
      operation_type: 'bulk_book_inbox_items',
      params: { item_ids: items, category: 'expense_office' },
    } as unknown as PendingOperation)

    expect(result).toMatchObject({
      operation_status: 'failed_partial',
      error: '1 av 2 underlag bokfördes. Verifikation A19 är bokförd. Överhoppade underlag: 1.',
      data: { posted_ids: { not_linked_1: 'je-stands', booked_1: 'je-booked' } },
    })
  })
})
