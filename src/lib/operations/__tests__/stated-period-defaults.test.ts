/**
 * The agent doors' periodisering (lib/operations/stated-period-defaults.ts):
 * a caller's own period held to the rules every door holds one to, the
 * stated period held to the limit on the invoice, and what a read of the
 * item says converting it will do.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const checkPeriodLockMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...args: unknown[]) => checkPeriodLockMock(...args),
}))

import { createQueuedMockSupabase } from '@/tests/helpers'
import { accrualSuggestionForReading, accrualSummary, statedPeriodDefaults } from '../stated-period-defaults'
import type { SupabaseClient } from '@supabase/supabase-js'

const reading = (start: string | null, end: string | null) => ({
  invoice: { invoiceDate: '2026-03-02', servicePeriodStart: start, servicePeriodEnd: end },
})

describe('statedPeriodDefaults: a caller\'s own period', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    checkPeriodLockMock.mockResolvedValue({ locked: false })
  })

  const base = {
    reading: reading(null, null),
    invoiceDate: '2026-03-02',
    currency: 'SEK',
    exchangeRate: null,
    invoiceAmount: 10000,
    reverseCharge: false,
    accountingMethod: 'accrual' as const,
  }

  it('takes it as given, without the limit and without reading it', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const result = await statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', {
      ...base,
      invoiceAmount: 300,
      lines: [{ amount: 300, account: '6310', period: { start: '2026-04-01', end: '2026-09-30' } }],
    })
    expect(result.accruals).toEqual([{ accrual_period_start: '2026-04-01', accrual_period_end: '2026-09-30', accrual_balance_account: '1730' }])
    expect(result.refused).toEqual([])
    expect(calls).toEqual([])
  })

  it('refuses one under reverse charge, under kontantmetoden, and one of the invoice month only', async () => {
    const { supabase } = createQueuedMockSupabase()
    const own = [{ amount: 10000, account: '5420', period: { start: '2026-04-01', end: '2026-09-30' } }]
    const rc = await statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', { ...base, reverseCharge: true, lines: own })
    expect(rc.refused[0].message).toMatch(/reverse charge/)
    const cash = await statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', { ...base, accountingMethod: 'cash', lines: own })
    expect(cash.refused[0].message).toMatch(/kontantmetoden/)
    const march = await statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', {
      ...base,
      lines: [{ ...own[0], period: { start: '2026-03-01', end: '2026-03-31' } }],
    })
    expect(march.refused[0].message).toMatch(/fakturamånaden/)
    expect(march.accruals).toEqual([null])
  })

  it('refuses one whose kronor are fewer öre than its months: no schedule could be made', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', {
      ...base,
      lines: [{ amount: 0.01, account: '5420', period: { start: '2026-04-01', end: '2026-05-31' } }],
    })
    expect(result.refused).toEqual([{ index: 0, message: expect.stringMatching(/at least one öre/) }])
    expect(result.accruals).toEqual([null])
  })

  it('refuses an upplupen kostnad whose months are closed, where a suggestion is only left off', async () => {
    checkPeriodLockMock.mockResolvedValue({ locked: true, reason: 'period_is_closed' })
    const { supabase } = createQueuedMockSupabase()
    const result = await statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', {
      ...base,
      invoiceDate: '2026-07-10',
      lines: [{ amount: 10000, account: '5020', period: { start: '2026-03-01', end: '2026-06-30' } }],
    })
    expect(result.accruals).toEqual([null])
    expect(result.refused).toHaveLength(1)
    expect(result.skipped).toEqual([])
  })
})

describe('statedPeriodDefaults: the stated period, the limit measured on the invoice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    checkPeriodLockMock.mockResolvedValue({ locked: false })
  })

  const stated = {
    reading: reading('2026-03-01', '2026-06-30'),
    invoiceDate: '2026-03-02',
    currency: 'SEK',
    exchangeRate: null,
    reverseCharge: false,
    accountingMethod: 'accrual' as const,
    entityTypeHint: 'aktiebolag',
  }
  /** The reads accrualLimitForDate makes: the räkenskapsår, then the framework (K2 2026: 7 000 kr). */
  const k2Year2026 = [
    { data: [{ id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
    { data: { accounting_framework: 'k2' } },
  ]
  const run = async (invoiceAmount: number, lines: Parameters<typeof statedPeriodDefaults>[2]['lines']) => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(k2Year2026)
    return statedPeriodDefaults(supabase as unknown as SupabaseClient, 'company-1', { ...stated, invoiceAmount, lines })
  }

  it('puts it on every line above zero of an invoice at the limit, though each line is below it', async () => {
    const result = await run(7000, [{ amount: 3500, account: '5420' }, { amount: 3500, account: '6310' }])
    expect(result.accruals).toEqual([
      { accrual_period_start: '2026-03-01', accrual_period_end: '2026-06-30', accrual_balance_account: '1790' },
      { accrual_period_start: '2026-03-01', accrual_period_end: '2026-06-30', accrual_balance_account: '1730' },
    ])
    expect(result.skipped).toEqual([])
  })

  it('puts it on no line of an invoice below the limit as a whole', async () => {
    const result = await run(6999.99, [{ amount: 3500, account: '5420' }, { amount: 3499.99, account: '6310' }])
    expect(result.accruals).toEqual([null, null])
  })

  it('counts the lines that take none in the invoice: a line the caller said none for, and one with its own period', async () => {
    // 2 000 kr alone is below the limit; on a 9 000 kr invoice it is not held against it.
    const result = await run(9000, [
      null,
      { amount: 2000, account: '5420' },
      { amount: 3000, account: '6310', period: { start: '2026-04-01', end: '2026-09-30' } },
    ])
    expect(result.accruals).toEqual([
      null,
      { accrual_period_start: '2026-03-01', accrual_period_end: '2026-06-30', accrual_balance_account: '1790' },
      { accrual_period_start: '2026-04-01', accrual_period_end: '2026-09-30', accrual_balance_account: '1730' },
    ])
  })

  it('leaves an öresavrundning line in the invoice month, though it counts in the invoice', async () => {
    // 6 999.60 kr and 0.40 kr of rounding on 3740: a 7 000 kr invoice whose cost line alone is spread.
    const result = await run(7000, [{ amount: 6999.6, account: '5420' }, { amount: 0.4, account: '3740' }])
    expect(result.accruals).toEqual([
      { accrual_period_start: '2026-03-01', accrual_period_end: '2026-06-30', accrual_balance_account: '1790' },
      null,
    ])
    expect(result.skipped).toEqual([])
  })
})

describe('accrualSummary', () => {
  it('names the line\'s months in kronor, none while the rate is unknown', () => {
    const accrual = { accrual_period_start: '2026-03-01', accrual_period_end: '2026-04-30', accrual_balance_account: '1790' }
    expect(accrualSummary(0, { account_number: '5420', line_total: 1000 }, accrual, { currency: 'EUR', exchangeRate: 11.5 })).toEqual({
      line_number: 1,
      account_number: '5420',
      balance_account: '1790',
      period_start: '2026-03-01',
      period_end: '2026-04-30',
      months: [
        { month: '2026-03', amount_sek: 5750 },
        { month: '2026-04', amount_sek: 5750 },
      ],
    })
    expect(accrualSummary(0, { account_number: '5420', line_total: 1000 }, accrual, { currency: 'EUR', exchangeRate: null }).months).toBeNull()
  })
})

describe('accrualSuggestionForReading', () => {
  it('says the stated months and the limit of the invoice\'s year', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' } },
      { data: [{ id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
      { data: { accounting_framework: 'k2' } },
    ])
    const suggestion = await accrualSuggestionForReading(supabase as unknown as SupabaseClient, 'company-1', reading('2026-03-01', '2026-06-30'))
    expect(suggestion).toMatchObject({ period_start: '2026-03-01', period_end: '2026-06-30', months: 4, limit_sek: 7000 })
    expect(suggestion?.note).toMatch(/accrual_period_start: null/)
    // The limit is the invoice's to reach, never a line's.
    expect(suggestion?.note).toMatch(/each line above zero over these months \(periodisering\) when the invoice, its lines together, is 7000 kr or more/)
  })

  it('names no limit under K3: every line above zero is spread', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' } },
      { data: [{ id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
      { data: { accounting_framework: 'k3' } },
    ])
    const suggestion = await accrualSuggestionForReading(supabase as unknown as SupabaseClient, 'company-1', reading('2026-03-01', '2026-06-30'))
    expect(suggestion?.limit_sek).toBeNull()
    expect(suggestion?.note).toMatch(/each line above zero over these months \(periodisering\), unless/)
  })

  it('says nothing without a period of two months, under kontantmetoden, or when the company cannot be read', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    expect(await accrualSuggestionForReading(supabase as unknown as SupabaseClient, 'company-1', reading('2026-03-01', '2026-03-31'))).toBeNull()
    expect(calls).toEqual([])
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' } })
    expect(await accrualSuggestionForReading(supabase as unknown as SupabaseClient, 'company-1', reading('2026-03-01', '2026-06-30'))).toBeNull()
    enqueue({ error: { message: 'boom' } })
    expect(await accrualSuggestionForReading(supabase as unknown as SupabaseClient, 'company-1', reading('2026-03-01', '2026-06-30'))).toBeNull()
  })
})
