import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'

// ── Mocks ────────────────────────────────────────────────────
// The route is wrapped in withRouteContext (auth via requireAuth, company via
// getActiveCompanyId, write-gate via requireWritePermission). createSalaryRunEntries
// is mocked so we can assert it is NOT called for a nollkörning (zero-amount run),
// where the bookkeeping engine would otherwise reject a zero voucher.

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))
// The rows -> engine-input mapper stays real (the call args are the contract
// under test); only the posting is mocked.
vi.mock('@/lib/salary/salary-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/salary-entries')>()),
  createSalaryRunEntries: vi.fn(),
}))
// The booking core refreshes the payslip YTD snapshot first; it is a
// display-only side effect with its own tests (lib/salary/__tests__/ytd.test.ts),
// so stub it out rather than queue its reads into every booking fixture.
vi.mock('@/lib/salary/ytd', () => ({
  refreshRunYtd: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))
// The payment-date period pre-check has its own tests (book-run.test.ts);
// an open period here, so the booking fixtures need not queue its reads.
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }),
}))
// The check for a net pay a bank row already booked has its own tests
// (book-run.test.ts, net-pay-booked-from-bank.test.ts); none is booked here.
vi.mock('@/lib/salary/net-pay-booked-from-bank', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/net-pay-booked-from-bank')>()),
  findNetPayBookedFromBank: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/bookkeeping/settlement-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/settlement-account')>()),
  resolvePrimaryBankAccount: vi.fn().mockResolvedValue('1930'),
}))

import { POST } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { eventBus } from '@/lib/events'
import { userFacing } from '@/lib/errors/user-facing'
import { createSalaryRunEntries, SalaryRunPartiallyBookedError } from '@/lib/salary/salary-entries'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'

const mockUser = { id: 'user-1', email: 'test@test.se' }

const makePaidRun = (overrides = {}) => ({
  id: 'run-1',
  company_id: 'company-1',
  status: 'paid',
  period_year: 2026,
  period_month: 4,
  payment_date: '2026-04-25',
  voucher_series: 'A',
  total_gross: 0,
  total_tax: 0,
  total_net: 0,
  total_avgifter: 0,
  total_vacation_accrual: 0,
  ...overrides,
})

describe('POST /api/salary/runs/[id]/book: nollkörning', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('books an empty-roster zero-total run without creating journal entries', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: makePaidRun() }, // salary_runs (paid) lookup
      { data: [] }, // salary_run_employees roster (empty)
      { data: 'booking-claim-1' }, // claim_salary_run_booking
      { data: { id: 'run-1', status: 'booked' } }, // salary_runs update → booked
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{ data: { id: string; status: string } }>(
      response,
    )

    expect(status).toBe(200)
    expect(body.data.status).toBe('booked')
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'salary_run.booked' }),
    )
  })

  it('books a run whose employees were all set to 0 kr as a nollkörning (no vouchers)', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: makePaidRun() }, // salary_runs (paid) lookup
      { data: [{ employee_id: 'e1', gross_salary: 0, line_items: [] }] }, // roster present but zero
      { data: 'booking-claim-1' }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // salary_runs update → booked
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('passes each employee default_dimensions bag from the join to the engine (PR8)', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })
    vi.mocked(createSalaryRunEntries).mockResolvedValue({
      salaryEntry: { id: 'je-1' },
      avgifterEntry: { id: 'je-2' },
      vacationEntry: null,
      pensionEntry: null,
    } as never)

    enqueueMany([
      { data: makePaidRun({ total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426 }) },
      {
        data: [
          {
            employee_id: 'e1',
            employee: { employment_type: 'employee', default_dimensions: { '1': 'KS01' } },
            gross_salary: 30000,
            tax_withheld: 7000,
            net_salary: 23000,
            avgifter_basis: 30000,
            avgifter_category: 'standard',
            avgifter_amount: 9426,
            avgifter_rate: 0.3142,
            vacation_accrual: 0,
            vacation_accrual_avgifter: 0,
            line_items: [],
          },
        ],
      }, // roster with dims from the employees join
      { data: 'booking-claim-1' }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // salary_runs update → booked
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
    const runInput = vi.mocked(createSalaryRunEntries).mock.calls[0][3] as {
      employees: Array<{ employee_id: string; default_dimensions?: Record<string, string> }>
    }
    expect(runInput.employees[0].default_dimensions).toEqual({ '1': 'KS01' })
  })
})

describe('POST /api/salary/runs/[id]/book: posted vouchers of the run that do not match', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('answers 409 naming the vouchers to reverse, and leaves the run unbooked', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })
    vi.mocked(createSalaryRunEntries).mockRejectedValue(
      new SalaryRunPartiallyBookedError([
        { id: 'je-7', voucher_series: 'L', voucher_number: 7 },
        { id: 'je-9', voucher_series: 'L', voucher_number: 9 },
      ]),
    )

    enqueueMany([
      { data: makePaidRun({ total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426 }) },
      {
        data: [
          {
            employee_id: 'e1',
            employee: { employment_type: 'employee' },
            gross_salary: 30000,
            tax_withheld: 7000,
            net_salary: 23000,
            avgifter_basis: 30000,
            avgifter_category: 'standard',
            avgifter_amount: 9426,
            avgifter_rate: 0.3142,
            vacation_accrual: 0,
            vacation_accrual_avgifter: 0,
            line_items: [],
          },
        ],
      },
      { data: 'booking-claim-1' }, // claim_salary_run_booking
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: unknown }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SALARY_RUN_PARTIALLY_BOOKED')
    // The user reads which vouchers to reverse, not a generic failure.
    expect(body.error.message).toContain('(L7, L9)')
    expect(body.error.details).toEqual({ voucher_numbers: ['L7', 'L9'], entry_ids: ['je-7', 'je-9'] })
    expect(eventBus.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'salary_run.booked' }))
  })
})

describe('POST /api/salary/runs/[id]/book: why it could not be booked reaches the person', () => {
  const withAmounts = { total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426 }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  async function book(roster: unknown[]) {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({ user: mockUser as never, supabase: supabase as never, error: null })
    enqueueMany([{ data: makePaidRun(withAmounts) }, { data: roster }, { data: 'booking-claim-1' }])
    const response = await POST(createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' }), createMockRouteParams({ id: 'run-1' }))
    return parseJsonResponse<{ error: { code: string; message: string } }>(response)
  }
  const anna = { employee_id: 'e1', employee: { employment_type: 'employee' }, gross_salary: 30000, tax_withheld: 7000, net_salary: 23000, avgifter_basis: 30000, avgifter_category: 'standard', line_items: [] }

  it('a run with amounts and nobody on it is a 409 that says what to do, not a failed booking', async () => {
    const { status, body } = await book([])
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES')
    expect(body.error.message).toContain('har belopp men inga anställda')
    expect(body.error.message).toContain('beräkna den igen')
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('a failure the booking wrote its own sentence for is shown with it, and any other is not', async () => {
    const said = 'Semesterlöneskulden kunde inte räknas om. Försök igen.'
    vi.mocked(createSalaryRunEntries).mockRejectedValueOnce(userFacing(new Error(said), 'SALARY_RUN_BOOK_FAILED'))
    const explained = await book([anna])
    expect(explained.status).toBe(500)
    expect(explained.body.error.code).toBe('SALARY_RUN_BOOK_FAILED')
    expect(explained.body.error.message).toBe(said)

    // A Swedish sentence can carry the database's own words too.
    const raw = 'Kunde inte spara beräkningen: canceling statement due to statement timeout'
    vi.mocked(createSalaryRunEntries).mockRejectedValueOnce(new Error(raw))
    expect((await book([anna])).body.error.message).toBe('Lönekörningen kunde inte bokföras.')
  })
})

// accounted#3251: two tabs (or the dashboard plus MCP) booking the same run
// both used to get 200 while the vouchers were posted twice. The second call
// now loses the database claim and is told the run is being booked.
describe('POST /api/salary/runs/[id]/book: concurrent booking of the same run', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('answers 409 SALARY_RUN_BOOKING_IN_PROGRESS in Swedish and posts nothing', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: makePaidRun({ total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426 }) },
      { data: [{ employee_id: 'e1', employee: { employment_type: 'employee' }, line_items: [] }] },
      { data: null }, // claim_salary_run_booking: another call holds the run
      { data: { status: 'paid' } }, // status re-read
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SALARY_RUN_BOOKING_IN_PROGRESS')
    expect(body.error.message).toContain('håller redan på att bokföras')
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})

// crm#1216: Bokför on a run whose payment date has not come posted the net
// pay as paid out of the bank before it was. The server now refuses that
// unless the Bokför dialog's confirmation comes with the request.
describe('POST /api/salary/runs/[id]/book: payment date still ahead', () => {
  const aheadRun = () =>
    makePaidRun({ payment_date: '2999-12-31', total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426 })
  const roster = [
    {
      employee_id: 'e1',
      employee: { employment_type: 'employee' },
      gross_salary: 30000,
      tax_withheld: 7000,
      net_salary: 23000,
      avgifter_basis: 30000,
      avgifter_category: 'standard',
      avgifter_amount: 9426,
      avgifter_rate: 0.3142,
      vacation_accrual: 0,
      vacation_accrual_avgifter: 0,
      line_items: [],
    },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('answers 422 in Swedish without the confirmation and posts nothing', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({ user: mockUser as never, supabase: supabase as never, error: null })
    enqueueMany([{ data: aheadRun() }, { data: roster }])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(422)
    expect(body.error.code).toBe('SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED')
    expect(body.error.message).toContain('utbetalningsdag har inte kommit än')
    expect(body.error.details.payment_date).toBe('2999-12-31')
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })

  it('books when the request carries the confirmation', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({ user: mockUser as never, supabase: supabase as never, error: null })
    vi.mocked(createSalaryRunEntries).mockResolvedValue({
      salaryEntry: { id: 'je-1' },
      avgifterEntry: { id: 'je-2' },
      vacationEntry: null,
      pensionEntry: null,
    } as never)
    enqueueMany([
      { data: aheadRun() },
      { data: roster },
      { data: 'booking-claim-1' }, // claim_salary_run_booking
      { data: null }, // personnel category stamp
      { data: { id: 'run-1', status: 'booked' } }, // salary_runs update → booked
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', {
      method: 'POST',
      body: { confirm_payment_date_ahead: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(createSalaryRunEntries).toHaveBeenCalledTimes(1)
  })
})

// A payment date no fiscal year covers, past the year the booking would open
// itself: the verifikat has no fiscal year to post in. It used to fail inside the posting as a 500
// "Lönekörningen kunde inte bokföras."; the person is now told to create the
// year, before anything is claimed or posted.
describe('POST /api/salary/runs/[id]/book: no fiscal year covers the payment date', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('answers 400 NO_OPEN_PERIOD_FOR_DATE in Swedish and posts nothing', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({ user: mockUser as never, supabase: supabase as never, error: null })
    vi.mocked(checkPeriodLock).mockResolvedValueOnce({ locked: false, reason: 'no_fiscal_period' })
    // What the posting does on such a date (createSalaryRunEntries).
    vi.mocked(createSalaryRunEntries).mockRejectedValue(new Error('Ingen öppen räkenskapsperiod för datum 2026-04-25'))
    enqueueMany([
      { data: makePaidRun({ total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426 }) },
      { data: [{ employee_id: 'e1', employee: { employment_type: 'employee' }, line_items: [] }] },
      // The latest recorded year: the payment date is not in the one after it.
      { data: [{ period_start: '2024-01-01', period_end: '2024-12-31' }] },
      { data: 'booking-claim-1' }, // claim_salary_run_booking
    ])

    const request = createMockRequest('/api/salary/runs/run-1/book', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('NO_OPEN_PERIOD_FOR_DATE')
    expect(body.error.message).toBe(
      'Det finns ingen räkenskapsperiod som täcker det valda datumet. Skapa eller öppna räkenskapsåret först, under Inställningar → Bokföring och skatt → Räkenskapsår. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
    )
    expect(body.error.details).toEqual({ date: '2026-04-25' })
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(createSalaryRunEntries).not.toHaveBeenCalled()
  })
})
