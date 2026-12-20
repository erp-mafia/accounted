/**
 * The default voucher series a draft takes when its caller names none, read
 * from company_settings.default_voucher_series_per_source_type. A failed read
 * used to answer 'A', so a company that books bank rows in another series got
 * a verifikat numbered in A for good. It now stops before the draft is written.
 */
import { describe, expect, it, vi } from 'vitest'
import type { CreateJournalEntryInput } from '@/types'

vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue([]) },
}))

vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: vi.fn().mockResolvedValue([]),
}))

import { createDraftEntry } from '../engine'
import { BookkeepingDatabaseError } from '../errors'

const READS: Record<string, unknown> = {
  fiscal_periods: { name: 'FY 2026', period_start: '2026-01-01', period_end: '2026-12-31' },
  chart_of_accounts: [
    { account_number: '1930', id: 'acc-1930' },
    { account_number: '4010', id: 'acc-4010' },
  ],
  journal_entries: { id: 'entry-1', status: 'draft', voucher_series: 'E', lines: [] },
}

function buildSupabase(settings: { data: unknown; error: unknown }) {
  const headerInserts: Array<Record<string, unknown>> = []
  const from = vi.fn((table: string) => {
    const resolved = table === 'company_settings' ? settings : { data: READS[table] ?? null, error: null }
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'in', 'delete', 'order', 'limit', 'update']) {
      chain[method] = () => chain
    }
    chain.single = () => Promise.resolve(resolved)
    chain.maybeSingle = () => Promise.resolve(resolved)
    chain.then = (resolve: (value: unknown) => void) => resolve(resolved)
    chain.insert = (payload: Record<string, unknown>) => {
      if (table === 'journal_entry_lines') return Promise.resolve({ data: null, error: null })
      headerInserts.push(payload)
      return chain
    }
    return chain
  })
  return { supabase: { from, rpc: vi.fn() }, headerInserts }
}

const INPUT: CreateJournalEntryInput = {
  fiscal_period_id: 'period-1',
  entry_date: '2026-06-15',
  description: 'Bank row',
  source_type: 'bank_transaction',
  lines: [
    { account_number: '4010', debit_amount: 100, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 100 },
  ],
}

describe('createDraftEntry: the default voucher series', () => {
  it("takes the company's series for the source type", async () => {
    const { supabase, headerInserts } = buildSupabase({
      data: { default_voucher_series_per_source_type: { bank_transaction: 'E', manual: 'A' } },
      error: null,
    })

    await createDraftEntry(supabase as never, 'company-1', 'user-1', INPUT)

    expect(headerInserts).toHaveLength(1)
    expect(headerInserts[0].voucher_series).toBe('E')
  })

  it("stops before the draft is written when the settings cannot be read, instead of numbering in 'A'", async () => {
    const { supabase, headerInserts } = buildSupabase({
      data: null,
      error: { code: '57014', message: 'canceling statement due to statement timeout' },
    })

    const failure = await createDraftEntry(supabase as never, 'company-1', 'user-1', INPUT).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(BookkeepingDatabaseError)
    expect((failure as BookkeepingDatabaseError).operation).toBe('resolve_voucher_series')
    expect(headerInserts).toEqual([])
  })

  it("a company without a settings row still gets 'A'", async () => {
    const { supabase, headerInserts } = buildSupabase({ data: null, error: null })

    await createDraftEntry(supabase as never, 'company-1', 'user-1', INPUT)

    expect(headerInserts[0].voucher_series).toBe('A')
  })
})
