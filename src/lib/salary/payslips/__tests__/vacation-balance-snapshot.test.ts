import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { OpenVacationLedgerRow } from '@/lib/salary/vacation-ledger'

vi.mock('@/lib/salary/vacation-ledger', () => ({
  deriveOpenVacationLedgerRows: vi.fn(),
}))

import { deriveOpenVacationLedgerRows } from '@/lib/salary/vacation-ledger'
import { payslipBalanceFromLedger, snapshotRunVacationBalances } from '../vacation-balance-snapshot'

const COMPANY_ID = 'company-1'
const RUN_ID = 'run-1'

function ledgerRow(overrides: Partial<OpenVacationLedgerRow> = {}): OpenVacationLedgerRow {
  return {
    company_id: COMPANY_ID,
    employee_id: 'e1',
    vacation_year_start: '2026-01-01',
    status: 'open',
    entitled_days: 25,
    accrued_days: 0,
    taken_days: 7,
    saved_days: { '2024': 3, '2025': 5 },
    saved_days_taken: { '2024': 3 },
    forced_payout_days: 0,
    unpaid_days: 0,
    advance_days: 0,
    ...overrides,
  }
}

const fullWeek = { vacation_days_per_year: 25, workdays_per_week: 5 }

describe('payslipBalanceFromLedger', () => {
  it('reads paid, saved and unpaid days left through the balance rule, with the year\'s paid and taken days', () => {
    expect(payslipBalanceFromLedger([ledgerRow({ unpaid_days: 2 })], fullWeek, '2026-06-25')).toEqual({
      vacation_year_start: '2026-01-01',
      paid_days: 18,
      paid_days_off: 18,
      saved_days: 5,
      unpaid_days: 2,
      paid_days_entitled: 25,
      paid_days_taken: 7,
      saved_days_taken: 3,
    })
  })

  it('adds up the sparade dagar taken across origin years', () => {
    const balance = payslipBalanceFromLedger(
      [ledgerRow({ saved_days_taken: { '2024': 1.5, '2025': 2 } })],
      fullWeek,
      '2026-06-25',
    )
    expect(balance?.saved_days_taken).toBe(3.5)
    expect(balance?.saved_days).toBe(4.5)
  })

  it('takes the latest open year that has begun by the payment date', () => {
    const rows = [
      ledgerRow({ vacation_year_start: '2025-04-01', taken_days: 20 }),
      ledgerRow({ vacation_year_start: '2026-04-01', taken_days: 2 }),
    ]
    expect(payslipBalanceFromLedger(rows, fullWeek, '2026-03-25')?.vacation_year_start).toBe('2025-04-01')
    expect(payslipBalanceFromLedger(rows, fullWeek, '2026-04-25')?.vacation_year_start).toBe('2026-04-01')
  })

  it('gives the paid days as days off at a short week (Semesterlagen 12 a §)', () => {
    const balance = payslipBalanceFromLedger([ledgerRow({ taken_days: 0 })], { vacation_days_per_year: 25, workdays_per_week: 4 }, '2026-06-25')
    expect(balance?.paid_days).toBe(25)
    expect(balance?.paid_days_off).toBe(20)
  })

  it('leaves out the year\'s and taken days in a cutover year whose opening balance recorded none taken', () => {
    // 18 left at a September cutover, nothing recorded as taken before it, 2 taken since.
    const balance = payslipBalanceFromLedger(
      [ledgerRow({ entitled_days: 18, taken_days: 2, saved_days_taken: { '2025': 1 } })],
      fullWeek,
      '2026-11-25',
      { cutover_date: '2026-09-01', vacation_days_taken_this_year: 0 },
    )
    expect(balance).toEqual({ vacation_year_start: '2026-01-01', paid_days: 16, paid_days_off: 16, saved_days: 7, unpaid_days: 0 })
    expect(
      payslipBalanceFromLedger([ledgerRow({ entitled_days: 18, taken_days: 2 })], fullWeek, '2026-11-25', {
        cutover_date: '2026-09-01',
        vacation_days_taken_this_year: null,
      }),
    ).not.toHaveProperty('paid_days_entitled')
  })

  it('gives the year\'s and taken paid days in a cutover year whose opening balance recorded the days taken, never the sparade taken', () => {
    const balance = payslipBalanceFromLedger(
      [ledgerRow({ entitled_days: 25, taken_days: 17, saved_days_taken: { '2025': 1 } })],
      fullWeek,
      '2026-11-25',
      { cutover_date: '2026-09-01', vacation_days_taken_this_year: 15 },
    )
    expect(balance).toEqual({
      vacation_year_start: '2026-01-01',
      paid_days: 8,
      paid_days_off: 8,
      saved_days: 7,
      unpaid_days: 0,
      paid_days_entitled: 25,
      paid_days_taken: 17,
    })
  })

  it('gives every figure in a year after the cutover year', () => {
    const balance = payslipBalanceFromLedger([ledgerRow({ vacation_year_start: '2026-04-01' })], fullWeek, '2026-11-25', {
      cutover_date: '2025-10-01',
      vacation_days_taken_this_year: 0,
    })
    expect(balance).toMatchObject({ paid_days_entitled: 25, paid_days_taken: 7, saved_days_taken: 3 })
  })

  it('has nothing to print without a year by the payment date', () => {
    expect(payslipBalanceFromLedger([ledgerRow({ vacation_year_start: '2027-01-01' })], fullWeek, '2026-12-25')).toBeNull()
    expect(payslipBalanceFromLedger([], fullWeek, '2026-12-25')).toBeNull()
  })
})

describe('snapshotRunVacationBalances', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('writes each payslip\'s balance with the run counted, and none for an employee without paid days', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: RUN_ID, payment_date: '2026-06-25' } },
      {
        data: [
          { id: 'sre-1', employee_id: 'e1', vacation_balance: null, employee: { vacation_rule: 'procentregeln', ...fullWeek } },
          {
            id: 'sre-2',
            employee_id: 'e2',
            vacation_balance: { vacation_year_start: '2026-01-01', paid_days: 25, paid_days_off: 25, saved_days: 0, unpaid_days: 0 },
            employee: { vacation_rule: 'semesterersattning', ...fullWeek },
          },
        ],
      },
      { data: [] }, // no opening balances
      { data: null }, // update sre-1
      { data: null }, // update sre-2
    ])
    vi.mocked(deriveOpenVacationLedgerRows).mockResolvedValue({ ok: true, rows: [ledgerRow()] })

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: true, updated: 2 })
    expect(deriveOpenVacationLedgerRows).toHaveBeenCalledWith(supabase, COMPANY_ID, ['e1'], {
      asOf: '2026-06-25',
      inFlightRunId: RUN_ID,
    })
    expect(findCalls('salary_run_employees', 'update')).toEqual([
      [{ vacation_balance: { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 5, unpaid_days: 0, paid_days_entitled: 25, paid_days_taken: 7, saved_days_taken: 3 } }],
      [{ vacation_balance: null }],
    ])
  })

  it('leaves a row whose stored balance is already right untouched', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: RUN_ID, payment_date: '2026-06-25' } },
      {
        data: [
          {
            id: 'sre-1',
            employee_id: 'e1',
            vacation_balance: { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 5, unpaid_days: 0, paid_days_entitled: 25, paid_days_taken: 7, saved_days_taken: 3 },
            employee: { vacation_rule: 'sammaloneregeln', ...fullWeek },
          },
        ],
      },
      { data: [] }, // no opening balances
    ])
    vi.mocked(deriveOpenVacationLedgerRows).mockResolvedValue({ ok: true, rows: [ledgerRow()] })

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: true, updated: 0 })
    expect(findCalls('salary_run_employees', 'update')).toEqual([])
  })

  it('rewrites a balance stored before the year\'s paid and taken days were kept', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: RUN_ID, payment_date: '2026-06-25' } },
      {
        data: [
          {
            id: 'sre-1',
            employee_id: 'e1',
            vacation_balance: { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 5, unpaid_days: 0 },
            employee: { vacation_rule: 'sammaloneregeln', ...fullWeek },
          },
        ],
      },
      { data: [] }, // no opening balances
      { data: null }, // update sre-1
    ])
    vi.mocked(deriveOpenVacationLedgerRows).mockResolvedValue({ ok: true, rows: [ledgerRow()] })

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: true, updated: 1 })
    expect(findCalls('salary_run_employees', 'update')).toEqual([[{ vacation_balance: { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 5, unpaid_days: 0, paid_days_entitled: 25, paid_days_taken: 7, saved_days_taken: 3 } }]])
  })

  it('reads the employee\'s cutover opening balance for the year\'s and taken days', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: RUN_ID, payment_date: '2026-11-25' } },
      { data: [{ id: 'sre-1', employee_id: 'e1', vacation_balance: null, employee: { vacation_rule: 'procentregeln', ...fullWeek } }] },
      { data: [{ employee_id: 'e1', cutover_date: '2026-09-01', vacation_days_taken_this_year: 0 }] },
      { data: null }, // update sre-1
    ])
    vi.mocked(deriveOpenVacationLedgerRows).mockResolvedValue({
      ok: true,
      rows: [ledgerRow({ entitled_days: 18, taken_days: 2, saved_days_taken: {} })],
    })

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: true, updated: 1 })
    expect(findCalls('employee_opening_balances', 'in')).toEqual([['employee_id', ['e1']]])
    expect(findCalls('salary_run_employees', 'update')).toEqual([
      [{ vacation_balance: { vacation_year_start: '2026-01-01', paid_days: 16, paid_days_off: 16, saved_days: 8, unpaid_days: 0 } }],
    ])
  })

  it('reads an advance_only opening row as no cutover: every figure of the year is printed', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: RUN_ID, payment_date: '2026-11-25' } },
      { data: [{ id: 'sre-1', employee_id: 'e1', vacation_balance: null, employee: { vacation_rule: 'procentregeln', ...fullWeek } }] },
      {
        data: [
          { employee_id: 'e1', cutover_date: '2026-09-01', vacation_days_taken_this_year: 0, advance_only: true, vacation_advance_days_remaining: 5 },
        ],
      },
      { data: null }, // update sre-1
    ])
    const ledger = ledgerRow({ entitled_days: 18, taken_days: 2, saved_days_taken: { '2025': 1 } })
    vi.mocked(deriveOpenVacationLedgerRows).mockResolvedValue({ ok: true, rows: [ledger] })

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: true, updated: 1 })
    const noOpening = payslipBalanceFromLedger([ledger], fullWeek, '2026-11-25')
    expect(noOpening).toMatchObject({ paid_days_entitled: 18, paid_days_taken: 2, saved_days_taken: 1 })
    expect(findCalls('salary_run_employees', 'update')).toEqual([[{ vacation_balance: noOpening }]])
  })

  it('reports a ledger failure without writing, for the caller to log', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: RUN_ID, payment_date: '2026-06-25' } },
      { data: [{ id: 'sre-1', employee_id: 'e1', vacation_balance: null, employee: { vacation_rule: 'procentregeln', ...fullWeek } }] },
    ])
    vi.mocked(deriveOpenVacationLedgerRows).mockResolvedValue({ ok: false, message: 'boom' })

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: false, message: 'boom' })
    expect(findCalls('salary_run_employees', 'update')).toEqual([])
  })

  it('reports a missing run', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: null }])

    const result = await snapshotRunVacationBalances(supabase as never, { companyId: COMPANY_ID, salaryRunId: RUN_ID })

    expect(result).toEqual({ ok: false, message: 'salary run not found' })
    expect(deriveOpenVacationLedgerRows).not.toHaveBeenCalled()
  })
})
