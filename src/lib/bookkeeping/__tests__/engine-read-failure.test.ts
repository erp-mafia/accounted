/**
 * supabase-js does not throw: a read that fails for a moment answers
 * `{ data: null, error }`. The engine answered such a read as "no open
 * period", "fiscal period not found" or "verifikat not found", and callers
 * acted on it (a caller opens a new fiscal year when no period covers the
 * date). A failed read now throws BookkeepingDatabaseError, which the doors
 * answer as a database failure, and writes nothing; a row that is really
 * missing is still not found.
 */
import { describe, expect, it, vi } from 'vitest'
import type { CreateJournalEntryInput } from '@/types'

vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue([]) },
}))

vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: vi.fn().mockResolvedValue([]),
}))

import { createDraftEntry, findFiscalPeriod, reverseEntry, updateDraftEntry } from '../engine'
import { BookkeepingDatabaseError, FiscalPeriodNotFoundError, JournalEntryNotFoundError } from '../errors'

const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }

const READS: Record<string, { data: unknown; error?: unknown }> = {
  company_settings: { data: { default_voucher_series_per_source_type: null } },
  fiscal_periods: { data: { name: 'FY 2026', period_start: '2026-01-01', period_end: '2026-12-31' } },
  chart_of_accounts: {
    data: [
      { account_number: '1930', id: 'acc-1930' },
      { account_number: '4010', id: 'acc-4010' },
    ],
  },
  journal_entries: { data: { id: 'entry-1', status: 'draft', voucher_series: 'A', source_type: 'manual', lines: [] } },
}

/** Every table answers its READS entry unless `overrides` names it; writes are recorded. */
function buildSupabase(overrides: Record<string, { data: unknown; error?: unknown }>) {
  const writes: Array<{ table: string; method: string }> = []
  const from = vi.fn((table: string) => {
    const answer = overrides[table] ?? READS[table] ?? { data: null }
    const resolved = { data: answer.data, error: answer.error ?? null }
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'in', 'lte', 'gte', 'order', 'limit', 'is', 'not', 'neq']) {
      chain[method] = () => chain
    }
    for (const method of ['insert', 'update', 'delete', 'upsert']) {
      chain[method] = () => {
        writes.push({ table, method })
        return chain
      }
    }
    chain.single = () => Promise.resolve(resolved)
    chain.maybeSingle = () => Promise.resolve(resolved)
    chain.then = (resolve: (value: unknown) => void) => resolve(resolved)
    return chain
  })
  return { supabase: { from, rpc: vi.fn() }, writes }
}

const INPUT: CreateJournalEntryInput = {
  fiscal_period_id: 'period-1',
  entry_date: '2026-06-15',
  description: 'Bank row',
  source_type: 'manual',
  lines: [
    { account_number: '4010', debit_amount: 100, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 100 },
  ],
}

describe('engine: a failed read is not "not found"', () => {
  it('findFiscalPeriod throws instead of answering no open period', async () => {
    const { supabase } = buildSupabase({ fiscal_periods: { data: null, error: TIMEOUT } })
    await expect(findFiscalPeriod(supabase as never, 'company-1', '2026-06-15')).rejects.toBeInstanceOf(BookkeepingDatabaseError)
  })

  it('findFiscalPeriod still answers null when no period covers the date', async () => {
    const { supabase } = buildSupabase({ fiscal_periods: { data: [] } })
    expect(await findFiscalPeriod(supabase as never, 'company-1', '2026-06-15')).toBeNull()
  })

  it('createDraftEntry throws the period read, not FiscalPeriodNotFoundError, and writes nothing', async () => {
    const { supabase, writes } = buildSupabase({ fiscal_periods: { data: null, error: TIMEOUT } })
    const err = await createDraftEntry(supabase as never, 'company-1', 'user-1', INPUT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BookkeepingDatabaseError)
    expect(writes).toEqual([])
  })

  it('createDraftEntry still refuses a period that is not there', async () => {
    const { supabase } = buildSupabase({ fiscal_periods: { data: null, error: { code: 'PGRST116', message: 'no rows' } } })
    await expect(createDraftEntry(supabase as never, 'company-1', 'user-1', INPUT)).rejects.toBeInstanceOf(FiscalPeriodNotFoundError)
  })

  it('updateDraftEntry throws the draft read, not JournalEntryNotFoundError, and writes nothing', async () => {
    const { supabase, writes } = buildSupabase({ journal_entries: { data: null, error: TIMEOUT } })
    const err = await updateDraftEntry(supabase as never, 'company-1', 'user-1', 'entry-1', INPUT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BookkeepingDatabaseError)
    expect(writes).toEqual([])
  })

  it('updateDraftEntry throws the period read, not FiscalPeriodNotFoundError, and writes nothing', async () => {
    const { supabase, writes } = buildSupabase({ fiscal_periods: { data: null, error: TIMEOUT } })
    const err = await updateDraftEntry(supabase as never, 'company-1', 'user-1', 'entry-1', INPUT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BookkeepingDatabaseError)
    expect(writes).toEqual([])
  })

  it('reverseEntry throws the original read, not JournalEntryNotFoundError, and writes nothing', async () => {
    const { supabase, writes } = buildSupabase({ journal_entries: { data: null, error: TIMEOUT } })
    const err = await reverseEntry(supabase as never, 'company-1', 'user-1', 'entry-1').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BookkeepingDatabaseError)
    expect(writes).toEqual([])
  })

  it('reverseEntry still answers a verifikat that is not there, and an id that is no uuid, as not found', async () => {
    for (const answer of [
      { data: null },
      { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } },
      { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } },
    ]) {
      const { supabase } = buildSupabase({ journal_entries: answer })
      await expect(reverseEntry(supabase as never, 'company-1', 'user-1', 'x')).rejects.toBeInstanceOf(JournalEntryNotFoundError)
    }
  })
})
