import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { bankRefundInvoiceIds, cutoffCovers, latestPayableCutoffEnd } from '../supplier-link-guards'

describe('latestPayableCutoffEnd', () => {
  it('takes the latest year end of a posted payable cut-off', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ journal_entry_id: 'je-25', fiscal_period_id: 'fp-25' }, { journal_entry_id: 'je-26', fiscal_period_id: 'fp-26' }] },
      { data: [{ id: 'je-25' }] }, // the 2026 cut-off verifikat is not posted (reversed)
      { data: [{ id: 'fp-25', period_end: '2025-12-31' }, { id: 'fp-26', period_end: '2026-12-31' }] },
    ])
    expect(await latestPayableCutoffEnd(supabase as never, 'company-1')).toBe('2025-12-31')
  })

  it('is null without cut-offs, and throws on a failed read', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: [] }])
    expect(await latestPayableCutoffEnd(supabase as never, 'company-1')).toBeNull()
    enqueueMany([{ data: null, error: { message: 'down' } }])
    await expect(latestPayableCutoffEnd(supabase as never, 'company-1')).rejects.toThrow()
  })

  it('covers a link only when the year end is on or after both dates (the RPC predicate)', () => {
    expect(cutoffCovers('2025-12-31', '2025-12-20', '2025-11-01')).toBe(true)
    expect(cutoffCovers('2025-12-31', '2026-01-10', '2025-11-01')).toBe(false)
    expect(cutoffCovers('2025-12-31', '2025-12-20', '2026-01-02')).toBe(false)
    expect(cutoffCovers(null, '2025-12-20', '2025-11-01')).toBe(false)
  })
})

describe('bankRefundInvoiceIds', () => {
  it('names the unbooked kontantmetod credits: their rows are 19xx refunds, not 244x credits', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { accounting_method: 'cash' } },
      {
        data: [
          { id: 'unbooked', total: -1000, is_credit_note: false, registration_journal_entry_id: null },
          { id: 'booked', total: -1000, is_credit_note: false, registration_journal_entry_id: 'je-reg' },
          { id: 'kreditera', total: -1000, is_credit_note: true, registration_journal_entry_id: null },
        ],
      },
    ])
    expect([...await bankRefundInvoiceIds(supabase as never, 'company-1', ['unbooked', 'booked', 'kreditera'])]).toEqual(['unbooked'])
  })

  it('names none under faktureringsmetoden, without reading the invoices', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: { accounting_method: 'accrual' } }])
    expect((await bankRefundInvoiceIds(supabase as never, 'company-1', ['x'])).size).toBe(0)
  })
})
