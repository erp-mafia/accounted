/**
 * Vacation-year boundaries + ledger sync (payroll gap-closure 3.2).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createPagedMockSupabase, createQueuedMockSupabase, manyRows } from '@/tests/helpers'
import {
  getClosableYearStart,
  getVacationYearBounds,
  getVacationYearStart,
} from '@/lib/salary/vacation-year'
import {
  computeEntitledDays,
  deriveOpenVacationLedgerRows,
  paidDaysEarnedIn,
  syncVacationLedgerForEmployees,
} from '@/lib/salary/vacation-ledger'

describe('vacation-year helpers', () => {
  it('calendar basis: Jan 1 boundary', () => {
    expect(getVacationYearStart('2026-07-13', 'calendar')).toBe('2026-01-01')
    expect(getVacationYearStart('2026-01-01', 'calendar')).toBe('2026-01-01')
    expect(getVacationYearBounds('2026-01-01')).toEqual({ start: '2026-01-01', end: '2027-01-01' })
    expect(getClosableYearStart('2026-07-13', 'calendar')).toBe('2025-01-01')
  })

  it('statutory basis: Apr 1 boundary, Jan-Mar belongs to the previous start', () => {
    expect(getVacationYearStart('2026-07-13', 'statutory_apr_mar')).toBe('2026-04-01')
    expect(getVacationYearStart('2026-03-31', 'statutory_apr_mar')).toBe('2025-04-01')
    expect(getVacationYearStart('2026-04-01', 'statutory_apr_mar')).toBe('2026-04-01')
    expect(getVacationYearBounds('2025-04-01')).toEqual({ start: '2025-04-01', end: '2026-04-01' })
    expect(getClosableYearStart('2026-02-15', 'statutory_apr_mar')).toBe('2024-04-01')
  })
})

describe('syncVacationLedgerForEmployees', () => {
  const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  let mock: ReturnType<typeof createQueuedMockSupabase>
  let supabase: SupabaseClient
  let upserted: Array<Record<string, unknown>> | null

  beforeEach(() => {
    vi.clearAllMocks()
    upserted = null
    mock = createQueuedMockSupabase()
    // Wrap from() to capture the upsert payload while keeping queue behavior.
    const originalFrom = mock.supabase.from
    mock.supabase.from = vi.fn((table: string) => {
      const chain = originalFrom(table) as Record<string, unknown>
      return new Proxy(chain as object, {
        get(target, prop) {
          if (prop === 'upsert' && table === 'employee_vacation_balances') {
            return (rows: Array<Record<string, unknown>>) => {
              upserted = rows
              return (target as Record<string, (...a: unknown[]) => unknown>).upsert?.(rows) ?? target
            }
          }
          return (target as Record<string | symbol, unknown>)[prop]
        },
      })
    }) as never
    supabase = mock.supabase as unknown as SupabaseClient
  })

  const queueBase = (over: {
    basis?: string
    basisError?: { code: string; message: string }
    booked?: Array<{ employee_id: string; vacation_days_taken: number; vacation_paid_days_per_day_off?: number | null; line_items?: Array<Record<string, unknown>>; salary_run: { period_year: number; period_month: number; status: string } }>
    openRows?: Array<Record<string, unknown>>
    opening?: Array<Record<string, unknown>>
    savedLegacy?: number
    employmentStart?: string
  }) => {
    mock.enqueue(over.basisError ? { data: null, error: over.basisError } : { data: { salary_vacation_year_basis: over.basis ?? 'calendar' } }) // company_settings
    mock.enqueue({
      data: [
        {
          id: EMPLOYEE_ID,
          vacation_days_per_year: 25,
          vacation_days_saved: over.savedLegacy ?? 0,
          vacation_rule: 'procentregeln',
          // Long-tenured by default so the pro-rating cases stay opt-in.
          employment_start: over.employmentStart ?? '2015-01-01',
        },
      ],
    }) // employees
    mock.enqueue({ data: over.opening ?? [] }) // opening balances
    mock.enqueue({ data: over.openRows ?? [] }) // existing open ledger rows
    mock.enqueue({ data: over.booked ?? [] }) // booked sre rows
    mock.enqueue({ data: null }) // upsert result
  }

  it('lazy-seeds the current year and recomputes taken from booked runs', async () => {
    queueBase({
      booked: [
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 3, salary_run: { period_year: 2026, period_month: 6, status: 'booked' } },
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 2, salary_run: { period_year: 2026, period_month: 7, status: 'booked' } },
        // Prior year: outside the current vacation year bounds.
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 5, salary_run: { period_year: 2025, period_month: 7, status: 'booked' } },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    expect(upserted).toHaveLength(1)
    const row = upserted![0]
    expect(row.vacation_year_start).toBe('2026-01-01')
    expect(row.entitled_days).toBe(25)
    expect(row.taken_days).toBe(5)
    // Calendar basis: sammanfallande year, accrued stays 0.
    expect(row.accrued_days).toBe(0)
  })

  // Read as the calendar year, a company on the statutory semesterår got rows
  // for a year it does not have.
  it('writes no row when the vacation year basis could not be read', async () => {
    queueBase({ basisError: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(false)
    expect(upserted).toBeNull()
  })

  it('counts a short week\'s days off as paid days at each payslip\'s factor (Semesterlagen 12 a §)', async () => {
    // Four days a week: 20 days off use the year's 25 paid days, so nothing
    // is left to save or pay out at the year close.
    queueBase({
      booked: [
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 15, vacation_paid_days_per_day_off: 1.25, salary_run: { period_year: 2026, period_month: 6, status: 'booked' } },
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 5, vacation_paid_days_per_day_off: 1.25, salary_run: { period_year: 2026, period_month: 7, status: 'booked' } },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    expect(row.entitled_days).toBe(25)
    expect(row.taken_days).toBe(25)
    const select = String(mock.findCall('salary_run_employees', 'select')?.[0] ?? '')
    expect(select).toContain('vacation_paid_days_per_day_off')
  })

  it('pro-rates entitled days for a mid-intjänandeår hire (Semesterlagen 7 §)', async () => {
    // Hired 2025-05-19. For semesteråret starting 2026-04-01 the intjänandeår
    // is 2025-04-01 to 2026-04-01 (365 days), of which 317 were employed:
    // 317/365 x 25 = 21.71, rounded UP to 22. Reporting a flat 25 told the
    // employee they had three paid days they had not earned.
    queueBase({ basis: 'statutory_apr_mar', employmentStart: '2025-05-19' })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    expect(row.vacation_year_start).toBe('2026-04-01')
    expect(row.entitled_days).toBe(22)
  })

  it('gives a full entitlement to someone employed the whole intjänandeår', async () => {
    queueBase({ basis: 'statutory_apr_mar', employmentStart: '2015-01-01' })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    expect(upserted![0].entitled_days).toBe(25)
  })

  it('accrues from the employment date, not the vacation-year boundary', async () => {
    // Hired 2026-07-01, three whole months into the year starting 2026-04-01
    // as of 2026-10-15: 3/12 x 25 = 6.25, held to half days = 6.5. Counting
    // from the year boundary instead would credit 12.5.
    queueBase({ basis: 'statutory_apr_mar', employmentStart: '2026-07-01' })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-10-15')
    expect(result.ok).toBe(true)
    expect(upserted![0].accrued_days).toBe(6.5)
  })

  it('pro-rates entitled days for a hire during a sammanfallande calendar year (Semesterlagen 7 §)', async () => {
    // The calendar year is both intjänandeår and semesterår, and 7 § is not
    // one of the sections an agreement may set aside (2 a §). Hired
    // 2026-05-19: 227 of 365 days employed, 227/365 x 25 = 15.55, rounded UP
    // to 16. The flat 25 counted nine paid days nobody had earned.
    queueBase({ basis: 'calendar', employmentStart: '2026-05-19' })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    expect(upserted![0].entitled_days).toBe(16)
    // Earning and taking share the year: nothing accrues toward another one.
    expect(upserted![0].accrued_days).toBe(0)
  })

  it('a hire on 1 June earns 15 paid days of the calendar year (214/365 x 25 = 14.66, rounded up)', async () => {
    queueBase({ basis: 'calendar', employmentStart: '2026-06-01' })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-12-31')
    expect(result.ok).toBe(true)
    expect(upserted![0].vacation_year_start).toBe('2026-01-01')
    expect(upserted![0].entitled_days).toBe(15)
  })

  it('seeds entitled + saved days from the cutover opening row', async () => {
    queueBase({
      opening: [
        {
          employee_id: EMPLOYEE_ID,
          cutover_date: '2026-07-01',
          vacation_paid_days_remaining: 12.5,
          vacation_saved_days_by_year: { '2025': 5 },
        },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    expect(row.entitled_days).toBe(12.5)
    expect(row.saved_days).toEqual({ '2025': 5 })
  })

  it('seeds cutover-year entitled and taken including pre-cutover taken days', async () => {
    queueBase({
      opening: [
        {
          employee_id: EMPLOYEE_ID,
          cutover_date: '2026-07-01',
          vacation_paid_days_remaining: 12.5,
          vacation_days_taken_this_year: 7,
          vacation_saved_days_by_year: {},
        },
      ],
      booked: [
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 2, salary_run: { period_year: 2026, period_month: 7, status: 'booked' } },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    // entitled = remaining + pre-cutover taken; taken = booked + pre-cutover.
    // Remaining (entitled - taken) stays 12.5 - 2 = 10.5.
    expect(row.entitled_days).toBe(19.5)
    expect(row.taken_days).toBe(9)
  })

  it('reads an advance_only row as the förskott pool alone, never as a cutover', async () => {
    // Förskott recorded after the first booked run: the year's paid days stay
    // Semesterlagen 7 §, the October run before the row's cutover_date still
    // counts, and every advance line booked in the year counts against the pool.
    queueBase({
      basis: 'statutory_apr_mar',
      opening: [
        {
          employee_id: EMPLOYEE_ID,
          cutover_date: '2026-12-01',
          vacation_paid_days_remaining: 0,
          vacation_days_taken_this_year: 0,
          vacation_saved_days_by_year: {},
          vacation_advance_days_remaining: 30,
          advance_only: true,
        },
      ],
      booked: [
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 2, salary_run: { period_year: 2026, period_month: 10, status: 'booked' } },
        {
          employee_id: EMPLOYEE_ID,
          vacation_days_taken: 16,
          line_items: [{ item_type: 'vacation', quantity: 16, vacation_category: 'advance', vacation_saved_year: null }],
          salary_run: { period_year: 2026, period_month: 12, status: 'booked' },
        },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-12-20')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    expect(row.vacation_year_start).toBe('2026-04-01')
    expect(row.entitled_days).toBe(25)
    expect(row.taken_days).toBe(2)
    expect(row.advance_days).toBe(14)
    expect(row.saved_days).toEqual({})
  })

  it('seeds legacy vacation_days_saved under the previous year when no cutover row exists', async () => {
    queueBase({ savedLegacy: 4 })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    expect(row.saved_days).toEqual({ '2025': 4 })
  })

  it('recomputes existing open rows instead of duplicating them', async () => {
    queueBase({
      openRows: [
        {
          id: 'row-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2026-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 99, // stale: recompute must overwrite from booked runs
          saved_days: { '2025': 2 },
          forced_payout_days: 0,
          status: 'open',
        },
      ],
      booked: [
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 1, salary_run: { period_year: 2026, period_month: 5, status: 'booked' } },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    expect(upserted).toHaveLength(1)
    const row = upserted![0]
    expect(row.taken_days).toBe(1)
    expect(row.saved_days).toEqual({ '2025': 2 })
  })

  it('re-derives a stale entitled_days on existing rows (recompute path)', async () => {
    // Same mid-intjänandeår hire as the seed-path case: 317/365 x 25 rounds
    // UP to 22. The stored row still says the flat 25 from before pro-rating
    // existed; carrying it verbatim would preserve the overstatement forever.
    queueBase({
      basis: 'statutory_apr_mar',
      employmentStart: '2025-05-19',
      openRows: [
        {
          id: 'row-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2026-04-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 0,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    expect(upserted).toHaveLength(1)
    expect(upserted![0].entitled_days).toBe(22)
  })

  it('recompute keeps the opening-derived values on the cutover-year row', async () => {
    // The opening balance outranks recomputation for the year containing
    // cutover_date, and its pre-cutover taken days must survive every sync
    // (not just the first seed) or the seeded value evaporates.
    queueBase({
      opening: [
        {
          employee_id: EMPLOYEE_ID,
          cutover_date: '2026-07-01',
          vacation_paid_days_remaining: 10,
          vacation_days_taken_this_year: 8,
          vacation_saved_days_by_year: {},
        },
      ],
      openRows: [
        {
          id: 'row-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2026-01-01',
          entitled_days: 10, // stale pre-fix seed: remaining only
          accrued_days: 0,
          taken_days: 0,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
      booked: [
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 2, salary_run: { period_year: 2026, period_month: 7, status: 'booked' } },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(true)
    expect(upserted).toHaveLength(1)
    const row = upserted![0]
    expect(row.entitled_days).toBe(18) // remaining 10 + pre-cutover taken 8
    expect(row.taken_days).toBe(10) // booked 2 + pre-cutover taken 8
  })

  it('accrues toward next year on the statutory basis (elapsed months / 12)', async () => {
    queueBase({ basis: 'statutory_apr_mar' })

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-10-15')
    expect(result.ok).toBe(true)
    const row = upserted![0]
    expect(row.vacation_year_start).toBe('2026-04-01')
    // Apr -> Oct = 6 whole months: 6/12 x 25 = 12.5.
    expect(row.accrued_days).toBe(12.5)
  })

  describe('categorized vacation lines (cutover pools)', () => {
    const vacationLine = (quantity: number, category: string | null = null, savedYear: string | null = null) => ({
      item_type: 'vacation',
      quantity,
      vacation_category: category,
      vacation_saved_year: savedYear,
    })
    const bookedRun = (
      month: number,
      vacationDaysTaken: number,
      lines: Array<ReturnType<typeof vacationLine>> | undefined,
      window?: { start: string; end: string },
    ) => ({
      employee_id: EMPLOYEE_ID,
      vacation_days_taken: vacationDaysTaken,
      line_items: lines,
      salary_run: {
        period_year: 2026,
        period_month: month,
        status: 'booked',
        deviation_period_start: window?.start ?? null,
        deviation_period_end: window?.end ?? null,
      },
    })
    const CATEGORIZED_OPENING = {
      employee_id: EMPLOYEE_ID,
      cutover_date: '2026-09-01',
      vacation_paid_days_remaining: 10,
      vacation_days_taken_this_year: 8,
      vacation_saved_days_by_year: { '2024': 2, '2025': 5 },
      vacation_as_of_date: null,
      vacation_unpaid_days_remaining: 5,
      vacation_advance_days_remaining: 3,
      vacation_extra_paid_days_remaining: 2,
    }

    it('seeds the pools from the cutover row and folds extra paid days into entitled', async () => {
      queueBase({ opening: [CATEGORIZED_OPENING] })

      const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-09-13')
      expect(result.ok).toBe(true)
      const row = upserted![0]
      // paid 10 + extra paid 2 + already taken 8
      expect(row.entitled_days).toBe(20)
      expect(row.taken_days).toBe(8)
      expect(row.unpaid_days).toBe(5)
      expect(row.advance_days).toBe(3)
      expect(row.saved_days).toEqual({ '2024': 2, '2025': 5 })
      expect(row.saved_days_taken).toEqual({})
    })

    it('splits a booked run by category: paid share, own pools, oldest saved year first', async () => {
      queueBase({
        opening: [CATEGORIZED_OPENING],
        booked: [
          bookedRun(9, 7, [
            vacationLine(2),
            vacationLine(1, 'extra_paid'),
            vacationLine(3, 'saved'),
            vacationLine(1, 'unpaid'),
          ]) as never,
          bookedRun(10, 2, [vacationLine(1, 'advance'), vacationLine(1, 'saved', '2025')]) as never,
        ],
      })

      const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-11-13')
      expect(result.ok).toBe(true)
      const row = upserted![0]
      // paid: 2 + 1 (extra paid joins the paid pool) + 8 pre-cutover
      expect(row.taken_days).toBe(11)
      expect(row.unpaid_days).toBe(4)
      expect(row.advance_days).toBe(2)
      // 3 unnamed saved days: 2024 (2) first, then 1 from 2025; plus 1 named 2025.
      expect(row.saved_days_taken).toEqual({ '2024': 2, '2025': 2 })
      // The seed is never reduced in place (idempotent recompute).
      expect(row.saved_days).toEqual({ '2024': 2, '2025': 5 })
    })

    it('skips a booked run whose avvikelseperiod ended on or before the as-of date', async () => {
      // previous_month: the September run deducts August. With the default
      // as-of (day before cutover = Aug 31) August is already inside the
      // balance; an explicit as-of of Jul 31 says it is not.
      const septemberRun = bookedRun(9, 3, [vacationLine(3)], { start: '2026-08-01', end: '2026-08-31' }) as never
      const octoberRun = bookedRun(10, 1, [vacationLine(1)], { start: '2026-09-01', end: '2026-09-30' }) as never

      queueBase({ opening: [CATEGORIZED_OPENING], booked: [septemberRun, octoberRun] })
      const defaulted = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-11-13')
      expect(defaulted.ok).toBe(true)
      expect(upserted![0].taken_days).toBe(8 + 1)

      queueBase({
        opening: [{ ...CATEGORIZED_OPENING, vacation_as_of_date: '2026-07-31' }],
        booked: [septemberRun, octoberRun],
      })
      const explicit = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-11-13')
      expect(explicit.ok).toBe(true)
      expect(upserted![0].taken_days).toBe(8 + 3 + 1)
    })

    it('buckets a run into the vacation year its avvikelseperiod ends in, not its pay month', async () => {
      // Apr-Mar years under previous_month: the April 2026 run deducts March
      // leave, which belongs to the year that started 2025-04-01. The May run
      // deducts April leave and opens the new year.
      const aprilRun = bookedRun(4, 2, [vacationLine(2)], { start: '2026-03-01', end: '2026-03-31' }) as never
      const mayRun = bookedRun(5, 1, [vacationLine(1)], { start: '2026-04-01', end: '2026-04-30' }) as never
      queueBase({
        basis: 'statutory_apr_mar',
        openRows: [
          {
            id: 'row-2025',
            employee_id: EMPLOYEE_ID,
            vacation_year_start: '2025-04-01',
            entitled_days: 25,
            accrued_days: 25,
            taken_days: 0,
            saved_days: {},
            forced_payout_days: 0,
            status: 'open',
          },
        ],
        booked: [aprilRun, mayRun],
      })

      const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-05-20')
      expect(result.ok).toBe(true)
      const byYear = new Map(upserted!.map((r) => [r.vacation_year_start, r]))
      expect(byYear.get('2025-04-01')?.taken_days).toBe(2)
      expect(byYear.get('2026-04-01')?.taken_days).toBe(1)
    })

    it('is idempotent: a second sync over the same booked runs yields the same row', async () => {
      const booked = [bookedRun(9, 4, [vacationLine(1), vacationLine(2, 'saved'), vacationLine(1, 'unpaid')]) as never]
      queueBase({ opening: [CATEGORIZED_OPENING], booked })
      await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-10-13')
      const first = upserted![0]

      queueBase({
        opening: [CATEGORIZED_OPENING],
        booked,
        openRows: [{ id: 'row-1', ...first }],
      })
      await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-10-13')
      expect(upserted![0]).toEqual(first)
    })

    it('reads a legacy opening row and legacy booked rows exactly as before', async () => {
      queueBase({
        opening: [
          {
            employee_id: EMPLOYEE_ID,
            cutover_date: '2026-07-01',
            vacation_paid_days_remaining: 12.5,
            vacation_days_taken_this_year: 7,
            vacation_saved_days_by_year: { '2025': 5 },
          },
        ],
        booked: [
          { employee_id: EMPLOYEE_ID, vacation_days_taken: 2, salary_run: { period_year: 2026, period_month: 7, status: 'booked' } },
        ],
      })

      const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
      expect(result.ok).toBe(true)
      const row = upserted![0]
      expect(row.entitled_days).toBe(19.5)
      expect(row.taken_days).toBe(9)
      expect(row.unpaid_days).toBe(0)
      expect(row.advance_days).toBe(0)
      expect(row.saved_days_taken).toEqual({})
    })
  })

  it('never throws: DB errors return ok:false (non-fatal contract)', async () => {
    mock.enqueue({ data: null }) // company_settings (defaults calendar)
    mock.enqueue({ data: null, error: { message: 'boom' } }) // employees fails

    const result = await syncVacationLedgerForEmployees(supabase, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')
    expect(result.ok).toBe(false)
  })
})

describe('syncVacationLedgerForEmployees past 1,000 booked payslips', () => {
  const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  it('counts the vacation days of every booked payslip, not the first 1,000', async () => {
    const run = { period_year: 2026, period_month: 6, status: 'booked' }
    const { supabase, findCalls } = createPagedMockSupabase({
      company_settings: [{ salary_vacation_year_basis: 'calendar' }],
      employees: [
        { id: EMPLOYEE_ID, vacation_days_per_year: 25, vacation_days_saved: 0, vacation_rule: 'procentregeln', employment_start: '2015-01-01' },
      ],
      salary_run_employees: [
        ...manyRows(1000, () => ({ employee_id: EMPLOYEE_ID, vacation_days_taken: 0, salary_run: run })),
        { employee_id: EMPLOYEE_ID, vacation_days_taken: 3, salary_run: run },
      ],
    })

    const result = await syncVacationLedgerForEmployees(supabase as unknown as SupabaseClient, COMPANY_ID, [EMPLOYEE_ID], '2026-07-13')

    expect(result.ok).toBe(true)
    const [rows] = findCalls('employee_vacation_balances', 'upsert')[0] as [Array<Record<string, unknown>>]
    expect(rows[0].taken_days).toBe(3)
  })
})

describe('computeEntitledDays: the paid days of a semesterår (Semesterlagen 7 §)', () => {
  it('calendar basis: the year is its own intjänandeår, pro-rated by the employed days and rounded up', () => {
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2020-03-01')).toBe(25)
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2026-01-01')).toBe(25)
    // 214 of 365 days: 14.66, rounded up.
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2026-06-01')).toBe(15)
    // A leap year divides by 366: 184/366 x 25 = 12.57.
    expect(computeEntitledDays('calendar', '2028-01-01', 25, '2028-07-01')).toBe(13)
    // The rounding is always up: one day employed earns a paid day, 364 of 365 earn all 25.
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2026-12-31')).toBe(1)
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2026-01-02')).toBe(25)
    // Hired after the year: nothing earned in it.
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2027-02-01')).toBe(0)
  })

  it('statutory basis: the year before the semesterår is the intjänandeår, as before', () => {
    // Semesterår from 2026-04-01; intjänandeår 2025-04-01 to 2026-04-01.
    expect(computeEntitledDays('statutory_apr_mar', '2026-04-01', 25, '2015-01-01')).toBe(25)
    expect(computeEntitledDays('statutory_apr_mar', '2026-04-01', 25, '2025-05-19')).toBe(22)
    expect(computeEntitledDays('statutory_apr_mar', '2026-04-01', 25, '2026-04-01')).toBe(0)
  })

  it('an employment end inside the intjänandeår ends the employed days', () => {
    // Employed through 30 June 2026: 181 of 365 days, 12.40, rounded up.
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2020-03-01', '2026-06-30')).toBe(13)
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2020-03-01', '2025-12-31')).toBe(0)
    expect(computeEntitledDays('calendar', '2026-01-01', 25, '2020-03-01', '2027-03-31')).toBe(25)
  })

  it('a kollektivavtal entitlement above 25 days pro-rates the same way', () => {
    // 214/365 x 30 = 17.59.
    expect(paidDaysEarnedIn({ start: '2026-01-01', end: '2027-01-01' }, 30, '2026-06-01')).toBe(18)
  })
})

describe('deriveOpenVacationLedgerRows: a run counted before it is booked', () => {
  const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

  const queue = (mock: ReturnType<typeof createQueuedMockSupabase>, inFlight: Array<Record<string, unknown>> | null) => {
    mock.enqueue({ data: { salary_vacation_year_basis: 'calendar' } }) // company_settings
    mock.enqueue({
      data: [{ id: EMPLOYEE_ID, vacation_days_per_year: 25, vacation_days_saved: 0, vacation_rule: 'procentregeln', employment_start: '2015-01-01' }],
    }) // employees
    mock.enqueue({ data: [] }) // opening balances
    mock.enqueue({ data: [] }) // open ledger rows
    mock.enqueue({
      data: [{ employee_id: EMPLOYEE_ID, vacation_days_taken: 3, salary_run: { period_year: 2026, period_month: 6, status: 'booked' } }],
    }) // booked sre rows
    if (inFlight) mock.enqueue({ data: inFlight }) // the in-flight run's rows
  }

  it('counts the leave of an approved run that is not booked yet', async () => {
    const mock = createQueuedMockSupabase()
    queue(mock, [{ employee_id: EMPLOYEE_ID, vacation_days_taken: 4, salary_run: { period_year: 2026, period_month: 7, status: 'approved' } }])

    const result = await deriveOpenVacationLedgerRows(mock.supabase as unknown as SupabaseClient, COMPANY_ID, [EMPLOYEE_ID], {
      asOf: '2026-07-25',
      inFlightRunId: RUN_ID,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ employee_id: EMPLOYEE_ID, vacation_year_start: '2026-01-01', taken_days: 7, status: 'open' })
    expect(mock.findCalls('salary_run_employees', 'eq')).toContainEqual(['salary_run_id', RUN_ID])
    // Derived, never written.
    expect(mock.findCalls('employee_vacation_balances', 'upsert')).toEqual([])
  })

  it('counts a run that is already booked once', async () => {
    const mock = createQueuedMockSupabase()
    queue(mock, [{ employee_id: EMPLOYEE_ID, vacation_days_taken: 3, salary_run: { period_year: 2026, period_month: 6, status: 'booked' } }])

    const result = await deriveOpenVacationLedgerRows(mock.supabase as unknown as SupabaseClient, COMPANY_ID, [EMPLOYEE_ID], {
      asOf: '2026-07-25',
      inFlightRunId: RUN_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.rows[0].taken_days).toBe(3)
  })

  it('reads no in-flight run without one, as the sync derives', async () => {
    const mock = createQueuedMockSupabase()
    queue(mock, null)

    const result = await deriveOpenVacationLedgerRows(mock.supabase as unknown as SupabaseClient, COMPANY_ID, [EMPLOYEE_ID], { asOf: '2026-07-25' })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.rows[0].taken_days).toBe(3)
    expect(mock.findCalls('salary_run_employees', 'select')).toHaveLength(1)
  })
})
