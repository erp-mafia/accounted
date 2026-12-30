import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))

// Mocked rather than fed through the queued Supabase stub: the queue resolves
// in strict call order, so an extra real query inside the engine would shift
// every enqueued response in this file.
vi.mock('../latest-vouchers', () => ({
  getLatestPostedVouchers: vi.fn(),
}))

import { generateResultatrapport, shiftDateOneYearBack } from '../resultatrapport'
import { generateTrialBalance } from '../trial-balance'
import { getLatestPostedVouchers } from '../latest-vouchers'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { TrialBalanceRow } from '@/types'

const mockTrialBalance = vi.mocked(generateTrialBalance)
const mockLatestVouchers = vi.mocked(getLatestPostedVouchers)

beforeEach(() => {
  vi.clearAllMocks()
  mockLatestVouchers.mockResolvedValue([])
})

function makeRow(overrides: Partial<TrialBalanceRow>): TrialBalanceRow {
  const row: TrialBalanceRow = {
    account_number: '3001',
    account_name: 'Test',
    account_class: 3,
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: 0,
    closing_credit: 0,
    ...overrides,
  }
  // Full-period P&L reality: no opening balance, so window activity equals
  // closing. Tests specify closing_*; mirror into period_* unless the test
  // sets period activity explicitly.
  if (row.period_debit === 0 && row.period_credit === 0) {
    row.period_debit = row.closing_debit
    row.period_credit = row.closing_credit
  }
  return row
}

function tb(rows: TrialBalanceRow[]) {
  const totalDebit = rows.reduce((s, r) => s + r.closing_debit, 0)
  const totalCredit = rows.reduce((s, r) => s + r.closing_credit, 0)
  return {
    rows,
    totalDebit: Math.round(totalDebit * 100) / 100,
    totalCredit: Math.round(totalCredit * 100) / 100,
    isBalanced: Math.abs(totalDebit - totalCredit) < 0.01,
  }
}

describe('generateResultatrapport', () => {
  it('groups P&L accounts by class with current and prior period values', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_name: 'Försäljning 25%', account_class: 3, closing_credit: 100000 }),
        makeRow({ account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 30000 }),
        makeRow({ account_number: '7210', account_name: 'Löner', account_class: 7, closing_debit: 50000 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.groups).toHaveLength(3)
    expect(report.groups.map((g) => g.class)).toEqual([3, 5, 7])
    expect(report.groups[0].rows[0]).toEqual({
      account_number: '3001',
      account_name: 'Försäljning 25%',
      current_period: 100000,
      prior_period: 0,
    })
    // Expense rows shown as negative (credit - debit)
    expect(report.groups[1].rows[0].current_period).toBe(-30000)
    expect(report.groups[2].rows[0].current_period).toBe(-50000)

    // Net result = revenue - expenses = 100000 - 30000 - 50000 = 20000
    expect(report.net_result_current).toBe(20000)
    expect(report.net_result_prior).toBe(0)
    expect(report.prior_period).toBeNull()
  })

  it('heads class 7 with the depreciation and other costs it sums, not with personnel alone', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })
    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '7210', account_name: 'Löner', account_class: 7, closing_debit: 50000 }),
        makeRow({ account_number: '7817', account_name: 'Avskrivningar', account_class: 7, closing_debit: 1500 }),
        makeRow({ account_number: '7832', account_name: 'Avskrivningar', account_class: 7, closing_debit: 2500 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.groups).toHaveLength(1)
    expect(report.groups[0].class_label).toBe('7 Personalkostnader, avskrivningar m.m.')
    expect(report.groups[0].rows.map((r) => r.account_number)).toEqual(['7210', '7817', '7832'])
    expect(report.groups[0].subtotal_current).toBe(-54000)
    expect(report.net_result_current).toBe(-54000)
  })

  it('joins prior-period values onto current accounts', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' },
      error: null,
    })
    q.enqueue({
      data: { id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' },
      error: null,
    })

    mockTrialBalance
      .mockResolvedValueOnce(
        tb([
          makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 200000 }),
          makeRow({ account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 60000 }),
        ])
      )
      .mockResolvedValueOnce(
        tb([
          makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 150000 }),
          makeRow({ account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 45000 }),
        ])
      )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    const revenueRow = report.groups[0].rows[0]
    expect(revenueRow.current_period).toBe(200000)
    expect(revenueRow.prior_period).toBe(150000)

    const expenseRow = report.groups[1].rows[0]
    expect(expenseRow.current_period).toBe(-60000)
    expect(expenseRow.prior_period).toBe(-45000)

    expect(report.net_result_current).toBe(140000)
    expect(report.net_result_prior).toBe(105000)
    expect(report.prior_period).toEqual({ start: '2025-01-01', end: '2025-12-31' })
  })

  it('includes accounts that exist only in prior period (with current=0)', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' },
      error: null,
    })
    q.enqueue({
      data: { id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' },
      error: null,
    })

    mockTrialBalance
      .mockResolvedValueOnce(
        tb([
          makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 100000 }),
        ])
      )
      .mockResolvedValueOnce(
        tb([
          makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 80000 }),
          // Account discontinued this year
          makeRow({ account_number: '3002', account_name: 'Gammal intäkt', account_class: 3, closing_credit: 5000 }),
        ])
      )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    const class3 = report.groups.find((g) => g.class === 3)!
    expect(class3.rows).toHaveLength(2)
    const discontinued = class3.rows.find((r) => r.account_number === '3002')!
    expect(discontinued.current_period).toBe(0)
    expect(discontinued.prior_period).toBe(5000)
  })

  it('lists a booked 8999 as a class-8 row and nets it into beräknat resultat (#2455)', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_name: 'Revenue', account_class: 3, closing_credit: 100000 }),
        makeRow({ account_number: '8999', account_name: 'Årets resultat', account_class: 8, closing_debit: 100000 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    const class8 = report.groups.find((g) => g.class === 8)
    const row8999 = class8?.rows.find((r) => r.account_number === '8999')
    expect(row8999?.current_period).toBe(-100000)
    // The omföring of årets resultat zeroes the operational result, exactly
    // as a Fortnox/Visma resultatrapport reads after bokslut.
    expect(report.net_result_current).toBe(0)
  })

  it('splits class 8 into finansiella poster, bokslutsdispositioner and skatter, each with its sum', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' },
      error: null,
    })
    q.enqueue({
      data: { id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' },
      error: null,
    })

    mockTrialBalance
      .mockResolvedValueOnce(
        tb([
          makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 500000 }),
          makeRow({ account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 120000 }),
          makeRow({ account_number: '8314', account_name: 'Skattefria ränteintäkter', account_class: 8, closing_credit: 1000 }),
          makeRow({ account_number: '8410', account_name: 'Räntekostnader', account_class: 8, closing_debit: 3000 }),
          makeRow({ account_number: '8811', account_name: 'Avsättning till periodiseringsfond', account_class: 8, closing_debit: 50000 }),
          makeRow({ account_number: '8910', account_name: 'Skatt som belastar årets resultat', account_class: 8, closing_debit: 68000 }),
        ])
      )
      .mockResolvedValueOnce(
        tb([
          makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 400000 }),
          makeRow({ account_number: '8410', account_name: 'Räntekostnader', account_class: 8, closing_debit: 2000 }),
        ])
      )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    const class8 = report.groups.find((g) => g.class === 8)!
    // The class keeps every row; the blocks hold them again in the
    // resultaträkning's split.
    expect(class8.rows.map((r) => r.account_number)).toEqual(['8314', '8410', '8811', '8910'])
    expect(
      class8.subgroups!.map((s) => [s.label, s.total_label, s.rows.map((r) => r.account_number), s.subtotal_current, s.subtotal_prior]),
    ).toEqual([
      ['Finansiella poster', 'Summa finansiella poster', ['8314', '8410'], -2000, -2000],
      ['Bokslutsdispositioner', 'Summa bokslutsdispositioner', ['8811'], -50000, 0],
      ['Skatter', 'Summa skatter', ['8910'], -68000, 0],
    ])
    expect(class8.subgroups!.map((s) => s.above_result_after_financial)).toEqual([true, false, false])

    // Classes 3-7 and the finansiella poster, not the dispositions or the tax.
    expect(report.result_after_financial).toEqual({
      label: 'Resultat efter finansiella poster',
      current: 378000,
      prior: 398000,
    })
    expect(report.net_result_current).toBe(260000)
    // Only class 8 is split.
    expect(report.groups.filter((g) => g.subgroups).map((g) => g.class)).toEqual([8])
  })

  it('has no Resultat efter finansiella poster when class 8 holds only the tax', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_name: 'Försäljning', account_class: 3, closing_credit: 100000 }),
        makeRow({ account_number: '8910', account_name: 'Skatt som belastar årets resultat', account_class: 8, closing_debit: 20000 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.groups.find((g) => g.class === 8)!.subgroups!.map((s) => s.key)).toEqual(['skatter'])
    expect(report.result_after_financial).toBeUndefined()
  })

  it('lists a booked 8999 in a block of its own below Skatter, so Summa skatter holds only the tax', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_name: 'Revenue', account_class: 3, closing_credit: 100000 }),
        makeRow({ account_number: '8410', account_name: 'Räntekostnader', account_class: 8, closing_debit: 1000 }),
        makeRow({ account_number: '8910', account_name: 'Skatt på årets resultat', account_class: 8, closing_debit: 20000 }),
        makeRow({ account_number: '8999', account_name: 'Årets resultat', account_class: 8, closing_debit: 79000 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    const subgroups = report.groups.find((g) => g.class === 8)!.subgroups!
    expect(subgroups.map((s) => [s.key, s.rows.map((r) => r.account_number)])).toEqual([
      ['finansiella_poster', ['8410']],
      ['skatter', ['8910']],
      ['arets_resultat', ['8999']],
    ])
    expect(subgroups.find((s) => s.key === 'skatter')?.subtotal_current).toBe(-20000)
    expect(subgroups.find((s) => s.key === 'arets_resultat')?.label).toBe('Årets resultat')
    // The omföring stays below the line: Resultat efter finansiella poster is
    // the year's result, Beräknat resultat reads zero after the omföring.
    expect(report.result_after_financial?.current).toBe(99000)
    expect(report.net_result_current).toBe(0)
  })

  it('ignores balance accounts (class 1-2)', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '1930', account_name: 'Bank', account_class: 1, closing_debit: 50000 }),
        makeRow({ account_number: '2440', account_name: 'Lev.skuld', account_class: 2, closing_credit: 10000 }),
        makeRow({ account_number: '3001', account_name: 'Revenue', account_class: 3, closing_credit: 40000 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.groups).toHaveLength(1)
    expect(report.groups[0].class).toBe(3)
  })

  it('drops rows where both current and prior are zero', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_name: 'Revenue', account_class: 3, closing_credit: 50000 }),
        makeRow({ account_number: '3002', account_name: 'Tom rad', account_class: 3, closing_credit: 0 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.groups[0].rows).toHaveLength(1)
    expect(report.groups[0].rows[0].account_number).toBe('3001')
  })

  it('falls back to the date-adjacent prior period when previous_period_id is null', async () => {
    // Reproduces the multi-year-SIE bug: the continuity chain was never linked,
    // so the comparison must resolve the prior year by date instead.
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })
    // The date fallback: the period ending the day before (2025-12-31).
    q.enqueue({ data: { id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' }, error: null })

    mockTrialBalance
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 200000 })])
      )
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 150000 })])
      )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.groups[0].rows[0].current_period).toBe(200000)
    expect(report.groups[0].rows[0].prior_period).toBe(150000)
    expect(report.prior_period).toEqual({ start: '2025-01-01', end: '2025-12-31' })
    // The fallback resolved 'period-0' and the prior TB was fetched for it.
    expect(mockTrialBalance).toHaveBeenNthCalledWith(2, expect.anything(), 'company-1', 'period-0', {
      closingEntry: 'exclude-all-year-end',
    })
  })

  it('leaves the prior column empty when there is no earlier period at all', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })
    q.enqueue({ data: null, error: null }) // no period ends 2025-12-31

    mockTrialBalance.mockResolvedValueOnce(
      tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 100000 })])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.prior_period).toBeNull()
    expect(report.net_result_prior).toBe(0)
    expect(mockTrialBalance).toHaveBeenCalledTimes(1)
  })

  // A year across a gap is not the previous year: its UB is not this year's
  // IB. The comparison column stays empty instead of showing 2024 against 2026.
  it('ignores a link to a year that does not end the day before', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-2024' },
      error: null,
    })
    q.enqueue({ data: { id: 'period-2024', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null })
    q.enqueue({ data: null, error: null }) // and no period ends 2025-12-31

    mockTrialBalance.mockResolvedValueOnce(
      tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 100000 })])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    expect(report.prior_period).toBeNull()
    expect(mockTrialBalance).toHaveBeenCalledTimes(1)
  })

  it('throws when fiscal period not found', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: null, error: null })

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      generateResultatrapport(q.supabase as any, 'company-1', 'missing')
    ).rejects.toThrow('Fiscal period not found')
  })

  it('compares a date range against the same window shifted one year back', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' },
      error: null,
    })
    // Fiscal periods covering the shifted window 2025-01-01..2025-03-31.
    q.enqueue({
      data: [{ id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' }],
      error: null,
    })

    mockTrialBalance
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 90000 })])
      )
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 60000 })])
      )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
      fromDate: '2026-01-01',
      toDate: '2026-03-31',
    })

    expect(report.groups[0].rows[0].current_period).toBe(90000)
    expect(report.groups[0].rows[0].prior_period).toBe(60000)
    expect(report.prior_period).toEqual({ start: '2025-01-01', end: '2025-03-31' })
    expect(mockTrialBalance).toHaveBeenNthCalledWith(2, expect.anything(), 'company-1', 'period-0', {
      closingEntry: 'exclude-all-year-end',
      fromDate: '2025-01-01',
      toDate: '2025-03-31',
    })
  })

  it('merges the shifted window across two fiscal periods (brutet räkenskapsår)', async () => {
    const q = createQueuedMockSupabase()
    // Current period: brutet räkenskapsår Jul 2025 - Jun 2026; window is the
    // calendar Q1 2026, so the shifted window Jan-Mar 2025 spans FY 24/25
    // only. Use a window that straddles instead: Jun-Jul 2026 shifted to
    // Jun-Jul 2025, split across FY 24/25 (ends Jun 30) and FY 25/26.
    q.enqueue({
      data: { period_start: '2025-07-01', period_end: '2026-06-30', previous_period_id: 'period-0' },
      error: null,
    })
    q.enqueue({
      data: [
        { id: 'period-old', period_start: '2024-07-01', period_end: '2025-06-30' },
        { id: 'period-1', period_start: '2025-07-01', period_end: '2026-06-30' },
      ],
      error: null,
    })

    mockTrialBalance
      // Current window
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 50000 })])
      )
      // Prior part 1: 2025-06-01..2025-06-30 in period-old
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 10000 })])
      )
      // Prior part 2: 2025-07-01..2025-07-31 in period-1 (current period is a
      // legitimate source when the shifted window reaches into it)
      .mockResolvedValueOnce(
        tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 15000 })])
      )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
      fromDate: '2026-06-01',
      toDate: '2026-07-31',
    })

    expect(report.groups[0].rows[0].prior_period).toBe(25000)
    expect(report.prior_period).toEqual({ start: '2025-06-01', end: '2025-07-31' })
    expect(mockTrialBalance).toHaveBeenNthCalledWith(2, expect.anything(), 'company-1', 'period-old', {
      closingEntry: 'exclude-all-year-end',
      fromDate: '2025-06-01',
      toDate: '2025-06-30',
    })
    expect(mockTrialBalance).toHaveBeenNthCalledWith(3, expect.anything(), 'company-1', 'period-1', {
      closingEntry: 'exclude-all-year-end',
      fromDate: '2025-07-01',
      toDate: '2025-07-31',
    })
  })

  it('drops the comparison when the shifted window would overlap the current one', async () => {
    const q = createQueuedMockSupabase()
    // 18-month fiscal period with a 14-month window: shifting back one year
    // overlaps the window itself, so no comparison is possible.
    q.enqueue({
      data: { period_start: '2025-01-01', period_end: '2026-06-30', previous_period_id: null },
      error: null,
    })

    mockTrialBalance.mockResolvedValueOnce(
      tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 100000 })])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
      fromDate: '2025-01-01',
      toDate: '2026-02-28',
    })

    expect(report.prior_period).toBeNull()
    expect(mockTrialBalance).toHaveBeenCalledTimes(1)
  })

  describe('comparison under a dimension filter', () => {
    const PERIOD_ROW = { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' }
    const PRIOR_PERIOD_ROW = { id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' }

    const KOSTNADSSTALLE = { sie_dim_no: 1, parent_sie_dim_no: null, resets_annually: true }
    const PROJEKT = { sie_dim_no: 6, parent_sie_dim_no: null, resets_annually: false }

    /** Answers, in order: the period, the dimension registry, the comparison year. */
    function filteredSupabase(priorRead: unknown, registry: unknown[] = [KOSTNADSSTALLE, PROJEKT]) {
      const q = createQueuedMockSupabase()
      q.enqueue({ data: PERIOD_ROW, error: null })
      q.enqueue({ data: registry, error: null })
      q.enqueue({ data: priorRead, error: null })
      return q
    }

    /** The rent, one trial balance per amount: this year, then the year before. */
    function rent(...amounts: number[]) {
      for (const amount of amounts) {
        mockTrialBalance.mockResolvedValueOnce(
          tb([makeRow({ account_number: '5010', account_class: 5, closing_debit: amount })])
        )
      }
    }

    it('compares a kostnadsställe with itself in the previous year', async () => {
      const q = filteredSupabase(PRIOR_PERIOD_ROW)
      rent(90000, 60000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
        dimensions: { '1': 'KS01' },
      })

      expect(report.groups[0].rows[0]).toMatchObject({ current_period: -90000, prior_period: -60000 })
      expect(report.net_result_prior).toBe(-60000)
      expect(report.prior_period).toEqual({ start: '2025-01-01', end: '2025-12-31' })
      // That kostnadsställe's own lines, never the whole company's.
      expect(mockTrialBalance).toHaveBeenNthCalledWith(2, expect.anything(), 'company-1', 'period-0', {
        closingEntry: 'exclude-all-year-end',
        dimensions: { '1': 'KS01' },
      })
    })

    it('compares several kostnadsställen over a range with the same ones a year earlier', async () => {
      const q = filteredSupabase([PRIOR_PERIOD_ROW])
      rent(90000, 60000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
        fromDate: '2026-01-01',
        toDate: '2026-03-31',
        dimensions: { '1': ['KS01', 'KS02'] },
      })

      expect(report.groups[0].rows[0].prior_period).toBe(-60000)
      expect(report.prior_period).toEqual({ start: '2025-01-01', end: '2025-03-31' })
      expect(mockTrialBalance).toHaveBeenNthCalledWith(2, expect.anything(), 'company-1', 'period-0', {
        closingEntry: 'exclude-all-year-end',
        fromDate: '2025-01-01',
        toDate: '2025-03-31',
        dimensions: { '1': ['KS01', 'KS02'] },
      })
    })

    // The comparison year is there to be read in every case (one row for the
    // full period, a list for a range): only the filter may hold it back.
    it.each([
      ['a project', {}, { '6': 'P001' }, PRIOR_PERIOD_ROW],
      ['a project over a range', { fromDate: '2026-01-01', toDate: '2026-03-31' }, { '6': 'P001' }, [PRIOR_PERIOD_ROW]],
      ['a project on a kostnadsställe', {}, { '1': 'KS01', '6': 'P001' }, PRIOR_PERIOD_ROW],
    ])('has no comparison for %s: the code may be another project a year earlier', async (_name, range, dimensions, priorRead) => {
      const q = filteredSupabase(priorRead)
      rent(90000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
        ...range,
        dimensions,
      })

      expect(report.prior_period).toBeNull()
      expect(mockTrialBalance).toHaveBeenCalledTimes(1)
    })

    it.each([
      [
        'a dimension two levels under projekt, listed before its parent',
        [
          KOSTNADSSTALLE,
          { sie_dim_no: 21, parent_sie_dim_no: 20, resets_annually: true },
          { sie_dim_no: 20, parent_sie_dim_no: 6, resets_annually: true },
          PROJEKT,
        ],
        { '21': '01' },
      ],
      ['a project in a company without registry rows', [], { '6': 'P001' }],
      [
        "a company's own dimension that runs across years",
        [KOSTNADSSTALLE, PROJEKT, { sie_dim_no: 30, parent_sie_dim_no: null, resets_annually: false }],
        { '30': 'A1' },
      ],
    ])('has no comparison for %s', async (_name, registry, dimensions) => {
      const q = filteredSupabase(PRIOR_PERIOD_ROW, registry)
      rent(90000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', { dimensions })

      expect(report.prior_period).toBeNull()
      expect(mockTrialBalance).toHaveBeenCalledTimes(1)
    })

    it('compares a dimension under kostnadsställe', async () => {
      const q = filteredSupabase(PRIOR_PERIOD_ROW, [
        KOSTNADSSTALLE,
        { sie_dim_no: 2, parent_sie_dim_no: 1, resets_annually: true },
        PROJEKT,
      ])
      rent(90000, 60000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
        dimensions: { '2': 'KB1' },
      })

      expect(report.net_result_prior).toBe(-60000)
    })

    it('fails when the dimension registry cannot be read, instead of guessing', async () => {
      const q = createQueuedMockSupabase()
      q.enqueue({ data: PERIOD_ROW, error: null })
      q.enqueue({ data: null, error: { message: 'canceling statement', code: '57014' } })
      rent(90000)

      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        generateResultatrapport(q.supabase as any, 'company-1', 'period-1', { dimensions: { '1': 'KS01' } })
      ).rejects.toMatchObject({ message: expect.stringContaining('dimension registry'), code: '57014' })
    })

    it('reads a registry longer than one page to the end', async () => {
      const q = createQueuedMockSupabase()
      q.enqueue({ data: PERIOD_ROW, error: null })
      q.enqueue({
        data: Array.from({ length: 1000 }, (_, i) => ({
          sie_dim_no: i + 1,
          parent_sie_dim_no: null,
          resets_annually: i + 1 !== 6,
        })),
        error: null,
      })
      q.enqueue({ data: [{ sie_dim_no: 1001, parent_sie_dim_no: 6, resets_annually: true }], error: null })
      q.enqueue({ data: PRIOR_PERIOD_ROW, error: null })
      rent(90000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
        dimensions: { '1001': 'D1' },
      })

      expect(report.prior_period).toBeNull()
      expect(mockTrialBalance).toHaveBeenCalledTimes(1)
    })
  })

  it('fails when the comparison periods cannot be read, instead of an empty comparison', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })
    q.enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    mockTrialBalance.mockResolvedValue(tb([]))

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      generateResultatrapport(q.supabase as any, 'company-1', 'period-1', { fromDate: '2026-01-01', toDate: '2026-03-31' }),
    ).rejects.toMatchObject({ code: '57014' })
  })

  it('reports window activity, not rolled-forward YTD closing', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
      error: null,
    })
    q.enqueue({ data: [], error: null }) // no fiscal period covers the shifted window

    // A June window: trial balance rolls Jan-May (60 000) into opening, so
    // closing shows 100 000 YTD while the window's own activity is 40 000.
    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({
          account_number: '3001',
          account_class: 3,
          opening_credit: 60000,
          period_credit: 40000,
          closing_credit: 100000,
        }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1', {
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
    })

    expect(report.groups[0].rows[0].current_period).toBe(40000)
    expect(report.net_result_current).toBe(40000)
  })

  describe('latest_vouchers header line', () => {
    function enqueuePeriod(q: ReturnType<typeof createQueuedMockSupabase>) {
      q.enqueue({
        data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: null },
        error: null,
      })
      mockTrialBalance.mockResolvedValueOnce(tb([]))
    }

    it('carries the last posted voucher per series', async () => {
      const q = createQueuedMockSupabase()
      enqueuePeriod(q)
      mockLatestVouchers.mockResolvedValueOnce([
        { series: 'A', last_number: 214 },
        { series: 'B', last_number: 37 },
      ])

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

      expect(report.latest_vouchers).toEqual([
        { series: 'A', last_number: 214 },
        { series: 'B', last_number: 37 },
      ])
    })

    it('omits the field entirely when the period has no vouchers', async () => {
      const q = createQueuedMockSupabase()
      enqueuePeriod(q)
      mockLatestVouchers.mockResolvedValueOnce([])

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

      expect('latest_vouchers' in report).toBe(false)
    })

    it('still returns the report when the lookup fails', async () => {
      const q = createQueuedMockSupabase()
      enqueuePeriod(q)
      mockLatestVouchers.mockRejectedValueOnce(new Error('boom'))

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

      expect(report.latest_vouchers).toBeUndefined()
      expect(report.net_result_current).toBe(0)
    })

    it('scopes the window to the reported date range', async () => {
      const q = createQueuedMockSupabase()
      enqueuePeriod(q)

      await generateResultatrapport(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        q.supabase as any,
        'company-1',
        'period-1',
        { fromDate: '2026-01-01', toDate: '2026-03-31' }
      )

      expect(mockLatestVouchers).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'period-1',
        { fromDate: '2026-01-01', toDate: '2026-03-31' }
      )
    })

    it('skips the lookup entirely on a dimension-filtered report', async () => {
      const q = createQueuedMockSupabase()
      enqueuePeriod(q)

      const report = await generateResultatrapport(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        q.supabase as any,
        'company-1',
        'period-1',
        { dimensions: { '6': 'P001' } }
      )

      // The report already discloses that it is partial; an unfiltered voucher
      // range next to a filtered result would invite the wrong conclusion.
      expect(mockLatestVouchers).not.toHaveBeenCalled()
      expect(report.latest_vouchers).toBeUndefined()
    })
  })
})

describe('shiftDateOneYearBack', () => {
  it('shifts a plain date one year back', () => {
    expect(shiftDateOneYearBack('2026-03-15')).toBe('2025-03-15')
    expect(shiftDateOneYearBack('2026-01-01')).toBe('2025-01-01')
    expect(shiftDateOneYearBack('2026-12-31')).toBe('2025-12-31')
  })

  it('clamps leap day to the last day of February', () => {
    expect(shiftDateOneYearBack('2028-02-29')).toBe('2027-02-28')
  })

  it('keeps Feb 29 when the target year is also a leap year divisible correctly', () => {
    // 2001 -> 2000 is a leap year (divisible by 400)
    expect(shiftDateOneYearBack('2001-02-28')).toBe('2000-02-28')
  })
})

describe('class 9, internredovisning', () => {
  const PERIODS = [
    { data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' } },
    { data: { id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' } },
  ]
  const internal = (account_number: string, debit: number, credit = 0) =>
    makeRow({ account_number, account_class: 9, closing_debit: debit, closing_credit: credit })
  async function report(current: TrialBalanceRow[], prior: TrialBalanceRow[]) {
    const q = createQueuedMockSupabase()
    for (const answer of PERIODS) q.enqueue(answer)
    mockTrialBalance.mockResolvedValueOnce(tb(current)).mockResolvedValueOnce(tb(prior))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return generateResultatrapport(q.supabase as any, 'company-1', 'period-1')
  }
  const sales = (credit: number) => makeRow({ account_number: '3001', closing_credit: credit })

  it('is given beside the result for both years, and is no group', async () => {
    // Last year was closed with class 9 in the source system: 8999 holds 250 more than classes 3-8.
    const result = await report(
      [sales(500), internal('9010', 40)],
      [sales(3000), makeRow({ account_number: '8999', account_class: 8, closing_debit: 3250 }), internal('9090', 0, 250)],
    )
    expect(result.groups.map((g) => g.class)).toEqual([3, 8])
    expect([result.net_result_current, result.net_result_prior]).toEqual([500, -250])
    expect(result.internal_accounting).toEqual({ current: -40, prior: 250, result_current: 460, result_prior: 0 })
  })

  it('is not mentioned when it nets to zero in both years', async () => {
    const pair = [internal('9010', 40), internal('9091', 0, 40)]
    expect(await report([sales(500), ...pair], [sales(3000), ...pair])).not.toHaveProperty('internal_accounting')
  })
})

describe('closed fiscal year', () => {
  it('excludes year-end closing entries on every trial-balance pass', async () => {
    // Regression: the resultatavslut posts the mirror image of each P&L
    // account into 2099 inside the same period, so without this exclusion the
    // period movements this report sums cancel out and a closed year reads 0
    // on every line. Reported against INK2R on the same ledger 2026-07-29.
    const q = createQueuedMockSupabase()
    q.enqueue({
      data: { period_start: '2026-01-01', period_end: '2026-12-31', previous_period_id: 'period-0' },
    })
    q.enqueue({ data: { period_start: '2025-01-01', period_end: '2025-12-31' } })
    mockTrialBalance.mockResolvedValue({
      rows: [makeRow({ account_number: '3001', period_credit: 500000 })],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const report = await generateResultatrapport(q.supabase as any, 'company-1', 'period-1')

    // Both the current pass and the prior-year comparison pass must exclude:
    // a prior year is almost always closed.
    for (const call of mockTrialBalance.mock.calls) {
      expect(call[3]).toMatchObject({ closingEntry: 'exclude-all-year-end' })
    }
    expect(report.groups[0].rows[0].current_period).toBe(500000)
  })
})
