/**
 * A categorize_transaction staged with representation_participants (and the
 * receipt's VAT per rate) is approved with them: the booking holds its VAT
 * line to the same rule the staging preview showed. A present but malformed
 * value is drift and books nothing; an operation staged without them is
 * approved exactly as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

const { categorize, refusal } = vi.hoisted(() => ({ categorize: vi.fn(), refusal: vi.fn() }))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  categorizeMatchedTransaction: (...args: unknown[]) => categorize(...args),
  matchedTransactionRefusal: (...args: unknown[]) => refusal(...args),
}))
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))

import { commitPendingOperation } from '../commit'

const TX = '11111111-1111-4111-8111-111111111111'

function op(params: Record<string, unknown>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'categorize_transaction',
    status: 'pending',
    title: 'Kategorisera: Restaurang Grodan -1120 SEK',
    params: {
      transaction_id: TX,
      category: 'expense_representation',
      vat_treatment: null,
      vat_amount: null,
      account_override: null,
      notes: '2 deltagare: Anna Andersson (Acme AB), Erik Ek. Syfte: kundmöte',
      ...params,
    },
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-12-14T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-14T00:00:00Z',
  } as unknown as PendingOperation
}

function client() {
  const queued = createQueuedMockSupabase()
  queued.enqueue({ data: { id: 'op-1', updated_at: '2026-12-14T10:00:00Z' }, error: null }) // CAS claim
  return queued
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  refusal.mockResolvedValue(null)
  categorize.mockResolvedValue({ data: { transaction_id: TX, journal_entry_id: 'je-1' } })
})

describe('commitPendingOperation: categorize_transaction with representation_participants', () => {
  it('books with the staged head count and the receipt\'s VAT per rate', async () => {
    const breakdown = [{ vat_rate: 12, vat_amount: 72 }, { vat_rate: 25, vat_amount: 25 }]
    const { supabase } = client()

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      op({ representation_participants: 2, representation_vat_breakdown: breakdown }),
    )

    expect(categorize).toHaveBeenCalledWith(
      supabase,
      'user-1',
      'company-1',
      TX,
      expect.objectContaining({
        category: 'expense_representation',
        representationParticipants: 2,
        representationVatBreakdown: breakdown,
      }),
    )
    expect(result).toMatchObject({ status: 'committed', data: { journal_entry_id: 'je-1' } })
  })

  it('books an operation staged without them exactly as before', async () => {
    const { supabase } = client()

    await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({}))

    const booking = categorize.mock.calls[0][4] as Record<string, unknown>
    expect(booking).not.toHaveProperty('representationParticipants')
    expect(booking).not.toHaveProperty('representationVatBreakdown')
  })

  it.each([
    ['a head count that is not a whole number', { representation_participants: 1.5 }],
    ['a negative head count', { representation_participants: -1 }],
    ['a head count as text', { representation_participants: '2' }],
    ['a breakdown that is not a list', { representation_participants: 2, representation_vat_breakdown: { vat_rate: 12 } }],
  ])('books nothing on %s', async (_case, params) => {
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(params))

    expect(categorize).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).toContain('representation_participants')
  })
})
