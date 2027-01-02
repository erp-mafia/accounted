/**
 * Tests for the shared salary-run booking orchestration (lib/salary/book-run.ts):
 * the dashboard book route's extracted core plus the advance-walk used by the
 * book_salary_run pending-operation executor (MCP gnubok_book_salary_run).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))
// The rows -> engine-input mapper stays real (it is the contract under test
// via the createSalaryRunEntries call args); only the posting is mocked.
vi.mock('@/lib/salary/salary-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/salary-entries')>()),
  createSalaryRunEntries: vi.fn(),
}))
vi.mock('@/lib/salary/vacation-ledger', () => ({
  syncVacationLedgerForEmployees: vi.fn(),
}))
vi.mock('@/lib/salary/payslips/vacation-balance-snapshot', () => ({
  snapshotRunVacationBalances: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))
vi.mock('@/lib/salary/ytd', () => ({
  refreshRunYtd: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))
// The period pre-check reads fiscal periods through period-service; the
// verdict is the contract here, so it is mocked (open unless a test says).
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn(),
}))
// The year a booking opens (booking-period.ts): none unless a test says.
vi.mock('@/lib/bookkeeping/next-fiscal-year', () => ({
  fiscalYearToOpen: vi.fn(),
  missingYearAt: vi.fn(),
  openNextFiscalYear: vi.fn(),
}))
// The pre-booking claim check stays real (zero queries without linked lines,
// one queued expense_claims read with them); only the settle RPC is mocked.
vi.mock('@/lib/salary/expense-claim-lines', async () => {
  const actual = await vi.importActual<typeof import('@/lib/salary/expense-claim-lines')>(
    '@/lib/salary/expense-claim-lines',
  )
  return { ...actual, settleExpenseClaimsForBookedRun: vi.fn() }
})

// The check for a payout a bank row already booked reads the ledger; its
// verdict is the contract here (net-pay-booked-from-bank.test.ts covers the
// read). The bank account is the company's primary, 1930.
vi.mock('@/lib/salary/net-pay-booked-from-bank', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/net-pay-booked-from-bank')>()),
  findNetPayBookedFromBank: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/settlement-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/settlement-account')>()),
  resolvePrimaryBankAccount: vi.fn(),
}))

import { advanceAndBookSalaryRun, bookPaidSalaryRun, previewPaidSalaryRunBooking } from '../book-run'
import { findNetPayBookedFromBank } from '@/lib/salary/net-pay-booked-from-bank'
import { resolvePrimaryBankAccount } from '@/lib/bookkeeping/settlement-account'
import { createSalaryRunEntries } from '@/lib/salary/salary-entries'
import { settleExpenseClaimsForBookedRun } from '@/lib/salary/expense-claim-lines'
import { syncVacationLedgerForEmployees } from '@/lib/salary/vacation-ledger'
import { refreshRunYtd } from '@/lib/salary/ytd'
import { snapshotRunVacationBalances } from '@/lib/salary/payslips/vacation-balance-snapshot'
import { eventBus } from '@/lib/events'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { fiscalYearToOpen, missingYearAt, openNextFiscalYear } from '@/lib/bookkeeping/next-fiscal-year'

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as never

const ARGS = { companyId: 'company-1', userId: 'user-1', salaryRunId: 'run-1', log }

// The token claim_salary_run_booking hands the call that may book the run.
const BOOKING_CLAIM = 'booking-claim-1'

const makeRun = (overrides: Record<string, unknown> = {}) => ({
  id: 'run-1',
  company_id: 'company-1',
  status: 'review',
  period_year: 2026,
  period_month: 6,
  payment_date: '2026-06-25',
  voucher_series: 'L',
  total_gross: 30000,
  total_tax: 7000,
  total_net: 23000,
  total_avgifter: 9426,
  total_vacation_accrual: 0,
  calculation_params: { slpRate: 0.2426 },
  ...overrides,
})

const makeSre = (overrides: Record<string, unknown> = {}) => ({
  employee_id: 'e1',
  gross_salary: 30000,
  tax_withheld: 7000,
  tax_withheld_override: null,
  net_salary: 23000,
  avgifter_basis: 30000,
  avgifter_category: 'standard',
  avgifter_amount: 9426,
  avgifter_amount_override: null,
  avgifter_rate: 0.3142,
  vacation_accrual: 0,
  vacation_accrual_avgifter: 0,
  calculation_breakdown: { steps: [] },
  line_items: [],
  employee: {
    first_name: 'Anna',
    last_name: 'Svensson',
    employment_type: 'employee',
    default_dimensions: null,
    f_skatt_status: 'a_skatt',
    clearing_number: '8327',
    bank_account_number: '123456789',
    email: 'anna@example.se',
  },
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false })
  vi.mocked(fiscalYearToOpen).mockResolvedValue(null)
  vi.mocked(missingYearAt).mockResolvedValue(null)
  vi.mocked(openNextFiscalYear).mockResolvedValue(false)
  vi.mocked(findNetPayBookedFromBank).mockResolvedValue(null)
  vi.mocked(resolvePrimaryBankAccount).mockResolvedValue('1930')
  vi.mocked(syncVacationLedgerForEmployees).mockResolvedValue({ ok: true } as never)
  vi.mocked(createSalaryRunEntries).mockResolvedValue({
    salaryEntry: { id: 'je-1' },
    avgifterEntry: { id: 'je-2' },
    vacationEntry: null,
    pensionEntry: null,
  } as never)
})

describe('advanceAndBookSalaryRun', () => {
  it('refuses an already-booked run', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRun({ status: 'booked' }) })

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_ALREADY_BOOKED')
  })

  it('blocks a draft run whose roster lacks a calculation', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'draft' }) },
      { data: [makeSre({ calculation_breakdown: null })] },
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_RUN_NOT_CALCULATED')
      expect(result.details?.employees).toEqual(['Anna Svensson'])
    }
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  // A negative net used to reach the engine and fail there as an unbalanced
  // verifikat after the person had approved the staged booking.
  it.each(['review', 'approved'])('refuses a negative net pay on a run in %s, naming the employee, before any status moves', async (status) => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status }) },
      { data: [makeSre({ gross_salary: 1000, tax_withheld: 0, net_salary: -1500 })] },
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_RUN_NEGATIVE_NET_PAY')
      expect(result.details?.reason).toMatch(/^Anna Svensson: Nettolönen blir negativ/)
      expect(result.details?.negative_net).toEqual([{ employee_id: 'e1', name: 'Anna Svensson', net_salary: -1500 }])
    }
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it.each(['draft', 'review'])('refuses an avgift adjusted on idrottsersättning in %s with its own reason, not as uncalculated', async (status) => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status }) },
      { data: [makeSre({ avgifter_category: 'sports_compensation', avgifter_amount_override: 500 })] },
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'avgifter_amount_override' } })
    if (!result.ok) expect(result.details?.reason).toContain('Rensa justeringen')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  describe('an utlägg on a payslip that its own verifikat now pays', () => {
    const line = { item_type: 'expense_reimbursement', amount: 500, account_number: '2820', is_net_deduction: false, is_gross_deduction: false, source_expense_claim_id: 'claim-1' }
    const claim = { id: 'claim-1', status: 'registered', employee_id: 'e1', amount_sek: 500, description: 'Kabel', expense_date: '2026-06-01' }
    const roster = { data: [makeSre({ net_salary: 23500, line_items: [line] })] }

    it.each(['draft', 'review'])('stops the walk from %s, naming it, before any status moves', async (status) => {
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      enqueueMany([
        { data: makeRun({ status }) },
        roster,
        { data: [claim] },
        { data: [{ expense_claim_id: 'claim-1', journal_entry_id: 'je-1' }] }, // expense_claims_paid_by_own_verifikat
      ])

      const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

      expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_EXPENSE_CLAIM_NOT_OPEN' })
      if (!result.ok) expect(result.details?.reason).toMatch(/^Anna Svensson: Utlägget Kabel \(2026-06-01\)/)
      expect(findCall('salary_runs', 'update')).toBeUndefined()
      expect(createSalaryRunEntries).not.toHaveBeenCalled()
    })

    it('keeps the proposal when the claims cannot be read: nothing was written', async () => {
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      enqueueMany([{ data: makeRun({ status: 'review' }) }, roster, { data: [claim] }, { error: { message: 'timeout' } }])

      const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

      expect(result).toMatchObject({ ok: false, readFailed: true })
      expect(findCall('salary_runs', 'update')).toBeUndefined()
    })

    // The salary may have been paid with it, and is then booked as it was paid.
    it('does not stop the booking of an approved run', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      vi.mocked(settleExpenseClaimsForBookedRun).mockResolvedValue({
        ok: true,
        data: { claim_count: 1, already_settled: 0, total_sek: 500, batches: [] },
      })
      enqueueMany([
        { data: makeRun({ status: 'approved', total_net: 23500 }) },
        roster,
        { data: { id: 'run-1' } }, // approved → paid
        { data: BOOKING_CLAIM }, // claim_salary_run_booking
        { data: [claim] }, // the booking's own gate: still registered
        { data: null }, // personnel category stamp
        { data: { id: 'run-1', status: 'booked' } }, // paid → booked
      ])

      const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

      expect(result.ok).toBe(true)
      expect(supabase.rpc).not.toHaveBeenCalledWith('expense_claims_paid_by_own_verifikat', expect.anything())
    })
  })

  it('walks review → approved → paid → booked and surfaces bank-detail warnings', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'review' }) },
      { data: [makeSre({ employee: { ...makeSre().employee, clearing_number: null } })] },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // paid → booked
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.entryIds).toEqual(['je-1', 'je-2'])
      expect(result.data.nollkorning).toBe(false)
      expect(result.data.warnings.some((w) => w.includes('Bankuppgifter saknas'))).toBe(true)
    }
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
    // Approved through the move that holds to the roster this walk read and books.
    expect(supabase.rpc).toHaveBeenCalledWith(
      'approve_salary_run',
      expect.objectContaining({ p_salary_run_id: 'run-1', p_from_status: 'review', p_approved_by: 'user-1' }),
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'salary_run.approved' }),
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'salary_run.booked' }),
    )
  })

  it('reminds of a month nobody answered for FoU-avdraget, which the roster is read with', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun() },
      { data: [makeSre({ rd_month: null, rd_month_period: null, employee: { ...makeSre().employee, rd_deduction: true } })] },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // paid → booked
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok && result.data.warnings).toEqual(['Anna Svensson: Ingen har svarat om FoU-avdrag för 2026-06, så inget avdrag görs'])
    // The answer and its month come with the row's own `*`; the tick is the employee's.
    expect(findCall('salary_run_employees', 'select')?.[0]).toMatch(/^\*, employee:employees\(.*\brd_deduction\b/)
  })

  it('warns of an F-skatt nobody has verified, which the roster is read with', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun() },
      { data: [makeSre({ employee: { ...makeSre().employee, f_skatt_status: 'not_verified' } })] },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // paid → booked
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok && result.data.warnings).toEqual([expect.stringMatching(/^Anna Svensson: F-skatten är inte kontrollerad/)])
    expect(findCall('salary_run_employees', 'select')?.[0]).toMatch(/^\*, employee:employees\(.*\bf_skatt_status\b/)
  })

  it('warns by name when stored bank details name no payable account, without the number', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'review' }) },
      // Invented number: 11 digits that do not repeat the clearing.
      {
        data: [
          makeSre({
            employee: { ...makeSre().employee, clearing_number: '5037', bank_account_number: '96123456789' },
          }),
        ],
      },
      { data: { id: 'run-1' } },
      { data: { id: 'run-1' } },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) {
      const remark = result.data.warnings.find((w) => w.includes('kontonumret är ogiltigt'))
      expect(remark).toBeDefined()
      expect(result.data.warnings.join(' ')).not.toContain('96123456789')
    }
  })

  it('refuses a draft that was never calculated, the review step it skips', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    const noAmounts = { total_gross: 0, total_tax: 0, total_net: 0, total_avgifter: 0 }
    enqueueMany([{ data: makeRun({ status: 'draft', calculation_params: null, ...noAmounts }) }, { data: [] }])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_NOT_CALCULATED')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('refuses a locked payment date with PERIOD_LOCKED before any status moves', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'review' }) }, { data: [makeSre()] }])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: true, reason: 'company_lock_date_covers' })

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('PERIOD_LOCKED')
      expect(result.details).toMatchObject({ reason: 'company_lock_date_covers', payment_date: '2026-06-25' })
    }
    // The run stays in review: nothing was approved, paid or posted.
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  // The MCP door: the walk used to take the run to paid, fail inside the
  // posting (no period to post in) and answer a 500.
  it('refuses a payment date no fiscal year covers with NO_OPEN_PERIOD_FOR_DATE before any status moves', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'review' }) }, { data: [makeSre()] }])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'NO_OPEN_PERIOD_FOR_DATE', details: { date: '2026-06-25' } })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('needs no bank details for an employee with nothing to pay out', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'review' }) },
      {
        data: [
          makeSre({
            net_salary: 0,
            tax_withheld: 0,
            employee: { ...makeSre().employee, clearing_number: null, bank_account_number: null },
          }),
        ],
      },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // paid → booked
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.warnings).toEqual([])
  })

  it('books a paid zero-total run as nollkörning without journal entries', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      {
        data: makeRun({
          status: 'paid',
          total_gross: 0,
          total_tax: 0,
          total_net: 0,
          total_avgifter: 0,
        }),
      },
      { data: [] }, // empty roster
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: { id: 'run-1', status: 'booked' } }, // → booked
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.nollkorning).toBe(true)
      expect(result.data.entryIds).toEqual([])
      expect(result.data.warnings).toEqual([])
    }
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'salary_run.booked' }),
    )
    // A nollkörning can still deduct leave: its payslips get their semestersaldo too.
    expect(snapshotRunVacationBalances).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      salaryRunId: 'run-1',
    })
  })

  it('announces the approval once the run is booked, before salary_run.booked', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'review' }) },
      { data: [makeSre()] },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // paid → booked
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    const emitted = vi.mocked(eventBus.emit).mock.calls.map(([event]) => (event as { type: string }).type)
    expect(emitted).toEqual(['salary_run.approved', 'salary_run.booked'])
  })
})

// A staged booking whose posting fails must not leave the run paid with no
// verifikat (agent feedback 2026-11-02: four benefit-only runs were walked to
// paid while the engine refused their voucher). The walk is handed back.
describe('advanceAndBookSalaryRun: a booking that does not complete', () => {
  type Call = { table: string; method: string; args: unknown[] }

  /** The status-restoring UPDATE and its filters, or null when there was none. */
  const restoreCall = (calls: Call[]) => {
    const start = calls.findIndex(
      (c) =>
        c.table === 'salary_runs' &&
        c.method === 'update' &&
        ['draft', 'review', 'approved'].includes((c.args[0] as { status?: string }).status ?? '') &&
        'paid_at' in (c.args[0] as Record<string, unknown>),
    )
    if (start === -1) return null
    const filters = calls
      .slice(start + 1)
      .filter((c) => c.table === 'salary_runs' && (c.method === 'eq' || c.method === 'is'))
      .slice(0, 4)
      .map((c) => [c.method, ...c.args])
    return { payload: calls[start].args[0], filters }
  }

  it('hands a walked run back to review when the engine refuses its voucher, and announces no approval', async () => {
    const { supabase, enqueueMany, calls, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'review', approved_by: null, approved_at: null, paid_at: null }) },
      { data: [makeSre()] },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: null }, // claim release
      { data: [] }, // the run's vouchers in the ledger: none
      { data: null }, // restore
    ])
    vi.mocked(createSalaryRunEntries).mockRejectedValue(
      new Error('Journal entry is not balanced: debits (0) != credits (0)'),
    )

    await expect(advanceAndBookSalaryRun(supabase as never, ARGS)).rejects.toThrow('not balanced')

    expect(findCall('journal_entries', 'eq')).toEqual(['company_id', 'company-1'])
    expect(restoreCall(calls as Call[])).toEqual({
      payload: { status: 'review', paid_at: null, approved_by: null, approved_at: null },
      filters: [
        ['eq', 'id', 'run-1'],
        ['eq', 'company_id', 'company-1'],
        ['eq', 'status', 'paid'],
        ['is', 'booking_claim_id', null],
      ],
    })
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('hands a run that started approved back to approved on a refusal, keeping its approver', async () => {
    const claimLine = {
      item_type: 'expense_reimbursement',
      amount: 500,
      account_number: '2820',
      is_net_deduction: false,
      is_gross_deduction: false,
      source_expense_claim_id: 'claim-1',
    }
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([
      {
        data: makeRun({
          status: 'approved',
          total_net: 23500,
          approved_by: 'user-0',
          approved_at: '2026-06-20T10:00:00Z',
          paid_at: null,
        }),
      },
      { data: [makeSre({ net_salary: 23500, line_items: [claimLine] })] },
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: [{ id: 'claim-1', status: 'paid', employee_id: 'e1', amount_sek: 500 }] }, // paid by bank meanwhile
      { data: null }, // claim release
      { data: [] }, // the run's vouchers in the ledger: none
      { data: null }, // restore
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_EXPENSE_CLAIM_NOT_OPEN')
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    // Only what the walk set is undone: the approval it found stays.
    expect(restoreCall(calls as Call[])?.payload).toEqual({ status: 'approved', paid_at: null })
  })

  it('keeps the run paid when a voucher of it is already in the ledger, so the next booking adopts it', async () => {
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'approved' }) },
      { data: [makeSre()] },
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: null }, // claim release
      { data: [{ id: 'je-1' }] }, // a voucher of the run is posted
    ])
    vi.mocked(createSalaryRunEntries).mockRejectedValue(new Error('transient'))

    await expect(advanceAndBookSalaryRun(supabase as never, ARGS)).rejects.toThrow('transient')

    expect(restoreCall(calls as Call[])).toBeNull()
  })

  it('never moves a run that was already paid when the call started', async () => {
    const { supabase, enqueueMany, calls, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: null }, // claim release
    ])
    vi.mocked(createSalaryRunEntries).mockRejectedValue(new Error('period locked'))

    await expect(advanceAndBookSalaryRun(supabase as never, ARGS)).rejects.toThrow('period locked')

    expect(findCall('journal_entries', 'select')).toBeUndefined()
    expect(restoreCall(calls as Call[])).toBeNull()
  })
})

// Every employee was taken off the run after its calculation: the amounts are
// of people no longer on it. The booking used to throw this halfway, as a
// failed booking with its reason in the log.
describe('a run with amounts and nobody on it', () => {
  it.each(['draft', 'review', 'approved', 'paid'])('is refused in %s before any status moves, when an approved staged booking walks it', async (status) => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status }) }, { data: [] }])

    expect(await advanceAndBookSalaryRun(supabase as never, ARGS)).toEqual({ ok: false, code: 'SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it.each([
    ['the booking', bookPaidSalaryRun],
    ['its dry run', previewPaidSalaryRunBooking],
  ])('is refused by %s of a paid run before it is claimed', async (_, book) => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [] }])

    expect(await book(supabase as never, ARGS)).toEqual({ ok: false, code: 'SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES' })
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  // A confirmed date or an unlocked month would only lead to the same refusal.
  it.each([
    ['the booking', bookPaidSalaryRun],
    ['its dry run', previewPaidSalaryRunBooking],
  ])('is refused by %s of a paid run before its payment date is asked about', async (_, book) => {
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: true, reason: 'period_is_closed' })
    for (const confirmPaymentDateAhead of [false, true]) {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      enqueueMany([{ data: makeRun({ status: 'paid', payment_date: '2999-12-31' }) }, { data: [] }])

      expect(await book(supabase as never, { ...ARGS, confirmPaymentDateAhead })).toEqual({
        ok: false,
        code: 'SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES',
      })
    }
    expect(checkPeriodLock).not.toHaveBeenCalled()
  })
})

describe('bookPaidSalaryRun', () => {
  it('answers SALARY_RUN_BOOK_NOT_PAID with the current status for a run not yet paid', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRun({ status: 'approved' }) })

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_RUN_BOOK_NOT_PAID')
      expect(result.details).toEqual({ current_status: 'approved' })
    }
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('answers SALARY_RUN_NOT_FOUND for a run outside the company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_NOT_FOUND')
  })

  it('refuses a payment date in a locked period with PERIOD_LOCKED before claiming or posting', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [makeSre()] }])
    vi.mocked(checkPeriodLock).mockResolvedValue({
      locked: true,
      reason: 'period_locked_at_set',
      fiscal_period_id: 'fp-1',
    })

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('PERIOD_LOCKED')
      expect(result.details).toEqual({
        reason: 'period_locked_at_set',
        fiscal_period_id: 'fp-1',
        payment_date: '2026-06-25',
      })
    }
    expect(checkPeriodLock).toHaveBeenCalledWith(supabase, 'company-1', '2026-06-25')
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('books a paid nollkörning without asking about the period: nothing is posted', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    const zeroRun = makeRun({
      status: 'paid',
      total_gross: 0,
      total_tax: 0,
      total_net: 0,
      total_avgifter: 0,
      total_vacation_accrual: 0,
    })
    enqueueMany([
      { data: zeroRun },
      { data: [] }, // roster
      { data: BOOKING_CLAIM }, // claim
      { data: { ...zeroRun, status: 'booked' } }, // flip
    ])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: true, reason: 'period_is_closed' })

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.nollkorning).toBe(true)
      expect(result.data.entryIds).toEqual([])
      expect(result.data.salaryVoucherNumber).toBeNull()
    }
    expect(checkPeriodLock).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('refuses a paid run with a negative net pay, naming the employee, before claiming or posting', async () => {
    // A run approved before negative net pay was stopped at the approval.
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre({ gross_salary: 1000, tax_withheld: 0, net_salary: -1500 })] },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_RUN_NEGATIVE_NET_PAY')
      expect(result.details?.reason).toMatch(/^Anna Svensson: Nettolönen blir negativ/)
    }
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    // The v1 dry run answers the same refusal.
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre({ gross_salary: 1000, tax_withheld: 0, net_salary: -1500 })] },
    ])
    expect(await previewPaidSalaryRunBooking(supabase as never, ARGS)).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_NEGATIVE_NET_PAY',
    })
  })

  it('refuses a paid run whose net pay a bank row already booked, before claiming or posting', async () => {
    // The payout row was booked as net salary (7210 against 1930) before the
    // run: the run's verifikat would credit the bank with the same net pay.
    const booked = { journal_entry_id: 'je-bank', voucher: 'A60', entry_date: '2026-06-24', amount: 23000 }
    vi.mocked(findNetPayBookedFromBank).mockResolvedValue(booked)
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [makeSre()] }])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_RUN_NET_PAY_BOOKED_FROM_BANK',
      details: { ...booked, bank_account: '1930', reason: 'Verifikat A60 den 2026-06-24 bokför redan nettolönen från konto 1930.' },
    })
    // Asked with the net pay the salary verifikat would credit the bank.
    expect(findNetPayBookedFromBank).toHaveBeenCalledWith(supabase, 'company-1', { payment_date: '2026-06-25' }, '1930', 23000)
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    // The v1 dry run answers the same refusal.
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [makeSre()] }])
    expect(await previewPaidSalaryRunBooking(supabase as never, ARGS)).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_NET_PAY_BOOKED_FROM_BANK',
    })
  })

  it('stops before anything moves when the bank account cannot be read: the check would be skipped', async () => {
    vi.mocked(resolvePrimaryBankAccount).mockRejectedValueOnce(new Error('statement timeout'))
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [makeSre()] }])

    await expect(bookPaidSalaryRun(supabase as never, ARGS)).rejects.toThrow('statement timeout')
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('books as before when the check cannot read the ledger', async () => {
    vi.mocked(findNetPayBookedFromBank).mockRejectedValue(new Error('read failed'))
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM },
      { data: null },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
  })

  it('books a paid run and returns the entry ids', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.entryIds).toEqual(['je-1', 'je-2'])
    // Booking is the last chance to correct the payslip's Ackumulerat block
    // before the run becomes immutable.
    expect(refreshRunYtd).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      salaryRunId: 'run-1',
    })
    // The payslip's semestersaldo is refreshed after the ledger counts the run.
    expect(snapshotRunVacationBalances).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      salaryRunId: 'run-1',
    })
    expect(vi.mocked(snapshotRunVacationBalances).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(syncVacationLedgerForEmployees).mock.invocationCallOrder[0],
    )
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
    expect(createSalaryRunEntries).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ calculation_params: { slpRate: 0.2426 } }),
    )
  })
})

describe('previewPaidSalaryRunBooking', () => {
  it('previews the verifikationer the booking would post, after the same refusals', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [makeSre()] }])

    const result = await previewPaidSalaryRunBooking(supabase as never, ARGS)

    expect(result).toEqual({
      ok: true,
      data: expect.objectContaining({
        id: 'run-1',
        would_advance_status_from: 'paid',
        would_advance_status_to: 'booked',
        nollkorning: false,
        would_post_entries: ['salary (gross + tax withholding + net payment)', 'arbetsgivaravgifter'],
      }),
    })
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('answers SALARY_RUN_BOOK_NOT_PAID like the booking does', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRun({ status: 'review' }) })

    const result = await previewPaidSalaryRunBooking(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_BOOK_NOT_PAID', details: { current_status: 'review' } })
  })

  // The v1 dry run used to answer ok for a booking that then failed.
  it('answers NO_OPEN_PERIOD_FOR_DATE like the booking does when no fiscal year covers the payment date', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid' }) }, { data: [makeSre()] }])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })

    const result = await previewPaidSalaryRunBooking(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'NO_OPEN_PERIOD_FOR_DATE', details: { date: '2026-06-25' } })
  })
})

describe('the first run of the year after the latest recorded one', () => {
  const NEXT = { start: '2027-01-01', end: '2027-12-31' }
  const nextYearRun = (status: string) => makeRun({ status, period_year: 2027, period_month: 1, payment_date: '2027-01-25' })

  beforeEach(() => {
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
    vi.mocked(fiscalYearToOpen).mockResolvedValue(NEXT)
    vi.mocked(missingYearAt).mockResolvedValue(NEXT)
  })

  it('opens the year and books', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(openNextFiscalYear).mockResolvedValue(true)
    enqueueMany([
      { data: nextYearRun('paid') },
      { data: [makeSre()] },
      { data: [] }, // no year on the payment date
      { data: [{ id: 'fy-2027' }] }, // the one just opened
      { data: BOOKING_CLAIM },
      { data: null },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, { ...ARGS, confirmPaymentDateAhead: true })

    expect(result.ok).toBe(true)
    expect(openNextFiscalYear).toHaveBeenCalledWith(expect.anything(), 'company-1', '2027-01-25', 'books')
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
  })

  it('is refused before any status moves when the year could not be opened', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: nextYearRun('review') }, { data: [makeSre()] }, { data: [] }])

    const result = await advanceAndBookSalaryRun(supabase as never, { ...ARGS, confirmPaymentDateAhead: true })

    expect(result).toEqual({ ok: false, code: 'NO_OPEN_PERIOD_FOR_DATE', details: { date: '2027-01-25' } })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('is previewed with the year it opens, which the preview does not open', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: nextYearRun('paid') }, { data: [makeSre()] }])

    const result = await previewPaidSalaryRunBooking(supabase as never, { ...ARGS, confirmPaymentDateAhead: true })

    expect(result).toMatchObject({ ok: true, data: { opens_fiscal_year: NEXT } })
    expect(openNextFiscalYear).not.toHaveBeenCalled()
  })
})

// crm#1596: a board member whose only pay is a förmån. Nothing is paid,
// withheld or expensed, so there is no salary voucher, but the avgifter on the
// benefit are booked and the run is no nollkörning.
describe('a run whose only amount is a förmånsvärde', () => {
  const benefitOnlyRun = () => makeRun({ status: 'paid', total_gross: 0, total_tax: 0, total_net: 0, total_avgifter: 93.95 })
  const benefitOnlySre = () =>
    makeSre({
      gross_salary: 0,
      tax_withheld: 0,
      net_salary: 0,
      avgifter_basis: 299,
      avgifter_amount: 93.95,
      line_items: [
        { item_type: 'benefit_other', amount: 299, account_number: null, is_net_deduction: false, is_gross_deduction: false },
      ],
    })

  it('books the avgifter voucher alone and leaves salary_entry_id unset', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: benefitOnlyRun() },
      { data: [benefitOnlySre()] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])
    vi.mocked(createSalaryRunEntries).mockResolvedValue({
      salaryEntry: null,
      avgifterEntry: { id: 'je-2' },
      vacationEntry: null,
      pensionEntry: null,
    } as never)

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({
      ok: true,
      data: expect.objectContaining({ entryIds: ['je-2'], nollkorning: false, salaryVoucherNumber: null }),
    })
    const runUpdate = findCalls('salary_runs', 'update').at(-1)?.[0] as Record<string, unknown>
    expect(runUpdate).toMatchObject({ status: 'booked', avgifter_entry_id: 'je-2' })
    expect(runUpdate).not.toHaveProperty('salary_entry_id')
  })

  it('previews only the arbetsgivaravgifter verifikat', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: benefitOnlyRun() }, { data: [benefitOnlySre()] }])

    const result = await previewPaidSalaryRunBooking(supabase as never, ARGS)

    expect(result).toEqual({
      ok: true,
      data: expect.objectContaining({ nollkorning: false, would_post_entries: ['arbetsgivaravgifter'] }),
    })
  })
})

describe('bookPaidSalaryRun: utlägg repaid with the salary (#2331)', () => {
  const claimLine = (claimId: string, amount: number) => ({
    item_type: 'expense_reimbursement',
    amount,
    account_number: '2820',
    is_net_deduction: false,
    is_gross_deduction: false,
    source_expense_claim_id: claimId,
  })

  beforeEach(() => {
    vi.mocked(settleExpenseClaimsForBookedRun).mockResolvedValue({
      ok: true,
      data: { claim_count: 1, already_settled: 0, total_sek: 500, batches: [] },
    })
  })

  it('refuses to post anything when a linked claim is no longer open', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', total_net: 23500 }) },
      { data: [makeSre({ net_salary: 23500, line_items: [claimLine('claim-1', 500)] })] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: [{ id: 'claim-1', status: 'paid', employee_id: 'e1', amount_sek: 500 }] }, // paid by bank meanwhile
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_RUN_EXPENSE_CLAIM_NOT_OPEN')
      expect(result.details).toEqual({ claims: [{ claim_id: 'claim-1', reason: 'not_open' }] })
    }
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(settleExpenseClaimsForBookedRun).not.toHaveBeenCalled()
  })

  it('posts the verifikat, books the run, then settles the claims against it', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', total_net: 23500 }) },
      { data: [makeSre({ net_salary: 23500, line_items: [claimLine('claim-1', 500)] })] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: [{ id: 'claim-1', status: 'registered', employee_id: 'e1', amount_sek: '500.00' }] },
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
    expect(settleExpenseClaimsForBookedRun).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      userId: 'user-1',
      salaryRunId: 'run-1',
    })
    expect(eventBus.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'salary_run.booked' }))
  })

  it('keeps the booking and logs loudly when the settle step fails after posting', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', total_net: 23500 }) },
      { data: [makeSre({ net_salary: 23500, line_items: [claimLine('claim-1', 500)] })] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: [{ id: 'claim-1', status: 'registered', employee_id: 'e1', amount_sek: 500 }] },
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])
    vi.mocked(settleExpenseClaimsForBookedRun).mockResolvedValue({ ok: false, code: 'SETTLE_FAILED', detail: 'boom' })

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    const logError = (log as unknown as { error: ReturnType<typeof vi.fn> }).error
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('NOT settled'),
      expect.any(Error),
      expect.objectContaining({ salaryRunId: 'run-1', code: 'SETTLE_FAILED' }),
    )
  })

  it('never touches the settle step for a run without linked lines', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    expect(settleExpenseClaimsForBookedRun).not.toHaveBeenCalled()
  })

  it('posts a run that only repays utlägg (gross 0, net > 0) instead of treating it as a nollkörning', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', total_gross: 0, total_tax: 0, total_net: 800, total_avgifter: 0 }) },
      {
        data: [
          makeSre({
            gross_salary: 0,
            tax_withheld: 0,
            net_salary: 800,
            avgifter_basis: 0,
            avgifter_amount: 0,
            line_items: [claimLine('claim-1', 800)],
          }),
        ],
      },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: [{ id: 'claim-1', status: 'registered', employee_id: 'e1', amount_sek: 800 }] },
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    // No avgifter in an utlägg-only run: createSalaryRunEntries posts no
    // avgifter voucher, and the run records none.
    vi.mocked(createSalaryRunEntries).mockResolvedValue({
      salaryEntry: { id: 'je-1' },
      avgifterEntry: null,
      vacationEntry: null,
      pensionEntry: null,
    } as never)

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.nollkorning).toBe(false)
      expect(result.data.entryIds).toEqual(['je-1'])
    }
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
    expect(settleExpenseClaimsForBookedRun).toHaveBeenCalledTimes(1)
    const runUpdate = findCalls('salary_runs', 'update').at(-1)?.[0] as Record<string, unknown>
    expect(runUpdate).toMatchObject({ status: 'booked', salary_entry_id: 'je-1' })
    expect(runUpdate).not.toHaveProperty('avgifter_entry_id')
  })
})

// Plan 1: the booking stamps each roster row with the personnel category it
// posts with, before anything is posted, so a booked run's Lönejournal keeps
// the category its verifikat was booked with.
describe('bookPaidSalaryRun: personnel category stamp', () => {
  const arbetare = (id: string, employeeId: string) =>
    makeSre({ id, employee_id: employeeId, employee: { ...makeSre().employee, personnel_category: 'arbetare' } })
  const tjansteman = (id: string, employeeId: string) =>
    makeSre({ id, employee_id: employeeId, employee: { ...makeSre().employee, personnel_category: 'tjansteman' } })

  it('stamps every roster row with its category, then posts with the same category', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [arbetare('sre-1', 'e1'), tjansteman('sre-2', 'e2'), arbetare('sre-3', 'e3')] },
      { data: BOOKING_CLAIM },
      { data: null }, // stamp arbetare
      { data: null }, // stamp tjansteman
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    const stamps = findCalls('salary_run_employees', 'update').map((call) => call[0])
    expect(stamps).toEqual([{ personnel_category: 'arbetare' }, { personnel_category: 'tjansteman' }])
    expect(findCalls('salary_run_employees', 'in')).toEqual([
      ['id', ['sre-1', 'sre-3']],
      ['id', ['sre-2']],
    ])
    const engineInput = vi.mocked(createSalaryRunEntries).mock.calls[0][3]
    expect(engineInput.employees.map((e) => e.personnel_category)).toEqual(['arbetare', 'tjansteman', 'arbetare'])
  })

  it('stops before posting anything when the stamp fails, and hands the claim back', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [arbetare('sre-1', 'e1')] },
      { data: BOOKING_CLAIM },
      { data: null, error: { message: 'stamp failed' } },
      { data: null }, // claim release
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_BOOK_FAILED')
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
    const runUpdates = findCalls('salary_runs', 'update').map((call) => call[0])
    expect(runUpdates).toEqual([{ booking_claim_id: null, booking_claimed_at: null }])
  })

  it('stamps a roster row whose employee has no category as tjänsteman', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre({ id: 'sre-1' })] },
      { data: BOOKING_CLAIM },
      { data: null },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    expect(findCalls('salary_run_employees', 'update')).toEqual([[{ personnel_category: 'tjansteman' }]])
  })
})

// accounted#3251: two concurrent book calls on the same run could both read
// it as 'paid' and both post its vouchers. The run is now claimed in the
// database (claim_salary_run_booking) before anything is posted, and only the
// claim holder can flip it to 'booked'.
describe('salary run booking claim (#3251)', () => {
  type Call = { table: string; method: string; args: unknown[] }

  /** The .eq filters of the paid -> booked UPDATE chain. */
  const flipFilters = (calls: Call[]) => {
    const start = calls.findIndex(
      (c) => c.table === 'salary_runs' && c.method === 'update' && (c.args[0] as { status?: string }).status === 'booked',
    )
    if (start === -1) return null
    const end = calls.findIndex((c, i) => i > start && c.method === 'maybeSingle')
    return calls.slice(start + 1, end).filter((c) => c.method === 'eq').map((c) => c.args)
  }

  /** The .eq filters of the claim release UPDATE, or null when there was none. */
  const releaseFilters = (calls: Call[]) => {
    const start = calls.findIndex(
      (c) =>
        c.table === 'salary_runs' &&
        c.method === 'update' &&
        (c.args[0] as Record<string, unknown>).status === undefined &&
        'booking_claim_id' in (c.args[0] as Record<string, unknown>),
    )
    if (start === -1) return null
    return calls.slice(start + 1, start + 4).map((c) => c.args)
  }

  it('claims the run with company and run id before posting', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM },
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    expect(supabase.rpc).toHaveBeenCalledWith('claim_salary_run_booking', {
      p_company_id: 'company-1',
      p_salary_run_id: 'run-1',
    })
  })

  it('answers 409 SALARY_RUN_BOOKING_IN_PROGRESS and posts nothing when another call holds the run', async () => {
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: null }, // claim refused
      { data: { status: 'paid' } }, // still paid: a live booking holds it
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_BOOKING_IN_PROGRESS' })
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(refreshRunYtd).not.toHaveBeenCalled()
    expect(snapshotRunVacationBalances).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
    // It never held the claim, so it neither flips nor releases the run.
    expect(calls.some((c) => c.table === 'salary_runs' && c.method === 'update')).toBe(false)
  })

  it('answers SALARY_RUN_ALREADY_BOOKED when the concurrent call already booked the run', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: null },
      { data: { status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_ALREADY_BOOKED' })
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('surfaces a failed claim call as a database error without posting', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    const dbError = { code: '42501', message: 'row-level security: no write access' }
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: null, error: dbError },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_BOOK_FAILED', dbError })
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('flips to booked only for the claim holder and clears the claim in the same update', async () => {
    const { supabase, enqueueMany, calls, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM },
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    const updates = findCalls('salary_runs', 'update')
    // One update: the flip. A booked run has no claim left to release.
    expect(updates).toHaveLength(1)
    expect(updates[0][0]).toMatchObject({
      status: 'booked',
      salary_entry_id: 'je-1',
      avgifter_entry_id: 'je-2',
      booked_by: 'user-1',
      booking_claim_id: null,
      booking_claimed_at: null,
    })
    expect(flipFilters(calls as Call[])).toEqual(
      expect.arrayContaining([
        ['id', 'run-1'],
        ['company_id', 'company-1'],
        ['status', 'paid'],
        ['booking_claim_id', BOOKING_CLAIM],
      ]),
    )
  })

  it('claims a nollkörning too, and flips it with the same filters', async () => {
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', total_gross: 0, total_tax: 0, total_net: 0, total_avgifter: 0 }) },
      { data: [] },
      { data: BOOKING_CLAIM },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.nollkorning).toBe(true)
    expect(supabase.rpc).toHaveBeenCalledWith('claim_salary_run_booking', expect.anything())
    expect(flipFilters(calls as Call[])).toEqual(
      expect.arrayContaining([
        ['status', 'paid'],
        ['booking_claim_id', BOOKING_CLAIM],
      ]),
    )
  })

  it('reports a lost claim at the flip as a failure, never as a booking', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM },
      { data: null }, // personnel category stamp
      { data: null }, // the flip matched no row: the claim is no longer ours
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_RUN_BOOK_FAILED',
      details: { reason: 'booking_claim_lost', entry_ids: ['je-1', 'je-2'] },
    })
    expect(eventBus.emit).not.toHaveBeenCalled()
    const logError = (log as unknown as { error: ReturnType<typeof vi.fn> }).error
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('claim lost'),
      expect.any(Error),
      expect.objectContaining({ salaryRunId: 'run-1', entryIds: ['je-1', 'je-2'] }),
    )
  })

  it('releases the claim when the engine throws, and rethrows', async () => {
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM },
    ])
    vi.mocked(createSalaryRunEntries).mockRejectedValue(new Error('period locked'))

    await expect(bookPaidSalaryRun(supabase as never, ARGS)).rejects.toThrow('period locked')

    expect(releaseFilters(calls as Call[])).toEqual([
      ['id', 'run-1'],
      ['company_id', 'company-1'],
      ['booking_claim_id', BOOKING_CLAIM],
    ])
    expect(flipFilters(calls as Call[])).toBeNull()
  })

  it('releases the claim when a pre-posting check refuses the booking', async () => {
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', total_net: 23500 }) },
      {
        data: [
          makeSre({
            net_salary: 23500,
            line_items: [
              {
                item_type: 'expense_reimbursement',
                amount: 500,
                account_number: '2820',
                is_net_deduction: false,
                is_gross_deduction: false,
                source_expense_claim_id: 'expense-1',
              },
            ],
          }),
        ],
      },
      { data: BOOKING_CLAIM },
      { data: [{ id: 'expense-1', status: 'paid', employee_id: 'e1', amount_sek: 500 }] },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_EXPENSE_CLAIM_NOT_OPEN')
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(releaseFilters(calls as Call[])).toEqual([
      ['id', 'run-1'],
      ['company_id', 'company-1'],
      ['booking_claim_id', BOOKING_CLAIM],
    ])
  })

  it('makes the MCP advance-walk wait for the claim like every other door', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid' }) },
      { data: [makeSre()] },
      { data: null },
      { data: { status: 'paid' } },
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_BOOKING_IN_PROGRESS' })
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })
})

// crm#1216: the salary verifikat credits the net pay to the bank account on
// the payment date, so a date still ahead needs the caller's confirmation at
// every door before anything moves (paymentDateAheadRefusal).
describe('salary run booking with the payment date still ahead (crm#1216)', () => {
  const AHEAD = '2026-10-23'

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-15T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('bookPaidSalaryRun refuses without the confirmation, before claiming or posting', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid', payment_date: AHEAD }) }, { data: [makeSre()] }])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED',
      details: { payment_date: AHEAD, today: '2026-10-15' },
    })
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('previewPaidSalaryRunBooking answers the same refusal', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'paid', payment_date: AHEAD }) }, { data: [makeSre()] }])

    const result = await previewPaidSalaryRunBooking(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED')
  })

  it('bookPaidSalaryRun books a confirmed run on its payment date', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', payment_date: AHEAD }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, { ...ARGS, confirmPaymentDateAhead: true })

    expect(result.ok).toBe(true)
    expect(createSalaryRunEntries).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ payment_date: AHEAD }),
    )
  })

  it('bookPaidSalaryRun needs no confirmation for a run with nothing paid out', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'paid', payment_date: AHEAD, total_gross: 0, total_tax: 0, total_net: 0, total_avgifter: 0 }) },
      { data: [] },
      { data: BOOKING_CLAIM },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.nollkorning).toBe(true)
  })

  it('advanceAndBookSalaryRun refuses without the confirmation before any status moves', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'review', payment_date: AHEAD }) }, { data: [makeSre()] }])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED')
    // The run stays in review: nothing was approved, paid or posted.
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('advanceAndBookSalaryRun refuses a run whose net pay a bank row already booked, before any status moves', async () => {
    vi.mocked(findNetPayBookedFromBank).mockResolvedValue({
      journal_entry_id: 'je-bank',
      voucher: 'A60',
      entry_date: '2026-06-24',
      amount: 23000,
    })
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: makeRun({ status: 'review' }) }, { data: [makeSre()] }])

    const result = await advanceAndBookSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_NET_PAY_BOOKED_FROM_BANK')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('advanceAndBookSalaryRun walks a confirmed run through to booked', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: makeRun({ status: 'review', payment_date: AHEAD }) },
      { data: [makeSre()] },
      { data: { id: 'run-1' } }, // review → approved (approve_salary_run)
      { data: { id: 'run-1' } }, // approved → paid
      { data: BOOKING_CLAIM },
      { data: null },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await advanceAndBookSalaryRun(supabase as never, { ...ARGS, confirmPaymentDateAhead: true })

    expect(result.ok).toBe(true)
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
  })
})

// Several runs in one month (SALARY_EXTRA_RUNS_COMPANY_IDS) meet the payslip's
// semestersaldo in this booking path: an extra run books its 2731 share of the
// month's declared avgift, and its payslips are refreshed like any other run's.
describe('bookPaidSalaryRun: an extra run of a month whose other run is booked', () => {
  const rolloutBefore = process.env.SALARY_EXTRA_RUNS_COMPANY_IDS

  beforeEach(() => {
    process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = 'company-1'
  })
  afterEach(() => {
    if (rolloutBefore === undefined) delete process.env.SALARY_EXTRA_RUNS_COMPANY_IDS
    else process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = rolloutBefore
  })

  it("books its share of the month's 2731, then refreshes the payslip's semestersaldo", async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    // The roster row of the month's other run, paid on the 5th and booked.
    const otherRosterRow = {
      id: 'sre-0',
      avgifter_basis: 30002,
      avgifter_basis_override: null,
      avgifter_amount_override: null,
      avgifter_rate: 0.3142,
      avgifter_category: 'standard',
      removed_from_agi: false,
      employee: { f_skatt_status: 'a_skatt' },
    }
    enqueueMany([
      { data: makeRun({ status: 'paid', run_number: 2 }) },
      { data: [makeSre()] },
      { data: BOOKING_CLAIM }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      // The month's other runs: one booked.
      {
        data: [
          { id: 'run-0', status: 'booked', period_year: 2026, period_month: 6, payment_date: '2026-06-05', corrects_run_id: null },
        ],
      },
      // Its frozen rates and avgifter verifikat.
      { data: [{ id: 'run-0', calculation_params: { slpRate: 0.2426 }, avgifter_entry_id: 'je-0' }] },
      { data: [otherRosterRow] },
      // What it posted on 2731.
      { data: [{ debit_amount: 0, credit_amount: 9426 }] },
      { data: { id: 'run-1', status: 'booked' } },
    ])

    const result = await bookPaidSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(true)
    expect(findCall('journal_entry_lines', 'eq')).toEqual(['account_number', '2731'])
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
    expect(createSalaryRunEntries).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        run_number: 2,
        month_avgifter: { otherRows: [otherRosterRow], otherPostedLiability: 9426 },
      }),
    )
    // The payslip's semestersaldo, after the ledger counts the extra run.
    expect(snapshotRunVacationBalances).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      salaryRunId: 'run-1',
    })
    expect(vi.mocked(snapshotRunVacationBalances).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(syncVacationLedgerForEmployees).mock.invocationCallOrder[0],
    )
  })
})
