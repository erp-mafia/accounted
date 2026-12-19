import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  chain: vi.fn(),
  rattelse: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/core/bookkeeping/voucher-owner', () => ({ voucherOwnerOrNull: vi.fn(async () => null) }))
vi.mock('@/lib/core/bookkeeping/journal-entry-chain', () => ({ getJournalEntryChain: mocks.chain }))
vi.mock('@/lib/core/bookkeeping/journal-entry-references', () => ({ getJournalEntryUnderlagReferences: vi.fn(async () => []) }))
vi.mock('@/lib/core/bookkeeping/journal-entry-corrections', () => ({ getJournalEntryRattelseLog: mocks.rattelse }))
vi.mock('@/lib/core/bookkeeping/period-service', () => ({ resolvePeriodStatusForDate: vi.fn(async () => ({ status: 'open' })) }))

import { getJournalEntryDetail } from '@/lib/bookkeeping/journal-entry-detail'
import type { OperationContext } from '@/lib/operations/types'

const ID = '00000000-0000-4000-8000-000000000001'

function retagQuery() {
  const query = {
    select: () => query,
    eq: () => query,
    order: async () => ({ data: [], error: null }),
  }
  return query
}

const ctx = {
  supabase: { from: () => retagQuery() },
  companyId: 'company-1',
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as unknown as OperationContext

describe('journal entry detail history availability', () => {
  beforeEach(() => {
    mocks.chain.mockResolvedValue({
      entry: { id: ID, entry_date: '2026-11-02' },
      chain: [],
      history_unavailable: false,
      is_last_in_series: true,
      delete_block: null,
    })
  })

  it('a failed correction-log read is unknown history, not an empty log', async () => {
    mocks.rattelse.mockResolvedValue({ ok: false, error: { code: 'JOURNAL_RATTELSE_LOG_FAILED' } })
    const detail = await getJournalEntryDetail(ctx, ID)
    expect(detail?.history_unavailable).toBe(true)
    expect(detail?.rattelse_log).toEqual([])
  })

  it('a rejected correction-log read is unknown history too', async () => {
    mocks.rattelse.mockRejectedValue(new Error('network'))
    const detail = await getJournalEntryDetail(ctx, ID)
    expect(detail?.history_unavailable).toBe(true)
  })

  it('a successful empty correction log keeps the history available', async () => {
    mocks.rattelse.mockResolvedValue({ ok: true, dryRun: false, data: [] })
    const detail = await getJournalEntryDetail(ctx, ID)
    expect(detail?.history_unavailable).toBe(false)
    expect(detail?.rattelse_log).toEqual([])
  })

  it('a failed chain read stays unavailable even when the correction log reads', async () => {
    mocks.chain.mockResolvedValue({
      entry: { id: ID, entry_date: '2026-11-02' },
      chain: [],
      history_unavailable: true,
      is_last_in_series: false,
      delete_block: null,
    })
    mocks.rattelse.mockResolvedValue({ ok: true, dryRun: false, data: [] })
    const detail = await getJournalEntryDetail(ctx, ID)
    expect(detail?.history_unavailable).toBe(true)
  })
})
