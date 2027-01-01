import { describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const { mockResolve } = vi.hoisted(() => ({ mockResolve: vi.fn() }))
vi.mock('@/lib/core/bookkeeping/period-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/period-service')>()),
  resolvePeriodStatusForDate: mockResolve,
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn(async () => ({ locked: false })) }))

import { redateJournalEntry } from '@/lib/core/bookkeeping/journal-entry-corrections'

/**
 * The redate preview (the v1 dry run and the agents' staging) answers what
 * recordateEntry does: the year's own currency revaluation is not moved, and
 * the återföring of the year before, which names its revaluation, is.
 */
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger

function preview(sourceId: string | null) {
  mockResolve.mockResolvedValue({ status: 'open', period_id: 'fp-2026', lock_date: null })
  const line = { currency: 'SEK', dimensions: {}, line_description: null }
  const { supabase } = createRowsMockSupabase({
    journal_entries: [
      {
        id: 'je-fx',
        company_id: 'company-1',
        status: 'posted',
        entry_date: '2026-01-01',
        description: 'Omvärdering utländsk valuta',
        source_type: 'currency_revaluation',
        source_id: sourceId,
        fiscal_period_id: 'fp-2026',
        voucher_series: 'A',
        voucher_number: 7,
        correction_of_id: null,
        reverses_id: null,
        lines: [
          { ...line, account_number: '1510', debit_amount: 1000, credit_amount: 0, sort_order: 0 },
          { ...line, account_number: '3960', debit_amount: 0, credit_amount: 1000, sort_order: 1 },
        ],
      },
    ],
    fiscal_periods: [{ id: 'fp-2026', company_id: 'company-1', period_start: '2026-01-01', period_end: '2026-12-31' }],
    chart_of_accounts: ['1510', '3960'].map((account_number) => ({ company_id: 'company-1', account_number, is_active: true })),
  })
  return redateJournalEntry(
    { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log },
    'je-fx',
    { new_entry_date: '2026-03-01' },
    { dryRun: true },
  )
}

describe('redateJournalEntry dry run: a currency revaluation', () => {
  it("refuses the year's own, naming the verifikat", async () => {
    expect(await preview(null)).toMatchObject({
      ok: false,
      code: 'CURRENCY_REVALUATION_CORRECTION_OWN_FLOW',
    })
  })

  it('previews a move of the återföring of the year before', async () => {
    expect(await preview('je-fx-2025')).toMatchObject({ ok: true, dryRun: true })
  })
})
