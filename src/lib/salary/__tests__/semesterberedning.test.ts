/**
 * Semesterberedning + semesterårsavslut (payroll gap-closure 3.3).
 *
 * Table-driven beredning math (min-20 floor, 5-year expiry, proration) and
 * the SEK reconcile + commit flow with mocked trial balance / engine.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'

const mockTrialBalance = vi.fn()
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: (...a: unknown[]) => mockTrialBalance(...a),
}))

const mockSync = vi.fn()
vi.mock('@/lib/salary/vacation-ledger', async () => {
  const actual = await vi.importActual<typeof import('@/lib/salary/vacation-ledger')>(
    '@/lib/salary/vacation-ledger',
  )
  return {
    ...actual,
    getVacationYearBasis: vi.fn().mockResolvedValue('calendar'),
    syncVacationLedgerForEmployees: (...a: unknown[]) => mockSync(...a),
  }
})

const mockCreateJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: (...a: unknown[]) => mockCreateJournalEntry(...a),
}))

const mockCheckPeriodLock = vi.fn()
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...a: unknown[]) => mockCheckPeriodLock(...a),
}))

// Only decryption is mocked ('mock_born_YYYY' resolves to a mid-year birth
// in YYYY); the age-tier math runs the real calculateAgeAtYearStart.
vi.mock('@/lib/salary/personnummer', async () => {
  const actual = await vi.importActual<typeof import('@/lib/salary/personnummer')>(
    '@/lib/salary/personnummer',
  )
  return {
    ...actual,
    decryptPersonnummer: (encrypted: string) => {
      const m = /^mock_born_(\d{4})$/.exec(encrypted)
      if (!m) throw new Error('not an encrypted fixture')
      return `${m[1]}06151234`
    },
  }
})

import { AccountsNotInChartError, BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { previewVacationYearClose, commitVacationYearClose } from '@/lib/salary/semesterberedning'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const ROSTER_ROW = {
  id: EMPLOYEE_ID,
  first_name: 'Anna',
  last_name: 'Andersson',
  vacation_rule: 'sammaloneregeln',
  vacation_days_per_year: 25,
  salary_type: 'monthly',
  monthly_salary: 30000,
  hourly_rate: null,
  hours_per_week: 40,
  workdays_per_week: 5,
  employment_start: '2024-01-01',
  employment_end: null,
}

let mock: ReturnType<typeof createQueuedMockSupabase>
let supabase: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  supabase = mock.supabase as unknown as SupabaseClient
  mockSync.mockResolvedValue({ ok: true })
  mockCheckPeriodLock.mockResolvedValue({ locked: false })
  mockTrialBalance.mockResolvedValue({
    rows: [
      { account_number: '2920', closing_credit: 10000, closing_debit: 0 },
      { account_number: '2940', closing_credit: 3142, closing_debit: 0 },
    ],
    totalDebit: 0,
    totalCredit: 0,
    isBalanced: true,
  })
})

/** Queue the preview's supabase calls: closure check, roster, ledger rows,
 * cutover opening rows (förskott pool), the sammalöneregeln payslips of the
 * closing year and the year before (rörliga lönedelar), fiscal period (for
 * the booked-balance read), the day-value policy, who is paid
 * idrottsersättning, the payslips with an avgiftsunderlag of 0 kr. */
function queuePreview(over: {
  ledger?: Array<Record<string, unknown>>
  opening?: Array<Record<string, unknown>>
  closure?: { id: string } | null
  roster?: Array<Record<string, unknown>>
  payslips?: Array<Record<string, unknown>>
  policy?: { salary_calculation_policy: Record<string, unknown> } | null
  policyError?: { code: string; message: string }
} = {}) {
  mock.enqueue({ data: over.closure ?? null }) // vacation_year_closures check
  mock.enqueue({ data: over.roster ?? [ROSTER_ROW] }) // roster
  mock.enqueue({ data: over.ledger ?? [] }) // ledger rows for the closing year
  mock.enqueue({ data: over.opening ?? [] }) // employee_opening_balances (advance pool)
  mock.enqueue({ data: over.payslips ?? [] }) // salary_run_employees (rörliga lönedelar)
  mock.enqueue({ data: { id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31' } }) // fiscal period
  mock.enqueue({ data: over.policy ?? null, error: over.policyError ?? null }) // company_settings.salary_calculation_policy (day value)
  if (over.policyError) return
  mock.enqueue({ data: [] }) // employees paid idrottsersättning
  mock.enqueue({ data: [] }) // employees with an A1 certificate
  mock.enqueue({ data: [] }) // payslips with an avgiftsunderlag of 0 kr
}

describe('previewVacationYearClose: beredning math', () => {
  it('rolls only days above the 20-day floor and flags the rest', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 15,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    // remaining 10, but only entitled - 20 = 5 are saveable.
    expect(row.remaining_days).toBe(10)
    expect(row.saveable_days).toBe(5)
    expect(row.untaken_below_floor_days).toBe(5)
    expect(row.saved_days_after).toEqual({ '2025': 5 })
    expect(row.next_year_entitled).toBe(25)
  })

  it('expires saved days older than 5 years into forced payout', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 25,
          // 2020 was saveable through 2025: expires at THIS close.
          saved_days: { '2020': 3, '2022': 2 },
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    expect(row.expiring_days).toBe(3)
    expect(row.saved_days_after).toEqual({ '2022': 2 })
  })

  // Priced by the default convention, the report showed, and the close booked,
  // the difference as drift.
  it('reports no drift when the day-value convention could not be read', async () => {
    queuePreview({ policyError: { code: '57014', message: 'canceling statement due to statement timeout' } })

    expect(await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
  })

  it('computes the SEK drift against the booked 2920/2940', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 15,
          saved_days: { '2023': 2 },
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { sek, rows } = result.data
    // Day value sammalöneregeln: 30000/21 + 30000 x 0.0043 = 1428.57 + 129 = 1557.57.
    expect(rows[0].day_value_sek).toBe(1557.57)
    // Liability days = remaining 10 + saved 2 = 12.
    expect(rows[0].computed_liability_sek).toBe(18690.84)
    expect(sek.computed_liability).toBe(18690.84)
    expect(sek.booked_2920).toBe(10000)
    expect(sek.drift_2920).toBe(8690.84)
    expect(sek.adjustment_needed).toBe(true)
  })

  it('applies per-employee age-tier avgifter to the 2940 target', async () => {
    const EMPLOYEE_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const EMPLOYEE_3 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const ledgerRow = (employeeId: string) => ({
      id: `vb-${employeeId}`,
      employee_id: employeeId,
      vacation_year_start: '2025-01-01',
      entitled_days: 25,
      accrued_days: 0,
      taken_days: 15,
      saved_days: {},
      forced_payout_days: 0,
      status: 'open',
    })
    mock.enqueue({ data: null }) // closure check
    mock.enqueue({
      data: [
        { ...ROSTER_ROW, personnummer: 'mock_born_1990' },
        { ...ROSTER_ROW, id: EMPLOYEE_2, first_name: 'Sven', personnummer: 'mock_born_1957' },
        { ...ROSTER_ROW, id: EMPLOYEE_3, first_name: 'Ulla', personnummer: 'mock_born_1935' },
      ],
    }) // roster
    mock.enqueue({
      data: [ledgerRow(EMPLOYEE_ID), ledgerRow(EMPLOYEE_2), ledgerRow(EMPLOYEE_3)],
    }) // ledger rows
    mock.enqueue({ data: [] }) // employee_opening_balances (advance pool)
    mock.enqueue({ data: [] }) // salary_run_employees (rörliga lönedelar)
    mock.enqueue({ data: { id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31' } })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { rows, sek } = result.data

    // Settlement year 2026: born 1990 standard, born 1957 fyllt 67 vid
    // årets ingång (10.21%), born 1935 exempt (0%).
    expect(rows.map((r) => r.avgifter_rate)).toEqual([0.3142, 0.1021, 0])
    // Each employee: 10 remaining days x 1557.57 = 15 575.70 liability.
    // 15575.70 x 0.3142 = 4893.88, 15575.70 x 0.1021 = 1590.28, exempt 0.
    expect(sek.computed_avgifter).toBe(6484.16)
    expect(sek.drift_2940).toBe(3342.16)
  })

  it('refuses to close a year that has not ended', async () => {
    const currentYear = new Date().getFullYear()
    const result = await previewVacationYearClose(supabase, COMPANY_ID, `${currentYear}-01-01`)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('VACATION_YEAR_NOT_ENDED')
  })

  it('refuses to preview an already-closed year', async () => {
    queuePreview({ closure: { id: 'closure-1' } })
    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('VACATION_YEAR_ALREADY_CLOSED')
  })

  it('stops on a failed closure read instead of resyncing the ledger of a year that may be closed', async () => {
    mock.enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    queuePreview()
    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mockSync).not.toHaveBeenCalled()
  })
})

describe('commitVacationYearClose', () => {
  function queueCommitAfterPreview(linkError: { code: string; message: string } | null = null) {
    mock.enqueue({ data: { id: 'fp-2025' } }) // fiscal period for adjustment
    mock.enqueue({ data: 'closure-1' }) // close_vacation_year: closure, closed year, next year
    mock.enqueue({ data: null, error: linkError }) // closure update with entry id
  }

  // Asked after the close, a failed read left the year closed without its
  // adjustment, and a second close answers "already closed".
  it('leaves the year open when the fiscal period of the adjustment could not be read', async () => {
    queuePreview()
    mock.enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mock.supabase.rpc).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  // Written one by one, a failure after the closure row left the year closed
  // for good without the new year's saved days or the adjustment.
  it('writes the closure and both years\' balances in one call, and books nothing when it fails', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 15,
          saved_days: { '2024': 3 },
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })
    mock.enqueue({ data: { id: 'fp-2025' } }) // fiscal period for adjustment
    mock.enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    mock.enqueue({ data: null }) // the closure is not there: nothing landed
    mockSync.mockClear()

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mock.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(mock.supabase.rpc).toHaveBeenCalledWith('close_vacation_year', expect.objectContaining({
      p_company_id: COMPANY_ID,
      p_vacation_year_start: '2025-01-01',
      p_next_year_start: '2026-01-01',
      p_user_id: 'user-1',
      p_next_balances: [{ employee_id: EMPLOYEE_ID, entitled_days: 25, saved_days: { '2024': 3, '2025': 5 }, forced_payout_days: 0 }],
    }))
    expect(mock.findCall('vacation_year_closures', 'insert')).toBeUndefined()
    expect(mock.findCall('employee_vacation_balances', 'update')).toBeUndefined()
    expect(mock.findCall('employee_vacation_balances', 'upsert')).toBeUndefined()
    // The preview's sync alone: nothing follows a close that was not written.
    expect(mockSync).toHaveBeenCalledTimes(1)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('books nothing when the answer was lost and the closure cannot be looked for', async () => {
    queuePreview()
    mock.enqueue({ data: { id: 'fp-2025' } }) // fiscal period for adjustment
    mock.enqueue({ data: null, error: { code: '', message: 'TypeError: fetch failed' } })
    mock.enqueue({ data: null, error: { code: '', message: 'TypeError: fetch failed' } })

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  // The next attempt would meet a closed year and never book the adjustment.
  it('goes on with the adjustment when the close landed but its answer was lost', async () => {
    queuePreview()
    mock.enqueue({ data: { id: 'fp-2025' } }) // fiscal period for adjustment
    mock.enqueue({ data: null, error: { code: '', message: 'TypeError: fetch failed' } })
    mock.enqueue({ data: { id: 'closure-1' } }) // looked for by its id: it is there
    mock.enqueue({ data: null }) // closure update with entry id
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-adjust-1' })

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    const [, args] = mock.supabase.rpc.mock.calls[0]
    // By its id, before the entry is linked to it: another close of the year is not ours.
    const onClosures = mock.calls.filter((c) => c.table === 'vacation_year_closures')
    const byId = onClosures.findIndex((c) => c.method === 'eq' && c.args[0] === 'id' && c.args[1] === args.p_closure_id)
    expect(byId).toBeGreaterThan(-1)
    expect(byId).toBeLessThan(onClosures.findIndex((c) => c.method === 'update'))
    expect(result).toMatchObject({ ok: true, data: { closure_id: args.p_closure_id, adjustment_entry_id: 'je-adjust-1' } })
  })

  it('closes the year, rolls balances, and books the drift adjustment', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 15,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })
    queueCommitAfterPreview()
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-adjust-1' })

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', {
      bookAdjustment: true,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.closure_id).toBe(mock.supabase.rpc.mock.calls[0][1].p_closure_id)
    expect(result.data.adjustment_entry_id).toBe('je-adjust-1')

    // The adjustment entry goes through the bookkeeping engine with balanced
    // 7290/2920 + 7519/2940 legs.
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      entry_date: string
      source_type: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.entry_date).toBe('2025-12-31')
    expect(input.source_type).toBe('salary_payment')
    const totalDebit = input.lines.reduce((s, l) => s + l.debit_amount, 0)
    const totalCredit = input.lines.reduce((s, l) => s + l.credit_amount, 0)
    expect(totalDebit).toBeCloseTo(totalCredit, 2)
    expect(input.lines.map((l) => l.account_number).sort()).toEqual(['2920', '2940', '7290', '7519'])
  })

  // The answer for an adjustment that was not booked asks the person to book it
  // by hand. Given for one that is posted, it puts the same amount in the books
  // twice: the year is closed, so nothing else stops the second one.
  it('names the posted adjustment when the closure could not store it, and never asks for it by hand', async () => {
    queuePreview()
    queueCommitAfterPreview({ code: '57014', message: 'canceling statement due to statement timeout' })
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-adjust-1', voucher_series: 'K', voucher_number: 7 })

    const answer = commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    await expect(answer).rejects.toMatchObject({
      code: 'VOUCHER_POSTED_THEN_FAILED',
      postedEntryId: 'je-adjust-1',
      postedVoucher: 'K7',
    })
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
  })

  it('names the posted adjustment when the engine could not read it back', async () => {
    queuePreview()
    queueCommitAfterPreview()
    const posted = new BookkeepingDatabaseError('fetch_committed_entry', 'fetch failed', undefined, 'je-adjust-1')
    mockCreateJournalEntry.mockRejectedValue(posted)

    const answer = commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    await expect(answer).rejects.toBe(posted)
  })

  it('asks for the adjustment by hand only when nothing was posted', async () => {
    queuePreview()
    queueCommitAfterPreview()
    mockCreateJournalEntry.mockRejectedValue(new AccountsNotInChartError(['7290']))

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', { bookAdjustment: true })

    expect(result).toMatchObject({ ok: false, code: 'VACATION_CLOSE_ADJUSTMENT_FAILED', details: { closure_id: mock.supabase.rpc.mock.calls[0][1].p_closure_id } })
  })

  // Plan 1: the drift's cost side splits per category, pro rata by each
  // employee's liability (7090 arbetare, 7290 everyone else); 2920 stays one
  // line.
  it('splits the 2920 drift over 7090 and 7290 by liability', async () => {
    const ARBETARE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const ledgerRow = (employeeId: string) => ({
      id: `vb-${employeeId}`,
      employee_id: employeeId,
      vacation_year_start: '2025-01-01',
      entitled_days: 25,
      accrued_days: 0,
      taken_days: 15,
      saved_days: {},
      forced_payout_days: 0,
      status: 'open',
    })
    queuePreview({
      roster: [
        { ...ROSTER_ROW, employment_type: 'employee', personnel_category: 'tjansteman' },
        { ...ROSTER_ROW, id: ARBETARE_ID, employment_type: 'employee', personnel_category: 'arbetare' },
      ],
      ledger: [ledgerRow(EMPLOYEE_ID), ledgerRow(ARBETARE_ID)],
    })
    queueCommitAfterPreview()
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-adjust-1' })

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', {
      bookAdjustment: true,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.report.rows.map((r) => r.liability_change_account)).toEqual(['7290', '7090'])
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    const on = (account: string) => input.lines.filter((l) => l.account_number === account)
    expect(on('2920')).toHaveLength(1)
    const credit2920 = on('2920')[0].credit_amount
    expect(credit2920).toBeGreaterThan(0)
    const d7090 = on('7090')[0].debit_amount
    const d7290 = on('7290')[0].debit_amount
    // Equal liabilities: equal halves, and the parts sum to the 2920 leg.
    expect(Math.abs(d7090 - d7290)).toBeLessThanOrEqual(0.01)
    expect(d7090 + d7290).toBeCloseTo(credit2920, 2)
  })

  it('fails cleanly when the adjustment period is locked (before any writes)', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 15,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })
    mockCheckPeriodLock.mockResolvedValue({ locked: true, reason: 'period_closed' })

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', {
      bookAdjustment: true,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('PERIOD_LOCKED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('maps a closure-insert conflict to VACATION_YEAR_ALREADY_CLOSED (replay)', async () => {
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 25,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })
    mock.enqueue({ data: null, error: { code: '23505', message: 'duplicate' } }) // close_vacation_year races

    const result = await commitVacationYearClose(supabase, COMPANY_ID, 'user-1', '2025-01-01', {
      bookAdjustment: false,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('VACATION_YEAR_ALREADY_CLOSED')
  })
})

describe('previewVacationYearClose: categorized cutover pools', () => {
  const ledgerRow = (over: Record<string, unknown>) => ({
    id: 'vb-1',
    employee_id: EMPLOYEE_ID,
    vacation_year_start: '2025-01-01',
    entitled_days: 25,
    accrued_days: 0,
    taken_days: 25,
    saved_days: {},
    forced_payout_days: 0,
    status: 'open',
    ...over,
  })

  it('lapses unpaid days and counts förskott days taken without cutting next year\'s paid days', async () => {
    queuePreview({
      // Cutover pool granted 3 förskott days; the ledger still holds 1, so 2 were taken.
      ledger: [ledgerRow({ unpaid_days: 4, advance_days: 1 })],
      opening: [{ employee_id: EMPLOYEE_ID, cutover_date: '2025-09-01', vacation_advance_days_remaining: 3 }],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    expect(row.unpaid_days_lapsed).toBe(4)
    expect(row.advance_days_taken).toBe(2)
    // The pools the close nets out must be in the projection, or they read
    // as undefined and the close silently reports zero consumption.
    const ledgerSelect = String(mock.findCall('employee_vacation_balances', 'select')?.[0] ?? '')
    for (const column of ['unpaid_days', 'advance_days', 'saved_days_taken']) {
      expect(ledgerSelect).toContain(column)
    }
    // Semesterlagen 7 §: next year's paid days follow the employment time
    // alone; förskott is settled only at termination (29 a §).
    expect(row.next_year_entitled).toBe(25)
  })

  it('ignores the förskott pool of a cutover outside the closing year', async () => {
    queuePreview({
      ledger: [ledgerRow({ advance_days: 0 })],
      opening: [{ employee_id: EMPLOYEE_ID, cutover_date: '2024-09-01', vacation_advance_days_remaining: 3 }],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.rows[0].advance_days_taken).toBe(0)
    expect(result.data.rows[0].next_year_entitled).toBe(25)
  })

  it('rolls only the sparade dagar still held after saved-category consumption', async () => {
    queuePreview({
      ledger: [
        ledgerRow({
          saved_days: { '2023': 2, '2024': 3 },
          saved_days_taken: { '2023': 2, '2024': 1 },
        }),
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    expect(row.saved_days_before).toEqual({ '2023': 0, '2024': 2 })
    expect(row.saved_days_after).toEqual({ '2024': 2 })
    // Liability covers the 2 saved days still held, nothing for the consumed ones.
    expect(row.computed_liability_sek).toBe(2 * row.day_value_sek)
  })

  it('reads the legacy ledger row unchanged (no pools, no consumption)', async () => {
    queuePreview({ ledger: [ledgerRow({ saved_days: { '2024': 3 } })] })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    expect(row.saved_days_before).toEqual({ '2024': 3 })
    expect(row.unpaid_days_lapsed).toBe(0)
    expect(row.advance_days_taken).toBe(0)
    expect(row.next_year_entitled).toBe(25)
  })
})

describe('previewVacationYearClose: rörliga lönedelar under sammalöneregeln (Semesterlagen 16 a §, #60 B)', () => {
  const SAMMALONE_BREAKDOWN = { steps: [{ label: 'Semesteravsättning (sammalöneregeln, tillägg 0,43 %)' }] }
  const PROCENT_BREAKDOWN = { steps: [{ label: 'Semesteravsättning (procentregeln 12 %)' }] }
  const ledger = [
    {
      id: 'vb-1',
      employee_id: EMPLOYEE_ID,
      vacation_year_start: '2025-01-01',
      entitled_days: 25,
      accrued_days: 0,
      taken_days: 15,
      saved_days: {},
      forced_payout_days: 0,
      status: 'open',
    },
  ]
  const obLine = (amount: number) => ({
    item_type: 'ob_weekend',
    amount,
    is_taxable: true,
    is_vacation_basis: true,
    is_gross_deduction: false,
    is_net_deduction: false,
    calculation_source: null,
  })
  const payoutLine = (amount: number) => ({
    item_type: 'semesterersattning',
    amount,
    is_taxable: true,
    is_vacation_basis: false,
    is_gross_deduction: false,
    is_net_deduction: false,
    calculation_source: 'vacation_compensation',
  })
  const payslip = (
    runId: string,
    paymentDate: string,
    lines: Array<Record<string, unknown>>,
    over: { status?: string; breakdown?: unknown } = {},
  ) => ({
    employee_id: EMPLOYEE_ID,
    avgifter_basis: 30000,
    avgifter_category: 'standard',
    avgifter_basis_override: null,
    calculation_breakdown: over.breakdown ?? SAMMALONE_BREAKDOWN,
    line_items: lines,
    salary_run: {
      id: runId,
      payment_date: paymentDate,
      status: over.status ?? 'booked',
      period_year: Number(paymentDate.slice(0, 4)),
      period_month: Number(paymentDate.slice(5, 7)),
    },
  })

  async function liabilityWith(payslips: Array<Record<string, unknown>>) {
    queuePreview({ ledger, payslips })
    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    if (!result.ok) throw new Error(result.code)
    return result.data.rows[0]
  }

  it('adds 12 % of the closing year variable pay to the liability', async () => {
    const without = await liabilityWith([])
    const row = await liabilityWith([
      payslip('run-2025-03', '2025-03-25', [obLine(5000)]),
      payslip('run-2025-06', '2025-06-25', [obLine(2500)]),
    ])
    expect(without.variable_vacation_pay_sek).toBe(0)
    expect(row.variable_vacation_pay_sek).toBe(900)
    expect(row.computed_liability_sek).toBe(roundOre(without.computed_liability_sek + 900))
  })

  it('leaves out the previous year once the closing year paid it, and runs under procentregeln or not yet approved', async () => {
    const row = await liabilityWith([
      // 2024 variable pay, paid out in the first 2025 run.
      payslip('run-2024-11', '2024-11-25', [obLine(3000)]),
      payslip('run-2025-01', '2025-01-25', [payoutLine(360)]),
      // Calculated under procentregeln: its 12 % base already has the OB.
      payslip('run-2025-02', '2025-02-25', [obLine(4000)], { breakdown: PROCENT_BREAKDOWN }),
      // A draft is not pay that has fallen due.
      payslip('run-2025-12', '2025-12-25', [obLine(1000)], { status: 'draft' }),
      payslip('run-2025-05', '2025-05-25', [obLine(5000)]),
    ])
    expect(row.variable_vacation_pay_sek).toBe(600)
  })

  it('carries a previous-year variable part nobody paid', async () => {
    const row = await liabilityWith([payslip('run-2024-11', '2024-11-25', [obLine(3000)])])
    expect(row.variable_vacation_pay_sek).toBe(360)
  })
})

describe('previewVacationYearClose: the statutory basis owes next year\'s days too (Semesterlagen 7 §)', () => {
  it('values the closing year\'s untaken days plus the days earned in the closing intjänandeår', async () => {
    const { getVacationYearBasis } = await import('@/lib/salary/vacation-ledger')
    vi.mocked(getVacationYearBasis).mockResolvedValueOnce('statutory_apr_mar')
    queuePreview({
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-04-01',
          entitled_days: 25,
          accrued_days: 25,
          taken_days: 20,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-04-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    expect(row.remaining_days).toBe(5)
    // April 2025 to March 2026, employed throughout: the next semesterår's 25 days.
    expect(row.earning_days).toBe(25)
    const dayValue = roundOre(30000 / 21 + 30000 * 0.0043)
    expect(row.day_value_sek).toBe(dayValue)
    expect(row.computed_liability_sek).toBe(roundOre(30 * dayValue))
  })
})

describe('previewVacationYearClose: next year\'s paid days follow Semesterlagen 7 § (computeEntitledDays)', () => {
  it('statutory basis: a hire during the closing intjänandeår gets the days it earned, the figure the ledger then holds', async () => {
    const { getVacationYearBasis } = await import('@/lib/salary/vacation-ledger')
    vi.mocked(getVacationYearBasis).mockResolvedValueOnce('statutory_apr_mar')
    queuePreview({
      roster: [{ ...ROSTER_ROW, employment_start: '2025-10-01' }],
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-04-01',
          entitled_days: 0,
          accrued_days: 0,
          taken_days: 0,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-04-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.data.rows[0]
    // 182 of the intjänandeår's 365 days employed: 12.47, rounded up. The
    // close used to count the new semesterår's days instead and wrote 25,
    // beside the 13 earning days it valued.
    expect(row.earning_days).toBe(13)
    expect(row.next_year_entitled).toBe(13)
  })

  it('calendar basis: the new year is its own intjänandeår; an employment ending in it pro-rates as before', async () => {
    queuePreview({
      roster: [{ ...ROSTER_ROW, employment_end: '2026-06-30' }],
      ledger: [
        {
          id: 'vb-1',
          employee_id: EMPLOYEE_ID,
          vacation_year_start: '2025-01-01',
          entitled_days: 25,
          accrued_days: 0,
          taken_days: 25,
          saved_days: {},
          forced_payout_days: 0,
          status: 'open',
        },
      ],
    })

    const result = await previewVacationYearClose(supabase, COMPANY_ID, '2025-01-01')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Employed 181 of 2026's 365 days: 12.40, rounded up.
    expect(result.data.rows[0].next_year_entitled).toBe(13)
  })
})
