/**
 * The date-ahead question before bank rows are booked without typed lines
 * (../dated-ahead-booking.ts): one row by category, and a new
 * samlingsverifikat. The routes that ask it are tested in
 * app/api/transactions/[id]/categorize and app/api/transactions/bulk-book.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const mockAssertBookable = vi.fn()
vi.mock('@/lib/transactions/is-booked', () => ({
  assertTransactionBookable: (...args: unknown[]) => mockAssertBookable(...args),
}))

import { bulkBookDatedAheadWarning, categorizeDatedAheadWarning } from '../dated-ahead-booking'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Logger
const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log }
const TX = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockAssertBookable.mockResolvedValue({ ok: true })
  vi.useFakeTimers({ toFake: ['Date'] })
  // 00:30 in Stockholm on 2026-12-17, still 2026-12-16 in UTC: today is Sweden's.
  vi.setSystemTime(new Date('2026-12-16T23:30:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('categorizeDatedAheadWarning', () => {
  it('warns about an unbooked row dated after today in Sweden', async () => {
    enqueue({ data: { id: 'tx-1', date: '2026-12-18', journal_entry_id: null }, error: null })

    const warning = await categorizeDatedAheadWarning(supabase as never, 'company-1', 'tx-1', log)

    expect(warning).toMatchObject({ code: 'VOUCHER_DATED_AHEAD', details: { entry_date: '2026-12-18', today: '2026-12-17' } })
    expect(mockAssertBookable).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ id: 'tx-1' }))
  })

  it('says nothing about a row dated today, and reads no booking for it', async () => {
    enqueue({ data: { id: 'tx-1', date: '2026-12-17', journal_entry_id: null }, error: null })

    expect(await categorizeDatedAheadWarning(supabase as never, 'company-1', 'tx-1', log)).toBeNull()
    expect(mockAssertBookable).not.toHaveBeenCalled()
  })

  it('says nothing about a row a posted verifikat already books: nothing new is dated', async () => {
    enqueue({ data: { id: 'tx-1', date: '2026-12-18', journal_entry_id: 'je-1' }, error: null })
    mockAssertBookable.mockResolvedValue({ ok: false, via: 'pointer', journalEntryId: 'je-1' })

    expect(await categorizeDatedAheadWarning(supabase as never, 'company-1', 'tx-1', log)).toBeNull()
  })

  it('never stops a booking when the row cannot be read', async () => {
    enqueue({ data: null, error: { message: 'timeout' } })

    expect(await categorizeDatedAheadWarning(supabase as never, 'company-1', 'tx-1', log)).toBeNull()
    expect(log.warn).toHaveBeenCalled()
  })
})

describe('bulkBookDatedAheadWarning', () => {
  it('warns about a new samlingsverifikat on a date after today', async () => {
    enqueue({ data: [{ date: '2027-01-20' }, { date: '2027-01-20' }], error: null })

    const warning = await bulkBookDatedAheadWarning(ctx, { tx_ids: TX } as never)

    expect(warning).toMatchObject({ code: 'VOUCHER_DATED_AHEAD', details: { entry_date: '2027-01-20' } })
  })

  it('says nothing, and reads nothing, when the rows are linked to a verifikat already posted', async () => {
    expect(await bulkBookDatedAheadWarning(ctx, { tx_ids: TX, existing_journal_entry_id: 'je-1' } as never)).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('says nothing about rows dated up to today, or of several dates (the booking refuses those)', async () => {
    enqueue({ data: [{ date: '2026-12-17' }, { date: '2026-12-17' }], error: null })
    expect(await bulkBookDatedAheadWarning(ctx, { tx_ids: TX } as never)).toBeNull()

    enqueue({ data: [{ date: '2026-12-10' }, { date: '2027-01-20' }], error: null })
    expect(await bulkBookDatedAheadWarning(ctx, { tx_ids: TX } as never)).toBeNull()
  })

  it('never stops a booking when the rows cannot be read', async () => {
    enqueue({ data: null, error: { message: 'timeout' } })

    expect(await bulkBookDatedAheadWarning(ctx, { tx_ids: TX } as never)).toBeNull()
    expect(log.warn).toHaveBeenCalled()
  })
})
